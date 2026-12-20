-- Separate from switch outlets. New or legacy monitors never enable feeding.
CREATE TABLE IF NOT EXISTS gh_unit_feeder (
  kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
  asset text NOT NULL UNIQUE REFERENCES equipment_assets(id) ON DELETE CASCADE,
  device text NOT NULL UNIQUE,
  key_hash text NOT NULL UNIQUE,
  kit_part boolean NOT NULL,
  observed_ms bigint NOT NULL DEFAULT 0,
  switch_on boolean
);
ALTER TABLE gh_unit_feeder
  ADD COLUMN IF NOT EXISTS received_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pulse integer CHECK (pulse BETWEEN 1 AND 30),
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS plan jsonb,
  ADD COLUMN IF NOT EXISTS approval text,
  ADD COLUMN IF NOT EXISTS enabled_ms bigint,
  ADD COLUMN IF NOT EXISTS waiting_slot bigint,
  ADD COLUMN IF NOT EXISTS review boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS gh_feeder_actions (
  request text PRIMARY KEY,
  kit_id text NOT NULL REFERENCES gh_unit_kits(id),
  actor text NOT NULL,
  kind text NOT NULL,
  fingerprint text NOT NULL,
  created_ms bigint NOT NULL
);

-- Charge once on delivery, independently of receipts and later plan changes.
-- Keep the unit history even if the physical feeder is replaced.
CREATE TABLE IF NOT EXISTS gh_feeder_runs (
  id text PRIMARY KEY,
  kit_id text NOT NULL REFERENCES gh_unit_kits(id),
  revision integer NOT NULL,
  actor text NOT NULL,
  room jsonb,
  kind text NOT NULL CHECK(kind IN ('feed','stop')),
  slot_ms bigint,
  created_ms bigint NOT NULL,
  expires_ms bigint NOT NULL,
  sent_ms bigint,
  daily_limit integer CHECK(daily_limit BETWEEN 1 AND 12),
  gap_minutes integer CHECK(gap_minutes BETWEEN 15 AND 1440),
  status text NOT NULL CHECK(status IN ('queued','sent','cancelled','expired','off','blocked','unknown')),
  CHECK(kind='stop' OR (daily_limit IS NOT NULL AND gap_minutes IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS gh_feeder_slot ON gh_feeder_runs(kit_id,slot_ms) WHERE slot_ms IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS gh_feeder_pending ON gh_feeder_runs(kit_id) WHERE status IN ('queued','sent');
CREATE INDEX IF NOT EXISTS gh_feeder_latest ON gh_feeder_runs(kit_id,created_ms DESC);
CREATE INDEX IF NOT EXISTS gh_feeder_usage ON gh_feeder_runs(kit_id,sent_ms DESC) WHERE kind='feed';
