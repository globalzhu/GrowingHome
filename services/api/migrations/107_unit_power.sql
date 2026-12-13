CREATE TABLE IF NOT EXISTS gh_unit_power (
 kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id),
 strip text UNIQUE NOT NULL REFERENCES equipment_assets(id),
 device text UNIQUE NOT NULL,
 assets jsonb NOT NULL,
 key_hash text NOT NULL,
 adopter text REFERENCES gh_trial_profiles(public_id) ON DELETE SET NULL,
 observed_ms bigint NOT NULL DEFAULT 0,
 states jsonb,
 heat_ready boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS gh_unit_switch_requests (
 id text PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_power(kit_id),
 actor text NOT NULL, outlet integer NOT NULL CHECK(outlet BETWEEN 1 AND 3),
 desired boolean NOT NULL, created_ms bigint NOT NULL, expires_ms bigint NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','sent','confirmed','unknown','cancelled','blocked'))
);
CREATE INDEX IF NOT EXISTS gh_unit_switch_recent ON gh_unit_switch_requests(kit_id,created_ms DESC);
