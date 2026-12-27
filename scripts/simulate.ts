/**
 * City simulator: places orders, moves riders, and tries to break dispatch from the outside.
 *
 *   npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100 --seconds 30
 *
 * Uses only the public HTTP API, so it runs against any deployment with EVAL_HOOKS=true.
 * Exits with status 1 if an order ever had two riders or a rider was ever over capacity.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { distanceM, offset, type Point } from '../src/lib/geo.js';
import { signatureHeader } from '../src/modules/payments/signature.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.BASE_URL ?? 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '10' },
    customers: { type: 'string', default: '50' },
    capacity: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '30' },
    /** How much faster than real life riders ride. */
    speedup: { type: 'string', default: '60' },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
    /** A new spot every run, because riders of the last run count as online for another minute. */
    lat: { type: 'string', default: (10 + Math.random() * 15).toFixed(4) },
    lng: { type: 'string', default: (74 + Math.random() * 10).toFixed(4) },
    /** Share of offers a rider leaves unanswered, to exercise the 30-second hand-over. */
    ignore: { type: 'string', default: '0.03' },
  },
});
const N = {
  orders: +args.orders, riders: +args.riders, restaurants: +args.restaurants, customers: +args.customers,
  capacity: +args.capacity, seconds: +args.seconds, speedup: +args.speedup, ignore: +args.ignore,
};
const center: Point = { lat: +args.lat, lng: +args.lng };
const METRES_PER_SECOND = (22 / 3.6) * N.speedup;

interface Reply { status: number; body: any }
const httpErrors = new Map<string, number>();
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(args.url + path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status >= 500 || res.status === 429) {
        const key = `${res.status} ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`;
        httpErrors.set(key, (httpErrors.get(key) ?? 0) + 1);
      }
      const reply: Reply = { status: res.status, body: await res.json().catch(() => null) };
      // The first try timed out here but had worked there.
      if (attempt > 0 && res.status === 409 && reply.body?.error?.details?.from === (body as any)?.status) return { ...reply, status: 200 };
      return reply;
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(200 * 2 ** attempt);
    }
  }
}
async function must(expected: number, reply: Promise<Reply>) {
  const r = await reply;
  if (r.status !== expected) throw new Error(`expected ${expected}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}

interface Task { orderId: string; pickup: Point; drop: Point; pickedUp: boolean }
interface Rider { id: string; token: string; capacity: number; at: Point; tasks: Task[] }
interface Placed { id: string; customer: string; readyAt?: number; offeredAt?: number; acceptedAt?: number; riders: Set<string>; delivered: boolean }

const orders = new Map<string, Placed>();
const violations: string[] = [];
const stats = { offersSeen: 0, ignored: 0, theftsTried: 0, theftsWon: 0, doubleTaps: 0, batched: 0, pings: 0, maxLoad: 0 };
let running = true;

const actors = await must(200, call('POST', '/api/eval/actors', undefined, {
  riders: N.riders, restaurants: N.restaurants, customers: N.customers, near: center, rider_capacity: N.capacity,
}));
const riders: Rider[] = actors.riders.map((r: any) => ({
  ...r, tasks: [], at: offset(center, Math.sqrt(Math.random()) * 3_000, Math.random() * 360),
}));
console.log(`${N.orders} orders over ${N.seconds}s, ${N.riders} riders x${N.capacity}, ${N.speedup}x speed -> ${args.url}`);

const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)]!;

async function ping(r: Rider) {
  await must(200, call('POST', `/api/riders/${r.id}/location`, r.token, r.at));
  stats.pings++;
}

async function runPings(r: Rider) {
  while (running) {
    await sleep(5_000);
    await ping(r);
  }
}

/** Moves toward the next stop, reporting pickup and delivery on arrival. */
async function runTrip(r: Rider) {
  const TICK = 250;
  while (running) {
    await sleep(TICK);
    const target = r.tasks.find((t) => !t.pickedUp) ?? r.tasks[0];
    if (!target) continue;
    const goal = target.pickedUp ? target.drop : target.pickup;
    const left = distanceM(r.at, goal);
    const step = (METRES_PER_SECOND * TICK) / 1000;
    if (left > step) {
      const f = step / left;
      r.at = { lat: r.at.lat + (goal.lat - r.at.lat) * f, lng: r.at.lng + (goal.lng - r.at.lng) * f };
      continue;
    }
    r.at = goal;
    if (!target.pickedUp) {
      await must(200, call('POST', `/api/orders/${target.orderId}/status`, r.token, { status: 'PICKED_UP' }));
      target.pickedUp = true;
    } else {
      r.tasks.splice(r.tasks.indexOf(target), 1);
      await must(200, call('POST', `/api/orders/${target.orderId}/status`, r.token, { status: 'DELIVERED' }));
      orders.get(target.orderId)!.delivered = true;
    }
  }
}

async function runOffers(r: Rider) {
  const handled = new Set<string>();
  await sleep(Math.random() * 1_000);
  while (running) {
    await sleep(1_000);
    const { offers } = await must(200, call('GET', `/api/riders/${r.id}/offers`, r.token));
    for (const offer of offers) {
      if (handled.has(offer.offer_id)) continue;
      handled.add(offer.offer_id);
      const order = orders.get(offer.order_id);
      stats.offersSeen++;
      if (order) order.offeredAt ??= Date.now();
      if (Math.random() < N.ignore) {
        stats.ignored++;
        continue;
      }
      // Attack: the rider taps twice while a stranger tries to take the same offer.
      const thief = pick(riders.filter((x) => x !== r));
      stats.theftsTried++;
      stats.doubleTaps++;
      const [first, second, theft] = await Promise.all([
        call('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token),
        call('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token),
        call('POST', `/api/riders/${thief.id}/offers/${offer.offer_id}/accept`, thief.token),
      ]);
      if (theft.status === 200) {
        stats.theftsWon++;
        violations.push(`rider ${thief.id} accepted an offer made to ${r.id}`);
        order?.riders.add(thief.id);
      }
      if (first.status !== 200 && second.status !== 200) continue;
      if (offer.batched) stats.batched++;
      if (order) {
        order.acceptedAt ??= Date.now();
        order.riders.add(r.id);
      }
      r.tasks.push({ orderId: offer.order_id, pickup: offer.pickup, drop: offer.dropoff, pickedUp: false });
      stats.maxLoad = Math.max(stats.maxLoad, r.tasks.length);
      if (r.tasks.length > r.capacity) violations.push(`rider ${r.id} carries ${r.tasks.length} of ${r.capacity}`);
    }
  }
}

async function runOrder(i: number) {
  await sleep((i / N.orders) * N.seconds * 1_000);
  const customer = pick<any>(actors.customers);
  const restaurant = pick<any>(actors.restaurants);
  const order = await must(201, call('POST', '/api/orders', customer.token, {
    restaurant_id: restaurant.id,
    items: [{ name: 'Dosa', quantity: 1 + (i % 3), price: 120.5 }],
    dropoff: offset(center, 500 + Math.random() * 3_000, Math.random() * 360),
  }, { 'idempotency-key': randomUUID() }));
  const placed: Placed = { id: order.id, customer: customer.token, riders: new Set(), delivered: false };
  orders.set(order.id, placed);

  const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  await must(200, call('POST', '/api/payments/webhook', undefined, event, { 'x-signature': signatureHeader(args.secret, event) }));
  await must(200, call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' }));
  await sleep(500 + Math.random() * 2_000);
  placed.readyAt = Date.now();
  await must(200, call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' }));
}

/** Follows a few orders over SSE the way a customer's phone would. */
const tracked: { events: number; locations: number; etas: number[]; last?: string }[] = [];
async function track(orderId: string, token: string) {
  const seen: (typeof tracked)[number] = { events: 0, locations: 0, etas: [] };
  tracked.push(seen);
  const res = await fetch(`${args.url}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` } });
  let buffer = '';
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const events = buffer.split('\n\n');
    buffer = events.pop()!;
    for (const event of events) {
      const data = /^data: (.*)$/m.exec(event)?.[1];
      if (!data) continue;
      const update = JSON.parse(data);
      seen.events++;
      seen.last = update.status;
      if (update.type === 'location') seen.locations++;
      if (update.eta_seconds !== null) seen.etas.push(update.eta_seconds);
    }
  }
}

await Promise.all(riders.map(ping));
const background = riders.flatMap((r) => [runPings(r), runTrip(r), runOffers(r)]);
const failed = Promise.all(background);
failed.catch((err) => {
  console.error('simulation error:', err);
  process.exit(1);
});

const placing = Array.from({ length: N.orders }, (_, i) => runOrder(i));
const followed = new Set<string>();
const started = Date.now();
const deadline = started + (N.seconds + 180) * 1_000;
const tick = setInterval(() => {
  const all = [...orders.values()];
  for (const o of all) {
    if (followed.size < 10 && !followed.has(o.id)) {
      followed.add(o.id);
      track(o.id, o.customer).catch(() => {});
    }
  }
  const n = (f: (o: Placed) => unknown) => all.filter(f).length;
  if ((Date.now() - started) % 5_000 < 1_000) {
    console.log(`  ${Math.round((Date.now() - started) / 1000)}s  placed ${all.length}  ready ${n((o) => o.readyAt)}  assigned ${n((o) => o.acceptedAt)}  delivered ${n((o) => o.delivered)}`);
  }
}, 1_000);

await Promise.all(placing);
while (Date.now() < deadline && [...orders.values()].some((o) => !o.delivered)) await sleep(500);
await sleep(1_500);
running = false;
clearInterval(tick);

// Compare what the riders were told with what the server believes.
for (const o of orders.values()) {
  if (o.riders.size > 1) violations.push(`order ${o.id} was accepted by ${o.riders.size} riders`);
  const { body } = await call('GET', `/api/orders/${o.id}`, o.customer);
  const believed = [...o.riders][0] ?? null;
  if (body.rider_id !== believed) violations.push(`order ${o.id}: server says ${body.rider_id}, riders say ${believed}`);
}
for (const r of riders) {
  const { body } = await call('GET', `/api/riders/${r.id}`, r.token);
  if (body.load !== r.tasks.length) violations.push(`rider ${r.id}: server counts ${body.load}, really has ${r.tasks.length}`);
}

const percentile = (list: number[], p: number) => list.sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))];
const all = [...orders.values()];
const toOffer = all.filter((o) => o.offeredAt).map((o) => o.offeredAt! - o.readyAt!);
const toAccept = all.filter((o) => o.acceptedAt).map((o) => o.acceptedAt! - o.readyAt!);
console.log(`
orders      ${all.length} placed, ${toAccept.length} assigned, ${all.filter((o) => o.delivered).length} delivered
offer after READY    p50 ${percentile(toOffer, 0.5)} ms, p95 ${percentile(toOffer, 0.95)} ms (riders poll once a second)
accept after READY   p50 ${percentile(toAccept, 0.5)} ms, p95 ${percentile(toAccept, 0.95)} ms, max ${percentile(toAccept, 1)} ms
offers      ${stats.offersSeen} seen, ${stats.ignored} ignored on purpose, ${stats.batched} batched onto a route
attacks     ${stats.theftsTried} theft attempts (${stats.theftsWon} succeeded), ${stats.doubleTaps} double accepts
riders      highest load ${stats.maxLoad} of ${N.capacity}, ${stats.pings} pings
tracking    ${tracked.length} streams, ${tracked.reduce((n, t) => n + t.events, 0)} events (${tracked.reduce((n, t) => n + t.locations, 0)} locations), ${tracked.filter((t) => t.last === 'DELIVERED').length} ended with DELIVERED
http        ${httpErrors.size === 0 ? 'no 5xx or 429' : JSON.stringify(Object.fromEntries(httpErrors))}`);
if (violations.length > 0) {
  console.error(`\nFAILED: ${violations.length} violations\n  ${violations.slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log('\nPASSED: no order had two riders, no rider was over capacity');
process.exit(all.every((o) => o.delivered) ? 0 : 1);
