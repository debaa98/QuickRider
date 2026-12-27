import { z } from 'zod';
import type { App } from '../../app.js';
import type { Context } from '../../context.js';
import { hashPassword, type Role, verifyPassword } from '../../lib/auth.js';
import { AppError, conflict } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { LatLng } from '../orders/input.js';

const Session = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), role: z.string(), name: z.string(), email: z.string().nullable() }),
});
const email = z.email().max(254).transform((e) => e.toLowerCase());

const Register = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']).describe('Admins cannot sign up; see ADMIN_EMAIL.'),
  name: z.string().trim().min(1).max(120),
  email,
  password: z.string().min(8).max(200),
  location: z
    .object({ ...LatLng, address: z.string().max(500).optional() })
    .optional()
    .describe('Required for restaurants. For customers: the default delivery address.'),
  capacity: z.number().int().min(1).max(10).default(2).describe('Riders only: orders carried at once.'),
  auto_accept: z.boolean().default(true).describe('Restaurants only: accept orders as soon as they are paid.'),
  prep_minutes: z.number().int().min(0).max(180).default(15).describe('Restaurants only.'),
});

export function authRoutes(app: App, ctx: Context) {
  app.post(
    '/api/auth/register',
    {
      config: { auth: 'public', limit: 'auth' },
      schema: { tags: ['Auth'], summary: 'Create an account', body: Register, response: { 201: Session } },
    },
    async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) {
        throw new AppError(400, 'VALIDATION_ERROR', 'The request body is not valid', [
          { field: 'location', message: 'A restaurant needs a location' },
        ]);
      }
      const id = newId();
      const hash = await hashPassword(b.password);
      await ctx.db.tx(async (tx) => {
        const made = await tx.query(
          `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (email) DO NOTHING`,
          [id, b.role, b.name, b.email, hash],
        );
        if (made.rowCount === 0) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        const loc = b.location;
        if (b.role === 'customer') {
          await tx.query('INSERT INTO customers (id, default_lat, default_lng, default_address) VALUES ($1, $2, $3, $4)', [
            id, loc?.lat ?? null, loc?.lng ?? null, loc?.address ?? null,
          ]);
        } else if (b.role === 'restaurant') {
          await tx.query(
            'INSERT INTO restaurants (id, lat, lng, address, auto_accept, prep_minutes) VALUES ($1, $2, $3, $4, $5, $6)',
            [id, loc!.lat, loc!.lng, loc!.address ?? null, b.auto_accept, b.prep_minutes],
          );
        } else {
          await tx.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, b.capacity]);
        }
      });
      return reply.code(201).send({
        token: await ctx.tokens.sign({ id, role: b.role }),
        user: { id, role: b.role, name: b.name, email: b.email },
      });
    },
  );

  app.post(
    '/api/auth/login',
    {
      config: { auth: 'public', limit: 'auth' },
      schema: {
        tags: ['Auth'],
        summary: 'Get an access token',
        body: z.object({ email, password: z.string().min(1).max(200) }),
        response: { 200: Session },
      },
    },
    async (req) => {
      const user = await ctx.db.one('SELECT id, role, name, email, password_hash FROM users WHERE email = $1', [
        req.body.email,
      ]);
      // Hash even when the account does not exist, so timing does not reveal which emails do.
      const ok = await verifyPassword(req.body.password, user?.password_hash ?? DUMMY_HASH);
      if (!user || !ok) throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
      return {
        token: await ctx.tokens.sign({ id: user.id, role: user.role as Role }),
        user: { id: user.id, role: user.role, name: user.name, email: user.email },
      };
    },
  );
}

const DUMMY_HASH = await hashPassword(newId());

/** Creates the admin from the environment, or updates its password if that changed. */
export async function ensureAdmin(ctx: Context): Promise<void> {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = ctx.config;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  const made = await ctx.db.query(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1, 'admin', 'Admin', $2, $3)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [newId(), ADMIN_EMAIL.toLowerCase(), await hashPassword(ADMIN_PASSWORD)],
  );
  if (made.rowCount === 0) ctx.log.warn('ADMIN_EMAIL belongs to a non-admin account; no admin was created');
}
