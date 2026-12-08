-- Physical topology is private. Public room APIs use only the original habitat slug.
CREATE TABLE IF NOT EXISTS sites (
 id text PRIMARY KEY, name text NOT NULL, region text NOT NULL, timezone text NOT NULL, revision int NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS zones (
 id text PRIMARY KEY, site_id text NOT NULL REFERENCES sites, name text NOT NULL, species_group text NOT NULL, revision int NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS habitats (
 id text PRIMARY KEY, zone_id text NOT NULL REFERENCES zones, name text NOT NULL, kind text NOT NULL,
 manual boolean NOT NULL DEFAULT false, revision int NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS gateways (
 id text PRIMARY KEY, name text NOT NULL, habitat_id text UNIQUE NOT NULL REFERENCES habitats,
 site_id text NOT NULL REFERENCES sites, revision int NOT NULL DEFAULT 1, version int NOT NULL DEFAULT 1,
 ack_version int NOT NULL DEFAULT 0, last_seen_ms bigint, online boolean NOT NULL DEFAULT false,
 CHECK (ack_version<=version)
);
CREATE TABLE IF NOT EXISTS devices (
 id text PRIMARY KEY, name text NOT NULL, habitat_id text NOT NULL REFERENCES habitats,
 gateway_id text NOT NULL REFERENCES gateways, type text NOT NULL, capabilities jsonb NOT NULL,
 revision int NOT NULL DEFAULT 1, last_seen_ms bigint, online boolean NOT NULL DEFAULT false,
 readings jsonb NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS one_hopper_reader ON devices(habitat_id) WHERE capabilities ? 'hopper.level';
CREATE TABLE IF NOT EXISTS streams (
 id text PRIMARY KEY, name text NOT NULL, habitat_id text NOT NULL REFERENCES habitats, device_id text NOT NULL REFERENCES devices,
 source text NOT NULL CHECK(source IN ('wide','feeder')), enabled boolean NOT NULL, is_default boolean NOT NULL,
 online boolean NOT NULL DEFAULT false, revision int NOT NULL DEFAULT 1, UNIQUE(habitat_id,source), CHECK(NOT is_default OR enabled)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_primary_stream ON streams(habitat_id) WHERE is_default;
CREATE TABLE IF NOT EXISTS fleet_initialized (id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS retired_fleet_ids (entity text, id text, retired_ms bigint NOT NULL, PRIMARY KEY(entity,id));
CREATE TABLE IF NOT EXISTS device_commands (
 id text PRIMARY KEY, device_id text NOT NULL, gateway_id text NOT NULL, capability text NOT NULL,
 source text NOT NULL, source_id text NOT NULL, version int NOT NULL, created_ms bigint NOT NULL, expires_ms bigint NOT NULL,
 status text NOT NULL, result jsonb NOT NULL DEFAULT '{}', ack_ms bigint, UNIQUE(source,source_id)
);
CREATE INDEX IF NOT EXISTS recent_device_commands ON device_commands(device_id,created_ms DESC);
CREATE TABLE IF NOT EXISTS fleet_offsets (
 gateway_id text NOT NULL, topic text NOT NULL, seq bigint NOT NULL, ts_ms bigint NOT NULL, PRIMARY KEY(gateway_id,topic)
);
CREATE TABLE IF NOT EXISTS fleet_events (
 gateway_id text NOT NULL, device_id text NOT NULL, seq bigint NOT NULL, ts_ms bigint NOT NULL, kind text NOT NULL, active boolean NOT NULL,
 PRIMARY KEY(gateway_id,device_id,seq)
);
ALTER TABLE hoppers ADD COLUMN IF NOT EXISTS observed_ms bigint;
ALTER TABLE hoppers ADD COLUMN IF NOT EXISTS stock_ms bigint;
ALTER TABLE hoppers ADD COLUMN IF NOT EXISTS reading_device text;
ALTER TABLE hoppers ADD COLUMN IF NOT EXISTS stock_source text NOT NULL DEFAULT 'estimate';

-- Every state change supersedes the signed edge configuration, even if a
-- different hold keeps the resident unavailable. Never overwrite health.
CREATE OR REPLACE FUNCTION gh_fleet_pet_changed() RETURNS trigger AS $$
BEGIN
 UPDATE gateways SET version=version+1 WHERE habitat_id=NEW.habitat;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS fleet_pet_changed ON pets;
CREATE TRIGGER fleet_pet_changed AFTER UPDATE OF health,maintenance,fault,policy ON pets
 FOR EACH ROW WHEN (OLD.health IS DISTINCT FROM NEW.health OR OLD.maintenance IS DISTINCT FROM NEW.maintenance
 OR OLD.fault IS DISTINCT FROM NEW.fault OR OLD.policy IS DISTINCT FROM NEW.policy) EXECUTE FUNCTION gh_fleet_pet_changed();

-- Disabling the last camera is an operational outage, independent of the
-- resident's veterinary status and of any injected simulation fault.
ALTER TABLE pets ADD COLUMN IF NOT EXISTS stream_paused boolean NOT NULL DEFAULT false;
CREATE OR REPLACE FUNCTION gh_habitat_state_event() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts)
  VALUES('habitat:'||NEW.habitat,'state',jsonb_build_object(
    'pet',NEW.id,
    'health',CASE WHEN NEW.maintenance AND NEW.health='active' THEN 'maintenance' ELSE NEW.health END,
    'available',NEW.health='active' AND NEW.fault='none' AND NOT NEW.maintenance AND NOT NEW.stream_paused
  ),(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS habitat_state_changed ON pets;
CREATE TRIGGER habitat_state_changed AFTER UPDATE OF health,fault,policy,maintenance,stream_paused ON pets FOR EACH ROW
WHEN (OLD.health IS DISTINCT FROM NEW.health OR OLD.fault IS DISTINCT FROM NEW.fault
  OR OLD.policy IS DISTINCT FROM NEW.policy OR OLD.maintenance IS DISTINCT FROM NEW.maintenance OR OLD.stream_paused IS DISTINCT FROM NEW.stream_paused)
EXECUTE FUNCTION gh_habitat_state_event();
