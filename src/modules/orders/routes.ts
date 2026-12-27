import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { actorOf } from '../../lib/auth.js';
import { badRequest } from '../../lib/errors.js';
import { CreateOrderBody, normalizeOrderBody } from './input.js';
import { findOrders, getOrder } from './repo.js';
import { assertCanSee, changeStatus, createOrder } from './service.js';
import { STATUSES } from './stateMachine.js';
import { OrderSchema, viewOrder } from './view.js';

const Params = z.object({ id: z.string() });
const anyone = ['customer', 'restaurant', 'rider', 'admin'] as const;

export function orderRoutes(app: App, ctx: Context) {
  app.post(
    '/api/orders',
    {
      config: { auth: ['customer'], limit: 'orders' },
      schema: {
        tags: ['Orders'],
        summary: 'Place an order',
        description:
          'Needs an `Idempotency-Key` header. Repeating a request with the same key returns the same order with ' +
          '`Idempotent-Replayed: true`; reusing a key for a different body is refused with 422.',
        headers: z.object({
          'idempotency-key': z.string().optional().describe('Required. Any unique string up to 255 characters.'),
        }),
        body: CreateOrderBody,
        response: { 201: OrderSchema },
      },
      preValidation: async (req) => {
        req.body = normalizeOrderBody(req.body) as typeof req.body; // validated right after this
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key']?.trim();
      if (!key) throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
      if (key.length > 255) throw badRequest('IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key is longer than 255 characters');
      const { order, replayed } = await createOrder(ctx, actorOf(req), key, req.body);
      if (replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(201).send(await viewOrder(ctx, order));
    },
  );

  app.get(
    '/api/orders',
    {
      config: { auth: anyone },
      schema: {
        tags: ['Orders'],
        summary: 'My orders, newest first',
        querystring: z.object({
          status: z.enum(STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
        response: { 200: z.object({ orders: z.array(OrderSchema) }) },
      },
    },
    async (req) => {
      const actor = actorOf(req);
      const mine = {
        customer: 'o.customer_id = $3',
        restaurant: 'o.restaurant_id = $3',
        rider: 'o.rider_id = $3',
        admin: '$3::uuid IS NOT NULL',
      }[actor.role];
      const orders = await findOrders(
        ctx.db,
        `WHERE ($1::text IS NULL OR o.status = $1) AND ${mine} ORDER BY o.placed_at DESC LIMIT $2`,
        [req.query.status ?? null, req.query.limit, actor.id],
      );
      return { orders: await Promise.all(orders.map((o) => viewOrder(ctx, o))) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      config: { auth: anyone },
      schema: { tags: ['Orders'], summary: 'One order', params: Params, response: { 200: OrderSchema } },
    },
    async (req) => {
      const order = await getOrder(ctx.db, req.params.id);
      await assertCanSee(ctx, actorOf(req), order);
      return viewOrder(ctx, order);
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      config: { auth: anyone },
      schema: {
        tags: ['Orders'],
        summary: 'Move an order along',
        description: [
          'PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Anything else is refused with 409.',
          '',
          '- **ACCEPTED, READY**: the restaurant. ACCEPTED needs a successful payment.',
          '- **PICKED_UP, DELIVERED**: the rider the order is assigned to.',
          '- **CANCELLED**: the customer until the food is READY; the restaurant until it is picked up.',
        ].join('\n'),
        params: Params,
        body: z.object({
          status: z
            .string()
            .transform((s) => s.trim().toUpperCase().replace('CANCELED', 'CANCELLED'))
            .pipe(z.enum(STATUSES)),
          reason: z.string().trim().max(300).optional(),
        }),
        response: { 200: OrderSchema },
      },
    },
    async (req) =>
      viewOrder(ctx, await changeStatus(ctx, actorOf(req), req.params.id, req.body.status, req.body.reason)),
  );
}
