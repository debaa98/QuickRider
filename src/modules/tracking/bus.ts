import type { Redis } from 'ioredis';

export type OrderMessage = { type: 'changed' };
export type RiderMessage =
  | { type: 'location'; lat: number; lng: number; at: number }
  | { type: 'offline' }
  /** The rider's set of orders changed, so ETAs based on their route are out of date. */
  | { type: 'route' };

/**
 * Cross-instance events over Redis pub/sub. Messages are hints, not data: receivers re-read
 * Postgres on 'changed', so a lost or repeated message can never show a wrong status.
 */
export class Bus {
  private readonly handlers = new Map<string, Set<(message: any) => void>>();

  constructor(
    private readonly redis: Redis,
    private readonly subscriber: Redis,
    private readonly prefix: string,
  ) {
    subscriber.on('message', (channel: string, raw: string) => {
      const message = JSON.parse(raw);
      for (const handler of this.handlers.get(channel) ?? []) handler(message);
    });
  }

  riderChannel = (riderId: string) => `${this.prefix}events:rider:${riderId}`;
  private orderChannel = (orderId: string) => `${this.prefix}events:order:${orderId}`;

  /** Call after the transaction commits. Never throws: tracking also re-syncs on a timer. */
  async changed(change: { orderId?: string; riderIds?: (string | null | undefined)[] }): Promise<void> {
    const sends: Promise<unknown>[] = [];
    if (change.orderId) sends.push(this.redis.publish(this.orderChannel(change.orderId), '{"type":"changed"}'));
    for (const id of new Set(change.riderIds)) {
      if (id) sends.push(this.redis.publish(this.riderChannel(id), '{"type":"route"}'));
    }
    await Promise.allSettled(sends);
  }

  onOrder(orderId: string, handler: (m: OrderMessage) => void) {
    return this.listen(this.orderChannel(orderId), handler);
  }

  onRider(riderId: string, handler: (m: RiderMessage) => void) {
    return this.listen(this.riderChannel(riderId), handler);
  }

  /** Subscribes once per channel however many streams listen; returns the unsubscribe function. */
  private async listen(channel: string, handler: (m: any) => void): Promise<() => void> {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
    await this.subscriber.subscribe(channel);
    return () => {
      set.delete(handler);
      if (set.size === 0 && this.handlers.get(channel) === set) {
        this.handlers.delete(channel);
        this.subscriber.unsubscribe(channel).catch(() => {});
      }
    };
  }
}
