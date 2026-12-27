import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';

/** Token bucket: `burst` requests at once, refilled at `perMinute`. */
interface Policy {
  burst: number;
  perMinute: number;
  /** Load tests act as a whole city through a few accounts, so eval actors get this much more. */
  evalFactor: number;
}

export const POLICIES = {
  default: { burst: 100, perMinute: 1_200, evalFactor: 25 },
  orders: { burst: 20, perMinute: 30, evalFactor: 50 },
  location: { burst: 30, perMinute: 300, evalFactor: 20 },
  support: { burst: 10, perMinute: 20, evalFactor: 5 },
  /** Per IP: slows down password guessing. */
  auth: { burst: 20, perMinute: 20, evalFactor: 1 },
  evalHook: { burst: 60, perMinute: 120, evalFactor: 1 },
} satisfies Record<string, Policy>;
export type PolicyName = keyof typeof POLICIES;

const TAKE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
local burst, rate = tonumber(ARGV[1]), tonumber(ARGV[2])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = math.min(burst, (tonumber(b[1]) or burst) + (now - (tonumber(b[2]) or now)) * rate)
local ok = tokens >= 1
if ok then tokens = tokens - 1 end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', tostring(now))
redis.call('EXPIRE', KEYS[1], math.ceil(burst / rate) + 1)
return {ok and 1 or 0, math.floor(tokens), ok and 0 or math.ceil((1 - tokens) / rate)}`;

export interface LimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterS: number;
}

export class RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly enabled: boolean,
    private readonly log: FastifyBaseLogger,
  ) {}

  async take(policy: PolicyName, who: string, isEval: boolean): Promise<LimitResult | null> {
    if (!this.enabled) return null;
    const p = POLICIES[policy];
    const factor = isEval ? p.evalFactor : 1;
    const limit = p.burst * factor;
    try {
      const [ok, remaining, retryAfterS] = (await this.redis.eval(
        TAKE, 1, `${this.prefix}limit:${policy}:${who}`, limit, (p.perMinute * factor) / 60,
      )) as [number, number, number];
      return { allowed: ok === 1, limit, remaining, retryAfterS };
    } catch (err) {
      // Losing the limiter must not take ordering down with it.
      this.log.warn({ err }, 'rate limiter unavailable; letting the request through');
      return null;
    }
  }
}
