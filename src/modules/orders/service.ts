import { createHash } from 'node:crypto';
import type { Context } from '../../context.js';
import type { Actor } from '../../lib/auth.js';
import type { Tx } from '../../lib/db.js';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { isId, newId } from '../../lib/ids.js';
import { dropJob, enqueue } from '../dispatch/queue.js';
import { promisedAt } from '../tracking/eta.js';
import type { CreateOrderInput } from './input.js';
import { addEvent, findOrders, getOrder, lockOrder, type OrderRow } from './repo.js';
import { type Status, transitionError } from './stateMachine.js';

/** Used when an eval restaurant is asked for something without a price. */
const OPEN_MENU_DEFAULT_CENTS = 100_00;

export async function createOrder(
  ctx: Context,
  customer: Actor,
  key: string,
  input: CreateOrderInput,
): Promise<{ order: OrderRow; replayed: boolean }> {
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const existing = () =>
    findOrders(ctx.db, 'WHERE o.customer_id = $1 AND o.idempotency_key = $2', [customer.id, key]).then((r) => r[0]);
  const replay = (order: OrderRow) => {
    if (order.request_hash !== requestHash) {
      throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
    }
    return { order, replayed: true };
  };

  // Checked before pricing: a retry must get its order back even if the menu changed since.
  const earlier = await existing();
  if (earlier) return replay(earlier);

  const { items, totalCents, restaurant } = await priceItems(ctx, input);
  const drop = input.dropoff ?? (await savedAddress(ctx, customer.id));
  const id = newId();

  const created = await ctx.db.tx(async (tx) => {
    // Two identical requests can race to here. The unique constraint lets one insert; the
    // other waits for it, inserts nothing, and returns the winner's order below.
    const inserted = await tx.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total_cents, drop_lat, drop_lng, drop_address,
                           notes, idempotency_key, request_hash, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT ON CONSTRAINT orders_idempotency DO NOTHING`,
      [
        id, customer.id, input.restaurant_id, JSON.stringify(items), totalCents, drop.lat, drop.lng,
        drop.address ?? null, input.notes ?? null, key, requestHash,
        promisedAt(restaurant, drop, restaurant.prep_minutes),
      ],
    );
    if (inserted.rowCount === 0) return false;
    await addEvent(tx, id, 'PLACED', customer, { total: totalCents / 100 });
    return true;
  });
  if (!created) return replay((await existing())!);
  return { order: await getOrder(ctx.db, id), replayed: false };
}

async function priceItems(ctx: Context, input: CreateOrderInput) {
  const restaurant = isId(input.restaurant_id)
    ? await ctx.db.one('SELECT id, lat, lng, prep_minutes, open_menu FROM restaurants WHERE id = $1', [
        input.restaurant_id,
      ])
    : undefined;
  if (!restaurant) throw notFound('Restaurant');
  const menu = (
    await ctx.db.query('SELECT id, name, price_cents, available FROM menu_items WHERE restaurant_id = $1', [
      restaurant.id,
    ])
  ).rows;

  let totalCents = 0;
  const items = input.items.map((item) => {
    const onMenu = menu.find((m) =>
      item.menu_item_id ? m.id === item.menu_item_id : m.name.toLowerCase() === item.name!.toLowerCase(),
    );
    if (onMenu && !onMenu.available) throw unprocessable('ITEM_UNAVAILABLE', `${onMenu.name} is not available`);
    let cents: number;
    if (restaurant.open_menu) {
      cents = item.price !== undefined ? Math.round(item.price * 100) : (onMenu?.price_cents ?? OPEN_MENU_DEFAULT_CENTS);
    } else {
      // Never trust a price from the client.
      if (!onMenu) throw unprocessable('ITEM_NOT_ON_MENU', `"${item.name ?? item.menu_item_id}" is not on the menu`);
      cents = onMenu.price_cents;
    }
    totalCents += cents * item.quantity;
    return {
      menu_item_id: onMenu?.id ?? null,
      name: onMenu?.name ?? item.name ?? item.menu_item_id!,
      quantity: item.quantity,
      price: cents / 100,
    };
  });
  return { items, totalCents, restaurant: restaurant as { id: string; lat: number; lng: number; prep_minutes: number } };
}

async function savedAddress(ctx: Context, customerId: string) {
  const c = await ctx.db.one('SELECT default_lat, default_lng, default_address FROM customers WHERE id = $1', [
    customerId,
  ]);
  if (c?.default_lat == null) throw badRequest('DROPOFF_REQUIRED', 'Send dropoff.lat and dropoff.lng');
  return { lat: c.default_lat as number, lng: c.default_lng as number, address: c.default_address as string | null };
}

/** Who may read an order: its customer, its restaurant, its rider (or the rider being asked), admins. */
export async function assertCanSee(ctx: Context, actor: Actor, order: OrderRow): Promise<void> {
  if (actor.role === 'admin') return;
  if ([order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id)) return;
  if (actor.role === 'rider') {
    const offer = await ctx.db.one(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now()`,
      [order.id, actor.id],
    );
    if (offer) return;
  }
  throw forbidden('This order belongs to someone else');
}

export async function changeStatus(
  ctx: Context,
  actor: Actor,
  orderId: string,
  to: Status,
  reason?: string,
): Promise<OrderRow> {
  const touchedRiders = await ctx.db.tx(async (tx) => {
    const order = await lockOrder(tx, orderId);
    await assertParty(actor, order);

    // A paid order is accepted automatically, so the restaurant's own ACCEPTED arrives
    // second. Take it, once, as the kitchen confirming it has seen the order.
    if (to === 'ACCEPTED' && order.status === 'ACCEPTED' && !order.confirmed_at && actor.role !== 'customer') {
      await tx.query('UPDATE orders SET confirmed_at = now() WHERE id = $1', [order.id]);
      await addEvent(tx, order.id, 'CONFIRMED', actor);
      return [];
    }

    const refused = transitionError(order.status, to, actor.role);
    if (refused) throw refused;

    switch (to) {
      case 'ACCEPTED':
        if (order.payment_status !== 'PAID') {
          throw conflict('PAYMENT_REQUIRED', 'The order can only be accepted after its payment succeeded');
        }
        await tx.query(
          `UPDATE orders SET status = 'ACCEPTED', accepted_at = now(), confirmed_at = now() WHERE id = $1`,
          [order.id],
        );
        break;
      case 'READY':
        await tx.query(`UPDATE orders SET status = 'READY', ready_at = now() WHERE id = $1`, [order.id]);
        // Same transaction: the order is READY if and only if a worker will look for a rider.
        await enqueue(tx, 'dispatch', order.id);
        break;
      case 'PICKED_UP':
        if (!order.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
        await tx.query(`UPDATE orders SET status = 'PICKED_UP', picked_up_at = now() WHERE id = $1`, [order.id]);
        break;
      case 'DELIVERED':
        await tx.query(`UPDATE orders SET status = 'DELIVERED', delivered_at = now() WHERE id = $1`, [order.id]);
        await freeSlot(tx, order.rider_id!);
        break;
      case 'CANCELLED':
        return cancelLocked(tx, order, actor, reason);
      default:
        throw new Error(`unreachable target ${to}`);
    }
    await addEvent(tx, order.id, to, actor);
    return [order.rider_id];
  });
  await ctx.bus.changed({ orderId, riderIds: touchedRiders });
  return getOrder(ctx.db, orderId);
}

function assertParty(actor: Actor, order: OrderRow) {
  if (actor.role === 'admin') return;
  const owner = { customer: order.customer_id, restaurant: order.restaurant_id, rider: order.rider_id }[actor.role];
  if (owner !== actor.id) throw forbidden('This order belongs to someone else');
}

/** Cancels an order whose row is already locked. Returns the riders whose work changed. */
export async function cancelLocked(
  tx: Tx,
  order: OrderRow,
  actor: { role: string; id?: string },
  reason?: string,
): Promise<string[]> {
  await tx.query(
    `UPDATE orders SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3,
            rider_id = NULL, payment_status = CASE payment_status WHEN 'PAID' THEN 'REFUND_DUE' ELSE payment_status END
      WHERE id = $1`,
    [order.id, actor.role, reason ?? null],
  );
  // Take back whatever dispatch had handed out: an open offer or an accepted one.
  const { rows } = await tx.query(
    `UPDATE offers SET status = CASE status WHEN 'PENDING' THEN 'REVOKED' ELSE 'RELEASED' END, responded_at = now()
      WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED') RETURNING rider_id`,
    [order.id],
  );
  const riders = rows.map((r) => r.rider_id as string);
  for (const riderId of riders) await freeSlot(tx, riderId);
  await dropJob(tx, 'dispatch', order.id);
  await addEvent(tx, order.id, 'CANCELLED', actor, { reason: reason ?? null, was: order.status });
  return riders;
}

/** Gives a rider one slot back and lets a worker offer it to whoever has waited longest. */
export async function freeSlot(tx: Tx, riderId: string): Promise<void> {
  await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
  await enqueue(tx, 'rider_free', riderId);
}
