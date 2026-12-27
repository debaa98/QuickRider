import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { actorOf } from '../../lib/auth.js';
import { unassign } from '../dispatch/offers.js';
import { measureSurge } from '../dispatch/surge.js';
import { LatLng } from '../orders/input.js';
import { findOrders, getOrder } from '../orders/repo.js';
import { STATUSES } from '../orders/stateMachine.js';
import { OrderSchema, viewOrder } from '../orders/view.js';
import { analyseDelay, DELAY_REASONS } from '../support/delay.js';

const admin = { auth: ['admin'] } as const;

export function opsRoutes(app: App, ctx: Context) {
  app.get(
    '/api/ops/overview',
    {
      config: admin,
      schema: {
        tags: ['Ops'],
        summary: 'City at a glance',
        response: {
          200: z.object({
            orders_by_status: z.record(z.string(), z.number()),
            waiting_for_rider: z.number(),
            riders_online: z.number(),
            assignment_seconds: z
              .object({ p50: z.number().nullable(), p95: z.number().nullable() })
              .describe('READY to accepted by a rider, last hour.'),
            jobs_failing: z.number(),
          }),
        },
      },
    },
    async () => {
      const [statuses, timing, waiting, failing, online] = await Promise.all([
        ctx.db.query(`SELECT status, count(*) AS n FROM orders WHERE placed_at > now() - interval '1 day' GROUP BY status`),
        ctx.db.one(
          `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)::float8) AS p50,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM assigned_at - ready_at)::float8) AS p95
             FROM orders WHERE assigned_at > now() - interval '1 hour'`,
        ),
        ctx.db.one(`SELECT count(*) AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`),
        ctx.db.one('SELECT count(*) AS n FROM jobs WHERE last_error IS NOT NULL'),
        ctx.locations.countOnline(),
      ]);
      const round = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);
      return {
        orders_by_status: Object.fromEntries(statuses.rows.map((r) => [r.status, r.n])),
        waiting_for_rider: waiting!.n,
        riders_online: online,
        assignment_seconds: { p50: round(timing!.p50), p95: round(timing!.p95) },
        jobs_failing: failing!.n,
      };
    },
  );

  app.get(
    '/api/ops/delays',
    {
      config: admin,
      schema: {
        tags: ['Ops'],
        summary: 'Late orders, classified by cause',
        description:
          'Open orders that are, or will be, late, plus those delivered late in the last 24 hours. The reason is the ' +
          'stage that overran the most; `stages` is the evidence.',
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }),
        response: {
          200: z.object({
            by_reason: z.partialRecord(z.enum(DELAY_REASONS), z.number()),
            orders: z.array(
              z.object({
                order_id: z.string(),
                status: z.enum(STATUSES),
                restaurant_id: z.string(),
                rider_id: z.string().nullable(),
                reason: z.enum(DELAY_REASONS),
                late_by_minutes: z.number(),
                promised_at: z.string(),
                stages: z.array(
                  z.object({ stage: z.string(), took_s: z.number(), expected_s: z.number(), finished: z.boolean() }),
                ),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      // Open orders within half an hour of their promise are worth an ETA check. Payment that
      // never came is an abandoned cart, not a delay.
      const candidates = await findOrders(
        ctx.db,
        `WHERE (o.status IN ('ACCEPTED', 'READY', 'PICKED_UP') AND o.promised_at < now() + interval '30 minutes')
            OR (o.status = 'PLACED' AND o.payment_status = 'PAID' AND o.promised_at < now() + interval '30 minutes')
            OR (o.status = 'DELIVERED' AND o.delivered_at > now() - interval '1 day' AND o.delivered_at > o.promised_at)
         ORDER BY (o.status = 'DELIVERED'), o.promised_at LIMIT 200`,
        [],
      );
      const late = [];
      for (const order of candidates) {
        if (late.length >= req.query.limit) break;
        const { report } = await analyseDelay(ctx, order);
        if (!report.is_late || !report.reason) continue;
        late.push({
          order_id: order.id,
          status: order.status,
          restaurant_id: order.restaurant_id,
          rider_id: order.rider_id,
          reason: report.reason,
          late_by_minutes: report.late_by_minutes,
          promised_at: order.promised_at.toISOString(),
          stages: report.stages,
        });
      }
      const by_reason: Partial<Record<(typeof DELAY_REASONS)[number], number>> = {};
      for (const o of late) by_reason[o.reason] = (by_reason[o.reason] ?? 0) + 1;
      return { by_reason, orders: late };
    },
  );

  app.get(
    '/api/ops/surge',
    {
      config: { auth: ['admin', 'rider'] },
      schema: {
        tags: ['Ops'],
        summary: 'Demand against supply around a point',
        querystring: z.object({ lat: z.coerce.number().pipe(LatLng.lat), lng: z.coerce.number().pipe(LatLng.lng) }),
        response: {
          200: z.object({
            level: z.number().describe('1 = normal, 2 = at least twice as many waiting orders as free slots.'),
            waiting_orders: z.number(),
            free_slots: z.number(),
            online_riders: z.number(),
            radius_m: z.number().describe('How far dispatch currently looks for riders here.'),
          }),
        },
      },
    },
    async (req) => measureSurge(ctx, req.query),
  );

  app.get(
    '/api/ops/orders/:id/history',
    {
      config: admin,
      schema: {
        tags: ['Ops'],
        summary: 'Everything that happened to an order',
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({
            events: z.array(
              z.object({
                type: z.string(),
                actor_role: z.string(),
                actor_id: z.string().nullable(),
                data: z.record(z.string(), z.unknown()),
                at: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const order = await getOrder(ctx.db, req.params.id);
      const { rows } = await ctx.db.query(
        'SELECT type, actor_role, actor_id, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id',
        [order.id],
      );
      return {
        events: rows.map((e) => ({
          type: e.type, actor_role: e.actor_role, actor_id: e.actor_id, data: e.data, at: e.created_at.toISOString(),
        })),
      };
    },
  );

  app.post(
    '/api/ops/orders/:id/unassign',
    {
      config: admin,
      schema: {
        tags: ['Ops'],
        summary: 'Take an order off a rider who cannot do it, and dispatch it again',
        params: z.object({ id: z.string() }),
        response: { 200: OrderSchema },
      },
    },
    async (req) => {
      await unassign(ctx, actorOf(req).id, req.params.id);
      return viewOrder(ctx, await getOrder(ctx.db, req.params.id));
    },
  );
}
