import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { City, type Actor, CENTER, east } from '../helpers/city.js';

let city: City;
let customer: Actor, other: Actor, restaurant: Actor, rider: Actor;

beforeAll(async () => {
  city = await City.start({}, { instances: 2 });
  const a = await city.actors({ customers: 2, restaurants: 1, riders: 1, rider_capacity: 10 });
  [customer, other, restaurant, rider] = [...a.customers, ...a.restaurants, ...a.riders] as Actor[] as [Actor, Actor, Actor, Actor];
});
afterAll(() => city.stop());

const count = async (key: string) => (await city.db.one('SELECT count(*) AS n FROM orders WHERE idempotency_key = $1', [key]))!.n;

describe('idempotent creation', () => {
  it('needs the header', async () => {
    const r = await city.call('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'x' }] });
    expect(r).toMatchObject({ status: 400, body: { error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } } });
  });

  it('creates one order from 25 simultaneous copies of a request, across two servers', async () => {
    const key = randomUUID();
    const replies = await Promise.all(Array.from({ length: 25 }, () => city.place(customer, restaurant, {}, key)));
    expect(replies.map((r) => r.status)).toEqual(Array(25).fill(201));
    expect(new Set(replies.map((r) => r.body.id)).size).toBe(1);
    expect(replies.filter((r) => !r.headers.get('idempotent-replayed'))).toHaveLength(1);
    expect(await count(key)).toBe(1);
  });

  it('refuses a key reused for a different order, and keeps keys separate per customer', async () => {
    const key = randomUUID();
    const first = await city.place(customer, restaurant, {}, key);
    expect(await city.place(customer, restaurant, { notes: 'extra spicy' }, key)).toMatchObject({
      status: 422, body: { error: { code: 'IDEMPOTENCY_KEY_REUSED' } },
    });
    const theirs = await city.place(other, restaurant, {}, key);
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(first.body.id);
  });

  it('replays the current state of the order, not a stale copy', async () => {
    const key = randomUUID();
    const { body } = await city.place(customer, restaurant, {}, key);
    await city.pay(body);
    expect((await city.place(customer, restaurant, {}, key)).body).toMatchObject({ id: body.id, status: 'ACCEPTED' });
  });
});

describe('lifecycle', () => {
  it('reports id, status and total', async () => {
    const { body } = await city.place(customer, restaurant);
    expect(body).toMatchObject({ id: expect.any(String), status: 'PLACED', total: 241, payment_status: 'PENDING' });
    expect((await city.call('GET', `/api/orders/${body.id}`, customer.token)).body).toMatchObject({ id: body.id, status: 'PLACED', total: 241 });
  });

  it('uses the saved address when no dropoff is sent', async () => {
    expect((await city.place(customer, restaurant, { dropoff: undefined })).body.dropoff.lat).toBeCloseTo(CENTER.lat, 1);
  });

  it('goes from placed to delivered and refuses every shortcut on the way', async () => {
    await city.ping(rider, east(200));
    const { body: order } = await city.place(customer, restaurant);
    const admin = { id: '', token: await city.adminToken() };
    const refuse = async (...targets: string[]) => {
      for (const to of targets) {
        const r = await city.setStatus(admin, order.id, to);
        expect(r, to).toMatchObject({ status: 409, body: { error: { code: expect.stringMatching(/ILLEGAL_TRANSITION|PAYMENT_REQUIRED/) } } });
      }
    };
    await refuse('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED');
    await city.pay(order);
    await refuse('PLACED', 'PICKED_UP', 'DELIVERED');
    expect((await city.setStatus(restaurant, order.id, 'READY')).body.status).toBe('READY');
    await refuse('PLACED', 'ACCEPTED', 'READY', 'DELIVERED');
    // Even an admin cannot send food out without a rider.
    expect((await city.setStatus(admin, order.id, 'PICKED_UP')).body.error.code).toBe('NO_RIDER_ASSIGNED');

    const offer = await city.waitForOffer(rider, order.id);
    expect((await city.setStatus(rider, order.id, 'PICKED_UP')).status).toBe(403); // offered, not accepted
    expect((await city.accept(rider, offer.offer_id)).body).toMatchObject({ order_id: order.id, rider_id: rider.id, order: { status: 'READY' } });
    expect((await city.setStatus(rider, order.id, 'PICKED_UP')).body.status).toBe('PICKED_UP');
    await refuse('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'CANCELLED');
    expect((await city.setStatus(rider, order.id, 'DELIVERED')).body).toMatchObject({ status: 'DELIVERED', rider_id: rider.id, eta_seconds: 0 });
    await refuse('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
    expect(await city.violations()).toEqual([]);
  });

  it('lets the restaurant confirm an auto-accepted order exactly once', async () => {
    const { body } = await city.place(customer, restaurant);
    expect((await city.setStatus(restaurant, body.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await city.pay(body)).body.order_status).toBe('ACCEPTED');
    expect((await city.setStatus(restaurant, body.id, 'ACCEPTED'))).toMatchObject({ status: 200, body: { status: 'ACCEPTED' } });
    expect((await city.setStatus(restaurant, body.id, 'ACCEPTED')).status).toBe(409);
  });

  it('waits for the restaurant when auto-accept is off', async () => {
    const reg = await city.call('POST', '/api/auth/register', null, {
      role: 'restaurant', name: 'Careful', email: 'careful@example.com', password: 'long-enough', location: CENTER, auto_accept: false,
    });
    const shop = { id: reg.body.user.id, token: reg.body.token };
    await city.call('PUT', `/api/restaurants/${shop.id}/menu`, shop.token, { items: [{ name: 'Dosa', price: 50 }] });
    const { body } = await city.place(customer, shop);
    expect((await city.pay(body)).body.order_status).toBe('PLACED');
    expect((await city.setStatus(shop, body.id, 'READY')).status).toBe(409);
    expect((await city.setStatus(shop, body.id, 'ACCEPTED')).body.status).toBe('ACCEPTED');
  });

  it('applies a transition once when it is sent many times at once', async () => {
    const { body } = await city.place(customer, restaurant);
    await city.pay(body);
    const replies = await Promise.all(Array.from({ length: 10 }, () => city.setStatus(restaurant, body.id, 'READY')));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 409)).toHaveLength(9);
  });
});

describe('cancellation', () => {
  it('is open to the customer until the food is ready, then only to the restaurant', async () => {
    const { body: early } = await city.place(customer, restaurant);
    expect((await city.setStatus(customer, early.id, 'CANCELLED', 'changed my mind')).body).toMatchObject({
      status: 'CANCELLED', cancelled_by: 'customer', cancel_reason: 'changed my mind', payment_status: 'PENDING',
    });
    expect((await city.setStatus(restaurant, early.id, 'ACCEPTED')).status).toBe(409);

    const cooked = await city.readyOrder(customer, restaurant);
    expect((await city.setStatus(customer, cooked.id, 'CANCELLED')).body.error.code).toBe('CANCELLATION_TOO_LATE');
    expect((await city.setStatus(restaurant, cooked.id, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });
});
