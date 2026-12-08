-- Random installation keys live only in the local app's device-only keychain.
-- The sandbox records a digest and never equates it with hardware attestation.
CREATE TABLE IF NOT EXISTS welcome_devices(
  device_hash text PRIMARY KEY, created_ms bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS welcome_challenges(
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  device_hash text NOT NULL REFERENCES welcome_devices, slot text NOT NULL REFERENCES slots,
  expires_ms bigint NOT NULL, failures integer NOT NULL DEFAULT 0 CHECK(failures BETWEEN 0 AND 3),
  UNIQUE(user_id,device_hash,slot)
);
CREATE INDEX IF NOT EXISTS welcome_challenge_expiry ON welcome_challenges(expires_ms);
CREATE INDEX IF NOT EXISTS welcome_challenge_device ON welcome_challenges(device_hash);
CREATE TABLE IF NOT EXISTS welcome_claims(
  device_hash text PRIMARY KEY REFERENCES welcome_devices,
  order_id text NOT NULL UNIQUE REFERENCES orders,
  proof_hash text NOT NULL, claimed_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS welcome_user_orders ON orders(user_id) WHERE amount_minor=0 AND reward_id IS NULL;
