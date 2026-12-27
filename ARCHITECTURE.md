# Architecture

Two ideas carry the design:

1. **Postgres decides, Redis speeds things up.** Anything that must be correct (who has an order, how full a rider is) is decided by a Postgres transaction. Redis can be wiped at any moment without losing an order.
2. **Requests record facts, workers do the contested work.** An HTTP request never looks for a rider.

## Services

```mermaid
flowchart TB
  clients["Customers, restaurants, riders,<br/>payment provider"] --> edge["Edge: JWT, validation, rate limit"]
  edge --> identity["identity<br/>accounts, tokens, test hook"]
  edge --> order["order<br/>state machine, idempotency"]
  edge --> payment["payment<br/>signed webhook"]
  edge --> location["location<br/>pings, offline sweep"]
  edge --> dispatch["dispatch<br/>offers and worker"]
  edge --> tracking["tracking<br/>live stream, ETA"]
  edge --> support["support<br/>AI answers, delay reasons"]

  order -- "order READY" --> queue[["BullMQ queue"]]
  queue --> dispatch
  identity & order & payment & dispatch & support --> pg[("Postgres<br/>source of truth")]
  location --> redis[("Redis<br/>positions, pub/sub, limits")]
  dispatch -- "nearest riders" --> redis
  redis -- "live events" --> tracking
  support --> groq["Groq"]
```

Each service is a folder in `src/services` with its own routes. `SERVICES` picks which ones a process starts:

- `SERVICES=all` runs everything in one process. This is the live deployment, because Render's free hours cover one always-on service.
- `docker-compose.yml` starts seven containers from the same image, with Nginx sending each path to its owner.

**Why one shared database?** Accepting an offer changes the order, the offer and the rider's load together. In one database that is one transaction. In three it needs a saga, with moments where they disagree. The first service to split out fully would be `location`: it has the most traffic and already never touches Postgres when a rider pings.

## Data model

```mermaid
erDiagram
  USERS ||--o| RESTAURANTS : "is a"
  USERS ||--o| RIDERS : "is a"
  USERS ||--o{ ORDERS : places
  RESTAURANTS ||--o{ MENU_ITEMS : lists
  RESTAURANTS ||--o{ ORDERS : prepares
  RIDERS |o--o{ ORDERS : carries
  ORDERS ||--|{ ORDER_ITEMS : contains
  ORDERS ||--o{ ORDER_EVENTS : "history"
  ORDERS ||--o{ OFFERS : "offered as"
  RIDERS ||--o{ OFFERS : receives
  ORDERS ||--o{ PAYMENT_EVENTS : "paid by"
  ORDERS ||--|| IDEMPOTENCY_KEYS : "created once by"
  ORDERS {
    uuid id PK
    uuid rider_id "null until accepted"
    text status
    numeric total
    int dispatch_round
    timestamptz promised_at
  }
  RIDERS {
    uuid id PK
    int capacity
    int active "accepted orders"
    int reserved "open offers"
  }
  OFFERS {
    uuid id PK
    text status "one PENDING, one ACCEPTED per order"
    int round
    timestamptz expires_at
  }
  PAYMENT_EVENTS {
    text id PK "the provider's event id"
    numeric amount
  }
  IDEMPOTENCY_KEYS {
    uuid customer_id PK
    text key PK
    text request_hash
  }
```

Rider positions are not here on purpose: they live only in Redis. The full schema, with every constraint, is [`001_init.sql`](migrations/001_init.sql).

## Order states

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer
  PLACED --> ACCEPTED: payment succeeds
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: admin, or no rider for 30 min
```

The table is in [`state-machine.ts`](src/services/order/state-machine.ts). Every change locks the order row, checks the table, writes the status and adds a row to `order_events`, all in one transaction. Cancelling a paid order flags a refund.

**Idempotency.** `(customer_id, key)` is a primary key, inserted in the same transaction as the order. If two identical requests race, the second insert waits for the first to commit, then finds the key and returns the first order. The same key with a different body returns 409.

## Dispatch

```mermaid
flowchart TD
  ready["Order is READY (committed)"] --> job["Dispatch job"]
  sweep["Sweep every 2 s:<br/>READY orders without a rider"] --> job
  job --> near["Redis: online riders in 5 km, nearest first<br/>(10 km during a surge)"]
  near --> lock["Lock the order row"]
  lock --> check{"Still READY, no rider,<br/>no open offer?"}
  check -- no --> stop["Stop"]
  check -- yes --> reserve{"First rider in the list<br/>with a free slot?"}
  reserve -- none --> sweep
  reserve -- found --> offer["reserved + 1, create offer, commit"]
  offer --> answer{"Answer within 30 s?"}
  answer -- accept --> assign["Set rider on the order<br/>reserved - 1, active + 1"]
  answer -- "decline or timeout" --> free["reserved - 1"] --> job
```

### Why an order can never have two riders

| Guard | Where |
| --- | --- |
| The rider is one column, set only `WHERE rider_id IS NULL AND status = 'READY'` | `acceptOffer` |
| The order row is locked before any decision, so parallel workers take turns | `lockOrder` |
| Unique indexes: one PENDING and one ACCEPTED offer per order | `001_init.sql` |

### Why a rider can never be overloaded

Making an offer reserves a slot, so `active + reserved` can never pass `capacity`. The reservation takes the rider's row lock and checks for room in the same statement. If the code were wrong, the `rider_never_over_capacity` CHECK constraint would still refuse the write.

### Late accepts

`expires_at` is compared with the database clock, inside the lock, at the moment of the accept. A late accept returns 409 even if the timeout job has not run yet. If an accept and the timeout arrive together, the order lock lets one go first, and the other sees the result.

### Avoiding deadlocks

Every transaction locks the order first and one rider last. The reservation uses `FOR NO KEY UPDATE`, not `FOR UPDATE`. Load testing with a slow database showed why: `FOR UPDATE` also blocks foreign key checks on the rider row, and could deadlock with an accept for another order.

### When Redis or the worker fails

The queue is a fast path, not the record of what needs doing. The sweep finds READY orders without an open offer, and offers past their time, directly in Postgres. An order that has waited more than a minute is retried every 10 seconds and not every 2, so old ones never slow down new ones. A test wipes Redis mid-order and checks that the order is still offered.

### Batching and surge

- **Batching:** a rider already going to the same restaurant is asked first if they have a slot and the two drops are within 2 km.
- **Surge:** when more orders wait near a restaurant than there are free slots nearby, the search radius doubles and batching allows drops 4 km apart. Ops can see it at `GET /api/ops/surge`.

## Rider locations

```mermaid
flowchart LR
  ping["Ping every 5 s"] --> geo["riders:geo<br/>GEOADD"]
  ping --> seen["riders:seen<br/>ZADD time"]
  ping --> hash["rider:id<br/>position, speed"]
  ping --> pub["publish rider:id"]
  sweeper["Sweeper every 5 s"] --> gone["Silent for 60 s:<br/>remove, free their offers"]
  seen --> sweeper
```

A ping overwrites the last one, so memory grows with riders and not with pings. It is one read and one pipelined write to Redis. 10,000 riders at one ping per 5 s is 2,000 pings a second. Past one Redis node, split the keys by city: dispatch only ever searches one city.

The nearest-rider query also checks last-seen times, so a silent rider is skipped at 60 s even between sweeps.

## Live tracking

```mermaid
sequenceDiagram
  participant C as Customer
  participant T as tracking
  participant R as Redis
  participant P as Postgres
  C->>T: GET /api/orders/:id/track
  T->>R: subscribe order:id
  T->>P: load order
  T-->>C: snapshot
  Note over T,R: once a rider is assigned, also subscribe rider:id
  R-->>T: status changed
  T->>P: reload order
  T-->>C: status
  R-->>T: rider moved
  T-->>C: location with new ETA
```

Subscribing before loading means a change in between is sent, not lost. SSE was chosen over WebSocket because updates only go one way, it is plain HTTP, and browsers reconnect by themselves.

**ETA** adds up the steps still to come: cooking time left, finding a rider, rider to restaurant, collecting, and restaurant to customer. Distances are straight lines × 1.3. Speed is a smoothed average of the rider's own speed, between 10 and 40 km/h. Standing still is ignored, so waiting at a door does not inflate it.

## Payments

1. Check `X-Signature` against an HMAC of `"<t>.<raw body>"`, using a constant-time compare.
2. Reject if `t` is more than 5 minutes away. `t` is signed, so it cannot be refreshed.
3. In one transaction: insert the event id (a primary key), check the amount, mark the order paid, and accept it.

A repeated event returns 200 with `duplicate: true` and does nothing, so the provider stops retrying.

## AI support

```mermaid
flowchart TD
  ask["Question"] --> access["Find the order, check it is theirs"]
  access --> facts["Load facts: status, ETA, timeline, delay reason"]
  facts --> model["Model calls tools to read the facts"]
  model --> check{"Same status and ETA?<br/>No unknown numbers?<br/>No false claims?"}
  check -- yes --> say["Send the model's answer"]
  check -- "no, or model is down" --> template["Send a template built from the facts"]
```

The tools take no order id, so no prompt can reach another customer's order. Delay reasons come from rules in [`delay.ts`](src/services/support/delay.ts) and not from the model, so ops gets the same answer every time.

## Demo site

```mermaid
flowchart LR
  subgraph browser["Visitor's browser"]
    world["world.js<br/>plays customers, kitchens, riders"]
    city["city.js or flatmap.js<br/>draws the city"]
    seats["console.js, seats.js, lab.js, behind.js<br/>the sections"]
    world --> city
    world --> seats
  end
  world -- "public API calls" --> api["Tomato Live API"]
  api -- "tracking stream" --> world
```

The site in `web/` is plain HTML, CSS and JavaScript modules, with no framework and no build step beyond compressing the files. It is served by the same process, so there is one link and no cross-origin setup.

How it stays light on a small server:

- The server only sends files, already compressed. Library and font files are cached for a year.
- Riders ping every 5 seconds, and faster only while on a job. Offers are fetched only while an order is waiting for a rider.
- A hidden tab stops at once, and an untouched one after 8 minutes.
- Each visit works in its own area, so visitors never compete for riders. Test orders nobody will deliver are cancelled.

A strict Content-Security-Policy allows scripts from this site only.

## Trade-offs

| Choice | What it costs | Why it is worth it |
| --- | --- | --- |
| Postgres row locks, not Redis locks | Each dispatch holds a database connection for a moment | A Redis lock can expire while its holder is still working; a row lock cannot |
| One shared database | Services are not fully independent | Accepting an offer is one transaction, not a saga |
| One live process | A crash takes everything down for a few seconds | It fits the free tier, and Compose shows the split version |
| Positions only in Redis | A Redis restart forgets where riders are | They ping again within 5 seconds, and Postgres is spared thousands of writes |
| One offer at a time | An ignored offer costs 30 s | A rider never loses an order they were just shown |
| Reserving a slot when offering | A silent rider holds a slot for up to 30 s | Every offer a rider sees can be honoured |
| Payment accepts the order | The restaurant confirms afterwards, or cancels | Works whether a client waits for the restaurant or not |
| Straight-line ETA | Less exact than a routing service | No outside service to pay for, or to fail |
| Database near the app | One region | At 60 ms per query, assignment took 58 s under load instead of about 1 s |

## What was left out

- **An outbox table.** A READY order in Postgres is already the durable record, and the sweep reads it.
- **PostGIS.** Redis GEO does the only spatial query needed, without a write to Postgres per ping.
- **Location history.** Nothing reads it yet. It would go to a stream and be saved in batches.
