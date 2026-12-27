import { distanceM, type Point } from '../../lib/geo.js';
import type { Status } from '../orders/stateMachine.js';

// City riding: 22 km/h average, and roads are about 35% longer than the straight line.
const SPEED_MPS = 22 / 3.6;
const ROAD_FACTOR = 1.35;
const PICKUP_SECONDS = 90;
const HANDOVER_SECONDS = 90;
/** Allowances for steps that have not started yet. */
const MATCH_SECONDS = 60;
const APPROACH_SECONDS = 300;
/** Slack added to the first estimate before we call it a promise. */
const PROMISE_BUFFER_SECONDS = 300;

export const travelSeconds = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;

export interface Stop {
  orderId: string;
  kind: 'pickup' | 'drop';
  point: Point;
}
export interface Route {
  stops: (Stop & { arriveInS: number })[];
  travelS: number;
}

/**
 * Shortest order in which to visit the stops, always collecting an order before dropping it.
 * Exhaustive while that is cheap (3 whole orders); nearest-next beyond that.
 */
export function planRoute(start: Point, stops: Stop[]): Route {
  const mustPickUp = new Set(stops.filter((s) => s.kind === 'pickup').map((s) => s.orderId));
  const ready = (s: Stop, done: Set<string>) =>
    s.kind === 'pickup' || !mustPickUp.has(s.orderId) || done.has(s.orderId);

  let best: { order: Stop[]; travel: number } | undefined;
  const visit = (at: Point, left: Stop[], done: Set<string>, order: Stop[], travel: number) => {
    if (best && travel >= best.travel) return;
    if (left.length === 0) {
      best = { order, travel };
      return;
    }
    let options = left.filter((s) => ready(s, done));
    if (stops.length > 6) {
      options = [options.reduce((a, b) => (distanceM(at, a.point) <= distanceM(at, b.point) ? a : b))];
    }
    for (const s of options) {
      visit(
        s.point,
        left.filter((x) => x !== s),
        s.kind === 'pickup' ? new Set(done).add(s.orderId) : done,
        [...order, s],
        travel + travelSeconds(at, s.point),
      );
    }
  };
  visit(start, stops, new Set(), [], 0);

  let at = start;
  let clock = 0;
  const plan = best as unknown as { order: Stop[]; travel: number };
  const timed = plan.order.map((s) => {
    clock += travelSeconds(at, s.point);
    const arriveInS = clock;
    clock += s.kind === 'pickup' ? PICKUP_SECONDS : HANDOVER_SECONDS;
    at = s.point;
    return { ...s, arriveInS };
  });
  return { stops: timed, travelS: plan.travel };
}

export interface EtaInput {
  orderId: string;
  status: Status;
  restaurant: Point;
  drop: Point;
  prepMinutes: number;
  acceptedAt: Date | null;
  pickedUpAt: Date | null;
  /** Everything the assigned rider still has to do, this order included. */
  riderStops: Stop[];
  riderPosition: Point | null;
}

/** Seconds until the food reaches the customer; null once that will never happen. */
export function etaSeconds(o: EtaInput, now = Date.now()): number | null {
  if (o.status === 'CANCELLED') return null;
  if (o.status === 'DELIVERED') return 0;

  const lastLeg = travelSeconds(o.restaurant, o.drop);
  if (o.riderPosition && o.riderStops.length > 0) {
    const mine = planRoute(o.riderPosition, o.riderStops).stops.find(
      (s) => s.orderId === o.orderId && s.kind === 'drop',
    );
    if (mine) return Math.round(mine.arriveInS);
  }
  if (o.status === 'PICKED_UP') {
    // On the road but we do not know where: count down from the full trip, never below a minute.
    const elapsed = o.pickedUpAt ? (now - o.pickedUpAt.getTime()) / 1000 : 0;
    return Math.round(Math.max(60, lastLeg - elapsed));
  }

  const fromReady = MATCH_SECONDS + APPROACH_SECONDS + PICKUP_SECONDS + lastLeg;
  if (o.status === 'READY') return Math.round(fromReady);
  const prep = o.prepMinutes * 60;
  const cooked = o.acceptedAt ? (now - o.acceptedAt.getTime()) / 1000 : 0;
  // A kitchen past its time is assumed to need a couple more minutes, not zero.
  return Math.round(Math.max(120, prep - cooked) + fromReady);
}

/** The delivery time we commit to when an order is placed or paid. */
export function promisedAt(restaurant: Point, drop: Point, prepMinutes: number, from = Date.now()): Date {
  const eta = etaSeconds(
    {
      orderId: '', status: 'PLACED', restaurant, drop, prepMinutes,
      acceptedAt: null, pickedUpAt: null, riderStops: [], riderPosition: null,
    },
    from,
  )!;
  return new Date(from + (eta + PROMISE_BUFFER_SECONDS) * 1000);
}

/** The shape every API response and tracking event uses for an ETA. */
export function etaFields(seconds: number | null, now = Date.now()) {
  return {
    eta_seconds: seconds,
    eta_minutes: seconds === null ? null : Math.ceil(seconds / 60),
    eta_at: seconds === null ? null : new Date(now + seconds * 1000).toISOString(),
  };
}
