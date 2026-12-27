import type { Context } from '../../context.js';
import type { OrderRow } from '../orders/repo.js';
import { orderEta, riderContext } from '../orders/view.js';
import { travelSeconds } from '../tracking/eta.js';

export const DELAY_REASONS = [
  'AWAITING_PAYMENT',
  'RESTAURANT_SLOW_TO_ACCEPT',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDERS_NOT_ACCEPTING',
  'RIDER_SLOW_TO_PICKUP',
  'RIDER_OFFLINE',
  'BATCHED_DELIVERY',
  'SLOW_DELIVERY',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

type StageName = 'payment' | 'accept' | 'kitchen' | 'dispatch' | 'pickup' | 'delivery';
export interface Stage {
  stage: StageName;
  /** Seconds spent, still counting if the stage is not finished. */
  took_s: number;
  expected_s: number;
  finished: boolean;
}

export interface DelayFacts {
  order: OrderRow;
  etaSeconds: number | null;
  offersPassedOn: number;
  riderOnline: boolean | null;
  /** The rider is carrying, or was carrying, another order on the same trip. */
  batched: boolean;
}

export interface DelayReport {
  is_late: boolean;
  /** Positive: past the promise. Negative: minutes in hand. */
  late_by_minutes: number;
  /** What has cost the most time. Null when the order is on schedule. */
  reason: DelayReason | null;
  stages: Stage[];
}

const secondsBetween = (from: Date, to: Date | null, now: number) =>
  Math.max(0, Math.round(((to?.getTime() ?? now) - from.getTime()) / 1000));

/** Splits the order's life into stages and compares each with what it should have taken. */
export function stagesOf(o: OrderRow, now: number): Stage[] {
  const restaurant = { lat: o.restaurant_lat, lng: o.restaurant_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const plan: [StageName, Date | null, Date | null, number][] = [
    ['payment', o.placed_at, o.paid_at, 120],
    ['accept', o.paid_at, o.accepted_at, 180],
    ['kitchen', o.accepted_at, o.ready_at, o.prep_minutes * 60],
    ['dispatch', o.ready_at, o.assigned_at, 60],
    ['pickup', o.assigned_at, o.picked_up_at, 8 * 60],
    ['delivery', o.picked_up_at, o.delivered_at, travelSeconds(restaurant, drop) + 180],
  ];
  const end = o.cancelled_at?.getTime() ?? now;
  return plan
    .filter(([, from]) => from !== null)
    .map(([stage, from, to, expected]) => ({
      stage,
      took_s: secondsBetween(from!, to, end),
      expected_s: Math.round(expected),
      finished: to !== null,
    }));
}

/**
 * Classifies by evidence only: the stage with the largest overrun is to blame, and offers,
 * rider connectivity and batching decide between the possible causes inside that stage.
 */
export function classifyDelay(f: DelayFacts, now = Date.now()): DelayReport {
  const o = f.order;
  const stages = stagesOf(o, now);
  const arrival = o.delivered_at?.getTime() ?? (f.etaSeconds === null ? null : now + f.etaSeconds * 1000);
  const lateMs = arrival === null ? 0 : arrival - o.promised_at.getTime();
  const isLate = lateMs > 60_000;
  const report = { is_late: isLate, late_by_minutes: Math.round(lateMs / 60_000), stages };
  if (!isLate) return { ...report, reason: null };

  const worst = stages.reduce((a, b) => (b.took_s - b.expected_s > a.took_s - a.expected_s ? b : a));
  const onTheRoad = (slow: DelayReason): DelayReason =>
    f.riderOnline === false ? 'RIDER_OFFLINE' : f.batched ? 'BATCHED_DELIVERY' : slow;
  const reason: Record<StageName, DelayReason> = {
    payment: 'AWAITING_PAYMENT',
    accept: 'RESTAURANT_SLOW_TO_ACCEPT',
    kitchen: 'KITCHEN_DELAY',
    dispatch: f.offersPassedOn > 0 ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE',
    pickup: onTheRoad('RIDER_SLOW_TO_PICKUP'),
    delivery: onTheRoad('SLOW_DELIVERY'),
  };
  return { ...report, reason: reason[worst.stage] };
}

export async function analyseDelay(ctx: Context, order: OrderRow) {
  const [{ position, stops }, offers] = await Promise.all([
    riderContext(ctx, order),
    ctx.db.one(
      `SELECT count(*) FILTER (WHERE status IN ('EXPIRED', 'DECLINED')) AS passed_on,
              bool_or(batched) FILTER (WHERE status = 'ACCEPTED') AS batched
         FROM offers WHERE order_id = $1`,
      [order.id],
    ),
  ]);
  const eta = orderEta(order, position, stops);
  const report = classifyDelay({
    order,
    etaSeconds: eta,
    offersPassedOn: Number(offers?.passed_on ?? 0),
    riderOnline: position ? position.online : null,
    batched: offers?.batched === true || stops.some((s) => s.orderId !== order.id),
  });
  return { eta, position, report };
}

/** The same reasons in words a customer can use. No blame, no jargon, nothing we do not know. */
export const REASON_FOR_CUSTOMER: Record<DelayReason, string> = {
  AWAITING_PAYMENT: 'the payment took longer than usual to be confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_DELAY: 'the kitchen is taking longer than planned to prepare the food',
  NO_RIDER_AVAILABLE: 'all riders nearby are busy with other deliveries',
  RIDERS_NOT_ACCEPTING: 'it is taking longer than usual to find a rider who can take the order',
  RIDER_SLOW_TO_PICKUP: 'the rider is taking longer than expected to reach the restaurant',
  RIDER_OFFLINE: "we have lost contact with the rider's phone for the moment",
  BATCHED_DELIVERY: 'the rider is delivering another order on the same route',
  SLOW_DELIVERY: 'the ride to you is taking longer than expected',
};
