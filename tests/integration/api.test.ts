import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { City, type Actor, CENTER } from '../helpers/city.js';

let city: City;
let customer: Actor, other: Actor, restaurant: Actor, rider: Actor, rider2: Actor;

beforeAll(async () => {
  city = await City.start();
  const a = await city.actors({ customers: 2, restaurants: 1, riders: 2, rider_capacity: 3 });
  [customer, other, restaurant, rider, rider2] = [...a.customers, ...a.restaurants, ...a.riders] as Actor[] as [Actor, Actor, Actor, Actor, Actor];
  expect(a.riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 3 });
  expect(Object.keys(a.customers[0]!).sort()).toEqual(['id', 'token']);
});
afterAll(() => city.stop());

const errorShape = (code: string) => ({ error: expect.objectContaining({ code, message: expect.any(String), request_id: expect.any(String) }) });

describe('accounts', () => {
  const account = { role: 'customer', name: 'Asha', email: 'Asha@Example.com', password: 'long-enough' };

  it('registers, logs in, and refuses duplicates and wrong passwords alike', async () => {
    const made = await city.call('POST', '/api/auth/register', null, account);
    expect(made).toMatchObject({ status: 201, body: { user: { role: 'customer', email: 'asha@example.com' } } });
    expect((await city.call('POST', '/api/auth/register', null, account)).body).toEqual(errorShape('EMAIL_TAKEN'));
    const login = (password: string, email = 'asha@example.com') => city.call('POST', '/api/auth/login', null, { email, password });
    const { body } = await login('long-enough');
    expect((await city.call('GET', '/api/orders', body.token)).status).toBe(200);
    expect(await login('wrong')).toMatchObject({ status: 401, body: errorShape('BAD_CREDENTIALS') });
    expect(await login('wrong', 'nobody@example.com')).toMatchObject({ status: 401, body: errorShape('BAD_CREDENTIALS') });
  });

  it('does not let anyone sign up as admin', async () => {
    const r = await city.call('POST', '/api/auth/register', null, { ...account, email: 'x@example.com', role: 'admin' });
    expect(r).toMatchObject({ status: 400, body: errorShape('VALIDATION_ERROR') });
  });

  it('prices from the menu for a real restaurant, whatever the client claims', async () => {
    const reg = await city.call('POST', '/api/auth/register', null, {
      role: 'restaurant', name: 'Dosa Corner', email: 'dosa@example.com', password: 'long-enough', location: CENTER,
    });
    const shop = { id: reg.body.user.id, token: reg.body.token };
    const menu = await city.call('PUT', `/api/restaurants/${shop.id}/menu`, shop.token, {
      items: [{ name: 'Masala Dosa', price: 90.5 }, { name: 'Vada', price: 30, available: false }],
    });
    expect(menu.body.menu).toHaveLength(2);
    const order = (name: string) => city.place(customer, shop, { items: [{ name, quantity: 2, price: 0.01 }] });
    expect(await order('masala dosa')).toMatchObject({ status: 201, body: { total: 181 } });
    expect((await order('Vada')).body).toEqual(errorShape('ITEM_UNAVAILABLE'));
    expect((await order('Pizza')).body).toEqual(errorShape('ITEM_NOT_ON_MENU'));
    expect((await city.call('PUT', `/api/restaurants/${shop.id}/menu`, restaurant.token, { items: [] })).status).toBe(403);
  });
});

describe('roles', () => {
  it('needs a valid token', async () => {
    for (const token of [null, 'garbage', `${customer.token.slice(0, -3)}abc`]) {
      expect(await city.call('GET', '/api/orders', token)).toMatchObject({ status: 401, body: errorShape('UNAUTHORIZED') });
    }
    // An unsigned token with a plausible payload.
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(`{"sub":"${customer.id}","role":"admin","iss":"tomato-live"}`).toString('base64url')}.`;
    expect((await city.call('GET', '/api/ops/overview', none)).status).toBe(401);
  });

  it('keeps each role to its own work', async () => {
    expect((await city.place(restaurant, restaurant)).status).toBe(403);
    expect((await city.call('POST', `/api/riders/${rider.id}/location`, customer.token, CENTER)).status).toBe(403);
    expect((await city.call('POST', `/api/riders/${rider.id}/location`, rider2.token, CENTER)).status).toBe(403);
    expect((await city.call('GET', `/api/riders/${rider.id}/offers`, rider2.token)).status).toBe(403);
    expect((await city.call('GET', '/api/ops/overview', rider.token)).status).toBe(403);
    expect((await city.call('GET', '/api/ops/overview', await city.adminToken())).status).toBe(200);
  });

  it("does not show one customer's order to another, or to an unrelated rider", async () => {
    const { body: order } = await city.place(customer, restaurant);
    for (const stranger of [other, rider]) {
      expect((await city.call('GET', `/api/orders/${order.id}`, stranger.token)).status).toBe(403);
      expect((await city.call('GET', `/api/orders/${order.id}/track`, stranger.token)).status).toBe(403);
    }
    expect((await city.setStatus(other, order.id, 'CANCELLED')).status).toBe(403);
    expect((await city.call('GET', '/api/orders', other.token)).body.orders).toEqual([]);
    for (const party of [customer, restaurant]) {
      expect((await city.call('GET', `/api/orders/${order.id}`, party.token)).body.id).toBe(order.id);
    }
  });
});

describe('errors', () => {
  it('uses one format for every kind of failure', async () => {
    const cases: [Promise<{ status: number; body: any }>, number, string][] = [
      [city.call('GET', '/api/nope'), 404, 'NOT_FOUND'],
      [city.call('GET', '/api/orders/not-an-id', customer.token), 404, 'NOT_FOUND'],
      [city.call('GET', '/api/orders/00000000-0000-7000-8000-000000000000', customer.token), 404, 'NOT_FOUND'],
      [city.call('POST', '/api/orders', customer.token, '{broken', { 'idempotency-key': 'k' }), 400, 'BAD_REQUEST'],
      [city.call('POST', '/api/orders', customer.token, {}, { 'idempotency-key': 'k' }), 400, 'VALIDATION_ERROR'],
      [city.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: 'x', lng: 500 }), 400, 'VALIDATION_ERROR'],
      [city.place(customer, { id: '00000000-0000-7000-8000-000000000000', token: '' }), 404, 'NOT_FOUND'],
    ];
    for (const [reply, status, code] of cases) expect(await reply).toMatchObject({ status, body: errorShape(code) });
    const { body } = await city.call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: 'x', lng: 500 });
    expect(body.error.details.map((d: any) => d.field).sort()).toEqual(['lat', 'lng']);
  });
});

describe('docs and health', () => {
  it('documents every contract endpoint', async () => {
    const { body } = await city.call('GET', '/openapi.json');
    for (const path of [
      '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
      '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors',
    ]) expect(body.paths).toHaveProperty([path]);
    expect((await fetch(`${city.url}/docs/`)).status).toBe(200);
    expect((await city.call('GET', '/readyz')).body).toEqual({ ok: true, postgres: true, redis: true });
  });
});

describe('rate limiting', () => {
  it('stops a flood with 429 and says when to come back', async () => {
    const tries = await Promise.all(
      Array.from({ length: 40 }, () => city.call('POST', '/api/auth/login', null, { email: 'flood@example.com', password: 'x' })),
    );
    const limited = tries.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(10);
    expect(limited[0]!.body).toEqual(errorShape('RATE_LIMITED'));
    expect(Number(limited[0]!.headers.get('retry-after'))).toBeGreaterThan(0);
    // Someone else's bucket is untouched.
    expect((await city.call('GET', '/api/orders', customer.token)).status).toBe(200);
  });
});

describe('eval hook', () => {
  it('does not exist unless it is switched on', async () => {
    const closed = await City.start({ EVAL_HOOKS: 'false' }, { worker: false });
    try {
      expect((await closed.call('POST', '/api/eval/actors', null, { riders: 1 })).status).toBe(404);
    } finally {
      await closed.stop();
    }
  });
});
