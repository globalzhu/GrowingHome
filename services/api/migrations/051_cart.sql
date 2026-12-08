-- Retail rows remain the single source of truth for quantities, reservations,
-- address references and fulfilment. A cart stores only the checkout boundary.
CREATE TABLE IF NOT EXISTS cart_orders (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users,
  created_ms bigint NOT NULL,
  expires_ms bigint NOT NULL CHECK (expires_ms=created_ms+900000),
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 400000000),
  UNIQUE (id,owner_id)
);
CREATE INDEX IF NOT EXISTS cart_recent ON cart_orders(owner_id,created_ms DESC,id DESC);

CREATE TABLE IF NOT EXISTS cart_lines (
  cart_id text NOT NULL REFERENCES cart_orders,
  retail_id text NOT NULL UNIQUE REFERENCES retail,
  position integer NOT NULL CHECK(position BETWEEN 0 AND 19),
  PRIMARY KEY (cart_id,position)
);

-- Request fingerprints never retain the address or caller's raw key.
CREATE TABLE IF NOT EXISTS cart_requests (
  owner_id text NOT NULL,
  operation text NOT NULL CHECK(operation IN ('cartCheckout','cartPay','cartCancel')),
  key_hash text NOT NULL,
  request_hash text NOT NULL,
  cart_id text NOT NULL,
  PRIMARY KEY(owner_id,operation,key_hash),
  FOREIGN KEY(cart_id,owner_id) REFERENCES cart_orders(id,owner_id)
);

-- A single local sandbox authorization covers all shipped lines. Shipping
-- one line never changes the settlement of the other lines.
CREATE TABLE IF NOT EXISTS cart_payments (
  cart_id text PRIMARY KEY REFERENCES cart_orders,
  id text UNIQUE NOT NULL,
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 400000000),
  paid_ms bigint NOT NULL
);
