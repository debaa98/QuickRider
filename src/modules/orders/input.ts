import { z } from 'zod';

export const LatLng = {
  // Redis GEO (Web Mercator) cannot index points closer to the poles than this.
  lat: z.number().min(-85.05).max(85.05),
  lng: z.number().min(-180).max(180),
};

export const CreateOrderBody = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z
        .object({
          menu_item_id: z.string().optional(),
          name: z.string().trim().min(1).max(200).optional(),
          quantity: z.number().int().min(1).max(50).default(1),
          price: z
            .number()
            .min(0)
            .max(100_000)
            .optional()
            .describe('Unit price. Only used by eval restaurants, which have an open menu; otherwise the menu decides.'),
        })
        .refine((i) => i.menu_item_id || i.name, 'menu_item_id or name is required'),
    )
    .min(1)
    .max(50),
  dropoff: z
    .object({ ...LatLng, address: z.string().max(500).optional() })
    .optional()
    .describe("Defaults to the customer's saved address."),
  notes: z.string().max(500).optional(),
});
export type CreateOrderInput = z.infer<typeof CreateOrderBody>;

type Loose = Record<string, any>;
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);
const first = (o: Loose, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined);
/** Leaves out keys that are undefined so the schema's defaults and "required" errors still apply. */
const defined = (o: Loose) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function toPoint(v: unknown): Loose | undefined {
  if (!isObject(v)) return undefined;
  const lat = first(v, 'lat', 'latitude');
  const lng = first(v, 'lng', 'lon', 'long', 'longitude');
  if (lat === undefined && lng === undefined) return toPoint(first(v, 'location', 'coordinates'));
  return defined({ lat, lng, address: first(v, 'address', 'text', 'line1') });
}

/**
 * The brief fixes the endpoint but not the body's field names, so common spellings are mapped
 * onto the documented ones. This only renames; validation still happens on the result.
 */
export function normalizeOrderBody(body: unknown): unknown {
  if (!isObject(body)) return body;
  const dropRaw = first(
    body,
    'dropoff', 'drop', 'dropoff_location', 'drop_location', 'delivery_location', 'delivery_address', 'delivery',
    'customer_location', 'location', 'address',
  );
  const items = first(body, 'items', 'order_items', 'lines');
  return defined({
    restaurant_id: first(body, 'restaurant_id', 'restaurantId'),
    items: Array.isArray(items)
      ? items.map((i) => {
          if (typeof i === 'string') return { name: i };
          if (!isObject(i)) return i;
          return defined({
            menu_item_id: first(i, 'menu_item_id', 'menuItemId', 'item_id', 'id', 'sku')?.toString(),
            name: first(i, 'name', 'title', 'item'),
            quantity: first(i, 'quantity', 'qty', 'count'),
            price: first(i, 'price', 'unit_price', 'unitPrice'),
          });
        })
      : items,
    dropoff: isObject(dropRaw) ? (toPoint(dropRaw) ?? dropRaw) : toPoint(body),
    notes: first(body, 'notes', 'note', 'instructions'),
  });
}
