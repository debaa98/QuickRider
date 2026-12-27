import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { type App, buildApp } from '../../src/app.js';
import { type Config, loadConfig } from '../../src/config.js';
import type { Context } from '../../src/context.js';
import { migrate } from '../../src/lib/db.js';
import { offset, type Point } from '../../src/lib/geo.js';
import { ensureAdmin } from '../../src/modules/auth/routes.js';
import { startWorker } from '../../src/modules/dispatch/runtime.js';
import { signatureHeader } from '../../src/modules/payments/signature.js';

const SERVER = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/postgres';
export const SECRET = 'whsec_aiopen_r2_test';
export const CENTER: Point = { lat: 12.9716, lng: 77.5946 };
/** A point this many metres east of the restaurant. */
export const east = (metres: number) => offset(CENTER, metres, 90);
export const west = (metres: number) => offset(CENTER, metres, 270);

export interface Reply { status: number; body: any; headers: Headers }
export interface Actor { id: string; token: string }

/**
 * A complete, private deployment: own database, own Redis prefix, real HTTP, real workers.
 * `instances` > 1 starts several API servers and workers on the same data, like production.
 */
export class City {
  private constructor(
    readonly config: Config,
    readonly nodes: { app: App; ctx: Context; url: string; worker?: { stop(): Promise<void> } }[],
    private readonly dbName: string,
  ) {}

  static async start(overrides: Record<string, string> = {}, { instances = 1, worker = true } = {}): Promise<City> {
    const dbName = `tomato_test_${randomBytes(6).toString('hex')}`;
    await admin(`CREATE DATABASE ${dbName}`);
    const url = new URL(SERVER);
    url.pathname = `/${dbName}`;
    const config = loadConfig({
      LOG_LEVEL: process.env.TEST_LOG ?? 'silent',
      DATABASE_URL: url.toString(),
      DATABASE_POOL_SIZE: '6',
      REDIS_URL: process.env.REDIS_URL,
      REDIS_PREFIX: `${dbName}:`,
      EVAL_HOOKS: 'true',
      ADMIN_EMAIL: 'admin@test.dev',
      ADMIN_PASSWORD: 'admin-password',
      PAYMENT_WEBHOOK_SECRET: SECRET,
      ...overrides,
    });
    const nodes: City['nodes'] = [];
    for (let i = 0; i < instances; i++) {
      const { app, ctx } = await buildApp(config);
      if (i === 0) {
        await migrate(ctx.db);
        await ensureAdmin(ctx);
      }
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as AddressInfo;
      nodes.push({ app, ctx, url: `http://127.0.0.1:${port}`, worker: worker ? startWorker(ctx) : undefined });
    }
    return new City(config, nodes, dbName);
  }

  get ctx() { return this.nodes[0]!.ctx; }
  get db() { return this.ctx.db; }
  get url() { return this.nodes[0]!.url; }

  async stop() {
    await Promise.all(this.nodes.map((n) => n.worker?.stop()));
    const keys = await this.ctx.redis.keys(`${this.config.REDIS_PREFIX}*`);
    if (keys.length > 0) await this.ctx.redis.del(...keys);
    await Promise.all(this.nodes.map((n) => n.app.close()));
    await admin(`DROP DATABASE ${this.dbName} WITH (FORCE)`);
  }

  /** Requests are spread over all instances. */
  async call(method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const { url } = this.nodes[Math.floor(Math.random() * this.nodes.length)]!;
    const res = await fetch(url + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }

  async actors(want: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }) {
    const { status, body } = await this.call('POST', '/api/eval/actors', null, { near: CENTER, ...want });
    if (status !== 200) throw new Error(JSON.stringify(body));
    return body as { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };
  }

  async adminToken(): Promise<string> {
    return (await this.call('POST', '/api/auth/login', null, { email: 'admin@test.dev', password: 'admin-password' })).body.token;
  }

  ping(rider: Actor, at: Point) {
    return this.call('POST', `/api/riders/${rider.id}/location`, rider.token, at);
  }

  place(customer: Actor, restaurant: Actor, extra: object = {}, key: string = randomUUID()) {
    return this.call('POST', '/api/orders', customer.token, {
      restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 120.5 }], dropoff: east(2_000), ...extra,
    }, { 'idempotency-key': key });
  }

  webhook(event: unknown, { secret = SECRET, at = Math.floor(Date.now() / 1000), header = '' } = {}) {
    const raw = typeof event === 'string' ? event : JSON.stringify(event);
    return this.call('POST', '/api/payments/webhook', null, raw, { 'x-signature': header || signatureHeader(secret, raw, at) });
  }

  pay(order: { id: string; total: number }, id = `evt_${randomUUID()}`) {
    return this.webhook({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  }

  setStatus(actor: { token: string }, orderId: string, status: string, reason?: string) {
    return this.call('POST', `/api/orders/${orderId}/status`, actor.token, { status, reason });
  }

  /** Places, pays, accepts and finishes cooking an order. */
  async readyOrder(customer: Actor, restaurant: Actor, extra: object = {}): Promise<{ id: string; total: number }> {
    const { body } = await this.place(customer, restaurant, extra);
    await this.pay(body);
    const ready = await this.setStatus(restaurant, body.id, 'READY');
    if (ready.status !== 200) throw new Error(JSON.stringify(ready.body));
    return body;
  }

  async offers(rider: Actor): Promise<{ offer_id: string; order_id: string; batched: boolean; surge: number }[]> {
    return (await this.call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers;
  }

  /** Waits for the rider to be offered an order (a given one, if named). */
  waitForOffer(rider: Actor, orderId?: string, timeoutMs = 5_000) {
    return until(async () => (await this.offers(rider)).find((o) => !orderId || o.order_id === orderId), timeoutMs);
  }

  accept(rider: Actor, offerId: string) {
    return this.call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);
  }

  /** What must hold at any moment, checked straight in the database. */
  async violations(): Promise<string[]> {
    const { rows } = await this.db.query(`
      SELECT 'order ' || order_id || ' was accepted by ' || count(*) || ' riders' AS problem
        FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1
      UNION ALL
      SELECT 'order ' || o.id || ' and its accepted offer disagree'
        FROM orders o FULL JOIN (SELECT * FROM offers WHERE status = 'ACCEPTED') f ON f.order_id = o.id
       WHERE o.rider_id IS DISTINCT FROM f.rider_id
      UNION ALL
      SELECT 'rider ' || r.id || ' has load ' || r.load || ' but really ' || w.n || ' of ' || r.capacity
        FROM riders r CROSS JOIN LATERAL (
          SELECT (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))
               + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS n) w
       WHERE r.load <> w.n OR w.n > r.capacity`);
    return rows.map((r) => r.problem);
  }
}

export async function until<T>(check: () => Promise<T | undefined | false | null>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${check}`);
    await sleep(25);
  }
}

async function admin(sql: string) {
  const client = new pg.Client({ connectionString: SERVER });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}
