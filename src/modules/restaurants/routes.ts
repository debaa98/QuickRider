import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { requireSelfOrAdmin } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { isId, newId } from '../../lib/ids.js';

const MenuItem = z.object({ id: z.string(), name: z.string(), price: z.number(), available: z.boolean() });
const Restaurant = z.object({
  id: z.string(),
  name: z.string(),
  lat: z.number(),
  lng: z.number(),
  address: z.string().nullable(),
  prep_minutes: z.number(),
  auto_accept: z.boolean(),
});
const Params = z.object({ id: z.string() });
const anyone = ['customer', 'restaurant', 'rider', 'admin'] as const;

export function restaurantRoutes(app: App, ctx: Context) {
  const SELECT = `SELECT r.id, u.name, r.lat, r.lng, r.address, r.prep_minutes, r.auto_accept
                    FROM restaurants r JOIN users u ON u.id = r.id`;
  const find = async (id: string) => {
    const row = isId(id) ? await ctx.db.one<z.infer<typeof Restaurant>>(`${SELECT} WHERE r.id = $1`, [id]) : undefined;
    if (!row) throw notFound('Restaurant');
    return row;
  };
  const menuOf = async (id: string) =>
    (
      await ctx.db.query('SELECT id, name, price_cents, available FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id])
    ).rows.map((m) => ({ id: m.id, name: m.name, price: m.price_cents / 100, available: m.available }));

  app.get(
    '/api/restaurants',
    {
      config: { auth: anyone },
      schema: {
        tags: ['Restaurants'],
        summary: 'List restaurants',
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: { 200: z.object({ restaurants: z.array(Restaurant) }) },
      },
    },
    async (req) => ({
      restaurants: (
        await ctx.db.query<z.infer<typeof Restaurant>>(`${SELECT} ORDER BY r.id DESC LIMIT $1`, [req.query.limit])
      ).rows,
    }),
  );

  app.get(
    '/api/restaurants/:id',
    {
      config: { auth: anyone },
      schema: {
        tags: ['Restaurants'],
        summary: 'A restaurant and its menu',
        params: Params,
        response: { 200: Restaurant.extend({ menu: z.array(MenuItem) }) },
      },
    },
    async (req) => ({ ...(await find(req.params.id)), menu: await menuOf(req.params.id) }),
  );

  app.put(
    '/api/restaurants/:id/menu',
    {
      config: { auth: ['restaurant', 'admin'] },
      schema: {
        tags: ['Restaurants'],
        summary: 'Replace the menu',
        description: 'Orders already placed keep the prices they were placed at.',
        params: Params,
        body: z.object({
          items: z
            .array(
              z.object({
                name: z.string().trim().min(1).max(200),
                price: z.number().min(0).max(100_000),
                available: z.boolean().default(true),
              }),
            )
            .max(500)
            .refine((items) => new Set(items.map((i) => i.name.toLowerCase())).size === items.length, 'names must be unique'),
        }),
        response: { 200: z.object({ menu: z.array(MenuItem) }) },
      },
    },
    async (req) => {
      requireSelfOrAdmin(req, req.params.id);
      const { id } = await find(req.params.id);
      await ctx.db.tx(async (tx) => {
        const names = req.body.items.map((i) => i.name.toLowerCase());
        await tx.query('DELETE FROM menu_items WHERE restaurant_id = $1 AND NOT lower(name) = ANY($2::text[])', [id, names]);
        for (const item of req.body.items) {
          await tx.query(
            `INSERT INTO menu_items (id, restaurant_id, name, price_cents, available) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (restaurant_id, lower(name)) DO UPDATE
               SET name = EXCLUDED.name, price_cents = EXCLUDED.price_cents, available = EXCLUDED.available`,
            [newId(), id, item.name, Math.round(item.price * 100), item.available],
          );
        }
      });
      return { menu: await menuOf(id) };
    },
  );
}
