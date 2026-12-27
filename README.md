# Tomato Live

[![CI](https://github.com/ShreyaJ-27/Tomato-Live/actions/workflows/ci.yml/badge.svg)](https://github.com/ShreyaJ-27/Tomato-Live/actions/workflows/ci.yml)

Order dispatch and live tracking backend for a food delivery app. When food is ready, the nearest free rider gets an offer within seconds. No order can go to two riders, no rider can be overloaded, and the customer watches the rider move live with an ETA.

**Live demo:** <https://tomato-live-56qo.onrender.com>, no sign-up needed ([API docs](https://tomato-live-56qo.onrender.com/docs), [health](https://tomato-live-56qo.onrender.com/health/ready))

**Stack:** Node.js 22, TypeScript, Fastify, Postgres, Redis, BullMQ, Zod, Groq.
**Design:** [ARCHITECTURE.md](ARCHITECTURE.md). **API docs:** `/docs` on the running server.

## The demo site

The front page is a playable view of the backend. It uses only the public API, and works in an incognito window, on laptops and on phones.

| Section | What you can do |
| --- | --- |
| Live city | Cook an order or start a 10-order rush. The nearest of eight riders gets each offer. The ticket shows only what arrives over the tracking stream |
| Use the API | Walk an order through every contract route, edit any request, see the raw response, copy it as curl, or sign in with a test login |
| Four seats | Play the customer, kitchen, rider and ops screens on one shared order, and ask the AI about it |
| Break it | Eight tests with real requests: 50 identical orders, forged payments, ten orders for one rider, a late accept, and more |
| Behind the scenes | Your own requests moving through the backend, live |
| The brief | Each requirement, with a button that shows it working |

Your browser plays the people: it sends the riders' positions, the kitchen's updates and the signed payment. Every decision (who gets an offer, which status is legal, the ETA) is made by the server. Each visit gets its own test users in its own area.

If 3D is not available or too slow, the same data shows on a flat map. Add `?flat` to the address to see it.

## Test logins

`POST /api/auth/login` with one of these. The password is `tomato-demo` for all four. They exist only while `EVAL_MODE=true`.

| Role | Email |
| --- | --- |
| Customer | `customer@demo.tomato.dev` |
| Restaurant | `restaurant@demo.tomato.dev` |
| Rider | `rider@demo.tomato.dev` |
| Admin | `admin@demo.tomato.dev` |

For many actors at once, use `POST /api/eval/actors`, which returns ready tokens.

## Feature status

Everything below is done and was checked on the live link with `npm run smoke` and `npm run simulate`.

| | Requirement | Status | How | Tested in |
| --- | --- | --- | --- | --- |
| M1 | Auth, roles, validation, one error format | Done | JWT, four roles, Zod schemas | `api.test.ts` |
| M2 | State machine, idempotent creation | Done | One transition table; `Idempotency-Key` stored with the order | `state-machine.test.ts`, `api.test.ts` |
| M3 | Rider locations, 60 s offline rule | Done | Redis GEO and a last-seen index | `dispatch-races.test.ts` |
| M4 | Nearest-rider dispatch, 30 s offers | Done | BullMQ worker, Postgres row locks, unique indexes | `dispatch-races.test.ts` |
| M5 | Live tracking with ETA | Done | Server-Sent Events over Redis pub/sub | `tracking.test.ts`, `eta.test.ts` |
| M6 | Signed payment webhook | Done | HMAC over the raw body, 5 minute window, event id as primary key | `signature.test.ts`, `api.test.ts` |
| M7 | AI support, delay reasons for ops | Done | Groq tool calling, checked against the database; rules for delays | `llm.test.ts`, `support.test.ts` |
| G1 | Integration tests for dispatch races | Done | 15 tests on a real Postgres and Redis | `dispatch-races.test.ts` |
| G2 | Simulator: 200 orders, 100 riders | Done | `scripts/simulate.ts` | run it yourself, below |
| Bonus | Batching two orders on one route | Done | Riders already going to that restaurant are asked first | `dispatch-races.test.ts` |
| Bonus | Surge-aware assignment | Done | Wider search when waiting orders outnumber free slots; `GET /api/ops/surge` | `dispatch-races.test.ts` |
| Extra | Demo site for all of the above | Done | Static files in `web/`, 3D made in code with Three.js | `api.test.ts`, and by hand in Chromium at five screen sizes |
| Bonus | Rate limiting | Done | Per user, in Redis, with `X-RateLimit-*` headers | `api.test.ts` |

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
| `EVAL_MODE` | `true` turns on `POST /api/eval/actors` and the test logins |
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

**Measured on the live link** (Render free: 0.1 CPU, 512 MB; Supabase in the same region), 27 December 2026, `--orders 300 --seconds 120`:

| Result | Value |
| --- | --- |
| Orders delivered | 300 of 300 |
| Orders with two riders | 0 |
| Riders over capacity | 0 |
| READY to assigned, median | 1.3 s |
| READY to assigned, 95th percentile | 30.6 s (the 5% of offers ignored on purpose, which must time out) |

## Deploy

[`render.yaml`](render.yaml) creates the web service and Redis on Render. Postgres is on Supabase. Keep both in Singapore: every dispatch makes several database trips, so distance becomes waiting time.

## Known limits

- The free web service sleeps after 15 idle minutes, so an uptime monitor calls `/health`.
- If a rider disappears after accepting, ops is told (`RIDER_OFFLINE`) but the order is not reassigned.
- ETA uses straight-line distance with a road factor, not real routes.
- The demo site was tested in Chromium only. It uses standard features, but Safari and Firefox were not run.
- Anonymous rate limits trust `X-Forwarded-For`, which a caller can fake. Signed-in limits use the user id.

## Credits

The site includes [Three.js](https://threejs.org) (MIT) and the [Gabarito](https://fonts.google.com/specimen/Gabarito) typeface (OFL). Their licences are next to the files in `web/`.

## AI usage log

The challenge allows any AI tool. This is what was used and for what.

| Tool | Used for |
| --- | --- |
| Claude | System design, writing the code, the demo site, tests, scripts and these documents, and finding and fixing the problems below |
| Groq (`openai/gpt-oss-20b`) | Not a coding tool here: it answers support questions at run time |

Problems that testing found, and what changed:

| Found by | Problem | Fix |
| --- | --- | --- |
| Load test with a slow database | Rare deadlock between a new offer and an accept for the same rider | `FOR NO KEY UPDATE` instead of `FOR UPDATE`, and a fixed lock order |
| The same test | 58 s to assign when the database was 60 ms away | Database moved next to the app; related queries sent together |
| CPU profiling at 0.1 CPU | Verifying the same token on every ping was costly | Verified tokens are remembered until they expire |
| Smoke test | A rider waiting at a door made the ETA jump to 56 minutes | Standing still no longer counts as speed |
| Simulator on the live link | A base URL ending in `/` gave 404s | Extra slashes are accepted |
| Browser test of the site | The offer countdown redrew the card each second and could swallow a click on Accept | Only the number is redrawn |
| Review of the ops report | It ran about 800 queries for 200 orders | One query, plus Redis for riders still carrying something |
| Review of the sweep | A pile of old unassigned orders was retried every 2 s | After a minute they are retried every 10 s, spread out |
