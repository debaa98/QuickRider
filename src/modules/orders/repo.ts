import type { Queryable, Row } from '../../lib/db.js';
import { isId } from '../../lib/ids.js';
import { notFound } from '../../lib/errors.js';
import type { Stop } from '../tracking/eta.js';
import type { Status } from './stateMachine.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE';
  items: { menu_item_id: string | null; name: string; quantity: number; price: number }[];
  total_cents: number;
  drop_lat: number;
  drop_lng: number;
  drop_address: string | null;
  notes: string | null;
  request_hash: string;
  dispatch_round: number;
  placed_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  confirmed_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  promised_at: Date;
  // From the restaurant.
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  prep_minutes: number;
  auto_accept: boolean;
  rider_name: string | null;
}

const SELECT_ORDER = `
  SELECT o.*, u.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         r.prep_minutes, r.auto_accept, ru.name AS rider_name
  FROM orders o
  JOIN restaurants r ON r.id = o.restaurant_id
  JOIN users u ON u.id = o.restaurant_id
  LEFT JOIN users ru ON ru.id = o.rider_id`;

export async function findOrders(q: Queryable, where: string, values: unknown[]): Promise<OrderRow[]> {
  return (await q.query(`${SELECT_ORDER} ${where}`, values)).rows as unknown as OrderRow[];
}

export async function getOrder(q: Queryable, id: string): Promise<OrderRow> {
  const order = isId(id) ? (await findOrders(q, 'WHERE o.id = $1', [id]))[0] : undefined;
  if (!order) throw notFound('Order');
  return order;
}

/**
 * Every change to an order starts here. Lock order is always order, then rider, so two
 * transactions can never wait on each other.
 */
export async function lockOrder(tx: Queryable, id: string): Promise<OrderRow> {
  const order = isId(id) ? (await findOrders(tx, 'WHERE o.id = $1 FOR UPDATE OF o', [id]))[0] : undefined;
  if (!order) throw notFound('Order');
  return order;
}

export async function addEvent(
  q: Queryable,
  orderId: string,
  type: string,
  actor: { role: string; id?: string | null },
  data: Row = {},
) {
  await q.query('INSERT INTO order_events (order_id, type, actor_role, actor_id, data) VALUES ($1, $2, $3, $4, $5)', [
    orderId, type, actor.role, actor.id ?? null, JSON.stringify(data),
  ]);
}

/** What each rider still has to pick up and drop, optionally counting offers not yet answered. */
export async function stopsByRider(
  q: Queryable,
  riderIds: string[],
  includeOffers = false,
): Promise<Map<string, Stop[]>> {
  const result = new Map<string, Stop[]>(riderIds.map((id) => [id, []]));
  if (riderIds.length === 0) return result;
  const { rows } = await q.query(
    `SELECT o.rider_id, o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.rider_id = ANY($1::uuid[]) AND o.status IN ('READY', 'PICKED_UP')
     ${
       includeOffers
         ? `UNION ALL
            SELECT f.rider_id, o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng
              FROM offers f JOIN orders o ON o.id = f.order_id JOIN restaurants r ON r.id = o.restaurant_id
             WHERE f.rider_id = ANY($1::uuid[]) AND f.status = 'PENDING'`
         : ''
     }`,
    [riderIds],
  );
  for (const row of rows) {
    const stops = result.get(row.rider_id)!;
    if (row.status === 'READY') stops.push({ orderId: row.id, kind: 'pickup', point: { lat: row.lat, lng: row.lng } });
    stops.push({ orderId: row.id, kind: 'drop', point: { lat: row.drop_lat, lng: row.drop_lng } });
  }
  return result;
}
