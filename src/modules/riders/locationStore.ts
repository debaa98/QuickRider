import type { Redis } from 'ioredis';
import type { Point } from '../../lib/geo.js';

export interface RiderPosition extends Point {
  /** When we last heard from the rider (ms since epoch, server clock). */
  seenAt: number;
  online: boolean;
}
export interface NearbyRider extends Point {
  id: string;
  distanceM: number;
  signal: Signal;
}
/**
 * How sure we are that the rider is really there. Lower is better.
 * LIVE: pinging. QUIET: online, but late with a ping that is due every 5 seconds, so possibly gone.
 * SEEDED: placed by the eval hook and never pinged.
 */
export const Signal = { LIVE: 0, QUIET: 1, SEEDED: 2 } as const;
export type Signal = (typeof Signal)[keyof typeof Signal];

/**
 * One ping = one round trip, no Postgres. Atomically: mark the rider as seen, move them in the
 * GEO index, and tell anyone tracking them. Late pings that arrive out of order still prove
 * the rider is alive but do not move them backwards.
 */
const PING = `
local now, recorded = tonumber(ARGV[4]), tonumber(ARGV[5])
local seen = redis.call('ZSCORE', KEYS[2], ARGV[1])
local was_online = (seen and tonumber(seen) > now - tonumber(ARGV[6])) and 1 or 0
redis.call('ZADD', KEYS[2], now, ARGV[1])
redis.call('SREM', KEYS[4], ARGV[1])
local last = redis.call('HGET', KEYS[3], 'recorded_at')
if last and tonumber(last) > recorded and was_online == 1 then return {0, was_online} end
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[2], ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'recorded_at', recorded, 'seen_at', now)
redis.call('EXPIRE', KEYS[3], 86400)
redis.call('PUBLISH', ARGV[7], cjson.encode({type='location', lat=tonumber(ARGV[2]), lng=tonumber(ARGV[3]), at=now}))
return {1, was_online}`;

/** Drops riders not heard from since the cutoff; re-checks inside Redis so a fresh ping wins. */
const SWEEP = `
local silent = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 500)
for _, id in ipairs(silent) do
  redis.call('ZREM', KEYS[2], id)
  redis.call('ZREM', KEYS[1], id)
  redis.call('SREM', KEYS[3], id)
end
return silent`;

export class LocationStore {
  private readonly geo: string;
  private readonly seen: string;
  private readonly unconfirmed: string;
  private readonly offlineMs: number;

  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    offlineSeconds: number,
    private readonly channelOf: (riderId: string) => string,
  ) {
    this.geo = `${prefix}riders:geo`;
    this.seen = `${prefix}riders:seen`;
    this.unconfirmed = `${prefix}riders:unconfirmed`;
    this.offlineMs = offlineSeconds * 1000;
  }

  private state = (id: string) => `${this.prefix}rider:${id}`;

  /** Stores a ping. `cameOnline` is true when the rider had been offline until now. */
  async ping(riderId: string, p: Point, recordedAt = Date.now()) {
    const now = Date.now();
    const [moved, wasOnline] = (await this.redis.eval(
      PING, 4, this.geo, this.seen, this.state(riderId), this.unconfirmed,
      riderId, p.lat, p.lng, now, Math.min(recordedAt, now), this.offlineMs, this.channelOf(riderId),
    )) as [number, number];
    return { moved: moved === 1, cameOnline: wasOnline === 0 };
  }

  /**
   * Gives riders created by the eval hook a starting position. It is a guess, so dispatch only
   * falls back on it when no rider who has really pinged is available.
   */
  async seed(riders: ({ id: string } & Point)[]): Promise<void> {
    const pipeline = this.redis.pipeline();
    const now = Date.now();
    for (const r of riders) {
      pipeline.geoadd(this.geo, r.lng, r.lat, r.id);
      pipeline.zadd(this.seen, now, r.id);
      pipeline.sadd(this.unconfirmed, r.id);
      pipeline.hset(this.state(r.id), { lat: r.lat, lng: r.lng, recorded_at: 0, seen_at: now });
      pipeline.expire(this.state(r.id), 86_400);
    }
    await pipeline.exec();
  }

  async get(riderId: string): Promise<RiderPosition | null> {
    const h = await this.redis.hmget(this.state(riderId), 'lat', 'lng');
    if (h[0] == null || h[1] == null) return null;
    const seenAt = Number((await this.redis.zscore(this.seen, riderId)) ?? 0);
    return { lat: Number(h[0]), lng: Number(h[1]), seenAt, online: seenAt > Date.now() - this.offlineMs };
  }

  /** Online riders within the radius, nearest first. */
  async nearest(center: Point, radiusM: number, limit: number): Promise<NearbyRider[]> {
    const hits = (await this.redis.geosearch(
      this.geo, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit,
      'WITHCOORD', 'WITHDIST',
    )) as unknown as [string, string, [string, string]][];
    if (hits.length === 0) return [];
    const ids = hits.map((h) => h[0]);
    const [seen, unconfirmed] = await Promise.all([
      this.redis.zmscore(this.seen, ...ids),
      this.redis.smismember(this.unconfirmed, ...ids),
    ]);
    const now = Date.now();
    return hits
      .map(([id, dist, [lng, lat]], i) => ({
        id,
        distanceM: Number(dist),
        lat: Number(lat),
        lng: Number(lng),
        seen: Number(seen[i] ?? 0),
        seeded: unconfirmed[i] === 1,
      }))
      .filter((r) => r.seen > now - this.offlineMs)
      .map(({ seen, seeded, ...r }) => ({
        ...r,
        signal: seeded ? Signal.SEEDED : now - seen > this.offlineMs / 8 ? Signal.QUIET : Signal.LIVE,
      }));
  }

  /** Removes silent riders from the index and returns who went offline. */
  async sweepOffline(): Promise<string[]> {
    const silent = (await this.redis.eval(
      SWEEP, 3, this.geo, this.seen, this.unconfirmed, Date.now() - this.offlineMs,
    )) as string[];
    for (const id of silent) await this.redis.publish(this.channelOf(id), '{"type":"offline"}');
    return silent;
  }

  countOnline(): Promise<number> {
    return this.redis.zcount(this.seen, Date.now() - this.offlineMs, '+inf');
  }
}
