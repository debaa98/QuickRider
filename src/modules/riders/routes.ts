import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { requireSelfOrAdmin } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { isId } from '../../lib/ids.js';
import { acceptOffer, declineOffer, openOffers } from '../dispatch/offers.js';
import { enqueue } from '../dispatch/queue.js';
import { LatLng } from '../orders/input.js';
import { getOrder, stopsByRider } from '../orders/repo.js';
import { OrderSchema, viewOrder } from '../orders/view.js';
import { planRoute } from '../tracking/eta.js';

const Params = z.object({ id: z.string() });
const OfferParams = z.object({ id: z.string(), offerId: z.string() });
const riders = ['rider', 'admin'] as const;

export function riderRoutes(app: App, ctx: Context) {
  app.post(
    '/api/riders/:id/location',
    {
      config: { auth: riders, limit: 'location' },
      schema: {
        tags: ['Riders'],
        summary: 'Location ping (send every 5 seconds)',
        description: 'Also what keeps a rider online: after 60 seconds of silence they stop getting offers.',
        params: Params,
        body: z.object({
          ...LatLng,
          recorded_at: z.iso
            .datetime({ offset: true })
            .optional()
            .describe('When the phone took the fix. Pings older than the last one do not move the rider back.'),
        }),
        response: { 200: z.object({ ok: z.literal(true), moved: z.boolean() }) },
      },
    },
    async (req) => {
      requireSelfOrAdmin(req, req.params.id);
      if (!isId(req.params.id)) throw notFound('Rider');
      const { lat, lng, recorded_at } = req.body;
      const { moved, cameOnline } = await ctx.locations.ping(
        req.params.id, { lat, lng }, recorded_at ? Date.parse(recorded_at) : undefined,
      );
      // The only ping that touches Postgres: a rider coming online may have orders waiting.
      if (cameOnline) await enqueue(ctx.db, 'rider_free', req.params.id);
      return { ok: true as const, moved };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      config: { auth: riders },
      schema: {
        tags: ['Riders'],
        summary: 'Offers waiting for an answer',
        params: Params,
        response: {
          200: z.object({
            offers: z.array(
              z.object({
                offer_id: z.string(),
                order_id: z.string(),
                expires_at: z.string(),
                distance_m: z.number(),
                batched: z.boolean().describe('Fits the route the rider is already on.'),
                surge: z.number(),
                pickup: z.object({ name: z.string(), lat: z.number(), lng: z.number() }),
                dropoff: z.object({ lat: z.number(), lng: z.number(), address: z.string().nullable() }),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      requireSelfOrAdmin(req, req.params.id);
      if (!isId(req.params.id)) throw notFound('Rider');
      return { offers: await openOffers(ctx, req.params.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      config: { auth: riders },
      schema: {
        tags: ['Riders'],
        summary: 'Accept an offer (within 30 seconds)',
        description: 'Safe to retry: accepting an offer you already hold returns 200 again. A lost offer is a 409.',
        params: OfferParams,
        response: {
          200: z.object({
            offer_id: z.string(),
            order_id: z.string(),
            rider_id: z.string(),
            status: z.literal('ACCEPTED'),
            order: OrderSchema,
          }),
        },
      },
    },
    async (req, reply) => {
      const { id, offerId } = req.params;
      requireSelfOrAdmin(req, id);
      const { orderId, replayed } = await acceptOffer(ctx, id, offerId);
      if (replayed) reply.header('idempotent-replayed', 'true');
      return {
        offer_id: offerId,
        order_id: orderId,
        rider_id: id,
        status: 'ACCEPTED' as const,
        order: await viewOrder(ctx, await getOrder(ctx.db, orderId)),
      };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      config: { auth: riders },
      schema: {
        tags: ['Riders'],
        summary: 'Decline an offer, so it moves on without waiting 30 seconds',
        params: OfferParams,
        response: { 200: z.object({ offer_id: z.string(), order_id: z.string(), status: z.literal('DECLINED') }) },
      },
    },
    async (req) => {
      const { id, offerId } = req.params;
      requireSelfOrAdmin(req, id);
      const { orderId } = await declineOffer(ctx, id, offerId);
      return { offer_id: offerId, order_id: orderId, status: 'DECLINED' as const };
    },
  );

  app.get(
    '/api/riders/:id',
    {
      config: { auth: riders },
      schema: {
        tags: ['Riders'],
        summary: 'Rider state, and the best order for their stops',
        params: Params,
        response: {
          200: z.object({
            id: z.string(),
            name: z.string(),
            online: z.boolean(),
            seen_at: z.string().nullable(),
            location: z.object({ lat: z.number(), lng: z.number() }).nullable(),
            capacity: z.number(),
            load: z.number().describe('Accepted orders plus offers waiting for an answer.'),
            route: z.array(
              z.object({
                order_id: z.string(),
                kind: z.enum(['pickup', 'drop']),
                lat: z.number(),
                lng: z.number(),
                eta_seconds: z.number(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const { id } = req.params;
      requireSelfOrAdmin(req, id);
      const rider = isId(id)
        ? await ctx.db.one('SELECT r.id, u.name, r.capacity, r.load FROM riders r JOIN users u ON u.id = r.id WHERE r.id = $1', [id])
        : undefined;
      if (!rider) throw notFound('Rider');
      const [position, stops] = await Promise.all([ctx.locations.get(id), stopsByRider(ctx.db, [id])]);
      return {
        id,
        name: rider.name,
        online: position?.online ?? false,
        seen_at: position?.seenAt ? new Date(position.seenAt).toISOString() : null,
        location: position ? { lat: position.lat, lng: position.lng } : null,
        capacity: rider.capacity,
        load: rider.load,
        route: position
          ? planRoute(position, stops.get(id)!).stops.map((s) => ({
              order_id: s.orderId, kind: s.kind, ...s.point, eta_seconds: Math.round(s.arriveInS),
            }))
          : [],
      };
    },
  );
}
