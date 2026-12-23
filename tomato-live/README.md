# Tomato Live: order dispatch and live tracking backend

Node.js 20+ / Express / SQLite (WAL). One deployable, clear modules. OpenAPI at **`/docs`** (`/openapi.json`).

```
src/
  app.js        routes, middleware, error format, rate limiter, SSE endpoint
  auth.js       JWT (HS256), scrypt password hashing, role guard
  orders.js     order service + state machine + idempotent create
  jobs.js       durable job queue (SQLite table)
  dispatch.js   async dispatch worker, offers, atomic accept, capacity rules
  locations.js  rider location store (in-memory + write-behind batching)
  eta.js        ETA from live rider position
  payments.js   signed webhook verification, idempotency, mock provider
  support.js    AI support (tool calls) + delay classifier
test/           integration tests (node:test), incl. dispatch races
scripts/simulate.js   200 orders / 100 moving riders simulator
```

## Run

```bash
npm install
JWT_SECRET=change-me WEBHOOK_SECRET=whsec_aiopen_r2_test EVAL_ENABLED=true npm start   # :3000
npm test            # 10 integration tests
npm run simulate    # needs a running server with EVAL_ENABLED=true
```

| Env | Default | Purpose |
|---|---|---|
| `JWT_SECRET` | dev value | **set in production** |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | payment webhook HMAC secret |
| `EVAL_ENABLED` | `false` | enables `POST /api/eval/actors` |
| `DB_PATH` | `./data/tomato.db` | SQLite file (use a persistent disk) |
| `ADMIN_EMAIL`/`ADMIN_PASSWORD` | `admin@tomato.test` / unset | seeds an admin user when password is set |
| `OFFER_TTL_MS` | `30000` | offer accept window |
| `DISPATCH_RADIUS_M` | `5000` | search radius around the restaurant |
| `RIDER_OFFLINE_MS` | `60000` | silence before a rider is offline |
| `RATE_LIMIT_PER_MIN` | `1500` | per-actor limit, `0` disables |
| `ANTHROPIC_API_KEY` | unset | enables LLM-backed support answers (tool use) |

## API

All errors: `{"error": {"code", "message", "details?"}}`. Auth: `Authorization: Bearer <jwt>` (roles: customer, restaurant, rider, admin).

| Endpoint | Notes |
|---|---|
| `POST /api/auth/register`, `/api/auth/login` | customer / restaurant (needs lat,lng) / rider. Admin is seeded via env. |
| `POST /api/orders` | customer. Body `{restaurant_id, items:[{name,qty,price}], delivery?:{lat,lng}}`. `Idempotency-Key` header: same key+payload returns the same order (200 + `Idempotent-Replayed`), different payload is 422. Field aliases such as `restaurantId`, `quantity`, `unit_price`, `delivery_location` are accepted. |
| `POST /api/orders/:id/status` | `{status}`. Restaurant: ACCEPTED/READY/CANCELLED. Assigned rider: PICKED_UP/DELIVERED. Customer: CANCELLED while PLACED/ACCEPTED. Admin: any legal move. |
| `GET /api/orders/:id` | JSON includes `id, status, total`, payment status, rider, ETA. |
| `POST /api/riders/:id/location` | `{lat,lng}`, 202. |
| `GET /api/riders/:id/offers` | `{"offers":[{offer_id, order_id, expires_at, ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | 200, or 409 `OFFER_EXPIRED` / `ORDER_UNAVAILABLE` / `CAPACITY_EXCEEDED`. |
| `GET /api/orders/:id/track` | **SSE**. Auth via header or `?token=` (EventSource cannot set headers). |
| `POST /api/payments/webhook` | signed, see below. `POST /api/payments/mock/charge` is the mock provider (sends itself a correctly signed webhook). |
| `POST /api/support/ask` | `{question, order_id?}` |
| `GET /api/admin/delay-report` | admin: late active orders classified by reason |
| `POST /api/eval/actors` | test hook, flag-gated, tokens returned for riders/restaurants/customers |

### SSE events (`/api/orders/:id/track`)
`snapshot` (on connect), `status`, `rider_assigned`, `location` (every rider ping while they carry the order), `payment`, `eta` (every 5s heartbeat). Every payload: `{order_id, status, payment_status, rider_id, rider_location:{lat,lng,ts,online}|null, eta:{eta_seconds, eta_at, basis}}`. ETA = remaining legs at ~25 km/h from the rider's live position (rider→restaurant→customer before pickup, rider→customer after), with stage-based estimates before a rider exists.

## Order lifecycle

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, cancellation from PLACED/ACCEPTED/READY (customers only before READY). Checks run in this order: party to the order (403) → legal transition (409 `ILLEGAL_TRANSITION`) → role may set that status (403). ACCEPTED requires `payment_status=paid` (402 `PAYMENT_REQUIRED`). Cancelling a paid order marks it `refund_pending`.

## How dispatch prevents double assignment

Request handlers never dispatch. Marking an order READY only inserts a row in the durable `jobs` table; a worker loop drains it (`dispatch`, `offer_timeout` jobs). The worker offers the order to the nearest online rider with free capacity inside the radius (riders not yet offered this order first, nearest first within that tier). One live offer per order; the rider has 30s.

Safety is layered, so it holds even if the process model changes:
1. Every state change runs in a SQLite `BEGIN IMMEDIATE` transaction, which serialises writers.
2. Unique partial indexes: at most **one pending** and **one accepted** offer per order.
3. Assignment is a compare-and-set: `UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL AND status='READY'`, which must affect exactly 1 row.
4. Capacity: offering counts *assigned orders + live pending offers* (reservation), so a rider can never hold more outstanding offers than free slots; accept re-checks `assigned < capacity` inside the transaction.
5. Accepting twice with the same offer is idempotent (same rider), never a second assignment.

**Accept after the timeout:** the accept transaction compares `expires_at` to now. If expired it marks the offer `expired`, immediately enqueues a re-dispatch and returns `409 OFFER_EXPIRED`, even if the timeout job has not run yet. The order is never stuck waiting on the late rider. The timeout job later finds the offer no longer pending and does nothing.

If no rider is available the dispatch job re-enqueues itself every 2s, so orders get picked up when a rider frees capacity or comes online.

Scaling out: replace SQLite with Postgres and claim jobs with `FOR UPDATE SKIP LOCKED`; the offer/assignment invariants are already enforced by constraints and the conditional UPDATE, not by process memory.

## How location writes scale

A ping is an O(1) in-memory map write plus a dirty flag. A flusher upserts all dirty riders in **one transaction per second**, so DB write rate is ~1 txn/s regardless of ping rate (100 riders × 1 ping/5s = 20 pings/s becomes 1 batch/s; 10,000 riders = 2,000 pings/s still 1 batch/s). Only the latest point per rider is stored (upsert), so storage is O(riders). Nearest-rider queries scan the in-memory map with a bounding-box prefilter then haversine; the map is rebuilt from the table on restart. A rider silent for 60s is excluded from dispatch (and ETA marks them offline). At city scale (50k orders/day) move this to Redis GEO (`GEOADD`/`GEOSEARCH`) behind the same `LocationStore` interface.

## Payments

`POST /api/payments/webhook` body `{id, type:"payment.succeeded", data:{order_id, amount}}`, header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The HMAC is computed over the **raw bytes** and compared in constant time; timestamps more than 300s old are rejected, so a captured webhook cannot be replayed later (400 `INVALID_SIGNATURE`). Within the window a repeated event id is processed once and answered `200 {duplicate:true}` (event ids are stored). The amount must match the order total (422). A cancelled order that gets paid becomes `refund_pending`.

## AI support

`POST /api/support/ask {question, order_id?}`. Answers come only from tool calls over real data (`get_order`, `get_tracking`, `get_order_timeline`, `classify_delay`, `get_latest_order`); a customer can only ask about their own orders. With `ANTHROPIC_API_KEY` set the model runs a tool-use loop under a system prompt that forbids guessing; without it (or if the call fails) a deterministic answerer uses the same tools. The response always includes the true `status`, `delay_reason` and the `tool_calls` made.

Delay reasons (also in `GET /api/admin/delay-report`): `PAYMENT_PENDING`, `AWAITING_RESTAURANT_ACCEPT`, `RESTAURANT_PREPARING`, `NO_RIDER_AVAILABLE`, `RIDER_OFFER_PENDING`, `RIDERS_NOT_ACCEPTING`, `RIDER_HEADING_TO_RESTAURANT`, `RIDER_EN_ROUTE`, `RIDER_OFFLINE`.

## Deploy

`Dockerfile` and `render.yaml` are included. Set `EVAL_ENABLED=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, a real `JWT_SECRET`, and mount a persistent disk at `/data` (`DB_PATH=/data/tomato.db`). Single instance only (SQLite). Health check: `/healthz`.

## Known limits / next steps
- Single instance (SQLite, in-process worker and SSE fan-out); next: Postgres + Redis (GEO, pub/sub for SSE).
- Bonus not built: order batching and surge-aware assignment.
- ETA is distance/speed, not road routing.
