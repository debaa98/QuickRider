import type { Context } from '../../context.js';
import { boundingBox, type Point } from '../../lib/geo.js';

const MAX_SURGE = 2;

export interface Surge {
  /** 1 = enough riders. 2 = at least twice as many waiting orders as free rider slots. */
  level: number;
  waiting_orders: number;
  free_slots: number;
  online_riders: number;
  /** How far we look for riders at this level. */
  radius_m: number;
}

/** Orders waiting for a rider around a point, longest wait first. */
export async function waitingNear(ctx: Context, center: Point, radiusM: number, limit: number) {
  const box = boundingBox(center, radiusM);
  const { rows } = await ctx.db.query<{ id: string; lat: number; lng: number; dispatch_round: number }>(
    `SELECT o.id, r.lat, r.lng, o.dispatch_round
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND r.lat BETWEEN $1 AND $2 AND r.lng BETWEEN $3 AND $4
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.ready_at LIMIT $5`,
    [box.minLat, box.maxLat, box.minLng, box.maxLng, limit],
  );
  return rows;
}

/**
 * Demand against supply around a pickup point. When orders outnumber free slots dispatch
 * reacts: it searches wider (up to DISPATCH_MAX_RADIUS_M) and leans harder on batching.
 */
export async function measureSurge(ctx: Context, center: Point): Promise<Surge> {
  const base = ctx.config.DISPATCH_RADIUS_M;
  const [waiting, riders] = await Promise.all([
    waitingNear(ctx, center, base, 500),
    ctx.locations.nearest(center, base, 1_000),
  ]);
  const slots = await ctx.db.one<{ free: number }>(
    'SELECT COALESCE(sum(capacity - load), 0) AS free FROM riders WHERE id = ANY($1::uuid[])',
    [riders.map((r) => r.id)],
  );
  const free = Number(slots!.free);
  const ratio = free === 0 ? (waiting.length > 0 ? MAX_SURGE : 1) : waiting.length / free;
  const level = Math.round(Math.min(MAX_SURGE, Math.max(1, ratio)) * 10) / 10;
  return {
    level,
    waiting_orders: waiting.length,
    free_slots: free,
    online_riders: riders.length,
    radius_m: Math.max(base, Math.min(ctx.config.DISPATCH_MAX_RADIUS_M, Math.round(base * level))),
  };
}
