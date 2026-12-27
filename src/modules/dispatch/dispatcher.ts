import type { Context } from '../../context.js';
import { distanceM, type Point } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';
import { addEvent, lockOrder, type OrderRow, stopsByRider } from '../orders/repo.js';
import { cancelLocked, freeSlot } from '../orders/service.js';
import { enqueue } from './queue.js';
import { type Ranked, rank } from './ranking.js';
import { measureSurge, waitingNear } from './surge.js';

const SYSTEM = { role: 'system' };
/** After every rider in reach has passed on an order, wait a little before asking them again. */
const NEW_ROUND_PAUSE_MS = 5_000;

export type DispatchResult =
  /** `cancelled` when this very step gave up on the order. */
  | { state: 'closed'; cancelled?: boolean }
  | { state: 'offered'; riderId: string }
  | { state: 'waiting'; retryInMs: number };

/**
 * Moves one READY order one step forward. Safe to run any number of times, in parallel, from
 * any process: every decision is re-checked under the order's row lock before it is written.
 */
export async function dispatchOrder(ctx: Context, orderId: string): Promise<DispatchResult> {
  const step = await openStep(ctx, orderId);
  if ('state' in step) {
    if (step.state === 'closed' && step.cancelled) await ctx.bus.changed({ orderId });
    return step;
  }
  const order = step;

  const pickup = { lat: order.restaurant_lat, lng: order.restaurant_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const surge = await measureSurge(ctx, pickup);
  const { candidates, passedOn } = await findCandidates(ctx, order, pickup, drop, surge.radius_m, surge.level);

  for (const rider of candidates) {
    const result = await offerTo(ctx, order, rider, surge.level);
    if (result === 'offered') return { state: 'offered', riderId: rider.id };
    if (result === 'order_changed') return { state: 'waiting', retryInMs: 100 };
    // 'rider_full': a parallel dispatch took the last slot. Try the next nearest.
  }

  if (passedOn > 0) {
    // Everyone free has already said no or let it expire: start over with a clean slate.
    await ctx.db.query('UPDATE orders SET dispatch_round = dispatch_round + 1 WHERE id = $1 AND dispatch_round = $2', [
      order.id, order.dispatch_round,
    ]);
    return { state: 'waiting', retryInMs: NEW_ROUND_PAUSE_MS };
  }
  // Nobody free. A rider becoming free triggers `rider_free`; this retry is the safety net.
  const waitedMs = Date.now() - order.ready_at!.getTime();
  return { state: 'waiting', retryInMs: Math.min(5_000, Math.max(1_000, waitedMs / 10)) };
}

/** Under lock: is there anything to do for this order? Expires an unanswered offer on the way. */
async function openStep(ctx: Context, orderId: string): Promise<OrderRow | DispatchResult> {
  return ctx.db.tx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'READY' || order.rider_id) return { state: 'closed' };

    const open = (
      await tx.query(
        `SELECT id, rider_id, extract(epoch FROM expires_at - clock_timestamp()) * 1000 AS ms_left
           FROM offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
        [orderId],
      )
    ).rows[0];
    if (open && Number(open.ms_left) > 0) {
      return { state: 'waiting', retryInMs: Math.max(50, Number(open.ms_left)) };
    }
    if (open) {
      await tx.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [open.id]);
      await freeSlot(tx, open.rider_id);
      await addEvent(tx, orderId, 'OFFER_EXPIRED', SYSTEM, { rider_id: open.rider_id });
    }

    const waitedMinutes = (Date.now() - order.ready_at!.getTime()) / 60_000;
    if (waitedMinutes > ctx.config.DISPATCH_GIVE_UP_MINUTES) {
      // Cold food helps nobody: cancel, flag the refund, and tell the customer.
      await cancelLocked(tx, order, SYSTEM, 'No rider was available');
      return { state: 'closed', cancelled: true };
    }
    return order;
  });
}

async function findCandidates(
  ctx: Context,
  order: OrderRow,
  pickup: Point,
  drop: Point,
  radiusM: number,
  surge: number,
): Promise<{ candidates: Ranked[]; passedOn: number }> {
  const asked = new Set(
    (
      await ctx.db.query('SELECT rider_id FROM offers WHERE order_id = $1 AND round = $2', [
        order.id, order.dispatch_round,
      ])
    ).rows.map((r) => r.rider_id as string),
  );

  // Look at the closest riders first and only widen the page if all of them are busy.
  for (const page of [100, 2_000]) {
    const nearby = await ctx.locations.nearest(pickup, radiusM, page);
    if (nearby.length === 0) break;
    const withRoom = new Set(
      (
        await ctx.db.query('SELECT id FROM riders WHERE id = ANY($1::uuid[]) AND load < capacity', [
          nearby.map((r) => r.id),
        ])
      ).rows.map((r) => r.id as string),
    );
    const free = nearby.filter((r) => withRoom.has(r.id));
    if (free.length === 0) continue;
    const eligible = free.filter((r) => !asked.has(r.id));
    if (eligible.length === 0 && page === 100) continue;
    // Route planning is only worth it for the closest ones; riders we hear from first.
    const shortlist = eligible.sort((a, b) => a.signal - b.signal).slice(0, 50);
    const stops = await stopsByRider(ctx.db, shortlist.map((r) => r.id), true);
    const candidates = rank(
      shortlist.map((r) => ({ ...r, position: { lat: r.lat, lng: r.lng }, stops: stops.get(r.id)! })),
      pickup, drop, surge,
    );
    return { candidates, passedOn: free.length - eligible.length };
  }
  return { candidates: [], passedOn: 0 };
}

/** The one place an offer is created. Reserves the rider's slot in the same transaction. */
async function offerTo(
  ctx: Context,
  seen: OrderRow,
  rider: Ranked,
  surge: number,
): Promise<'offered' | 'rider_full' | 'order_changed'> {
  return ctx.db.tx(async (tx) => {
    const order = await lockOrder(tx, seen.id);
    if (order.status !== 'READY' || order.rider_id || order.dispatch_round !== seen.dispatch_round) {
      return 'order_changed';
    }
    const open = await tx.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [order.id]);
    if (open.rowCount) return 'order_changed';

    // Parallel dispatches for the same rider queue up on this row; each sees the latest load.
    const reserved = await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [rider.id]);
    if (reserved.rowCount === 0) return 'rider_full';

    const { rows } = await tx.query<{ expires_at: Date }>(
      `INSERT INTO offers (id, order_id, rider_id, round, distance_m, surge, batched, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8)) RETURNING expires_at`,
      [
        newId(), order.id, rider.id, order.dispatch_round, Math.round(rider.distanceM), surge, rider.batched,
        ctx.config.OFFER_TTL_SECONDS,
      ],
    );
    await enqueue(tx, 'dispatch', order.id, rows[0]!.expires_at);
    await addEvent(tx, order.id, 'OFFERED', SYSTEM, {
      rider_id: rider.id, distance_m: Math.round(rider.distanceM), batched: rider.batched, surge,
    });
    return 'offered';
  });
}

/**
 * A rider has room again. Hand it to the order that has waited longest, rather than to
 * whichever order happens to retry first.
 */
export async function serveFreeRider(ctx: Context, riderId: string): Promise<void> {
  const position = await ctx.locations.get(riderId);
  if (!position?.online) return;
  const rider = await ctx.db.one<{ free: number }>('SELECT capacity - load AS free FROM riders WHERE id = $1', [riderId]);
  let free = rider?.free ?? 0;
  if (free <= 0) return;

  const reach = ctx.config.DISPATCH_MAX_RADIUS_M;
  const waiting = (await waitingNear(ctx, position, reach, 20)).filter((o) => distanceM(position, o) <= reach);
  // Orders this rider already passed on are left to their own retry, which waits a moment.
  const passed = new Set(
    (
      await ctx.db.query('SELECT order_id FROM offers WHERE rider_id = $1 AND order_id = ANY($2::uuid[])', [
        riderId, waiting.map((o) => o.id),
      ])
    ).rows.map((r) => r.order_id as string),
  );
  for (const order of waiting.filter((o) => !passed.has(o.id)).slice(0, 5)) {
    const result = await dispatchOrder(ctx, order.id);
    if (result.state === 'offered' && result.riderId === riderId && --free === 0) return;
  }
}
