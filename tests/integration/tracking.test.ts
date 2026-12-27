import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TrackingUpdate } from '../../src/modules/tracking/stream.js';
import { City, type Actor, east, until, west } from '../helpers/city.js';

let city: City;
let customer: Actor, restaurant: Actor;

beforeAll(async () => {
  // Two servers: the ping and the stream usually land on different ones.
  city = await City.start({ OFFER_TTL_SECONDS: '30' }, { instances: 2 });
  const a = await city.actors({ customers: 1, restaurants: 1 });
  customer = a.customers[0]!;
  restaurant = a.restaurants[0]!;
});
afterAll(() => city.stop());

/** A minimal SSE client. */
async function follow(orderId: string, query = '', headers: Record<string, string> = { authorization: `Bearer ${customer.token}` }) {
  const abort = new AbortController();
  const node = city.nodes[Math.floor(Math.random() * city.nodes.length)]!;
  const res = await fetch(`${node.url}/api/orders/${orderId}/track${query}`, { headers, signal: abort.signal });
  const events: TrackingUpdate[] = [];
  const state = { res, events, ended: false, close: () => abort.abort(), last: () => events.at(-1)! };
  void (async () => {
    let buffer = '';
    try {
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop()!;
        for (const part of parts) {
          const data = /^data: (.*)$/m.exec(part)?.[1];
          if (data) events.push(JSON.parse(data));
        }
      }
      state.ended = true;
    } catch { /* aborted */ }
  })();
  await until(async () => events.length > 0 || state.ended);
  return state;
}

describe('live tracking', () => {
  it('follows an order from payment to the door, with the rider moving and the ETA falling', async () => {
    const { riders: [rider] } = await city.actors({ riders: 1 });
    await city.ping(rider!, west(1_500));
    const { body: order } = await city.place(customer, restaurant, { dropoff: east(3_000) });
    const s = await follow(order.id);
    expect(s.res.headers.get('content-type')).toMatch('text/event-stream');
    expect(s.events[0]).toMatchObject({ type: 'snapshot', order_id: order.id, status: 'PLACED', rider: null, location: null });
    expect(s.events[0]!.eta_seconds).toBeGreaterThan(15 * 60);

    const reaches = (status: string) => until(async () => s.last().status === status, 2_000);
    await city.pay(order);
    await reaches('ACCEPTED');
    await city.setStatus(restaurant, order.id, 'READY');
    await reaches('READY');
    await city.accept(rider!, (await city.waitForOffer(rider!, order.id)).offer_id);
    await until(async () => s.last().rider?.id === rider!.id);
    expect(s.last().location).toMatchObject({ lat: expect.closeTo(west(1_500).lat, 4), lng: expect.closeTo(west(1_500).lng, 4) });

    const drive = async (points: { lat: number; lng: number }[]) => {
      const etas: number[] = [];
      for (const p of points) {
        const seen = s.events.length;
        await city.ping(rider!, p);
        const update = await until(async () => s.events.slice(seen).find((e) => e.type === 'location'), 1_000);
        expect(update.location).toMatchObject({ lat: expect.closeTo(p.lat, 6), lng: expect.closeTo(p.lng, 6) });
        etas.push(update.eta_seconds!);
      }
      return etas;
    };
    const toRestaurant = await drive([west(1_000), west(500), east(0)]);
    await city.setStatus(rider!, order.id, 'PICKED_UP');
    await reaches('PICKED_UP');
    const toCustomer = await drive([east(1_000), east(2_000), east(2_950)]);
    const etas = [...toRestaurant, ...toCustomer];
    expect(etas).toEqual([...etas].sort((a, b) => b - a));
    expect(etas[0]).toBeGreaterThan(10 * 60);
    expect(etas.at(-1)).toBeLessThan(60);

    await city.setStatus(rider!, order.id, 'DELIVERED');
    await until(async () => s.ended);
    expect(s.last()).toMatchObject({ type: 'status', status: 'DELIVERED', eta_seconds: 0 });
    // Nothing about the rider is shared once the food has arrived.
    const count = s.events.length;
    await city.ping(rider!, west(4_000));
    expect(s.events).toHaveLength(count);
    expect(s.last().location).toBeNull();
  });

  it('accepts the token in the query string, for browsers', async () => {
    const { body: order } = await city.place(customer, restaurant);
    const s = await follow(order.id, `?access_token=${customer.token}`, {});
    expect(s.events[0]!.status).toBe('PLACED');
    s.close();
    expect((await fetch(`${city.url}/api/orders/${order.id}/track`)).status).toBe(401);
    // Only here: everywhere else a token in the URL is not a login.
    expect((await fetch(`${city.url}/api/orders/${order.id}?access_token=${customer.token}`)).status).toBe(401);
  });

  it('sends one last snapshot for a finished order and tells a reconnecting browser to stop', async () => {
    const { body: order } = await city.place(customer, restaurant);
    await city.setStatus(customer, order.id, 'CANCELLED');
    const s = await follow(order.id);
    await until(async () => s.ended);
    expect(s.events).toEqual([expect.objectContaining({ type: 'snapshot', status: 'CANCELLED', eta_seconds: null })]);
    const again = await fetch(`${city.url}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${customer.token}`, 'last-event-id': '1' },
    });
    expect(again.status).toBe(204);
  });

  it('keeps many viewers in step and forgets them when they leave', async () => {
    const { riders: [rider] } = await city.actors({ riders: 1 });
    await city.ping(rider!, west(100));
    const order = await city.readyOrder(customer, restaurant);
    await city.accept(rider!, (await city.waitForOffer(rider!, order.id)).offer_id);
    const viewers = await Promise.all(Array.from({ length: 20 }, () => follow(order.id)));
    await city.ping(rider!, west(50));
    await until(async () => viewers.every((v) => v.events.some((e) => e.type === 'location')));
    const channel = `${city.config.REDIS_PREFIX}events:rider:${rider!.id}`;
    const listeners = async () => Number(((await city.ctx.redis.pubsub('NUMSUB', channel)) as unknown[])[1]);
    expect(await listeners()).toBeLessThanOrEqual(2); // one per server, not one per viewer
    viewers.forEach((v) => v.close());
    await until(async () => (await listeners()) === 0);
  });
});
