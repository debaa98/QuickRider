import type { Context } from '../../context.js';
import { type Actor } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { etaFields } from '../tracking/eta.js';
import { findOrders, getOrder } from '../orders/repo.js';
import { assertCanSee } from '../orders/service.js';
import { isTerminal, type Status } from '../orders/stateMachine.js';
import { analyseDelay, REASON_FOR_CUSTOMER } from './delay.js';

export const STATUS_MEANING: Record<Status, string> = {
  PLACED: 'placed, and waiting for the payment or for the restaurant to accept it',
  ACCEPTED: 'accepted by the restaurant and being prepared',
  READY: 'cooked and waiting at the restaurant',
  PICKED_UP: 'with the rider and on the way',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

export interface OrderFacts {
  found: true;
  order_id: string;
  status: Status;
  status_meaning: string;
  payment_status: string;
  restaurant: string;
  total: number;
  rider_assigned: boolean;
  rider_name: string | null;
  rider_online: boolean | null;
  eta_minutes: number | null;
  promised_at: string;
  delivered_at: string | null;
  cancel_reason: string | null;
  is_late: boolean;
  late_by_minutes: number;
  delay_reason: string | null;
  delay_reason_text: string | null;
}
export type LookupResult = OrderFacts | { found: false };
export type Finding =
  | { tool: 'get_order'; input: { order_id: string }; result: LookupResult }
  | { tool: 'list_my_orders'; input: Record<string, never>; result: { orders: { order_id: string; status: Status; restaurant: string; placed_at: string }[] } };

/**
 * Every fact support can state comes from here. The tools carry the caller's identity
 * themselves: whatever the model is talked into asking for, it cannot reach another
 * customer's order.
 */
export class SupportTools {
  readonly findings: Finding[] = [];

  constructor(
    private readonly ctx: Context,
    private readonly actor: Actor,
  ) {}

  async getOrder(orderId: string): Promise<LookupResult> {
    const result = await this.lookUp(orderId);
    this.findings.push({ tool: 'get_order', input: { order_id: orderId }, result });
    return result;
  }

  async listMyOrders() {
    const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[this.actor.role];
    const rows = column
      ? await findOrders(this.ctx.db, `WHERE o.${column} = $1 ORDER BY o.placed_at DESC LIMIT 5`, [this.actor.id])
      : [];
    const result = {
      orders: rows.map((o) => ({
        order_id: o.id, status: o.status, restaurant: o.restaurant_name, placed_at: o.placed_at.toISOString(),
      })),
    };
    this.findings.push({ tool: 'list_my_orders', input: {}, result });
    return result;
  }

  private async lookUp(orderId: string): Promise<LookupResult> {
    let order;
    try {
      order = await getOrder(this.ctx.db, orderId);
      await assertCanSee(this.ctx, this.actor, order);
    } catch (err) {
      // "Not yours" and "does not exist" look the same, so support never confirms an order id.
      if (err instanceof AppError) return { found: false };
      throw err;
    }
    const { eta, position, report } = await analyseDelay(this.ctx, order);
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      status_meaning: STATUS_MEANING[order.status],
      payment_status: order.payment_status,
      restaurant: order.restaurant_name,
      total: order.total_cents / 100,
      rider_assigned: order.rider_id !== null,
      rider_name: order.rider_name,
      rider_online: position?.online ?? null,
      eta_minutes: isTerminal(order.status) ? null : etaFields(eta).eta_minutes,
      promised_at: order.promised_at.toISOString(),
      delivered_at: order.delivered_at?.toISOString() ?? null,
      cancel_reason: order.cancel_reason,
      is_late: report.is_late,
      late_by_minutes: report.is_late ? report.late_by_minutes : 0,
      delay_reason: report.reason,
      delay_reason_text: report.reason ? REASON_FOR_CUSTOMER[report.reason] : null,
    };
  }
}
