-- No automatic pairing, settings or sensor values for existing units.
CREATE TABLE IF NOT EXISTS gh_water_change (
  kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id),
  asset text UNIQUE REFERENCES equipment_assets(id),
  revision integer NOT NULL,
  key_hash text NOT NULL,
  settings jsonb NOT NULL,
  next_ms bigint,
  stop_pending boolean NOT NULL DEFAULT false,
  observed_ms bigint NOT NULL DEFAULT 0,
  enabled boolean NOT NULL DEFAULT false,
  state jsonb
);
CREATE TABLE IF NOT EXISTS gh_water_runs (
  id text PRIMARY KEY,
  kit_id text NOT NULL REFERENCES gh_water_change(kit_id),
  source text NOT NULL CHECK(source IN ('manual','schedule')),
  boot text NOT NULL,
  revision integer NOT NULL,
  created_ms bigint NOT NULL,
  updated_ms bigint NOT NULL,
  sent_ms bigint,
  status text NOT NULL CHECK(status IN
    ('queued','sent','running','done','stopped','fault','unknown','skipped','cancelled')),
  reason text,
  elapsed_ms integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS gh_water_history ON gh_water_runs(kit_id,created_ms DESC);
CREATE UNIQUE INDEX IF NOT EXISTS gh_water_pending ON gh_water_runs(kit_id)
  WHERE status IN ('queued','sent','running');
