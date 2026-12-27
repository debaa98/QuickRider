import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { City, type Actor, until } from '../helpers/city.js';

let city: City;
let customer: Actor, restaurant: Actor;

beforeAll(async () => {
  city = await City.start({}, { instances: 2, worker: false });
  const a = await city.actors({ customers: 1, restaurants: 1 });
  customer = a.customers[0]!;
  restaurant = a.restaurants[0]!;
});
afterAll(() => city.stop());

const place = async () => (await city.place(customer, restaurant)).body as { id: string; total: number };
const event = (order: { id: string; total: number }, id = `evt_${randomUUID()}`) => ({
  id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total },
});
const statusOf = async (id: string) => (await city.call('GET', `/api/orders/${id}`, customer.token)).body.status;
const seconds = () => Math.floor(Date.now() / 1000);

describe('payment webhook', () => {
  it('marks the order paid and accepts it', async () => {
    const order = await place();
    expect(await city.webhook(event(order))).toMatchObject({
      status: 200, body: { received: true, duplicate: false, outcome: 'APPLIED', order_id: order.id, order_status: 'ACCEPTED' },
    });
    expect(await statusOf(order.id)).toBe('ACCEPTED');
  });

  it('rejects forged, tampered, unsigned and stale requests without touching the order', async () => {
    const order = await place();
    const cheap = JSON.stringify({ ...event(order), data: { order_id: order.id, amount: 1 } });
    const { signatureHeader } = await import('../../src/modules/payments/signature.js');
    const attempts = await Promise.all([
      city.webhook(event(order), { secret: 'whsec_wrong' }),
      city.webhook(event(order), { header: `t=${seconds()},v1=${'a'.repeat(64)}` }),
      city.webhook(event(order), { header: 'garbage' }),
      city.webhook(event(order), { header: signatureHeader('whsec_aiopen_r2_test', cheap) }),
      city.webhook(event(order), { at: seconds() - 3_600 }),
      city.webhook(event(order), { at: seconds() + 3_600 }),
      city.call('POST', '/api/payments/webhook', null, event(order)),
    ]);
    expect(attempts.map((r) => r.status)).toEqual(Array(7).fill(401));
    expect(await statusOf(order.id)).toBe('PLACED');
    expect((await city.db.one('SELECT count(*) AS n FROM payment_events WHERE order_id = $1', [order.id]))!.n).toBe(0);
  });

  it('applies an event once when 20 copies arrive together', async () => {
    const order = await place();
    const e = event(order);
    const replies = await Promise.all(Array.from({ length: 20 }, () => city.webhook(e)));
    expect(replies.every((r) => r.status === 200)).toBe(true);
    expect(replies.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    const { rows } = await city.db.query(`SELECT type FROM order_events WHERE order_id = $1 AND type = 'PAID'`, [order.id]);
    expect(rows).toHaveLength(1);
  });

  it('does not rewind an order when an old event is replayed later', async () => {
    const order = await place();
    const e = event(order);
    await city.webhook(e);
    await city.setStatus(restaurant, order.id, 'READY');
    expect((await city.webhook(e)).body).toMatchObject({ duplicate: true, order_status: 'READY' });
    expect(await statusOf(order.id)).toBe('READY');
  });

  it('refuses a used event id carrying different content', async () => {
    const [a, b] = [await place(), await place()];
    const e = event(a);
    await city.webhook(e);
    expect(await city.webhook(event(b, e.id))).toMatchObject({ status: 409, body: { error: { code: 'EVENT_ID_REUSED' } } });
    expect(await statusOf(b.id)).toBe('PLACED');
  });

  it('refuses a wrong amount, then still takes the right one under the same id', async () => {
    const order = await place();
    const e = event(order);
    expect(await city.webhook({ ...e, data: { ...e.data, amount: 1 } })).toMatchObject({ status: 422, body: { error: { code: 'AMOUNT_MISMATCH' } } });
    expect(await statusOf(order.id)).toBe('PLACED');
    expect((await city.webhook(e)).body.outcome).toBe('APPLIED');
  });

  it('flags money that arrives for a cancelled order, and a second payment', async () => {
    const cancelled = await place();
    await city.setStatus(customer, cancelled.id, 'CANCELLED');
    expect((await city.webhook(event(cancelled))).body).toMatchObject({ outcome: 'REFUND_DUE', order_status: 'CANCELLED' });
    const paid = await place();
    await city.webhook(event(paid));
    expect((await city.webhook(event(paid))).body.outcome).toBe('ALREADY_PAID');
  });

  it('handles signed nonsense', async () => {
    expect((await city.webhook('{not json')).status).toBe(400);
    expect((await city.webhook({ id: 'x', type: 'payment.succeeded', data: {} })).status).toBe(400);
    expect((await city.webhook({ id: 'x', type: 'payment.succeeded', data: { order_id: randomUUID(), amount: 1 } })).status).toBe(404);
    expect((await city.webhook({ id: 'x', type: 'refund.created', data: {} })).body.outcome).toBe('IGNORED');
  });

  it('is called by the mock provider when a customer pays', async () => {
    const order = await place();
    expect(await city.call('POST', '/api/payments/mock/pay', customer.token, { order_id: order.id })).toMatchObject({ status: 202, body: { amount: order.total } });
    await until(async () => (await statusOf(order.id)) === 'ACCEPTED');
  });
});
