import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offset } from '../../src/lib/geo.js';
import { City, CENTER, east, until } from '../helpers/city.js';

let city: City;
beforeAll(async () => {
  city = await City.start({ RIDER_OFFLINE_SECONDS: '2' }, { instances: 2 });
});
afterAll(() => city.stop());

describe('rider locations', () => {
  it('finds riders nearest first, inside the radius only', async () => {
    const { riders } = await city.actors({ riders: 4 });
    await Promise.all([3_000, 200, 9_000, 1_000].map((m, i) => city.ping(riders[i]!, east(m))));
    const near = await city.ctx.locations.nearest(CENTER, 5_000, 10);
    expect(near.map((r) => r.id)).toEqual([riders[1]!.id, riders[3]!.id, riders[0]!.id]);
    expect(near[0]!.distanceM).toBeCloseTo(200, -1);
  });

  it('does not write to Postgres for a ping from a rider who is already online', async () => {
    const { riders } = await city.actors({ riders: 1 });
    await city.ping(riders[0]!, CENTER);
    const writes = async () => {
      await city.db.query('SELECT pg_stat_force_next_flush()');
      return (await city.db.one(`SELECT sum(n_tup_ins + n_tup_upd) AS n FROM pg_stat_user_tables WHERE relname <> 'jobs'`))!.n;
    };
    const before = await writes();
    for (let i = 0; i < 20; i++) await city.ping(riders[0]!, east(i));
    expect(await writes()).toBe(before);
  });

  it('ignores a ping that arrives out of order, but counts it as a sign of life', async () => {
    const { riders: [r] } = await city.actors({ riders: 1 });
    const send = (metres: number, secondsAgo: number) =>
      city.call('POST', `/api/riders/${r!.id}/location`, r!.token, { ...east(metres), recorded_at: new Date(Date.now() - secondsAgo * 1_000).toISOString() });
    expect((await send(500, 1)).body).toEqual({ ok: true, moved: true });
    expect((await send(100, 6)).body).toEqual({ ok: true, moved: false });
    const { body } = await city.call('GET', `/api/riders/${r!.id}`, r!.token);
    expect(body.online).toBe(true);
    expect(body.location.lng).toBeCloseTo(east(500).lng, 5);
  });

  it('takes a silent rider offline, and brings them back with one ping', async () => {
    const { riders: [r], customers: [c], restaurants: [s] } = await city.actors({ riders: 1, customers: 1, restaurants: 1 });
    const online = async () => (await city.call('GET', `/api/riders/${r!.id}`, r!.token)).body.online;
    await city.ping(r!, CENTER);
    expect(await online()).toBe(true);
    await until(async () => !(await online()));
    // The sweeper also removes them from the index, so it does not fill up with ghosts.
    const { redis, config } = city.ctx;
    await until(async () => (await redis.zscore(`${config.REDIS_PREFIX}riders:geo`, r!.id)) === null, 8_000);

    // Nobody is online, so nobody is asked. The order goes out the moment the rider is back.
    const order = await city.readyOrder(c!, s!);
    await new Promise((done) => setTimeout(done, 700));
    expect((await city.db.one('SELECT count(*) AS n FROM offers WHERE order_id = $1', [order.id]))!.n).toBe(0);
    await city.ping(r!, offset(CENTER, 300, 0));
    expect(await online()).toBe(true);
    await city.waitForOffer(r!, order.id, 1_500);
  });
});
