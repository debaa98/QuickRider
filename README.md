# Tomato Live

Backend for food order dispatch and live tracking: takes orders, waits for a signed payment, offers each cooked order to the nearest free rider, and streams the rider's position and an ETA to the customer.

TypeScript on Node 22, Fastify, Postgres 16, Redis 7. One deployable, API docs at `/docs`.

## Run it

```bash
docker compose up --build
```

Then open <http://localhost:3000/docs>. Without Docker you need Postgres and Redis running locally:

```bash
cp .env.example .env && npm install && npm run build
node --env-file=.env dist/main.js
```

## Try to break it

The simulator places orders, moves riders, and attacks every offer with a double accept plus a stranger trying to steal it. It uses only the public API, so it works against any deployment with `EVAL_HOOKS=true`. It exits with 1 if an order ever had two riders or a rider was ever over capacity.

```bash
npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100
```

Tests need Postgres and Redis. Each file creates and drops its own database, so set `TEST_DATABASE_URL` to a user that may create databases.

```bash
npm test
```

## How it fits together

```
 customer / restaurant / rider                  payment provider
        │  HTTP                                       │ signed webhook
        ▼                                             ▼
 ┌─ API ───────────────────────────────────────────────────────┐
 │ auth · orders · payments · riders · support · ops            │──── pings ────► Redis GEO
 └──────┬──────────────────────────────────────────────────────┘                    │
        │ one transaction: state change + job                                        │ pub/sub
        ▼                                                                            ▼
    Postgres ── jobs ──► dispatch worker ── nearest riders? ──► Redis      tracking gateway ── SSE ──► customer
```

| Folder in `src/modules` | What it does |
|---|---|
| `orders` | State machine, idempotent creation, cancellation |
| `payments` | Signature check, exactly-once processing, mock provider |
| `riders` | Location store (Redis GEO), offline sweeper, rider API |
| `dispatch` | Job queue and worker, ranking, batching, surge, offers |
| `tracking` | Pub/sub bus, SSE streams, route planning and ETA |
| `support` | Tools, Claude agent, grounding check, delay classifier |
| `ops`, `eval` | Admin views; test hooks |

API and worker share a process by default. Set `PROCESS_ROLE=api` or `worker` to scale them separately; any number of each can run on the same data.

## Why an order cannot get two riders

**The job cannot get lost.** Marking an order READY and queueing its dispatch job commit in the same Postgres transaction. A crashed worker's job is picked up again when its 30-second lease runs out.

**Offering reserves the slot.** `riders.load` counts accepted orders plus open offers, and goes up only through `UPDATE … WHERE load < capacity`. Accepting cannot overflow capacity, because the slot was taken when the offer was made.

**Everyone takes turns.** Accept, expiry, cancel and dispatch all lock the order row first, then the rider row. The order of locks is always the same, so they cannot deadlock.

**The database refuses mistakes.** If all of that code were wrong, these would still hold:

| Rule | Enforced by |
|---|---|
| One open offer per order, one accepted offer per order | Partial unique indexes on `offers` |
| Load never above capacity | `CHECK` on `riders` |
| No acceptance without payment, no pickup without a rider | `CHECK`s on `orders` |
| One order per idempotency key, one effect per payment event | Unique constraint, primary key |

## Behaviour worth knowing

**Order states.** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. Customers can cancel until READY, restaurants until PICKED_UP. A wrong step is a 409, a wrong role a 403.

**Payment accepts the order.** A verified payment moves the order to ACCEPTED by itself. The restaurant may still send ACCEPTED once, as a confirmation. Restaurants registered with `auto_accept: false` accept each paid order themselves. Either way, ACCEPTED before payment is a 409.

**Webhook.** Bad, missing or stale (over 5 minutes) signatures get 401. A repeated event id gets 200 with `duplicate: true` and changes nothing. A used id with different content gets 409, a wrong amount 422.

**Dispatch.** Nearest rider with a free slot within 5 km, 30 seconds to answer, then the next one. After everyone in reach has passed, it starts over. After 15 minutes without a rider the order is cancelled and marked `REFUND_DUE`. Riders are offline after 60 seconds of silence; one who is merely late with a ping is asked only if nobody else is free.

**Batching.** A rider already going the same way counts as 750 m closer, if the second trip then costs at most half and delays nobody by more than 8 minutes. One going elsewhere counts as 750 m further. Offers show `batched: true`; `GET /api/riders/:id` shows the stops in the best order.

**Surge.** Waiting orders divided by free slots nearby, from 1 to 2. As it rises, dispatch searches wider (up to 8 km) and batches more. A freed slot always goes to the order that has waited longest. See `GET /api/ops/surge`.

**Rate limits.** Token buckets in Redis, per account (per IP for login). Over the limit is a 429 with `Retry-After`. Accounts made by the eval hook get higher limits so load tests can run.

**Errors** always look like `{"error": {"code", "message", "details"?, "request_id"}}`.

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Browsers may pass the token as `?access_token=`.

```bash
curl -N -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/orders/$ORDER_ID/track
```

Every event is a plain `message` whose data is the full picture, so a client that misses one is right again at the next:

```json
{"type": "location", "status": "PICKED_UP", "location": {"lat": 12.97, "lng": 77.6, "seen_at": "…"},
 "rider": {"id": "…", "name": "…", "online": true}, "eta_seconds": 412, "eta_minutes": 7, "eta_at": "…",
 "promised_at": "…", "is_late": false, "stops_before_yours": 0, "order_id": "…", "payment_status": "PAID", "at": "…"}
```

`type` is `snapshot` (first), `location` (every ping), `status` (every change) or `refresh` (every 15 s). The stream ends after DELIVERED or CANCELLED.

The ETA is the time along the rider's planned route, other customers' stops included, at 22 km/h with roads 35% longer than the straight line, plus kitchen time before the food is READY. It does not know about traffic.

## AI support

`POST /api/support/ask` with `{"question", "order_id"?}`. Claude answers by calling two tools, `get_order` and `list_my_orders`, which can only see the caller's own orders. Before an answer goes out, code compares it with what the tools returned: a wrong status, an invented time or delay, or an answer without a lookup is thrown away and replaced with one written from the data. The reply says which happened (`engine`: `claude` or `rules`) and includes the tool calls.

Without `ANTHROPIC_API_KEY`, or if the model is down or declines, the `rules` engine answers. `status`, `eta_minutes` and `delay` always come straight from the database.

For ops, `GET /api/ops/delays` (admin) classifies late orders by the stage that overran most, with the timings as evidence: `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_ACCEPTING`, `RIDER_OFFLINE`, `BATCHED_DELIVERY` and others.

## Test hooks

With `EVAL_HOOKS=true`, `POST /api/eval/actors` creates riders, restaurants and customers with tokens.

- Restaurants sit exactly at `near` and accept any item name and price. Normal restaurants price from their menu and ignore prices sent by clients.
- Riders get a starting position within 600 m of `near`. Until their first ping it counts as a guess, and any rider who has pinged is preferred.
- Riders from an earlier test at the same `near` count as online until 60 seconds after their last ping. Use a different `near` per test, or a pause, for full isolation.

The body of `POST /api/orders` is `{"restaurant_id", "items": [{"name", "quantity", "price"}], "dropoff": {"lat", "lng"}}`. Common variants such as `qty`, `drop` or `delivery_location` work too. Without a `dropoff`, the customer's saved address is used.

## Deploy

Any host that runs a Dockerfile with Postgres and Redis works. `render.yaml` sets up all three on Render. Give the app at least half a CPU: that handled 300 orders in 30 seconds from 100 riders, while a tenth of a CPU did not cope.

Required in production: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` to get an admin account. Everything else is in `.env.example`.

**After the evaluation**, set `EVAL_HOOKS=false` and change `PAYMENT_WEBHOOK_SECRET`. While the hook is on, anyone can mint accounts, and the test secret is public, so anyone can "pay".

## Not included

Refunds are flagged (`REFUND_DUE`), not carried out. Tokens last 24 hours and cannot be revoked early. Rider positions live only in Redis and there is no history of them; after a Redis restart they are back within one ping.
