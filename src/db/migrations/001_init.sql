-- Postgres is the source of truth for everything that must never be wrong:
-- who owns an order, how loaded a rider is, which payments were processed.
-- Rider positions are deliberately NOT here (see modules/riders/locationStore.ts).

CREATE TABLE users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id              uuid PRIMARY KEY REFERENCES users (id),
  default_lat     double precision,
  default_lng     double precision,
  default_address text
);

CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users (id),
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  address      text,
  prep_minutes integer NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 0 AND 180),
  -- true: a successful payment moves the order straight to ACCEPTED.
  -- false: the restaurant has to accept each paid order itself.
  auto_accept  boolean NOT NULL DEFAULT true,
  -- true: items that are not on the menu are accepted at the price in the request.
  -- Only restaurants made by the eval hook use this; real ones price from their menu.
  open_menu    boolean NOT NULL DEFAULT false
);

CREATE TABLE menu_items (
  id            uuid PRIMARY KEY,
  restaurant_id uuid NOT NULL REFERENCES restaurants (id),
  name          text NOT NULL,
  price_cents   bigint NOT NULL CHECK (price_cents >= 0),
  available     boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX menu_items_name ON menu_items (restaurant_id, lower(name));

CREATE TABLE riders (
  id       uuid PRIMARY KEY REFERENCES users (id),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  -- Slots in use: accepted, undelivered orders PLUS offers waiting for an answer.
  -- An offer reserves its slot up front, so an accept can never overflow capacity,
  -- and the CHECK means the database refuses an overflow even if the code is wrong.
  load     integer NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE orders (
  id              uuid PRIMARY KEY,
  customer_id     uuid NOT NULL REFERENCES customers (id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants (id),
  rider_id        uuid REFERENCES riders (id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  items           jsonb NOT NULL,
  total_cents     bigint NOT NULL CHECK (total_cents >= 0),
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  drop_address    text,
  notes           text,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  dispatch_round  integer NOT NULL DEFAULT 1,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  -- Set when the restaurant itself accepts (or acknowledges an auto-accepted order).
  confirmed_at    timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  cancelled_by    text,
  cancel_reason   text,
  promised_at     timestamptz NOT NULL,

  -- Idempotent creation: a key can only ever produce one order per customer.
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key),
  -- An order cannot be past acceptance without money, or on the road without a rider.
  CONSTRAINT paid_before_accepted CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT rider_only_after_ready CHECK (rider_id IS NULL OR status IN ('READY', 'PICKED_UP', 'DELIVERED')),
  CONSTRAINT rider_required_on_road CHECK (rider_id IS NOT NULL OR status NOT IN ('PICKED_UP', 'DELIVERED'))
);
CREATE INDEX orders_waiting_for_rider ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_active_by_rider ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_by_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX orders_by_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_open_by_promise ON orders (promised_at) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

-- Append-only history. Feeds support answers and delay classification.
CREATE TABLE order_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders (id),
  type       text NOT NULL,
  actor_role text NOT NULL,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);

CREATE TABLE offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders (id),
  rider_id     uuid NOT NULL REFERENCES riders (id),
  -- REVOKED: order cancelled while the offer was open. RELEASED: accepted, then given up.
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REVOKED', 'RELEASED')),
  round        integer NOT NULL,
  distance_m   integer NOT NULL,
  surge        real NOT NULL DEFAULT 1,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- The two guarantees behind "never two riders for one order".
CREATE UNIQUE INDEX one_open_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_open_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_by_order ON offers (order_id, round);

CREATE TABLE payment_events (
  event_id     text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid NOT NULL REFERENCES orders (id),
  amount_cents bigint NOT NULL,
  payload_hash text NOT NULL,
  outcome      text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Durable job queue. It lives in Postgres so a job commits in the same transaction
-- as the state change that needs it: an order can never be READY without its job.
CREATE TABLE jobs (
  kind         text NOT NULL,
  key          text NOT NULL,
  run_at       timestamptz NOT NULL DEFAULT now(),
  -- Bumped on every enqueue. A worker only completes the version it claimed, so a
  -- wake-up that arrives while the job is running is never lost.
  version      bigint NOT NULL DEFAULT 1,
  attempts     integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);
CREATE INDEX jobs_due ON jobs (run_at);
