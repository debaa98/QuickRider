import { Redis } from 'ioredis';

export function connectRedis(url: string, onError: (err: Error) => void): Redis {
  // Fail a command quickly instead of queueing it forever while Redis is away.
  const redis = new Redis(url, { maxRetriesPerRequest: 2, connectTimeout: 10_000 });
  redis.on('error', onError);
  return redis;
}

/** A connection in subscribe mode; it must keep retrying so tracking recovers by itself. */
export function connectSubscriber(url: string, onError: (err: Error) => void): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: null, connectTimeout: 10_000 });
  redis.on('error', onError);
  return redis;
}
