import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Config } from './config.js';
import { Tokens } from './lib/auth.js';
import { Db } from './lib/db.js';
import { connectRedis, connectSubscriber } from './lib/redis.js';
import { RateLimiter } from './lib/rateLimit.js';
import { LocationStore } from './modules/riders/locationStore.js';
import { Bus } from './modules/tracking/bus.js';

/** Everything the modules share. Built once per process. */
export interface Context {
  config: Config;
  log: FastifyBaseLogger;
  db: Db;
  redis: Redis;
  bus: Bus;
  locations: LocationStore;
  tokens: Tokens;
  limiter: RateLimiter;
  close(): Promise<void>;
}

export function createContext(config: Config, log: FastifyBaseLogger): Context {
  const db = new Db(config.DATABASE_URL, config.DATABASE_POOL_SIZE, (err) => log.error({ err }, 'postgres'));
  const redis = connectRedis(config.REDIS_URL, (err) => log.error({ err }, 'redis'));
  const subscriber = connectSubscriber(config.REDIS_URL, (err) => log.error({ err }, 'redis subscriber'));
  const bus = new Bus(redis, subscriber, config.REDIS_PREFIX);
  return {
    config,
    log,
    db,
    redis,
    bus,
    locations: new LocationStore(redis, config.REDIS_PREFIX, config.RIDER_OFFLINE_SECONDS, bus.riderChannel),
    tokens: new Tokens(config.JWT_SECRET, config.JWT_TTL),
    limiter: new RateLimiter(redis, config.REDIS_PREFIX, config.RATE_LIMITS, log),
    async close() {
      redis.disconnect();
      subscriber.disconnect();
      await db.close();
    },
  };
}
