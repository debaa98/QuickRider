import type { Point } from '../../lib/geo.js';
import type { Signal } from '../riders/locationStore.js';
import { planRoute, type Stop, travelSeconds } from '../tracking/eta.js';

/** How much closer (or further) a rider counts as being, compared with an idle one. */
const BATCH_BONUS_M = 750;
const OFF_ROUTE_PENALTY_M = 750;
/** A second order must not hold anyone's food back by more than this. */
const MAX_BATCH_DELAY_S = 8 * 60;
/** Extra riding that is always fine, for deliveries that are short to begin with. */
const SMALL_DETOUR_S = 3 * 60;

export interface Candidate {
  id: string;
  distanceM: number;
  signal: Signal;
  /** Where the rider is and what they already have to do. */
  position: Point;
  stops: Stop[];
}
export interface Ranked extends Candidate {
  batched: boolean;
  score: number;
}

/**
 * Can this order ride along with what the rider already carries? Yes when doing both trips
 * together saves at least half of the second trip and delays no customer too much.
 */
export function fitsRoute(position: Point, current: Stop[], pickup: Point, drop: Point): boolean {
  if (current.length === 0) return false;
  const NEW = 'new';
  const before = planRoute(position, current);
  const after = planRoute(position, [
    ...current,
    { orderId: NEW, kind: 'pickup', point: pickup },
    { orderId: NEW, kind: 'drop', point: drop },
  ]);
  const detour = after.travelS - before.travelS;
  if (detour > Math.max(SMALL_DETOUR_S, travelSeconds(pickup, drop) / 2)) return false;

  const dropTime = (route: typeof before, orderId: string) =>
    route.stops.find((s) => s.orderId === orderId && s.kind === 'drop')!.arriveInS;
  const direct = travelSeconds(position, pickup) + travelSeconds(pickup, drop);
  if (dropTime(after, NEW) - direct > MAX_BATCH_DELAY_S) return false;
  return current
    .filter((s) => s.kind === 'drop')
    .every((s) => dropTime(after, s.orderId) - dropTime(before, s.orderId) <= MAX_BATCH_DELAY_S);
}

/**
 * Nearest first, with two adjustments for riders who are already busy: one already going the
 * same way is worth a short walk past an idle rider, one going elsewhere is worth avoiding.
 * The busier the area, the more batching is favoured.
 *
 * Riders we are still hearing from come before riders who went quiet: an offer to a phone that
 * is gone costs the order 30 seconds.
 */
export function rank(candidates: Candidate[], pickup: Point, drop: Point, surge: number): Ranked[] {
  return candidates
    .map((c) => {
      const batched = fitsRoute(c.position, c.stops, pickup, drop);
      const adjustment = c.stops.length === 0 ? 0 : batched ? -BATCH_BONUS_M * surge : OFF_ROUTE_PENALTY_M;
      return { ...c, batched, score: c.distanceM + adjustment };
    })
    .sort((a, b) => a.signal - b.signal || a.score - b.score);
}
