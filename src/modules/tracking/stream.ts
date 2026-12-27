import type { Context } from '../../context.js';
import type { Point } from '../../lib/geo.js';
import { getOrder, type OrderRow } from '../orders/repo.js';
import { isTerminal } from '../orders/stateMachine.js';
import { orderEta, riderContext } from '../orders/view.js';
import type { RiderPosition } from '../riders/locationStore.js';
import type { RiderMessage } from './bus.js';
import { etaFields, planRoute, type Stop } from './eta.js';

export type UpdateType = 'snapshot' | 'status' | 'location' | 'refresh';

/** Every event carries the full picture, so a client that misses one is right again at the next. */
export interface TrackingUpdate {
  type: UpdateType;
  order_id: string;
  status: string;
  payment_status: string;
  rider: { id: string; name: string | null; online: boolean } | null;
  location: { lat: number; lng: number; seen_at: string } | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  eta_at: string | null;
  promised_at: string;
  is_late: boolean;
  /** Stops the rider makes for another customer before this one. */
  stops_before_yours: number;
  at: string;
}

const RESYNC_MS = 15_000;

/**
 * Follows one order for one connected client. Rider pings are pushed straight from Redis
 * without touching Postgres; anything that changes the order itself triggers a re-read.
 */
export class TrackingStream {
  private order!: OrderRow;
  private position: RiderPosition | null = null;
  private stops: Stop[] = [];
  private stopOrder?: () => void;
  private stopRider?: () => void;
  private watchedRider: string | null = null;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private syncing = false;
  private syncAgain: UpdateType | null = null;

  constructor(
    private readonly ctx: Context,
    private readonly orderId: string,
    private readonly send: (update: TrackingUpdate) => void,
    private readonly onEnd: () => void,
  ) {}

  async start() {
    // Subscribe before reading, so nothing can change unnoticed in between.
    const stop = await this.ctx.bus.onOrder(this.orderId, () => void this.sync('status'));
    if (this.closed) return stop();
    this.stopOrder = stop;
    this.timer = setInterval(() => void this.sync('refresh'), RESYNC_MS);
    await this.sync('snapshot');
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.stopOrder?.();
    this.stopRider?.();
  }

  /** Re-reads the order and reports it. Overlapping requests collapse into one more pass. */
  private async sync(type: UpdateType) {
    if (this.closed) return;
    if (this.syncing) {
      if (this.syncAgain !== 'status') this.syncAgain = type;
      return;
    }
    this.syncing = true;
    try {
      const before = this.order?.status;
      const riderBefore = this.order?.rider_id;
      this.order = await getOrder(this.ctx.db, this.orderId);
      await this.watchRider(isTerminal(this.order.status) ? null : this.order.rider_id);
      ({ position: this.position, stops: this.stops } = await riderContext(this.ctx, this.order));
      if (this.closed) return;
      const changed = before !== undefined && (before !== this.order.status || riderBefore !== this.order.rider_id);
      this.emit(type === 'refresh' && changed ? 'status' : type);
      if (isTerminal(this.order.status)) this.onEnd();
    } catch (err) {
      this.ctx.log.warn({ err, orderId: this.orderId }, 'tracking sync failed; will retry');
    } finally {
      this.syncing = false;
      const again = this.syncAgain;
      this.syncAgain = null;
      if (again) void this.sync(again);
    }
  }

  private async watchRider(riderId: string | null) {
    if (riderId === this.watchedRider) return;
    this.stopRider?.();
    this.stopRider = undefined;
    this.watchedRider = riderId;
    if (!riderId) return;
    const stop = await this.ctx.bus.onRider(riderId, (m) => this.onRiderMessage(m));
    if (this.closed || this.watchedRider !== riderId) stop();
    else this.stopRider = stop;
  }

  private onRiderMessage(m: RiderMessage) {
    if (this.closed) return;
    if (m.type === 'route') return void this.sync('refresh');
    if (m.type === 'offline') {
      if (this.position) this.position = { ...this.position, online: false };
    } else {
      this.position = { lat: m.lat, lng: m.lng, seenAt: m.at, online: true };
    }
    // Before the first read finishes there is nothing to report yet; it will include this.
    if (this.order?.rider_id) this.emit('location');
  }

  private emit(type: UpdateType) {
    const o = this.order;
    const now = Date.now();
    const seconds = orderEta(o, this.position, this.stops, now);
    const eta = o.status === 'DELIVERED' ? { ...etaFields(0), eta_at: o.delivered_at!.toISOString() } : etaFields(seconds, now);
    const arrival = eta.eta_at ? Date.parse(eta.eta_at) : null;
    this.send({
      type,
      order_id: o.id,
      status: o.status,
      payment_status: o.payment_status,
      rider: o.rider_id ? { id: o.rider_id, name: o.rider_name, online: this.position?.online ?? false } : null,
      location: this.position ? { ...point(this.position), seen_at: new Date(this.position.seenAt).toISOString() } : null,
      ...eta,
      promised_at: o.promised_at.toISOString(),
      is_late: arrival !== null && arrival > o.promised_at.getTime(),
      stops_before_yours: this.stopsBefore(),
      at: new Date(now).toISOString(),
    });
  }

  private stopsBefore(): number {
    if (!this.position || this.stops.length === 0) return 0;
    const route = planRoute(this.position, this.stops).stops;
    const mine = route.findIndex((s) => s.orderId === this.orderId && s.kind === 'drop');
    return route.slice(0, Math.max(0, mine)).filter((s) => s.orderId !== this.orderId).length;
  }
}

const point = ({ lat, lng }: Point) => ({ lat, lng });
