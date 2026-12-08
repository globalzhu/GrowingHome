-- No inferred physical topology. Absence of an inventory row means unverified.
ALTER TABLE gateways ADD COLUMN IF NOT EXISTS offline_hours int NOT NULL DEFAULT 48 CHECK(offline_hours IN (12,24,48));
ALTER TABLE gateways ADD COLUMN IF NOT EXISTS stop_ack_version int NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS telemetry_version int NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS fleet_dependencies (
 gateway_id text PRIMARY KEY REFERENCES gateways(id) ON DELETE CASCADE,
 power text NOT NULL, water text NOT NULL, network text NOT NULL,
 equipment text NOT NULL, controller text NOT NULL, revision int NOT NULL
);
CREATE TABLE IF NOT EXISTS fleet_protection_requests (
 id text PRIMARY KEY, digest text NOT NULL
);
CREATE TABLE IF NOT EXISTS fleet_incidents (
 id text PRIMARY KEY, scope text NOT NULL, target text NOT NULL, reason text NOT NULL,
 opened_ms bigint NOT NULL, opened_by text NOT NULL, taken_ms bigint, taken_by text,
 closed_ms bigint, closed_by text
);
DROP INDEX IF EXISTS fleet_active_scope;
CREATE INDEX IF NOT EXISTS fleet_open_scopes ON fleet_incidents(scope,target) WHERE closed_ms IS NULL;
-- Snapshot the actual blast radius. Later inventory edits cannot release a live stop.
CREATE TABLE IF NOT EXISTS fleet_incident_targets (
 incident text REFERENCES fleet_incidents(id), gateway_id text NOT NULL, habitat_id text NOT NULL,
 zone_id text NOT NULL, PRIMARY KEY(incident,gateway_id)
);
ALTER TABLE fleet_incident_targets ADD COLUMN IF NOT EXISTS released_ms bigint;
CREATE INDEX IF NOT EXISTS fleet_incident_gateway ON fleet_incident_targets(gateway_id);
CREATE OR REPLACE VIEW fleet_blocked AS
 SELECT DISTINCT t.gateway_id,t.habitat_id FROM fleet_incident_targets t
 JOIN fleet_incidents i ON i.id=t.incident WHERE i.closed_ms IS NULL AND t.released_ms IS NULL;
CREATE TABLE IF NOT EXISTS fleet_rollouts (
 id text PRIMARY KEY, hours int NOT NULL CHECK(hours IN (12,24,48)), state text NOT NULL
 CHECK(state IN ('observing','ready','completed','rolled_back')), started_ms bigint NOT NULL,
 stage_ms bigint NOT NULL, confirmed_ms bigint, ended_ms bigint, reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS one_fleet_rollout ON fleet_rollouts((true)) WHERE state IN ('observing','ready');
CREATE TABLE IF NOT EXISTS fleet_rollout_targets (
 rollout text REFERENCES fleet_rollouts(id), gateway_id text NOT NULL, zone_id text NOT NULL,
 previous_hours int NOT NULL, version int NOT NULL, changed_ms bigint NOT NULL,
 PRIMARY KEY(rollout,gateway_id)
);
ALTER TABLE fleet_alerts DROP CONSTRAINT IF EXISTS fleet_alerts_kind_check;
ALTER TABLE fleet_alerts ADD CONSTRAINT fleet_alerts_kind_check CHECK(kind IN (
 'gateway_offline','device_offline','stream_down','low_hopper','fulfillment_failed','fulfillment_backlog','environment_fault','protection_stop'));
-- A job can be allocated after recovery (worker restart). Never replay a missed
-- meal whose service time was inside a stop. The signed offline report may
-- still reconcile an actual earlier serving through its normal evidence path.
CREATE OR REPLACE FUNCTION gh_hold_interrupted_meal() RETURNS trigger AS $$
BEGIN
 IF NEW.state IN ('queued','scheduled','retrying','waiting_pet','dispatching') AND EXISTS(
    SELECT 1 FROM slots s JOIN pets p ON p.id=s.pet JOIN fleet_incident_targets t ON t.habitat_id=p.habitat
    JOIN fleet_incidents i ON i.id=t.incident WHERE s.id=NEW.slot AND s.kind='meal'
      AND s.due_ms>=i.opened_ms-1800000 AND s.due_ms<=coalesce(t.released_ms,i.closed_ms,NEW.created_ms)
 ) THEN NEW.state='manual'; NEW.cause='protection-stop'; END IF;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS hold_interrupted_meal ON jobs;
CREATE TRIGGER hold_interrupted_meal BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION gh_hold_interrupted_meal();

-- A manual task is not authorization to dispense. Create a pending review
-- for both live interruptions and old missed slots first allocated on restart.
CREATE OR REPLACE FUNCTION gh_review_interrupted_meal() RETURNS trigger AS $$
BEGIN
 INSERT INTO care_verifications(job,opened_ms,reason)
 SELECT NEW.id,greatest(NEW.created_ms,coalesce(max(coalesce(t.released_ms,i.opened_ms)),NEW.created_ms)),'protection-stop'
 FROM pets p JOIN fleet_incident_targets t ON t.habitat_id=p.habitat
 JOIN fleet_incidents i ON i.id=t.incident WHERE p.id=NEW.pet
 ON CONFLICT(job) DO NOTHING;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS review_interrupted_meal ON jobs;
CREATE TRIGGER review_interrupted_meal AFTER INSERT OR UPDATE OF state,cause ON jobs
 FOR EACH ROW WHEN(NEW.state='manual' AND NEW.cause='protection-stop')
 EXECUTE FUNCTION gh_review_interrupted_meal();
INSERT INTO care_verifications(job,opened_ms,reason)
 SELECT id,created_ms,'protection-stop' FROM jobs WHERE state='manual' AND cause='protection-stop'
 ON CONFLICT(job) DO NOTHING;
