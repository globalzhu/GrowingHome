-- Each published pet has a keeper by identity. Observations snapshot the pets present at collection.
CREATE TABLE IF NOT EXISTS gh_keeper_memory (
 pet_id text NOT NULL REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
 kit_id text NOT NULL, kind text NOT NULL, source text NOT NULL, slot text NOT NULL,
 observed_ms bigint NOT NULL, detail jsonb NOT NULL, memory_id bigserial UNIQUE,
 PRIMARY KEY(pet_id,kit_id,kind,source,slot)
);
CREATE INDEX IF NOT EXISTS gh_keeper_memory_recent ON gh_keeper_memory(pet_id,observed_ms DESC,memory_id DESC);
CREATE TABLE IF NOT EXISTS gh_keeper_reels (
 id uuid PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 asset text NOT NULL, day text NOT NULL, at_ms bigint NOT NULL, pets text[] NOT NULL,
 durations float8[] NOT NULL, UNIQUE(kit_id,day)
);
ALTER TABLE gh_keeper_reels ADD COLUMN IF NOT EXISTS visible boolean NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS gh_keeper_segments (
 reel uuid REFERENCES gh_keeper_reels(id) ON DELETE CASCADE, ordinal int NOT NULL,
 media bytea NOT NULL, PRIMARY KEY(reel,ordinal)
);
CREATE TABLE IF NOT EXISTS gh_keeper_dialogue (
 id uuid PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 pet_id text NOT NULL REFERENCES gh_trial_pets(id) ON DELETE CASCADE, at_ms bigint NOT NULL,
 question text NOT NULL, answer text, model text
);
CREATE INDEX IF NOT EXISTS gh_keeper_dialogue_recent ON gh_keeper_dialogue(user_id,pet_id,at_ms DESC);

CREATE OR REPLACE FUNCTION gh_keeper_telemetry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE observed jsonb;
BEGIN
 IF NOT NEW.trusted_field THEN RETURN NEW; END IF;
 SELECT jsonb_object_agg(key,value) INTO observed FROM jsonb_each(NEW.readings)
 WHERE key IN ('water_temp_1','water_temp_2','water_temperature_c','air_temp','air_humidity','humidity_percent','temperature_c','bask_temp','uv_index','tds') AND jsonb_typeof(value)='number';
 IF observed IS NULL THEN RETURN NEW; END IF;
 INSERT INTO gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
 SELECT m.pet_id,k.id,'telemetry',a.id,(NEW.at_ms/3600000)::text,NEW.at_ms,observed
 FROM gh_unit_kits k JOIN gh_unit_live_pages m ON m.kit_id=k.id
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
DROP TRIGGER IF EXISTS gh_keeper_capture_telemetry ON care_telemetry_raw;
CREATE TRIGGER gh_keeper_capture_telemetry AFTER INSERT ON care_telemetry_raw FOR EACH ROW EXECUTE FUNCTION gh_keeper_telemetry();

CREATE OR REPLACE FUNCTION gh_keeper_plan() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state='accepted' AND OLD.state IS DISTINCT FROM NEW.state THEN
 INSERT INTO gh_keeper_memory SELECT m.pet_id,NEW.kit_id,'review',NEW.model,NEW.id::text,NEW.created_ms,
 jsonb_build_object('feeding',NEW.result#>>'{feeding,decision}','health',NEW.result#>>'{health,decision}','basking',NEW.result#>>'{basking,decision}')
 FROM gh_unit_live_pages m WHERE m.kit_id=NEW.kit_id ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_capture_plan ON gh_unit_care_reviews;
CREATE TRIGGER gh_keeper_capture_plan AFTER UPDATE OF state ON gh_unit_care_reviews FOR EACH ROW EXECUTE FUNCTION gh_keeper_plan();
