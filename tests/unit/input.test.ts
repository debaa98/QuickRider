import { describe, expect, it } from 'vitest';
import { trustProxy } from '../../src/lib/proxy.js';
import { CreateOrderBody, normalizeOrderBody } from '../../src/modules/orders/input.js';

const parse = (body: unknown) => CreateOrderBody.safeParse(normalizeOrderBody(body));

describe('order body', () => {
  it('accepts the documented shape and common spellings of it', () => {
    const want = { restaurant_id: 'r', items: [{ name: 'Dosa', quantity: 2, price: 10 }], dropoff: { lat: 1, lng: 2 } };
    for (const body of [
      want,
      { restaurantId: 'r', items: [{ name: 'Dosa', qty: 2, price: 10 }], drop: { lat: 1, lng: 2 } },
      { restaurant_id: 'r', items: [{ title: 'Dosa', count: 2, unit_price: 10 }], delivery_location: { latitude: 1, longitude: 2 } },
      { restaurant_id: 'r', items: [{ name: 'Dosa', quantity: 2, price: 10 }], delivery: { location: { lat: 1, lng: 2 } } },
    ]) {
      expect(parse(body)).toMatchObject({ success: true, data: want });
    }
    expect(parse({ restaurant_id: 'r', items: ['Dosa'] })).toMatchObject({ success: true, data: { items: [{ name: 'Dosa', quantity: 1 }] } });
  });

  it.each([
    ['nothing', undefined], ['an empty object', {}], ['an array', []],
    ['no items', { restaurant_id: 'r' }], ['empty items', { restaurant_id: 'r', items: [] }],
    ['an item without a name', { restaurant_id: 'r', items: [{ quantity: 1 }] }],
    ['zero quantity', { restaurant_id: 'r', items: [{ name: 'x', quantity: 0 }] }],
    ['a fractional quantity', { restaurant_id: 'r', items: [{ name: 'x', quantity: 1.5 }] }],
    ['a negative price', { restaurant_id: 'r', items: [{ name: 'x', price: -1 }] }],
    ['an impossible location', { restaurant_id: 'r', items: [{ name: 'x' }], dropoff: { lat: 91, lng: 0 } }],
    ['half a location', { restaurant_id: 'r', items: [{ name: 'x' }], dropoff: { lat: 1 } }],
  ])('refuses %s', (_name, body) => {
    expect(parse(body).success).toBe(false);
  });
});

describe('proxy trust', () => {
  it('believes a proxy on a private network and nobody else', () => {
    const trust = trustProxy(1) as (address: string, hop: number) => boolean;
    for (const ip of ['127.0.0.1', '::ffff:10.1.2.3', '172.16.0.9', '::1', 'fdaa::3']) expect(trust(ip, 0)).toBe(true);
    for (const ip of ['8.8.8.8', '::ffff:8.8.8.8', '2001:4860::1']) expect(trust(ip, 0)).toBe(false);
    expect(trust('10.0.0.1', 1)).toBe(false);
    expect(trustProxy(0)).toBe(false);
  });
});
