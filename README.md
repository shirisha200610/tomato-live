# Tomato Live

**Order dispatch and live tracking backend for a food-delivery platform.**

When food is ready, the nearest free rider gets an offer within seconds. No order goes to two riders, no rider carries more than their capacity, and the customer watches the rider move live with an ETA that keeps updating.

|  |  |
|---|---|
| **Live API** | https://YOUR-APP.onrender.com |
| **API docs (OpenAPI / Swagger)** | https://YOUR-APP.onrender.com/docs |
| **Stack** | Node.js 20+, Express 5, SQLite (WAL), Server-Sent Events, Zod |
| **Tested** | 10 integration tests (incl. dispatch races) and a 300-order / 100-rider simulator, zero double assignments |

---

## Contents

1. [Features](#features)
2. [Architecture](#architecture)
3. [Quick start](#quick-start)
4. [Configuration](#configuration)
5. [API overview](#api-overview)
6. [Order lifecycle](#order-lifecycle)
7. [Design deep dives](#design-deep-dives)
   - [Dispatch and double-assignment protection](#dispatch-and-double-assignment-protection)
   - [Late accept after the timeout](#late-accept-after-the-timeout)
   - [Location ingestion at scale](#location-ingestion-at-scale)
   - [Real-time tracking and ETA](#real-time-tracking-and-eta)
   - [Payments and webhook security](#payments-and-webhook-security)
   - [AI support](#ai-support)
8. [Testing and load simulation](#testing-and-load-simulation)
9. [Project structure](#project-structure)
10. [Deployment](#deployment)
11. [Trade-offs and next steps](#trade-offs-and-next-steps)

---

## Features

| Area | What is implemented |
|---|---|
| Auth and roles | JWT (HS256) for customer, restaurant, rider and admin. Scrypt password hashing. Zod validation. One consistent error format. |
| Orders | Strict state machine, idempotent creation via `Idempotency-Key`, payment gate before acceptance. |
| Rider locations | Pings every ~5 s stored with write-behind batching. Riders silent for 60 s are offline. |
| Dispatch | Queue-driven worker (never inside an HTTP request). Nearest available rider in radius, 30 s accept window, automatic fall-through to the next rider. |
| Live tracking | Server-Sent Events: rider position, status changes and a continuously updated ETA. |
| Payments | Signed webhook (HMAC-SHA256), constant-time verification, replay window, idempotent processing. |
| AI support | `POST /api/support/ask` answers from real order data through tool calls. Delay-reason classifier for ops. |
| Extras | Per-actor rate limiting, OpenAPI docs, simulator script, Dockerfile. |

## Architecture

```mermaid
flowchart LR
  C[Customer app] -->|POST /api/orders| API
  R[Restaurant] -->|status: ACCEPTED / READY| API
  RD[Rider app] -->|location pings, offers, accept| API
  PSP[Payment provider] -->|signed webhook| API

  subgraph Service["One deployable (Node.js)"]
    API[HTTP API<br/>auth, validation, state machine]
    Q[(Job queue<br/>SQLite table)]
    W[Dispatch worker]
    L[Location store<br/>in-memory + batched flush]
    SSE[Realtime gateway<br/>SSE]
    DB[(SQLite WAL)]
    API -->|READY: enqueue job| Q
    Q --> W
    W -->|offers, expiry| DB
    API --> DB
    API -->|pings| L
    L -->|1 batch / second| DB
    W --> L
    API --> SSE
  end

  SSE -->|status, location, ETA| C
```

Key rule: **HTTP handlers never dispatch.** Marking an order `READY` only inserts a job row. A separate worker loop drains the queue.

## Quick start

Requires Node.js 20 or newer.

```bash
git clone https://github.com/shirisha200610/tomato-live.git
cd tomato-live
npm install

# start the server (macOS / Linux)
EVAL_ENABLED=true JWT_SECRET=change-me WEBHOOK_SECRET=whsec_aiopen_r2_test npm start
```

Windows CMD:

```bat
set EVAL_ENABLED=true&& set JWT_SECRET=change-me&& set WEBHOOK_SECRET=whsec_aiopen_r2_test&& npm start
```

Then open http://localhost:3000/docs.

```bash
npm test            # integration tests
npm run simulate    # load simulator (server must be running with EVAL_ENABLED=true)
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `JWT_SECRET` | dev value | Token signing secret. **Set this in production.** |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for the payment webhook |
| `EVAL_ENABLED` | `false` | Enables the `POST /api/eval/actors` test hook |
| `DB_PATH` | `./data/tomato.db` | SQLite file. Use a persistent disk in production. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@tomato.test` / unset | Seeds an admin user when a password is set |
| `OFFER_TTL_MS` | `30000` | Rider accept window |
| `DISPATCH_RADIUS_M` | `5000` | Search radius around the restaurant |
| `RIDER_OFFLINE_MS` | `60000` | Silence before a rider counts as offline |
| `RATE_LIMIT_PER_MIN` | `1500` | Per-actor request limit (`0` disables) |
| `ANTHROPIC_API_KEY` | unset | Enables LLM-backed support answers (tool use). Falls back to rules without it. |

## API overview

Interactive documentation is served at **`/docs`** (raw spec at `/openapi.json`).
Authentication: `Authorization: Bearer <jwt>`.
Every error uses one shape:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot move order from PLACED to READY", "details": {} } }
```

| Method and path | Role | Description |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | public | Create an account and get a JWT |
| `POST /api/orders` | customer | Create an order. Send an `Idempotency-Key` header. |
| `GET /api/orders/:id` | party to the order | Order JSON: `id`, `status`, `total`, payment status, rider, ETA |
| `POST /api/orders/:id/status` | restaurant, rider, customer, admin | Move the order to the next state |
| `GET /api/orders/:id/track` | party to the order | **SSE** live stream. Token via header or `?token=`. |
| `POST /api/riders/:id/location` | rider | Location ping `{lat, lng}` |
| `GET /api/riders/:id/offers` | rider | `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | Accept an offer within 30 s |
| `POST /api/payments/webhook` | provider (signed) | Payment events |
| `POST /api/payments/mock/charge` | customer | Mock provider: sends a correctly signed webhook for an order |
| `POST /api/support/ask` | customer | AI support answer from real order data |
| `GET /api/admin/delay-report` | admin | Late orders grouped by reason |
| `POST /api/eval/actors` | test hook | Creates riders, restaurants, customers and returns tokens (needs `EVAL_ENABLED=true`) |

Order request body:

```json
{
  "restaurant_id": "…",
  "items": [{ "name": "Dosa", "qty": 2, "price": 120 }],
  "delivery": { "lat": 12.97, "lng": 77.59 }
}
```

Common aliases such as `restaurantId`, `quantity`, `unit_price` and `delivery_location` are also accepted.

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant (after payment)
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- **Who may do what:** restaurants set `ACCEPTED`, `READY`, `CANCELLED`. The assigned rider sets `PICKED_UP`, `DELIVERED`. Customers may cancel while `PLACED` or `ACCEPTED`. Admins may make any legal move.
- **Check order:** party to the order (403), then legal transition (409 `ILLEGAL_TRANSITION`), then role allowed for that target (403).
- **Payment gate:** `ACCEPTED` before payment succeeds returns 402 `PAYMENT_REQUIRED`.
- **Cancelling a paid order** marks it `refund_pending`.
- **Idempotent creation:** the same `Idempotency-Key` and payload returns the original order (HTTP 200 with `Idempotent-Replayed: true`). The same key with a different payload returns 422.

## Design deep dives

### Dispatch and double-assignment protection

When an order becomes `READY`, a `dispatch` job is queued. The worker finds online riders within the radius, skips riders at capacity, and offers the order to the nearest one (riders not yet offered this order come first). One live offer exists per order, valid for 30 seconds.

Safety is layered so it does not depend on process memory:

1. **Serialised writes.** Every state change runs in a SQLite `BEGIN IMMEDIATE` transaction.
2. **Database constraints.** Unique partial indexes allow at most one `pending` and one `accepted` offer per order.
3. **Compare-and-set assignment.** `UPDATE orders SET rider_id=? WHERE id=? AND rider_id IS NULL AND status='READY'` must change exactly one row.
4. **Capacity by reservation.** When offering, a rider's load is *assigned orders + live pending offers*, so outstanding offers can never exceed free slots. Accept re-checks `assigned < capacity` inside the transaction.
5. **Idempotent accept.** Accepting the same offer twice never creates a second assignment.

If no rider is available, the dispatch job requeues itself every 2 seconds, so waiting orders are picked up as soon as a rider frees capacity or comes online.

### Late accept after the timeout

The accept transaction compares the offer's `expires_at` with the current time. If it has passed, the offer is marked `expired`, a re-dispatch is queued immediately, and the rider gets **409 `OFFER_EXPIRED`**. This holds even if the timeout job has not run yet, so an order never waits on a rider who is too late. When the timeout job runs later, it finds the offer no longer pending and does nothing.

### Location ingestion at scale

- A ping is an O(1) in-memory write plus a dirty flag.
- A flusher upserts all dirty riders in **one transaction per second**. Database write rate stays about one batch per second no matter how many pings arrive.
- Only the latest position per rider is kept, so storage is O(riders).
- Nearest-rider search uses a bounding-box prefilter and then haversine distance. State reloads from the table on restart.
- A rider silent for more than 60 seconds is excluded from dispatch and flagged offline in tracking and support.

At city scale the same `LocationStore` interface can sit on Redis GEO (`GEOADD` / `GEOSEARCH`) without touching callers.

### Real-time tracking and ETA

`GET /api/orders/:id/track` is a Server-Sent Events stream (EventSource cannot set headers, so `?token=` is accepted). Events:

| Event | When |
|---|---|
| `snapshot` | On connect |
| `status` | Order status changes |
| `rider_assigned` | A rider accepts |
| `location` | Every ping from the rider carrying the order |
| `payment` | Payment confirmed |
| `eta` | Every 5 s heartbeat |

Each payload contains `order_id`, `status`, `rider_location`, and `eta: { eta_seconds, eta_at, basis }`. The ETA is the remaining distance at about 25 km/h from the rider's live position: rider to restaurant to customer before pickup, rider to customer after pickup. Before a rider exists it uses stage-based estimates.

### Payments and webhook security

`POST /api/payments/webhook`, header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.

- The HMAC is computed over the **raw request bytes** and compared in constant time.
- Timestamps older than 300 s are rejected, so captured webhooks cannot be replayed later (400 `INVALID_SIGNATURE`).
- Within the window, a repeated event id is processed once and answered `200 { "duplicate": true }`.
- The amount must match the order total (422 `AMOUNT_MISMATCH`).
- A restaurant can accept the order only after payment succeeded.

### AI support

`POST /api/support/ask` with `{ "question": "...", "order_id": "..." }` (order id optional, defaults to the customer's latest order).

- Facts come only from tools: `get_order`, `get_tracking`, `get_order_timeline`, `classify_delay`, `get_latest_order`. Customers can only ask about their own orders.
- With `ANTHROPIC_API_KEY` set, a model runs a tool-use loop under a system prompt that forbids guessing. Without a key, or if the call fails, a deterministic answerer uses the same tools.
- The response always includes the real `status`, `delay_reason` and the `tool_calls` made, so answers can be audited.
- Delay reasons for ops (also in `GET /api/admin/delay-report`): `PAYMENT_PENDING`, `AWAITING_RESTAURANT_ACCEPT`, `RESTAURANT_PREPARING`, `NO_RIDER_AVAILABLE`, `RIDER_OFFER_PENDING`, `RIDERS_NOT_ACCEPTING`, `RIDER_HEADING_TO_RESTAURANT`, `RIDER_EN_ROUTE`, `RIDER_OFFLINE`.

## Testing and load simulation

```bash
npm test
```

| Test | What it proves |
|---|---|
| Auth, validation, error format | Roles, input validation, one error shape |
| Idempotency and state machine | Same key gives one order. Illegal transitions rejected. Payment gate. |
| Payment webhook | Forged, tampered, stale, duplicate and wrong-amount events handled |
| Nearest-rider dispatch | Nearest rider offered first, one live offer per order |
| Offer timeout and late accept | Order moves to the next rider. Late accept returns 409. |
| Race: 25 parallel accepts | Exactly one accepted offer |
| Race: 30 orders, 5 riders (capacity 2), parallel accepts | Never over capacity, never double assigned |
| Offline detection | Silent riders get no offers and return when they ping |
| SSE tracking | Snapshot, assignment, location with ETA, and status events arrive |
| AI support | Answers grounded in data, no invented status, access control |

**Simulator** (`scripts/simulate.js`): creates orders and moving riders that ping every 5 s and race for offers, then checks for double assignment and capacity violations.

```bash
# server running with EVAL_ENABLED=true
BASE_URL=http://localhost:3000 ORDERS=300 RIDERS=100 DURATION_S=120 npm run simulate
```

Observed result with 300 orders and 100 riders (capacity 2): 300 delivered, 0 double assignments, max rider load 2.

## Project structure

```
src/
  app.js         routes, middleware, error handling, rate limiter, SSE endpoint
  auth.js        JWT, password hashing, role guard
  orders.js      order service, state machine, idempotent create
  jobs.js        durable job queue (SQLite table)
  dispatch.js    dispatch worker, offers, atomic accept, capacity rules
  locations.js   rider location store (in-memory + write-behind batching)
  eta.js         ETA calculation
  payments.js    webhook verification, idempotency, mock provider
  support.js     AI support (tool calls) and delay classifier
  openapi.js     OpenAPI 3 document served at /docs
  db.js, config.js, errors.js, geo.js, server.js
test/            integration tests (node:test)
scripts/         load simulator
```

## Deployment

A `Dockerfile` and a `render.yaml` blueprint are included.

1. Create a **Blueprint** on Render from this repository.
2. Set `EVAL_ENABLED=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test` and a strong `JWT_SECRET`.
3. Mount a persistent disk at `/data` (`DB_PATH=/data/tomato.db`).
4. Health check path: `/healthz`.

Run a **single instance**, because the database is SQLite and the worker and SSE fan-out run in-process.

## Trade-offs and next steps

- **Single instance.** SQLite, the in-process worker and SSE fan-out keep the system simple and correct. To scale out: Postgres with `FOR UPDATE SKIP LOCKED` for the job queue, Redis GEO for locations and Redis pub/sub for SSE. The assignment guarantees already rely on constraints and conditional updates, not process memory.
- **ETA** uses straight-line distance and a fixed speed, not road routing.
- **Not built:** order batching (two orders on one route) and surge-aware assignment.
- **Webhook amounts** are accepted in major units or minor units (total × 100).
