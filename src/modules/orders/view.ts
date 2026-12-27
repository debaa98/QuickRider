import { z } from 'zod';
import type { Context } from '../../context.js';
import type { RiderPosition } from '../riders/locationStore.js';
import { etaFields, etaSeconds, type Stop } from '../tracking/eta.js';
import { isTerminal, nextStatuses, STATUSES } from './stateMachine.js';
import { type OrderRow, stopsByRider } from './repo.js';

const time = z.string().nullable();

export const OrderSchema = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number().describe('Amount to pay. The payment webhook must carry exactly this amount.'),
  currency: z.string(),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  rider_id: z.string().nullable(),
  rider: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      online: z.boolean(),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
      seen_at: time,
    })
    .nullable(),
  items: z.array(
    z.object({
      menu_item_id: z.string().nullable(),
      name: z.string(),
      quantity: z.number(),
      price: z.number(),
    }),
  ),
  dropoff: z.object({ lat: z.number(), lng: z.number(), address: z.string().nullable() }),
  notes: z.string().nullable(),
  eta_seconds: z.number().nullable(),
  eta_minutes: z.number().nullable(),
  eta_at: time,
  promised_at: z.string(),
  allowed_next: z.array(z.enum(STATUSES)),
  cancelled_by: z.string().nullable(),
  cancel_reason: z.string().nullable(),
  placed_at: z.string(),
  paid_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
});
export type OrderView = z.infer<typeof OrderSchema>;

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function orderEta(o: OrderRow, position: RiderPosition | null, stops: Stop[], now = Date.now()) {
  return etaSeconds(
    {
      orderId: o.id,
      status: o.status,
      restaurant: { lat: o.restaurant_lat, lng: o.restaurant_lng },
      drop: { lat: o.drop_lat, lng: o.drop_lng },
      prepMinutes: o.prep_minutes,
      acceptedAt: o.accepted_at,
      pickedUpAt: o.picked_up_at,
      riderStops: stops,
      riderPosition: position,
    },
    now,
  );
}

/** Live rider data for an order; nothing is looked up once the order is over. */
export async function riderContext(ctx: Context, o: OrderRow) {
  if (!o.rider_id || isTerminal(o.status)) return { position: null, stops: [] };
  const [position, stops] = await Promise.all([
    ctx.locations.get(o.rider_id).catch(() => null),
    stopsByRider(ctx.db, [o.rider_id]),
  ]);
  return { position, stops: stops.get(o.rider_id)! };
}

export async function viewOrder(ctx: Context, o: OrderRow): Promise<OrderView> {
  const { position, stops } = await riderContext(ctx, o);
  const eta =
    o.status === 'DELIVERED'
      ? { eta_seconds: 0, eta_minutes: 0, eta_at: iso(o.delivered_at) }
      : etaFields(orderEta(o, position, stops));
  return {
    id: o.id,
    status: o.status,
    total: o.total_cents / 100,
    currency: 'INR',
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    restaurant_name: o.restaurant_name,
    rider_id: o.rider_id,
    rider: o.rider_id
      ? {
          id: o.rider_id,
          name: o.rider_name,
          online: position?.online ?? false,
          lat: position?.lat ?? null,
          lng: position?.lng ?? null,
          seen_at: position?.seenAt ? new Date(position.seenAt).toISOString() : null,
        }
      : null,
    items: o.items,
    dropoff: { lat: o.drop_lat, lng: o.drop_lng, address: o.drop_address },
    notes: o.notes,
    ...eta,
    promised_at: o.promised_at.toISOString(),
    allowed_next: [...nextStatuses(o.status)],
    cancelled_by: o.cancelled_by,
    cancel_reason: o.cancel_reason,
    placed_at: o.placed_at.toISOString(),
    paid_at: iso(o.paid_at),
    accepted_at: iso(o.accepted_at),
    ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at),
    picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at),
    cancelled_at: iso(o.cancelled_at),
  };
}
