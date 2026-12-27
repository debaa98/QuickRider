import { z } from 'zod';

const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(fallback ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');
const num = (fallback: number) => z.coerce.number().positive().default(fallback);

const DEV_JWT_SECRET = 'dev-only-secret-change-me-in-production';

const Env = z.object({
  NODE_ENV: z.string().default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).default(3000),
  LOG_LEVEL: z.string().default('info'),
  /** Run everything in one process, or split the HTTP side from the dispatch worker. */
  PROCESS_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
  /** How many reverse proxies sit in front of us; decides which client IP we believe. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),

  DATABASE_URL: z.string().default('postgres://tomato:tomato@localhost:5432/tomato'),
  DATABASE_POOL_SIZE: num(20),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** Prefix for every Redis key, so several environments can share one instance. */
  REDIS_PREFIX: z.string().default('tomato:'),

  JWT_SECRET: z.string().min(16).default(DEV_JWT_SECRET),
  JWT_TTL: z.string().default('24h'),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: num(300),
  MOCK_PAYMENTS: flag(true),

  /** Test hooks. Anyone can mint tokens while this is on; keep it off in real production. */
  EVAL_HOOKS: flag(false),

  OFFER_TTL_SECONDS: num(30),
  RIDER_OFFLINE_SECONDS: num(60),
  DISPATCH_RADIUS_M: num(5_000),
  DISPATCH_MAX_RADIUS_M: num(8_000),
  DISPATCH_GIVE_UP_MINUTES: num(15),
  WORKER_CONCURRENCY: num(8),

  RATE_LIMITS: flag(true),

  ANTHROPIC_API_KEY: z.string().optional(),
  SUPPORT_MODEL: z.string().default('claude-opus-5-6'),
  SUPPORT_TIMEOUT_MS: num(20_000),
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Hosting dashboards tend to submit blank fields; treat those as "not set".
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = Env.safeParse(present);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === 'production') {
    if (config.JWT_SECRET === DEV_JWT_SECRET) throw new Error('JWT_SECRET must be set in production');
    if (!present.PAYMENT_WEBHOOK_SECRET) throw new Error('PAYMENT_WEBHOOK_SECRET must be set in production');
  }
  return config;
}
