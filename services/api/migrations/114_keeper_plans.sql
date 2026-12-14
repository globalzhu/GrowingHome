-- No device automation is enabled by this migration. A person must approve a
-- particular schedule for the current unit, occupants and installed outlets.
CREATE TABLE IF NOT EXISTS gh_keeper_plans (
 kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 revision integer NOT NULL, data jsonb, enabled_by text, enabled_at bigint, binding text,
 updated_ms bigint NOT NULL,
 CHECK ((enabled_by IS NULL) = (enabled_at IS NULL)),
 CHECK ((enabled_by IS NULL) = (binding IS NULL))
);
CREATE TABLE IF NOT EXISTS gh_keeper_runs (
 id text PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 day date, slot text, at_ms bigint NOT NULL, title text NOT NULL, result text NOT NULL, detail text NOT NULL,
 request_id text UNIQUE REFERENCES gh_unit_switch_requests(id),
 UNIQUE(kit_id,day,slot)
);
CREATE INDEX IF NOT EXISTS gh_keeper_run_log ON gh_keeper_runs(kit_id, at_ms DESC);
CREATE TABLE IF NOT EXISTS gh_keeper_suggestions (
 id text PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 pet_id text NOT NULL REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES gh_app_accounts(user_id) ON DELETE CASCADE,
 at_ms bigint NOT NULL, note text NOT NULL, resolved_ms bigint
);
CREATE INDEX IF NOT EXISTS gh_keeper_pending ON gh_keeper_suggestions(kit_id, at_ms DESC) WHERE resolved_ms IS NULL;

-- Revoke at the source of each change, even while the edge is disconnected.
-- The first affected row clears the grant. Later triggers in this transaction
-- (e.g. the matching equipment audit event) must not increment it again.
CREATE OR REPLACE FUNCTION gh_keeper_revoke(target text, reason text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
 stamp bigint := (extract(epoch FROM clock_timestamp())*1000)::bigint;
 event_id uuid := gen_random_uuid();
 title text := '已暂停自动执行';
BEGIN
 IF target IS NULL THEN RETURN; END IF;
 UPDATE gh_keeper_plans SET enabled_by=NULL,enabled_at=NULL,binding=NULL,
   revision=revision+1,updated_ms=stamp
 WHERE kit_id=target AND enabled_by IS NOT NULL;
 IF NOT FOUND THEN RETURN; END IF;
 INSERT INTO gh_keeper_runs(id,kit_id,at_ms,title,result,detail)
 VALUES(event_id,target,stamp,title,'计划变更',reason);
 INSERT INTO gh_keeper_memory(pet_id,kit_id,kind,source,slot,observed_ms,detail)
 SELECT pet_id,target,'plan','小比兜',event_id::text,stamp,
        jsonb_build_object('action',title,'result',reason)
 FROM gh_trial_pet_units WHERE kit_id=target;
END $$;

-- Comparing current asset data alone would miss reinstalling the same item in
-- the same location. Check the append-only installation/maintenance events too.
CREATE OR REPLACE FUNCTION gh_keeper_asset_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE affected jsonb; target text;
BEGIN
 IF TG_TABLE_NAME='equipment_history' THEN
   affected := NEW.asset_ids;
 ELSE
   IF TG_OP='UPDATE' AND OLD.plan_id=NEW.plan_id AND OLD.id=NEW.id
     AND NOT EXISTS (
       SELECT FROM unnest(ARRAY['state','location','serial','model','device_id','gateway_id','tank_id']) k
       WHERE OLD.data->k IS DISTINCT FROM NEW.data->k
     )
     AND OLD.data#>'{inventory,in_stock}' IS NOT DISTINCT FROM NEW.data#>'{inventory,in_stock}'
     AND OLD.data#>'{inventory,condition}' IS NOT DISTINCT FROM NEW.data#>'{inventory,condition}'
   THEN RETURN NULL; END IF;
   affected := jsonb_build_array(OLD.id);
 END IF;
 FOR target IN
   SELECT p.kit_id FROM gh_unit_power p JOIN gh_keeper_plans h USING(kit_id)
   WHERE h.enabled_by IS NOT NULL AND
     (affected ? p.strip OR p.assets ?| ARRAY(SELECT jsonb_array_elements_text(affected)))
 LOOP
   PERFORM gh_keeper_revoke(target,'排插或负载设备有变动，请检查安装和状态后重新授权。');
 END LOOP;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_check_asset ON equipment_assets;
CREATE TRIGGER gh_keeper_check_asset AFTER UPDATE OF id,plan_id,data OR DELETE ON equipment_assets
 FOR EACH ROW EXECUTE FUNCTION gh_keeper_asset_changed();
DROP TRIGGER IF EXISTS gh_keeper_check_service ON equipment_history;
CREATE TRIGGER gh_keeper_check_service AFTER INSERT ON equipment_history
 FOR EACH ROW WHEN (NEW.kind IN ('maintain','install','disable','retire','return','calibrate'))
 EXECUTE FUNCTION gh_keeper_asset_changed();

-- Explicit column list prevents state samples, heat interlocks and timestamps
-- from ever cycling the grant. Include silent ON DELETE SET NULL changes.
CREATE OR REPLACE FUNCTION gh_keeper_power_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND
   ROW(OLD.kit_id,OLD.strip,OLD.device,OLD.assets,OLD.adopter,OLD.key_hash)
   IS NOT DISTINCT FROM
   ROW(NEW.kit_id,NEW.strip,NEW.device,NEW.assets,NEW.adopter,NEW.key_hash)
 THEN RETURN NULL; END IF;
 PERFORM gh_keeper_revoke(OLD.kit_id,'设备绑定或操作权限已变动，请重新核对计划。');
 IF TG_OP='UPDATE' AND OLD.kit_id<>NEW.kit_id THEN
   PERFORM gh_keeper_revoke(NEW.kit_id,'设备所属单元已变动，请重新核对计划。');
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_check_power ON gh_unit_power;
CREATE TRIGGER gh_keeper_check_power AFTER UPDATE OF kit_id,strip,device,assets,adopter,key_hash
 OR DELETE ON gh_unit_power FOR EACH ROW EXECUTE FUNCTION gh_keeper_power_changed();

CREATE OR REPLACE FUNCTION gh_keeper_kit_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 PERFORM gh_keeper_revoke(NEW.id,'饲养单元配置已变动，请重新核对计划。');
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_check_kit ON gh_unit_kits;
CREATE TRIGGER gh_keeper_check_kit AFTER UPDATE OF revision,data ON gh_unit_kits
 FOR EACH ROW WHEN (
   OLD.revision IS DISTINCT FROM NEW.revision OR
   OLD.data->'unit' IS DISTINCT FROM NEW.data->'unit' OR
   OLD.data->'parts' IS DISTINCT FROM NEW.data->'parts' OR
   OLD.data->'profile' IS DISTINCT FROM NEW.data->'profile' OR
   OLD.data->'phase' IS DISTINCT FROM NEW.data->'phase'
 ) EXECUTE FUNCTION gh_keeper_kit_changed();

CREATE OR REPLACE FUNCTION gh_keeper_pet_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
 IF TG_OP='UPDATE' AND
   ROW(OLD.kit_id,OLD.adopter,OLD.published,OLD.species,OLD.content->'members')
   IS NOT DISTINCT FROM
   ROW(NEW.kit_id,NEW.adopter,NEW.published,NEW.species,NEW.content->'members')
 THEN RETURN NULL; END IF;
 FOR target IN
   SELECT DISTINCT k FROM unnest(ARRAY[OLD.kit_id,NEW.kit_id]) k WHERE k IS NOT NULL
   UNION SELECT kit_id FROM gh_unit_live_pages WHERE pet_id=coalesce(NEW.id,OLD.id)
    AND (OLD.kit_id IS NULL OR NEW.kit_id IS NULL)
 LOOP
   PERFORM gh_keeper_revoke(target,'爱宠归属、成员或发布状态已变动，请重新核对计划。');
 END LOOP;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_check_pet ON gh_trial_pets;
CREATE TRIGGER gh_keeper_check_pet AFTER INSERT OR UPDATE OF kit_id,adopter,published,species,content
 OR DELETE ON gh_trial_pets FOR EACH ROW EXECUTE FUNCTION gh_keeper_pet_changed();

-- Legacy live pages define membership only for accounts without a canonical kit.
-- The camera editor deletes and reinserts all links, including unchanged ones.
-- Remember each page's first binding locally to this transaction and compare
-- the final effective assignment at commit, before another poll can observe it.
CREATE OR REPLACE FUNCTION gh_keeper_page_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
 previous jsonb := coalesce(nullif(current_setting('gh.keeper_pages',true),'')::jsonb,'{}'::jsonb);
 pet text; target text;
 reason text := '爱宠所属单元已变动，请重新核对计划。';
BEGIN
 IF TG_WHEN='BEFORE' AND NOT EXISTS (
   SELECT FROM gh_keeper_plans WHERE kit_id IN (OLD.kit_id,NEW.kit_id) AND enabled_by IS NOT NULL
 ) THEN RETURN coalesce(NEW,OLD); END IF;
 FOR pet IN SELECT DISTINCT id FROM unnest(ARRAY[OLD.pet_id,NEW.pet_id]) id WHERE id IS NOT NULL LOOP
   SELECT kit_id INTO target FROM gh_trial_pet_units WHERE pet_id=pet;
   IF TG_WHEN='BEFORE' THEN
     IF NOT previous ? pet THEN
       -- On a cascading page deletion the parent pet may already be absent.
       IF target IS NULL AND OLD.pet_id=pet THEN target := OLD.kit_id; END IF;
       previous := previous || jsonb_build_object(pet,target);
       PERFORM set_config('gh.keeper_pages',previous::text,true);
     END IF;
   ELSIF previous ? pet AND previous->>pet IS DISTINCT FROM target THEN
     PERFORM gh_keeper_revoke(previous->>pet,reason);
     PERFORM gh_keeper_revoke(target,reason);
   END IF;
 END LOOP;
 RETURN coalesce(NEW,OLD);
END $$;
DROP TRIGGER IF EXISTS gh_keeper_capture_page ON gh_unit_live_pages;
CREATE TRIGGER gh_keeper_capture_page BEFORE INSERT OR UPDATE OR DELETE ON gh_unit_live_pages
 FOR EACH ROW EXECUTE FUNCTION gh_keeper_page_changed();
DROP TRIGGER IF EXISTS gh_keeper_check_page ON gh_unit_live_pages;
CREATE CONSTRAINT TRIGGER gh_keeper_check_page AFTER INSERT OR UPDATE OR DELETE ON gh_unit_live_pages
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION gh_keeper_page_changed();
