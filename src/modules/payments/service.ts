import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { conflict, unprocessable } from '../../lib/errors.js';
import { addEvent, lockOrder } from '../orders/repo.js';
import { promisedAt } from '../tracking/eta.js';

export const PaymentEvent = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1),
  data: z.object({ order_id: z.string(), amount: z.number().min(0) }),
});
export type PaymentEvent = z.infer<typeof PaymentEvent>;

export type Outcome =
  | 'APPLIED'
  /** The order was cancelled before the money arrived. */
  | 'REFUND_DUE'
  /** A second, separate payment for an order that is already paid. */
  | 'ALREADY_PAID';

/** Applies a verified payment.succeeded event exactly once, however often it is delivered. */
export async function applyPayment(ctx: Context, event: PaymentEvent) {
  const cents = Math.round(event.data.amount * 100);
  const payloadHash = createHash('sha256').update(`${event.type}|${event.data.order_id}|${cents}`).digest('hex');

  const result = await ctx.db.tx(async (tx) => {
    const order = await lockOrder(tx, event.data.order_id);

    // Claim the event id. A parallel delivery of the same event waits here for our commit.
    const claimed = await tx.query(
      `INSERT INTO payment_events (event_id, type, order_id, amount_cents, payload_hash, outcome)
       VALUES ($1, $2, $3, $4, $5, 'APPLIED') ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.type, order.id, cents, payloadHash],
    );
    if (claimed.rowCount === 0) {
      const seen = (await tx.query('SELECT payload_hash, outcome FROM payment_events WHERE event_id = $1', [event.id]))
        .rows[0]!;
      if (seen.payload_hash !== payloadHash) {
        throw conflict('EVENT_ID_REUSED', 'This event id was already processed with different content');
      }
      return { duplicate: true, outcome: seen.outcome as Outcome, status: order.status, orderId: order.id };
    }
    // Rolls the claim back too, so a corrected event can still be processed.
    if (cents !== order.total_cents) {
      throw unprocessable('AMOUNT_MISMATCH', 'The amount paid does not match the order total', {
        expected: order.total_cents / 100,
        received: cents / 100,
      });
    }

    let outcome: Outcome = 'APPLIED';
    let status = order.status;
    if (order.status === 'CANCELLED') {
      outcome = 'REFUND_DUE';
      await tx.query(`UPDATE orders SET payment_status = 'REFUND_DUE', paid_at = COALESCE(paid_at, now()) WHERE id = $1`, [
        order.id,
      ]);
    } else if (order.payment_status === 'PAID') {
      outcome = 'ALREADY_PAID';
    } else {
      status = order.auto_accept ? 'ACCEPTED' : 'PLACED';
      // The delivery promise starts when the kitchen can start, not while we wait for money.
      const promise = promisedAt(
        { lat: order.restaurant_lat, lng: order.restaurant_lng },
        { lat: order.drop_lat, lng: order.drop_lng },
        order.prep_minutes,
      );
      await tx.query(
        `UPDATE orders SET payment_status = 'PAID', paid_at = now(), promised_at = $2, status = $3,
                accepted_at = CASE WHEN $3 = 'ACCEPTED' THEN now() END
          WHERE id = $1`,
        [order.id, promise, status],
      );
    }
    if (outcome !== 'APPLIED') {
      await tx.query('UPDATE payment_events SET outcome = $2 WHERE event_id = $1', [event.id, outcome]);
    }
    await addEvent(tx, order.id, outcome === 'APPLIED' ? 'PAID' : `PAYMENT_${outcome}`, { role: 'payments' }, {
      event_id: event.id, amount: cents / 100,
    });
    if (outcome === 'APPLIED' && status === 'ACCEPTED') await addEvent(tx, order.id, 'ACCEPTED', { role: 'system' });
    return { duplicate: false, outcome, status, orderId: order.id };
  });
  if (!result.duplicate) await ctx.bus.changed({ orderId: result.orderId });
  return result;
}
