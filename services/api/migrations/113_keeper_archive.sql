-- A correction is another immutable observation. Only the head of each
-- revision chain participates in growth, retrieval and plan preparation.
CREATE UNIQUE INDEX IF NOT EXISTS gh_keeper_correction
 ON gh_keeper_memory(pet_id,(detail->>'corrects'))
 WHERE kind='individual' AND detail->>'corrects' IS NOT NULL;
CREATE INDEX IF NOT EXISTS gh_keeper_by_kind
 ON gh_keeper_memory(pet_id,kind,observed_ms DESC,memory_id DESC);

-- Account members are currently identified by their registered name. Keep
-- retired records in the journal. A later reuse of that name must not cause
-- a new animal to inherit the previous animal's measurements.
CREATE TABLE IF NOT EXISTS gh_keeper_departures (
 pet_id text REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
 member text NOT NULL, through_id bigint NOT NULL,
 PRIMARY KEY(pet_id,member)
);
CREATE OR REPLACE FUNCTION gh_keeper_member_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO gh_keeper_departures
 SELECT OLD.id,coalesce(detail->>'member',''),max(memory_id)
 FROM gh_keeper_memory WHERE pet_id=OLD.id AND kind='individual'
 AND NOT (coalesce(NEW.content->'members','[""]'::jsonb) ? coalesce(detail->>'member',''))
 GROUP BY coalesce(detail->>'member','')
 ON CONFLICT(pet_id,member) DO UPDATE SET through_id=excluded.through_id;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_retire_members ON gh_trial_pets;
CREATE TRIGGER gh_keeper_retire_members AFTER UPDATE OF content ON gh_trial_pets
 FOR EACH ROW WHEN ((OLD.content->'members') IS DISTINCT FROM (NEW.content->'members'))
 EXECUTE FUNCTION gh_keeper_member_change();

CREATE OR REPLACE VIEW gh_keeper_current AS
 SELECT m.pet_id,m.kit_id,m.kind,m.source,m.slot,
 coalesce((m.detail->>'observedAt')::bigint,m.observed_ms) observed_ms,
 m.detail,m.memory_id
 FROM gh_keeper_memory m
 WHERE m.kind<>'individual' OR (
   EXISTS (SELECT 1 FROM gh_trial_pets p WHERE p.id=m.pet_id
    AND CASE WHEN coalesce(jsonb_array_length(p.content->'members'),0)=0
     THEN m.detail->>'member' IS NULL
     ELSE (p.content->'members') ? (m.detail->>'member') END)
   AND NOT EXISTS (SELECT 1 FROM gh_keeper_departures d WHERE d.pet_id=m.pet_id
     AND d.member=coalesce(m.detail->>'member','') AND m.memory_id<=d.through_id)
   AND NOT EXISTS (SELECT 1 FROM gh_keeper_memory r WHERE r.pet_id=m.pet_id
     AND r.kind='individual' AND r.detail->>'corrects'=m.memory_id::text)
 );

-- Canonical unit accounts exist before a camera is shared. Bind trusted
-- observations at collection time only, never infer earlier kit membership.
CREATE OR REPLACE FUNCTION gh_keeper_telemetry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE observed jsonb;
BEGIN
 IF NOT NEW.trusted_field THEN RETURN NEW; END IF;
 SELECT jsonb_object_agg(key,value) INTO observed FROM jsonb_each(NEW.readings)
 WHERE key IN ('water_temp_1','water_temp_2','water_temperature_c','air_temp','air_humidity','humidity_percent','temperature_c','bask_temp','uv_index','tds') AND jsonb_typeof(value)='number';
 IF observed IS NULL THEN RETURN NEW; END IF;
 INSERT INTO gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
 SELECT m.pet_id,k.id,'telemetry',a.id,(NEW.at_ms/3600000)::text,NEW.at_ms,observed
 FROM gh_unit_kits k JOIN gh_trial_pet_units m ON m.kit_id=k.id
 CROSS JOIN LATERAL jsonb_array_elements(k.data->'parts') p
 JOIN equipment_assets a ON a.id=p->>'asset'
 WHERE p->>'role'='use' AND a.data->>'device_id'=NEW.device AND a.data->>'gateway_id'=NEW.gateway
 AND k.data->>'phase' IS DISTINCT FROM 'paused' AND a.data#>>'{inventory,in_stock}'='true'
 AND a.data#>>'{inventory,condition}'='normal' AND a.data->>'state' NOT IN ('retired','disabled','maintenance','returned')
 AND NEW.at_ms>=coalesce((k.data->>'updated')::bigint,0)
 ON CONFLICT(pet_id,kit_id,kind,source,slot) DO UPDATE SET observed_ms=excluded.observed_ms,detail=excluded.detail
 WHERE excluded.observed_ms>gh_keeper_memory.observed_ms;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION gh_keeper_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state='accepted' AND OLD.state IS DISTINCT FROM NEW.state THEN
 INSERT INTO gh_keeper_memory SELECT m.pet_id,NEW.kit_id,'review',NEW.model,NEW.id::text,NEW.created_ms,
 jsonb_build_object('feeding',NEW.result#>>'{feeding,decision}','health',NEW.result#>>'{health,decision}','basking',NEW.result#>>'{basking,decision}')
 FROM gh_trial_pet_units m WHERE m.kit_id=NEW.kit_id ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
