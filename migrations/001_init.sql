-- Tomato Live schema. Postgres is the source of truth; Redis can be wiped at any time.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,               -- null for actors made by the test hook
  password_hash text,
  home_lat      double precision,          -- a customer's saved delivery address
  home_lng      double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id                 uuid PRIMARY KEY REFERENCES users (id),
  lat                double precision NOT NULL,
  lng                double precision NOT NULL,
  prep_minutes       int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 180),
  allow_custom_items boolean NOT NULL DEFAULT false  -- true only for test-hook restaurants
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants (id),
  name          text NOT NULL,
  price         numeric(10, 2) NOT NULL CHECK (price > 0)
);
CREATE INDEX menu_items_by_restaurant ON menu_items (restaurant_id);

-- A rider's slots. reserved = offers waiting for an answer, active = accepted orders.
-- The last CHECK is the final guard: Postgres itself refuses to overload a rider.
CREATE TABLE riders (
  id       uuid PRIMARY KEY REFERENCES users (id),
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active   int NOT NULL DEFAULT 0 CHECK (active >= 0),
  reserved int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  CONSTRAINT rider_never_over_capacity CHECK (active + reserved <= capacity)
);

CREATE TABLE orders (
  id                      uuid PRIMARY KEY,
  customer_id             uuid NOT NULL REFERENCES users (id),
  restaurant_id           uuid NOT NULL REFERENCES restaurants (id),
  rider_id                uuid REFERENCES riders (id),  -- one column, so never two riders
  status                  text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  total                   numeric(10, 2) NOT NULL CHECK (total > 0),
  drop_lat                double precision NOT NULL,
  drop_lng                double precision NOT NULL,
  dispatch_round          int NOT NULL DEFAULT 1,
  refund_due              boolean NOT NULL DEFAULT false,
  created_at              timestamptz NOT NULL DEFAULT now(),
  promised_at             timestamptz NOT NULL,
  paid_at                 timestamptz,
  accepted_at             timestamptz,
  restaurant_confirmed_at timestamptz,
  ready_at                timestamptz,
  assigned_at             timestamptz,
  picked_up_at            timestamptz,
  delivered_at            timestamptz,
  cancelled_at            timestamptz
);
CREATE INDEX orders_by_customer ON orders (customer_id, created_at DESC);
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_by_rider ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX orders_waiting_for_rider ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE order_items (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders (id),
  name       text NOT NULL,
  quantity   int NOT NULL CHECK (quantity > 0),
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price > 0)
);
CREATE INDEX order_items_by_order ON order_items (order_id);

-- Append-only history. Support answers and delay reasons are built from it.
CREATE TABLE order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders (id),
  type       text NOT NULL,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);

CREATE TABLE idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users (id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

-- The provider's event id is the primary key, so an event can only be processed once.
CREATE TABLE payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id),
  amount      numeric(10, 2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders (id),
  rider_id     uuid NOT NULL REFERENCES riders (id),
  status       text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REVOKED')),
  round        int NOT NULL,
  distance_m   int NOT NULL,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- An order can have one open offer and one accepted offer. The database enforces both.
CREATE UNIQUE INDEX one_open_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_open_by_expiry ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX offers_by_order ON offers (order_id, round);
