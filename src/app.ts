import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController, type RawServerDefault } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from './config.js';
import { type Context, createContext } from './context.js';
import { type Actor, bearerToken, type Role } from './lib/auth.js';
import { AppError, forbidden, unauthorized } from './lib/errors.js';
import { newId } from './lib/ids.js';
import { trustProxy } from './lib/proxy.js';
import type { PolicyName } from './lib/rateLimit.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { restaurantRoutes } from './modules/restaurants/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor | null;
  }
  interface FastifyContextConfig {
    /** Who may call the route. Every /api route has to say; there is no silent default. */
    auth?: 'public' | readonly Role[];
    limit?: PolicyName | 'none';
    /** Also accept ?access_token=, for clients that cannot send headers. */
    tokenInQuery?: boolean;
  }
}

export type App = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, FastifyBaseLogger, ZodTypeProvider>;

export async function buildApp(config: Config): Promise<{ app: App; ctx: Context }> {
  const app = Fastify({
    logger:
      config.LOG_LEVEL === 'silent'
        ? false
        : {
            level: config.LOG_LEVEL,
            serializers: {
              req: (req) => ({
                method: req.method,
                // Tokens in query strings must not end up in logs.
                url: req.url.replace(/(access_token=)[^&]+/, '$1***'),
                ip: req.ip,
              }),
            },
          },
    trustProxy: trustProxy(config.TRUST_PROXY_HOPS),
    bodyLimit: 256 * 1024,
    forceCloseConnections: true,
    genReqId: () => newId(),
    // Riders ping and poll all day; two log lines for each would be most of the log and real CPU.
    logController: new LogController({ disableRequestLogging: true }),
  }).withTypeProvider<ZodTypeProvider>() as unknown as App;
  const ctx = createContext(config, app.log);

  app.addHook('onResponse', async (req, reply) => {
    const ms = Math.round(reply.elapsedTime);
    const line = { req, status: reply.statusCode, ms };
    const slow = ms > 1_000 && !req.routeOptions.config.tokenInQuery; // tracking streams stay open on purpose
    if (reply.statusCode >= 500) req.log.error(line, 'request failed');
    else if (slow) req.log.warn(line, 'slow request');
    else req.log.debug(line, 'request');
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  installErrors(app);
  installAccess(app, ctx);

  await app.register(cors, { origin: '*', exposedHeaders: ['retry-after', 'ratelimit-remaining'] });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking.\n\nErrors always look like ' +
          '`{"error": {"code", "message", "details"?, "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: (input) => {
      const out = jsonSchemaTransform(input as Parameters<typeof jsonSchemaTransform>[0]);
      const auth = input.route.config?.auth;
      if (Array.isArray(auth)) {
        const schema = out.schema as Record<string, unknown>;
        schema.security = [{ bearer: [] }];
        schema.description = [schema.description, `**Roles:** ${auth.join(', ')}`].filter(Boolean).join('\n\n');
      }
      return out;
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { persistAuthorization: true } });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/healthz', { schema: { tags: ['Health'], summary: 'Process is up' } }, async () => ({ ok: true }));
  app.get('/readyz', { schema: { tags: ['Health'], summary: 'Postgres and Redis answer' } }, async (_req, reply) => {
    const up = (p: Promise<unknown>) => p.then(() => true, () => false);
    const [postgres, redis] = await Promise.all([up(ctx.db.query('SELECT 1')), up(ctx.redis.ping())]);
    return reply.code(postgres && redis ? 200 : 503).send({ ok: postgres && redis, postgres, redis });
  });

  authRoutes(app, ctx);
  restaurantRoutes(app, ctx);
  orderRoutes(app, ctx);
  await paymentRoutes(app, ctx);
  riderRoutes(app, ctx);
  trackingRoutes(app, ctx);
  supportRoutes(app, ctx);
  opsRoutes(app, ctx);
  if (config.EVAL_HOOKS) evalRoutes(app, ctx);

  app.addHook('onClose', () => ctx.close());
  return { app, ctx };
}

function installErrors(app: App) {
  app.setErrorHandler((err: any, req, reply) => {
    let e: AppError;
    if (err instanceof AppError) {
      e = err;
    } else if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({
        field: v.instancePath.split('/').filter(Boolean).join('.') || err.validationContext || 'body',
        message: v.message,
      }));
      e = new AppError(400, 'VALIDATION_ERROR', `The request ${err.validationContext ?? 'body'} is not valid`, details);
    } else if (err.statusCode >= 400 && err.statusCode < 500) {
      // Raised by Fastify itself: malformed JSON, wrong content type, body too large.
      e = new AppError(err.statusCode, err.statusCode === 400 ? 'BAD_REQUEST' : (err.code ?? 'BAD_REQUEST'), err.message);
    } else {
      req.log.error({ err }, 'unhandled error');
      e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side');
    }
    return reply.code(e.statusCode).send({
      error: {
        code: e.code,
        message: e.message,
        ...(e.details === undefined ? {} : { details: e.details }),
        request_id: req.id,
      },
    });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({
      error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, request_id: req.id },
    }),
  );
}

/** Authentication, role checks and rate limits, driven by each route's `config`. */
function installAccess(app: App, ctx: Context) {
  app.decorateRequest('actor', null);
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/api/') && route.method !== 'OPTIONS' && !route.config?.auth) {
      throw new Error(`${route.method} ${route.url} does not declare who may call it`);
    }
  });
  app.addHook('onRequest', async (req, reply) => {
    const { auth, limit, tokenInQuery } = req.routeOptions.config;
    if (!auth) return;
    if (auth !== 'public') {
      const token = bearerToken(req) ?? (tokenInQuery ? (req.query as any)?.access_token : undefined);
      if (!token) throw unauthorized();
      req.actor = await ctx.tokens.verify(token);
    }

    if (limit !== 'none') {
      const taken = await ctx.limiter.take(limit ?? 'default', req.actor?.id ?? `ip:${req.ip}`, req.actor?.eval === true);
      if (taken) {
        reply.header('ratelimit-limit', taken.limit).header('ratelimit-remaining', taken.remaining);
        if (!taken.allowed) {
          reply.header('retry-after', taken.retryAfterS);
          throw new AppError(429, 'RATE_LIMITED', `Too many requests; try again in ${taken.retryAfterS} s`, {
            retry_after_seconds: taken.retryAfterS,
          });
        }
      }
    }
    if (auth !== 'public' && !auth.includes(req.actor!.role)) {
      throw forbidden(`A ${req.actor!.role} cannot do this`);
    }
  });
}
