import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dispatchOrder } from '../../src/modules/dispatch/dispatcher.js';
import { City, type Actor, CENTER, east, until } from '../helpers/city.js';
import { offset } from '../../src/lib/geo.js';

/** Three API servers and three workers on one database: every race here is a real one. */
let city: City;
beforeAll(async () => {
  city = await City.start({ OFFER_TTL_SECONDS: '2' }, { instances: 3 });
});
afterAll(() => city.stop());
afterEach(async () => expect(await city.violations()).toEqual([]));

const offersMade = async (orderId: string) =>
  (await city.db.query('SELECT rider_id, status FROM offers WHERE order_id = $1', [orderId])).rows;
const goOffline = (riders: Actor[]) =>
  city.ctx.redis.zrem(`${city.config.REDIS_PREFIX}riders:geo`, ...riders.map((r) => r.id));

describe('races', () => {
  it('makes one offer when 30 dispatches of the same order run at once', async () => {
    const { riders, customers, restaurants } = await city.actors({ riders: 10, customers: 1, restaurants: 1 });
    await Promise.all(riders.map((r, i) => city.ping(r, east(100 + i * 50))));
    const order = await city.readyOrder(customers[0]!, restaurants[0]!);
    await Promise.all(Array.from({ length: 30 }, (_, i) => dispatchOrder(city.nodes[i % 3]!.ctx, order.id)));
    expect(await offersMade(order.id)).toHaveLength(1);
    await city.setStatus(restaurants[0]!, order.id, 'CANCELLED');
    await goOffline(riders);
  });

  it('fills a rider exactly to capacity when 20 orders become ready at once', async () => {
    const { riders: [rider], customers, restaurants } = await city.actors({ riders: 1, rider_capacity: 3, customers: 1, restaurants: 1 });
    await city.ping(rider!, east(50));
    const orders = await Promise.all(Array.from({ length: 20 }, () => city.readyOrder(customers[0]!, restaurants[0]!)));
    let most = 0;
    let accepted = 0;
    for (const end = Date.now() + 2_500; Date.now() < end; await sleep(20)) {
      const offers = await city.offers(rider!);
      const load = (await city.db.one('SELECT load FROM riders WHERE id = $1', [rider!.id]))!.load;
      most = Math.max(most, load);
      const replies = await Promise.all(offers.flatMap((o) => [city.accept(rider!, o.offer_id), city.accept(rider!, o.offer_id)]));
      accepted += replies.filter((r) => r.status === 200 && !r.headers.get('idempotent-replayed')).length;
    }
    expect(most).toBe(3);
    expect(accepted).toBe(3);
    await Promise.all(orders.map((o) => city.setStatus(restaurants[0]!, o.id, 'CANCELLED')));
    await goOffline([rider!]);
  });

  it('ends in one consistent state when accept and cancel collide', async () => {
    const { riders, customers, restaurants } = await city.actors({ riders: 12, customers: 1, restaurants: 1 });
    await Promise.all(riders.map((r, i) => city.ping(r, east(50 + i))));
    const results = await Promise.all(
      riders.map(async () => {
        const order = await city.readyOrder(customers[0]!, restaurants[0]!);
        const [rider, offer] = await until(async () => {
          const open = (await city.db.one(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]));
          return open && ([riders.find((r) => r.id === open.rider_id)!, open.id] as const);
        });
        const [accept, cancel] = await Promise.all([city.accept(rider, offer), city.setStatus(restaurants[0]!, order.id, 'CANCELLED')]);
        // Cancelling a READY order always works; accepting works only if it got there first.
        expect(cancel.status).toBe(200);
        expect([200, 409]).toContain(accept.status);
        return (await city.call('GET', `/api/orders/${order.id}`, customers[0]!.token)).body;
      }),
    );
    for (const order of results) expect(order).toMatchObject({ status: 'CANCELLED', rider_id: null });
    const { rows } = await city.db.query('SELECT sum(load) AS load FROM riders WHERE id = ANY($1::uuid[])', [riders.map((r) => r.id)]);
    expect(rows[0]!.load).toBe(0);
    await goOffline(riders);
  });

  it('gives an order to one rider when accepts land right as offers expire', async () => {
    const { riders, customers, restaurants } = await city.actors({ riders: 8, rider_capacity: 1, customers: 1, restaurants: 1 });
    await Promise.all(riders.map((r, i) => city.ping(r, east(50 + i))));
    const orders = await Promise.all(Array.from({ length: 4 }, () => city.readyOrder(customers[0]!, restaurants[0]!)));
    const winners = await Promise.all(
      orders.map(async (order) => {
        const open = await until(() => city.db.one(`SELECT id, rider_id, expires_at FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]));
        await sleep(new Date(open.expires_at).getTime() - Date.now() - 15);
        const rider = riders.find((r) => r.id === open.rider_id)!;
        const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => sleep(i * 8).then(() => city.accept(rider, open.id))));
        return { rider, order, won: replies.some((r) => r.status === 200) };
      }),
    );
    for (const { rider, order, won } of winners) {
      const { body } = await city.call('GET', `/api/orders/${order.id}`, customers[0]!.token);
      if (won) expect(body.rider_id).toBe(rider.id);
      else expect(body.rider_id).toBeNull();
    }
    await Promise.all(orders.map((o) => city.setStatus(restaurants[0]!, o.id, 'CANCELLED')));
    await goOffline(riders);
  });

  it('assigns 300 orders to 100 riders with no double assignment and no overload', async () => {
    const CAPACITY = 2;
    const { riders, customers, restaurants } = await city.actors({ riders: 100, rider_capacity: CAPACITY, customers: 20, restaurants: 5 });
    await Promise.all(riders.map((r) => city.ping(r, offset(CENTER, Math.random() * 3_000, Math.random() * 360))));

    const owners = new Map<string, string[]>();
    const problems: string[] = [];
    let delivered = 0;
    let running = true;
    const ride = async (rider: Actor) => {
      const carrying = new Set<string>();
      while (running) {
        for (const offer of await city.offers(rider)) {
          const thief = riders[Math.floor(Math.random() * riders.length)]!;
          const [mine, again, stolen] = await Promise.all([
            city.accept(rider, offer.offer_id), city.accept(rider, offer.offer_id), city.accept(thief, offer.offer_id),
          ]);
          if (stolen.status === 200 && thief.id !== rider.id) problems.push('an offer was stolen');
          if (mine.status !== 200 && again.status !== 200) continue;
          owners.set(offer.order_id, [...(owners.get(offer.order_id) ?? []), rider.id]);
          carrying.add(offer.order_id);
          if (carrying.size > CAPACITY) problems.push(`carrying ${carrying.size}`);
        }
        for (const id of [...carrying]) {
          if (Math.random() < 0.5) continue;
          carrying.delete(id);
          const picked = await city.setStatus(rider, id, 'PICKED_UP');
          const dropped = await city.setStatus(rider, id, 'DELIVERED');
          if (picked.status !== 200 || dropped.status !== 200) problems.push(`delivery refused: ${picked.status}/${dropped.status}`);
          delivered++;
        }
        await sleep(50 + Math.random() * 100);
      }
    };
    const riding = Promise.all(riders.map(ride));
    const placing = Array.from({ length: 300 }, async (_, i) => {
      await sleep(Math.random() * 4_000);
      await city.readyOrder(customers[i % 20]!, restaurants[i % 5]!, { dropoff: offset(CENTER, 1_000 + Math.random() * 2_000, Math.random() * 360) });
    });
    await Promise.all(placing);
    await until(async () => delivered === 300, 30_000);
    running = false;
    await riding;

    expect(problems).toEqual([]);
    expect(owners.size).toBe(300);
    expect([...owners.values()].every((o) => o.length === 1)).toBe(true);
    const { rows } = await city.db.query('SELECT sum(load) AS load, max(load) AS max FROM riders');
    expect(rows[0]).toEqual({ load: 0, max: 0 });
  }, 60_000);
});
