import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import type { Role } from '../../lib/auth.js';
import { offset, type Point } from '../../lib/geo.js';
import { newId } from '../../lib/ids.js';
import { LatLng } from '../orders/input.js';

const count = z.number().int().min(0).max(2_000).default(0);
const BENGALURU = { lat: 12.9716, lng: 77.5946 };
const MENU = [
  ['Margherita Pizza', 299_00],
  ['Paneer Tikka', 249_00],
  ['Veg Biryani', 199_00],
] as const;

const scatter = (center: Point, minM: number, maxM: number) =>
  offset(center, minM + Math.random() * (maxM - minM), Math.random() * 360);

/** Test hook: only registered when EVAL_HOOKS is on, because it hands out tokens to anyone. */
export function evalRoutes(app: App, ctx: Context) {
  app.post(
    '/api/eval/actors',
    {
      config: { auth: 'public', limit: 'evalHook' },
      schema: {
        tags: ['Test hooks'],
        summary: 'Create riders, restaurants and customers with tokens',
        description:
          'Restaurants sit exactly at `near` and have an open menu (any item name and price is accepted). Customers ' +
          'get a default address within 2 km. Riders start within 600 m of `near`; that position is a guess until ' +
          'their first ping, and riders who have pinged are always preferred.',
        body: z.object({
          riders: count,
          restaurants: count,
          customers: count,
          near: z.object(LatLng).default(BENGALURU),
          rider_capacity: z.number().int().min(1).max(10).default(2),
        }),
        response: {
          200: z.object({
            riders: z.array(z.object({ id: z.string(), token: z.string(), capacity: z.number() })),
            restaurants: z.array(z.object({ id: z.string(), token: z.string() })),
            customers: z.array(z.object({ id: z.string(), token: z.string() })),
          }),
        },
      },
    },
    async (req) => {
      const { near, rider_capacity: capacity } = req.body;
      const ids = (n: number) => Array.from({ length: n }, newId);
      const riders = ids(req.body.riders);
      const restaurants = ids(req.body.restaurants);
      const customers = ids(req.body.customers);

      await ctx.db.tx(async (tx) => {
        const users = (role: Role, list: string[]) =>
          tx.query(
            `INSERT INTO users (id, role, name)
             SELECT id, $2, initcap($2) || ' ' || right(id::text, 5) FROM unnest($1::uuid[]) AS id`,
            [list, role],
          );
        await users('rider', riders);
        await users('restaurant', restaurants);
        await users('customer', customers);
        await tx.query('INSERT INTO riders (id, capacity) SELECT id, $2 FROM unnest($1::uuid[]) AS id', [riders, capacity]);
        await tx.query(
          'INSERT INTO restaurants (id, lat, lng, open_menu) SELECT id, $2, $3, true FROM unnest($1::uuid[]) AS id',
          [restaurants, near.lat, near.lng],
        );
        for (const [name, cents] of MENU) {
          await tx.query(
            `INSERT INTO menu_items (id, restaurant_id, name, price_cents)
             SELECT gen_random_uuid(), id, $2, $3 FROM unnest($1::uuid[]) AS id`,
            [restaurants, name, cents],
          );
        }
        const homes = customers.map(() => scatter(near, 300, 2_000));
        await tx.query(
          `INSERT INTO customers (id, default_lat, default_lng)
           SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])`,
          [customers, homes.map((h) => h.lat), homes.map((h) => h.lng)],
        );
      });
      if (riders.length > 0) await ctx.locations.seed(riders.map((id) => ({ id, ...scatter(near, 50, 600) })));

      const withTokens = (role: Role, list: string[]) =>
        Promise.all(list.map(async (id) => ({ id, token: await ctx.tokens.sign({ id, role, eval: true }) })));
      return {
        riders: (await withTokens('rider', riders)).map((r) => ({ ...r, capacity })),
        restaurants: await withTokens('restaurant', restaurants),
        customers: await withTokens('customer', customers),
      };
    },
  );
}
