# Tomato Live

[![CI](https://github.com/ShreyaJ-27/Tomato-Live/actions/workflows/ci.yml/badge.svg)](https://github.com/ShreyaJ-27/Tomato-Live/actions/workflows/ci.yml)

Order dispatch and live tracking backend for a food delivery app. When food is ready, the nearest free rider gets an offer within seconds. No order can go to two riders, no rider can be overloaded, and the customer watches the rider move live with an ETA.

**Stack:** Node.js 22, TypeScript, Fastify, Postgres, Redis, BullMQ, Zod, Groq.
**Design:** [ARCHITECTURE.md](ARCHITECTURE.md). **API docs:** `/docs` on the running server.

## What it does

| Requirement | How |
| --- | --- |
| Auth and roles | JWT for customer, restaurant, rider and admin; Zod validation; one error format |
| Order state machine | One transition table; anything not in it returns 409 |
| Idempotent orders | `Idempotency-Key` per customer, stored in the same transaction as the order |
| Rider locations | Redis GEO; riders silent for 60 s go offline |
| Dispatch | BullMQ worker, Postgres row locks, 30 s offers that move to the next rider |
| Live tracking | Server-Sent Events with status, position and ETA |
| Payments | HMAC over the raw body, 5 minute window, each event processed once |
| AI support | Groq tool calling, checked against the database, with a template fallback |
| Bonus | Batching on one route, surge-aware radius, rate limiting |

## Run it

You need Node.js 22, Postgres 14+ and Redis 6.2+.

```bash
npm install
cp .env.example .env     # then fill it in
npm run check            # tests every setting in .env
npm run dev              # http://localhost:3000/docs
```

Migrations run at startup. To run each service in its own container behind Nginx instead:

```bash
docker compose up --build    # http://localhost:8080/docs
```

## Settings

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres. On Supabase, use the session pooler string (port 5432) |
| `REDIS_URL` | Redis or Valkey, with the `noeviction` policy |
| `JWT_SECRET` | Signs tokens; at least 16 characters |
| `WEBHOOK_SECRET` | Shared with the payment provider |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The one admin account, created at startup |
| `EVAL_MODE` | `true` turns on `POST /api/eval/actors` |
| `GROQ_API_KEY` | Optional; without it support answers from templates |
| `SERVICES` | `all`, or a list such as `order,payment` |

Defaults for the rest are in [`src/shared/config.ts`](src/shared/config.ts).

## Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the token as a header, or as `?token=` from a browser, because `EventSource` cannot set headers.

```js
const stream = new EventSource(`/api/orders/${id}/track?token=${token}`);
stream.onmessage = (message) => console.log(JSON.parse(message.data));
```

```json
{
  "type": "location",
  "order_id": "…", "status": "PICKED_UP",
  "rider": { "id": "…", "lat": 12.97, "lng": 77.59, "online": true, "last_seen": "…" },
  "eta_seconds": 412, "eta_minutes": 7, "eta_at": "…", "at": "…"
}
```

`type` is `snapshot` (always first), `status`, `rider_assigned`, `location` or `rider_offline`. The stream closes after DELIVERED or CANCELLED.

## Placing an order

```bash
curl -X POST localhost:3000/api/orders \
  -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"restaurant_id": "…", "items": [{"name": "Veg Biryani", "quantity": 2}], "drop": {"lat": 12.98, "lng": 77.6}}'
```

- The menu price is always used. A `price` in the request only counts for restaurants made by the test hook.
- `drop` can be left out if the customer saved an address.
- A successful payment moves the order to ACCEPTED. The restaurant may confirm that once.

## Tests

The integration tests use a real Postgres and Redis, never mocks. Point them at throwaway databases, because they wipe both.

```bash
export TEST_DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato_test
export TEST_REDIS_URL=redis://localhost:6379/1
npm test                 # everything
npm run test:races       # only the dispatch races
```

Against a running server, local or deployed:

```bash
npm run smoke    -- --url https://your-app.onrender.com    # every requirement, about 2.5 minutes
npm run simulate -- --url https://your-app.onrender.com    # 200 orders, 100 moving riders
npm run simulate -- --url https://your-app.onrender.com --orders 300 --seconds 120
```

The simulator double-taps every accept, ignores 5% of offers, and fails if any order gets two riders or any rider is overloaded.

**Measured locally**, with the server held to 0.1 CPU (Render's free size) and 4 ms to the database: 300 orders in 2 minutes with 100 riders, all delivered, 0 double assignments, 0 riders over capacity, median 1.1 s from READY to assigned.

## Deploy

[`render.yaml`](render.yaml) creates the web service and Redis on Render. Postgres is on Supabase. Keep both in Singapore: every dispatch makes several database trips, so distance becomes waiting time.

## Known limits

- The free web service sleeps after 15 idle minutes, so an uptime monitor calls `/health`.
- If a rider disappears after accepting, ops is told (`RIDER_OFFLINE`) but the order is not reassigned.
- ETA uses straight-line distance with a road factor, not real routes.
- Anonymous rate limits trust `X-Forwarded-For`, which a caller can fake. Signed-in limits use the user id.
