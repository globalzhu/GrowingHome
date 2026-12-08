-- Legacy maps cannot attest a real air line. Keep existing identifiers for
-- isolation, while treating an absent air circuit as an incomplete survey.
ALTER TABLE fleet_dependencies ADD COLUMN IF NOT EXISTS air text;
CREATE TABLE IF NOT EXISTS aquatic_rooms(habitat_id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS aquatic_authorizations(
 id text PRIMARY KEY, tank text NOT NULL, revision integer NOT NULL, kind text NOT NULL,
 species text NOT NULL, stage text NOT NULL, quantity integer NOT NULL CHECK(quantity>0),
 habitat_id text NOT NULL, zone_id text NOT NULL, pet text NOT NULL, gateway_id text NOT NULL,
 device_id text NOT NULL, device_revision int NOT NULL, dependency_revision int NOT NULL,
 binding_id text, menu jsonb NOT NULL, calibration text NOT NULL, actor text NOT NULL,
 approved_ms bigint NOT NULL, revoked_ms bigint, reason text, fingerprint text NOT NULL,
 CHECK ((kind='turtle' AND binding_id IS NOT NULL) OR (kind='fish' AND binding_id IS NULL))
);
ALTER TABLE aquatic_authorizations ADD COLUMN IF NOT EXISTS valid_until_ms bigint;
ALTER TABLE aquatic_authorizations ADD COLUMN IF NOT EXISTS equipment_fingerprint text;
-- 089 replaces the empty relation when the inventory tables exist. Never reset
-- a previously installed equipment gate while migrations are being replayed.
DO $$ BEGIN
 IF to_regclass('aquatic_equipment_gate') IS NULL THEN
  CREATE VIEW aquatic_equipment_gate AS
    SELECT NULL::text device_id,NULL::text gateway_id,NULL::text tank_id,NULL::text fingerprint,
      NULL::bigint valid_until_ms WHERE false;
 END IF;
END $$;
ALTER TABLE offline_meal_plans ADD COLUMN IF NOT EXISTS aquatic_authorization text REFERENCES aquatic_authorizations;
CREATE UNIQUE INDEX IF NOT EXISTS aquatic_one_current ON aquatic_authorizations(tank) WHERE revoked_ms IS NULL;
CREATE TABLE IF NOT EXISTS aquatic_observations(
 id text PRIMARY KEY,tank text NOT NULL,revision integer NOT NULL,kind text NOT NULL,
 observed_ms bigint NOT NULL,recorded_ms bigint NOT NULL,actor text NOT NULL,
 detail jsonb NOT NULL, unsafe boolean NOT NULL,fingerprint text NOT NULL
);
CREATE INDEX IF NOT EXISTS aquatic_observation_order ON aquatic_observations(tank,revision,observed_ms DESC);
CREATE TABLE IF NOT EXISTS aquatic_cease(gateway_id text PRIMARY KEY,version int NOT NULL);
-- Changes of membership must not expose the previous, unguarded room again.
INSERT INTO aquatic_rooms SELECT habitat_id FROM aquatic_tanks WHERE habitat_id IS NOT NULL ON CONFLICT DO NOTHING;
WITH guarded AS (
 INSERT INTO aquatic_rooms SELECT habitat FROM pets WHERE lower(species)='fish'
 OR (lower(species)='turtle' AND NOT(id='moss' AND habitat='pond'))
 ON CONFLICT DO NOTHING RETURNING habitat_id
) UPDATE gateways SET version=version+1 WHERE habitat_id IN(SELECT habitat_id FROM guarded);
CREATE OR REPLACE VIEW aquatic_current AS
 SELECT a.* FROM aquatic_authorizations a JOIN aquatic_tanks t ON t.id=a.tank
 JOIN habitats h ON h.id=t.habitat_id JOIN pets p ON p.habitat=h.id AND p.id=a.pet
 JOIN gateways g ON g.habitat_id=h.id AND g.id=a.gateway_id
 JOIN devices d ON d.gateway_id=g.id AND d.habitat_id=h.id AND d.id=a.device_id
 JOIN fleet_dependencies fd ON fd.gateway_id=g.id AND fd.air IS NOT NULL
 LEFT JOIN aquatic_equipment_gate eq ON eq.device_id=d.id
 WHERE (eq.device_id IS NULL AND a.equipment_fingerprint IS NULL OR
    (eq.gateway_id=g.id AND (eq.tank_id IS NULL OR eq.tank_id=t.id) AND eq.fingerprint=a.equipment_fingerprint AND eq.valid_until_ms=a.valid_until_ms))
 AND ((t.mode='simulation' AND NOT EXISTS(SELECT FROM farm_verified_residents fv WHERE fv.pet=p.id))
   OR (t.mode='real' AND EXISTS(SELECT FROM farm_verified_residents fv WHERE fv.pet=p.id AND fv.habitat_id=h.id AND fv.verified_ms<=a.approved_ms)))
 AND a.revoked_ms IS NULL AND t.habitat_id=a.habitat_id AND h.zone_id=a.zone_id
 AND p.species=t.kind AND p.health<>'departed' AND t.revision=a.revision AND t.species=a.species
 AND t.stage=a.stage AND t.kind=a.kind AND t.quantity=a.quantity AND t.quantity>0
 AND d.type='feeder' AND d.capabilities ? 'feed.dispense' AND d.revision=a.device_revision
 AND fd.revision=a.dependency_revision;
-- An unknown tank or an empty former tank is observation-only. An authorised
-- turtle can use only the immutable, explicitly calibrated version of its menu.
CREATE OR REPLACE VIEW demo_feeding_residents AS SELECT p.id FROM pets p
 WHERE (p.species IN ('rabbit','dog') OR (p.species='turtle' AND p.id='moss' AND p.habitat='pond'))
 AND NOT EXISTS (SELECT FROM aquatic_rooms ar WHERE ar.habitat_id=p.habitat)
 AND NOT EXISTS (SELECT FROM farm_verified_residents v WHERE v.pet=p.id);
CREATE OR REPLACE VIEW aquatic_guarded AS
 SELECT h.id habitat_id FROM habitats h WHERE EXISTS(SELECT FROM aquatic_rooms r WHERE r.habitat_id=h.id)
 OR EXISTS(SELECT FROM aquatic_tanks t WHERE t.habitat_id=h.id)
 OR EXISTS(SELECT FROM pets p WHERE p.habitat=h.id AND (lower(p.species)='fish' OR
 (lower(p.species)='turtle' AND NOT (p.id='moss' AND p.habitat='pond'))));
CREATE OR REPLACE VIEW feeding_slot_access AS
 SELECT a.id,a.can_reserve AND v.ok can_reserve,a.can_dispatch AND v.ok can_dispatch
 FROM species_slot_access a JOIN slots s ON s.id=a.id JOIN pets p ON p.id=s.pet
 CROSS JOIN LATERAL (SELECT (
   ((p.species IN('rabbit','dog') OR (p.species='turtle' AND p.id='moss' AND p.habitat='pond'))
      AND NOT EXISTS(SELECT FROM aquatic_guarded gr WHERE gr.habitat_id=p.habitat))
   OR (s.kind='meal' AND s.grams IS NOT NULL AND s.product_id IS NOT NULL AND s.plan_id IS NOT NULL
    AND EXISTS(SELECT FROM aquatic_current c JOIN meal_bindings b ON b.id=c.binding_id
     JOIN meal_templates tm ON tm.id=b.template_id
     WHERE c.kind='turtle' AND c.pet=p.id AND b.pet=p.id AND c.binding_id=s.plan_id
       AND (c.valid_until_ms IS NULL OR s.due_ms+1799999<c.valid_until_ms) AND tm.meals=c.menu AND tm.snacks='[]'::jsonb AND s.due_ms>=c.approved_ms))) ok) v;

CREATE OR REPLACE FUNCTION gh_aquatic_now() RETURNS bigint LANGUAGE sql AS $$
 SELECT coalesce(nullif(current_setting('gh.aquatic_now',true),'')::bigint,
    (extract(epoch from clock_timestamp())*1000)::bigint)
$$;
CREATE OR REPLACE FUNCTION gh_aquatic_must_stop(room text, at_ms bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS(SELECT FROM gateways g WHERE g.habitat_id=room AND
  (EXISTS(SELECT FROM aquatic_authorizations a WHERE a.gateway_id=g.id AND a.kind='turtle' AND a.revoked_ms IS NULL)
   OR EXISTS(SELECT FROM aquatic_cease c WHERE c.gateway_id=g.id AND c.version>g.ack_version)
   OR EXISTS(SELECT FROM offline_meal_plans l WHERE l.gateway_id=g.id AND l.expires_ms>at_ms)
   OR EXISTS(SELECT FROM device_commands c WHERE c.gateway_id=g.id AND c.source='job' AND c.status IN('pending','timeout') AND c.expires_ms>at_ms))
  AND NOT coalesce(g.online AND g.ack_version=g.version AND g.stop_ack_version=g.version
    AND g.last_seen_ms BETWEEN at_ms-30000 AND at_ms+2000
    AND EXISTS(SELECT FROM fleet_blocked b WHERE b.gateway_id=g.id),false))
$$;
CREATE OR REPLACE FUNCTION gh_invalidate_aquatic(room text, why text, at_ms bigint) RETURNS void AS $$
DECLARE previously_active boolean;
BEGIN
 IF room IS NULL THEN RETURN; END IF;
 INSERT INTO aquatic_rooms VALUES(room) ON CONFLICT DO NOTHING;
 SELECT EXISTS(SELECT FROM aquatic_authorizations WHERE habitat_id=room AND revoked_ms IS NULL AND kind='turtle') INTO previously_active;
 UPDATE aquatic_authorizations SET revoked_ms=at_ms,reason=why WHERE habitat_id=room AND revoked_ms IS NULL;
 UPDATE gateways SET version=version+1 WHERE habitat_id=room;
 IF previously_active THEN
   INSERT INTO aquatic_cease SELECT id,version FROM gateways WHERE habitat_id=room
    ON CONFLICT(gateway_id) DO UPDATE SET version=excluded.version;
 END IF;
 WITH interrupted AS (
  UPDATE jobs j SET state='manual',cause='aquatic-hold' FROM pets p WHERE j.pet=p.id AND p.habitat=room
  AND j.state IN ('scheduled','queued','waiting_pet','retrying','dispatching') RETURNING j.id
 ) INSERT INTO care_verifications(job,opened_ms,reason) SELECT id,at_ms,'aquatic-hold' FROM interrupted ON CONFLICT DO NOTHING;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION gh_aquatic_changed() RETURNS trigger AS $$
DECLARE r text; stamp bigint:=gh_aquatic_now();
BEGIN
 IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NEW.revision<=OLD.revision THEN RAISE EXCEPTION 'AQUATIC_REVISION_REQUIRED'; END IF;
 FOR r IN SELECT DISTINCT x FROM unnest(ARRAY[OLD.habitat_id,NEW.habitat_id]) x WHERE x IS NOT NULL LOOP
  IF gh_aquatic_must_stop(r,stamp) THEN RAISE EXCEPTION 'AQUATIC_STOP_REQUIRED'; END IF;
  PERFORM gh_invalidate_aquatic(r,'tank-changed',stamp);
 END LOOP;
 RETURN coalesce(NEW,OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS aquatic_changed ON aquatic_tanks;
CREATE TRIGGER aquatic_changed BEFORE INSERT OR UPDATE OR DELETE ON aquatic_tanks
 FOR EACH ROW EXECUTE FUNCTION gh_aquatic_changed();
CREATE OR REPLACE FUNCTION gh_aquatic_asset_changed() RETURNS trigger AS $$
DECLARE r text; stamp bigint:=gh_aquatic_now();
BEGIN
 IF TG_OP='UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='fleet_dependencies' THEN
  SELECT habitat_id INTO r FROM gateways WHERE id=coalesce(NEW.gateway_id,OLD.gateway_id);
 ELSE r:=coalesce(NEW.habitat_id,OLD.habitat_id); END IF;
 IF EXISTS(SELECT FROM aquatic_guarded gr WHERE gr.habitat_id=r) THEN
   IF gh_aquatic_must_stop(r,stamp) THEN RAISE EXCEPTION 'AQUATIC_STOP_REQUIRED'; END IF;
   PERFORM gh_invalidate_aquatic(r,'asset-changed',stamp);
 END IF;
 RETURN coalesce(NEW,OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS aquatic_device_changed ON devices;
CREATE TRIGGER aquatic_device_changed BEFORE INSERT OR UPDATE OF id,habitat_id,gateway_id,type,capabilities,revision OR DELETE ON devices
 FOR EACH ROW EXECUTE FUNCTION gh_aquatic_asset_changed();
DROP TRIGGER IF EXISTS aquatic_map_changed ON fleet_dependencies;
CREATE TRIGGER aquatic_map_changed AFTER INSERT OR UPDATE OR DELETE ON fleet_dependencies
 FOR EACH ROW EXECUTE FUNCTION gh_aquatic_asset_changed();
