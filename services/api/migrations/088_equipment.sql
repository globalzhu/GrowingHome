CREATE TABLE IF NOT EXISTS equipment_initialization(
 version integer PRIMARY KEY, seeded_ms bigint NOT NULL, row_count integer NOT NULL
);
CREATE TABLE IF NOT EXISTS equipment_plans (
 id text PRIMARY KEY, revision integer NOT NULL, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS equipment_orders(
 id text PRIMARY KEY, plan_id text NOT NULL REFERENCES equipment_plans,data jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS equipment_order_reference ON equipment_orders(plan_id,lower(data->>'reference'));
CREATE TABLE IF NOT EXISTS equipment_assets(
 id text PRIMARY KEY,plan_id text NOT NULL REFERENCES equipment_plans,data jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS equipment_serial ON equipment_assets(lower(data->>'serial')) WHERE data->>'serial' IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS equipment_bound_device ON equipment_assets((data->>'device_id')) WHERE data->>'device_id' IS NOT NULL AND data->>'state' NOT IN ('retired','returned','disabled');
CREATE TABLE IF NOT EXISTS equipment_history(
 id text PRIMARY KEY,plan_id text NOT NULL REFERENCES equipment_plans,revision integer NOT NULL,
 actor text NOT NULL, at_ms bigint NOT NULL, kind text NOT NULL,reason text NOT NULL,
 request_id text NOT NULL UNIQUE,fingerprint text NOT NULL,data jsonb NOT NULL,asset_ids jsonb NOT NULL,
 UNIQUE(plan_id,revision)
);
CREATE OR REPLACE FUNCTION gh_keep_asset_history() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Asset audit is append-only'; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_asset_audit ON equipment_history;
CREATE TRIGGER gh_asset_audit BEFORE UPDATE OR DELETE ON equipment_history
 FOR EACH ROW EXECUTE FUNCTION gh_keep_asset_history();
