import type { Context } from '../../context.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { Tx } from '../../lib/db.js';
import { isId } from '../../lib/ids.js';
import { addEvent, lockOrder } from '../orders/repo.js';
import { freeSlot } from '../orders/service.js';
import { dropJob, enqueue } from './queue.js';

export async function openOffers(ctx: Context, riderId: string) {
  const { rows } = await ctx.db.query(
    `SELECT f.id, f.order_id, f.distance_m, f.surge, f.batched, f.expires_at,
            u.name AS restaurant_name, r.lat, r.lng, o.drop_lat, o.drop_lng, o.drop_address
       FROM offers f
       JOIN orders o ON o.id = f.order_id
       JOIN restaurants r ON r.id = o.restaurant_id
       JOIN users u ON u.id = r.id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
      ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map((f) => ({
    offer_id: f.id as string,
    order_id: f.order_id as string,
    expires_at: (f.expires_at as Date).toISOString(),
    distance_m: f.distance_m as number,
    batched: f.batched as boolean,
    surge: f.surge as number,
    pickup: { name: f.restaurant_name as string, lat: f.lat as number, lng: f.lng as number },
    dropoff: { lat: f.drop_lat as number, lng: f.drop_lng as number, address: f.drop_address as string | null },
  }));
}

/** Locks the order first, then reads the offer, so accept, expiry and cancel take turns. */
async function lockOffer(tx: Tx, riderId: string, offerId: string) {
  const found = isId(offerId)
    ? (await tx.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId])).rows[0]
    : undefined;
  if (!found) throw notFound('Offer');
  const order = await lockOrder(tx, found.order_id);
  const offer = (
    await tx.query('SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id = $1 FOR UPDATE', [
      offerId,
    ])
  ).rows[0]!;
  return { order, status: offer.status as string, late: offer.late as boolean };
}

export async function acceptOffer(ctx: Context, riderId: string, offerId: string) {
  const result = await ctx.db.tx(async (tx) => {
    const { order, status, late } = await lockOffer(tx, riderId, offerId);
    // A retry after a lost response: the rider already has this order.
    if (status === 'ACCEPTED') return { orderId: order.id, replayed: true };
    if (status === 'EXPIRED' || (status === 'PENDING' && late)) {
      throw conflict('OFFER_EXPIRED', 'This offer was not accepted in time');
    }
    if (status !== 'PENDING' || order.status !== 'READY' || order.rider_id) {
      throw conflict('OFFER_CLOSED', 'This offer is no longer open', { offer_status: status });
    }
    // The slot was reserved when the offer was made, so the rider's load does not change here.
    await tx.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1`, [offerId]);
    await tx.query('UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1', [order.id, riderId]);
    await dropJob(tx, 'dispatch', order.id);
    await addEvent(tx, order.id, 'ASSIGNED', { role: 'rider', id: riderId });
    return { orderId: order.id, replayed: false };
  });
  if (!result.replayed) await ctx.bus.changed({ orderId: result.orderId, riderIds: [riderId] });
  return result;
}

export async function declineOffer(ctx: Context, riderId: string, offerId: string): Promise<{ orderId: string }> {
  return ctx.db.tx(async (tx) => {
    const { order, status } = await lockOffer(tx, riderId, offerId);
    if (status === 'DECLINED') return { orderId: order.id };
    if (status !== 'PENDING') throw conflict('OFFER_CLOSED', 'This offer is no longer open', { offer_status: status });
    await tx.query(`UPDATE offers SET status = 'DECLINED', responded_at = now() WHERE id = $1`, [offerId]);
    await freeSlot(tx, riderId);
    await enqueue(tx, 'dispatch', order.id);
    await addEvent(tx, order.id, 'OFFER_DECLINED', { role: 'rider', id: riderId });
    return { orderId: order.id };
  });
}

/** Ops tool: the rider accepted but cannot do it (phone died, flat tyre). Find someone else. */
export async function unassign(ctx: Context, adminId: string, orderId: string): Promise<void> {
  const riderId = await ctx.db.tx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'READY' || !order.rider_id) {
      throw conflict('NOT_REASSIGNABLE', 'Only an order that is assigned but not picked up can be reassigned');
    }
    await tx.query(`UPDATE offers SET status = 'RELEASED' WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]);
    await tx.query('UPDATE orders SET rider_id = NULL, assigned_at = NULL WHERE id = $1', [orderId]);
    await freeSlot(tx, order.rider_id);
    await enqueue(tx, 'dispatch', orderId);
    await addEvent(tx, orderId, 'UNASSIGNED', { role: 'admin', id: adminId }, { rider_id: order.rider_id });
    return order.rider_id;
  });
  await ctx.bus.changed({ orderId, riderIds: [riderId] });
}
