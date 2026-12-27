import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { City, type Actor, CENTER, east, until, west } from '../helpers/city.js';

let city: City;
let customer: Actor, restaurant: Actor;

async function setUp(overrides: Record<string, string> = {}) {
  city = await City.start({ OFFER_TTL_SECONDS: '1', ...overrides });
  const a = await city.actors({ customers: 1, restaurants: 1 });
  customer = a.customers[0]!;
  restaurant = a.restaurants[0]!;
}
/** Riders standing at the given distances (metres) east of the restaurant. */
async function ridersAt(metres: number[], rider_capacity = 2) {
  const { riders } = await city.actors({ riders: metres.length, rider_capacity });
  await Promise.all(riders.map((r, i) => city.ping(r, east(metres[i]!))));
  return riders;
}
afterEach(async () => {
  const problems = await city.violations();
  await city.stop();
  expect(problems).toEqual([]);
});

describe('dispatch', () => {
  beforeEach(() => setUp());

  it('offers to the nearest rider, quickly, and to nobody else', async () => {
    const [far, near, mid] = await ridersAt([2_000, 150, 900]);
    const order = await city.readyOrder(customer, restaurant);
    const ready = Date.now();
    await city.waitForOffer(near!, order.id);
    expect(Date.now() - ready).toBeLessThan(1_000);
    expect(await city.offers(far!)).toEqual([]);
    expect(await city.offers(mid!)).toEqual([]);
  });

  it('passes over a nearer rider whose phone has gone quiet, but still uses them if nobody else is there', async () => {
    const [quiet, live] = await ridersAt([100, 900], 1);
    await city.ctx.redis.zadd(`${city.config.REDIS_PREFIX}riders:seen`, Date.now() - 20_000, quiet!.id);
    const first = await city.readyOrder(customer, restaurant);
    await city.accept(live!, (await city.waitForOffer(live!, first.id)).offer_id);
    const second = await city.readyOrder(customer, restaurant);
    await city.waitForOffer(quiet!, second.id);
  });

  it('moves to the next rider when the offer times out, and refuses a late accept', async () => {
    const [first, second] = await ridersAt([100, 600]);
    const order = await city.readyOrder(customer, restaurant);
    const offer = await city.waitForOffer(first!, order.id);
    const next = await city.waitForOffer(second!, order.id);
    expect(await city.offers(first!)).toEqual([]);
    expect(await city.accept(first!, offer.offer_id)).toMatchObject({ status: 409, body: { error: { code: 'OFFER_EXPIRED' } } });
    expect((await city.accept(second!, next.offer_id)).status).toBe(200);
  });

  it('moves on at once when a rider declines, and comes back round when everyone has', async () => {
    const [first, second] = await ridersAt([100, 600]);
    const order = await city.readyOrder(customer, restaurant);
    const decline = async (r: Actor) => {
      const { offer_id } = await city.waitForOffer(r, order.id, 9_000);
      expect((await city.call('POST', `/api/riders/${r.id}/offers/${offer_id}/decline`, r.token)).status).toBe(200);
    };
    await decline(first!);
    await decline(second!);
    const again = await city.waitForOffer(first!, order.id, 9_000);
    expect((await city.accept(first!, again.offer_id)).status).toBe(200);
  });

  it('never offers beyond capacity, and serves the longest-waiting order when a slot frees up', async () => {
    const [rider] = await ridersAt([100], 2);
    const orders = [];
    for (let i = 0; i < 4; i++) orders.push(await city.readyOrder(customer, restaurant));
    const taken = new Set<string>();
    await until(async () => {
      for (const o of await city.offers(rider!)) if ((await city.accept(rider!, o.offer_id)).status === 200) taken.add(o.order_id);
      return taken.size === 2;
    });
    await sleep(1_200);
    expect(await city.offers(rider!)).toEqual([]);
    const waiting = orders.filter((o) => !taken.has(o.id));
    const [done] = taken;
    await city.setStatus(rider!, done!, 'PICKED_UP');
    await city.setStatus(rider!, done!, 'DELIVERED');
    expect((await city.waitForOffer(rider!, undefined, 1_000)).order_id).toBe(waiting[0]!.id);
  });

  it('withdraws the offer and frees the rider when the order is cancelled', async () => {
    const [rider] = await ridersAt([100], 1);
    const a = await city.readyOrder(customer, restaurant);
    const offer = await city.waitForOffer(rider!, a.id);
    await city.setStatus(restaurant, a.id, 'CANCELLED');
    expect(await city.accept(rider!, offer.offer_id)).toMatchObject({ status: 409, body: { error: { code: 'OFFER_CLOSED' } } });
    const b = await city.readyOrder(customer, restaurant);
    await city.accept(rider!, (await city.waitForOffer(rider!, b.id)).offer_id);
    await city.setStatus(restaurant, b.id, 'CANCELLED');
    const c = await city.readyOrder(customer, restaurant);
    await city.waitForOffer(rider!, c.id);
  });

  it('treats a repeated accept as the same accept', async () => {
    const [rider, stranger] = await ridersAt([100, 5_000]);
    const order = await city.readyOrder(customer, restaurant);
    const { offer_id } = await city.waitForOffer(rider!, order.id);
    expect((await city.accept(stranger!, offer_id)).status).toBe(404);
    expect((await city.call('POST', `/api/riders/${rider!.id}/offers/${offer_id}/accept`, stranger!.token)).status).toBe(403);
    const first = await city.accept(rider!, offer_id);
    const second = await city.accept(rider!, offer_id);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect([first, second].map((r) => r.headers.get('idempotent-replayed'))).toEqual([null, 'true']);
    expect((await city.db.one('SELECT load FROM riders WHERE id = $1', [rider!.id]))!.load).toBe(1);
  });

  it('lets ops take an order off a rider and finds someone else', async () => {
    const [first, second] = await ridersAt([100, 600]);
    const order = await city.readyOrder(customer, restaurant);
    await city.accept(first!, (await city.waitForOffer(first!, order.id)).offer_id);
    const r = await city.call('POST', `/api/ops/orders/${order.id}/unassign`, await city.adminToken());
    expect(r).toMatchObject({ status: 200, body: { rider_id: null, status: 'READY' } });
    await city.waitForOffer(second!, order.id);
  });

  it('survives a worker that dies in the middle of a job', async () => {
    const [rider] = await ridersAt([100]);
    const { body: order } = await city.place(customer, restaurant);
    await city.pay(order);
    await city.nodes[0]!.worker!.stop();
    await city.setStatus(restaurant, order.id, 'READY');
    // A worker claimed the job and vanished; its lease has just run out.
    await city.db.query(`UPDATE jobs SET locked_until = now() + interval '500 ms', attempts = 1 WHERE key = $1`, [order.id]);
    const { startWorker } = await import('../../src/modules/dispatch/runtime.js');
    city.nodes[0]!.worker = startWorker(city.ctx);
    await city.waitForOffer(rider!, order.id, 3_000);
  });
});

describe('batching', () => {
  beforeEach(() => setUp({ OFFER_TTL_SECONDS: '30' }));

  it('gives a second order on the same route to the same rider, and both on one trip', async () => {
    const [busy, idle] = await ridersAt([400, 150]);
    // Make the farther rider the busy one: the near rider only appears afterwards.
    await city.ping(idle!, east(4_000));
    const first = await city.readyOrder(customer, restaurant, { dropoff: east(2_500) });
    await city.accept(busy!, (await city.waitForOffer(busy!, first.id)).offer_id);
    await city.ping(idle!, east(150));

    const second = await city.readyOrder(customer, restaurant, { dropoff: east(2_800) });
    const offer = await city.waitForOffer(busy!, second.id);
    expect(offer.batched).toBe(true);
    await city.accept(busy!, offer.offer_id);
    const { body } = await city.call('GET', `/api/riders/${busy!.id}`, busy!.token);
    expect(body.route.map((s: any) => s.kind)).toEqual(['pickup', 'pickup', 'drop', 'drop']);
    expect(body.route.slice(2).map((s: any) => s.order_id)).toEqual([first.id, second.id]);

    // An order going the other way is not a batch; the idle rider takes it.
    const { body: rider3 } = await city.call('GET', `/api/riders/${idle!.id}`, idle!.token);
    expect(rider3.load).toBe(0);
    const third = await city.readyOrder(customer, restaurant, { dropoff: west(3_000) });
    expect((await city.waitForOffer(idle!, third.id)).batched).toBe(false);
  });
});

describe('surge', () => {
  it('rises when orders outnumber riders, and reaches riders beyond the normal radius', async () => {
    await setUp({ OFFER_TTL_SECONDS: '30' });
    const [near, outside, beyond] = await ridersAt([500, 7_000, 12_000], 1);
    const admin = await city.adminToken();
    const surge = async () => (await city.call('GET', `/api/ops/surge?lat=${CENTER.lat}&lng=${CENTER.lng}`, admin)).body;
    expect(await surge()).toMatchObject({ level: 1, radius_m: 5_000, online_riders: 1, free_slots: 1 });

    const first = await city.readyOrder(customer, restaurant);
    await city.accept(near!, (await city.waitForOffer(near!, first.id)).offer_id);
    const second = await city.readyOrder(customer, restaurant);
    expect((await city.waitForOffer(outside!, second.id)).surge).toBe(2);
    const third = await city.readyOrder(customer, restaurant);
    await sleep(1_500);
    expect(await surge()).toMatchObject({ level: 2, radius_m: 8_000, waiting_orders: 1, free_slots: 0 });
    // Wider, not unlimited.
    expect(await city.offers(beyond!)).toEqual([]);
    expect((await city.call('GET', `/api/orders/${third.id}`, customer.token)).body.rider_id).toBeNull();
  });
});

describe('giving up', () => {
  it('cancels and flags a refund when no rider turns up in time', async () => {
    await setUp({ DISPATCH_GIVE_UP_MINUTES: '0.02' });
    const order = await city.readyOrder(customer, restaurant);
    const body = await until(async () => {
      const r = (await city.call('GET', `/api/orders/${order.id}`, customer.token)).body;
      return r.status === 'CANCELLED' && r;
    }, 8_000);
    expect(body).toMatchObject({ cancelled_by: 'system', cancel_reason: 'No rider was available', payment_status: 'REFUND_DUE' });
  });
});
