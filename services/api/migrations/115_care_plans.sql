-- An observation is always distinct from a proposed or executable schedule.
-- Store a limited summary. Camera frames, transcripts and model requests stay out.
CREATE TABLE IF NOT EXISTS gh_keeper_assessments (
  kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
  pet_id text REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
  at_ms bigint NOT NULL, revision integer NOT NULL,
  scope text NOT NULL, binding text NOT NULL, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS gh_keeper_proposals (
  kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
  id text NOT NULL UNIQUE, revision integer NOT NULL, binding text NOT NULL,
  author text NOT NULL, created_ms bigint NOT NULL, data jsonb NOT NULL,
  rationale text NOT NULL, automatic_by text, approvals jsonb NOT NULL
);
ALTER TABLE gh_keeper_plans ADD COLUMN IF NOT EXISTS rationale text;
-- Power assets installed before condition recording may have no inventory
-- object, or an initial "unchecked" value. Losing verified status or undergoing
-- repair is different. Retain that distinction without editing the asset ledger.
CREATE TABLE IF NOT EXISTS gh_keeper_rechecks (
  asset_id text PRIMARY KEY REFERENCES equipment_assets(id) ON DELETE CASCADE
);
INSERT INTO gh_keeper_rechecks
 SELECT a.id FROM equipment_assets a
 WHERE a.data#>>'{inventory,condition}' IS DISTINCT FROM 'normal'
 AND EXISTS (SELECT 1 FROM equipment_history h WHERE h.asset_ids ? a.id
    AND (h.kind IN ('maintain','disable') OR h.data#>>'{inventory,condition}' IN ('normal','fault')))
 ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION gh_keeper_reinspect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.data#>>'{inventory,condition}'='normal' AND NEW.data#>>'{inventory,in_stock}'='true'
   AND NEW.data->>'state'='installed' THEN
   DELETE FROM gh_keeper_rechecks WHERE asset_id=NEW.id;
 ELSIF OLD.data#>>'{inventory,condition}' IN ('normal','fault')
    OR OLD.data->>'state' IN ('maintenance','disabled')
    OR NEW.data->>'state' IN ('maintenance','disabled')
    OR NEW.data#>>'{inventory,in_stock}'='false' THEN
   INSERT INTO gh_keeper_rechecks VALUES (NEW.id) ON CONFLICT DO NOTHING;
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_track_inspection ON equipment_assets;
CREATE TRIGGER gh_keeper_track_inspection AFTER UPDATE OF data ON equipment_assets
 FOR EACH ROW EXECUTE FUNCTION gh_keeper_reinspect();

-- Closing the last private adoption must never auto-accept a pending proposal.
CREATE OR REPLACE FUNCTION gh_keeper_adoption_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
 SELECT u.kit_id INTO target FROM gh_trial_pet_units u JOIN gh_trial_pets p ON p.id=u.pet_id
    WHERE p.id=coalesce(NEW.pet_id,OLD.pet_id) AND p.adopter IS NULL;
 IF target IS NOT NULL THEN
    DELETE FROM gh_keeper_proposals WHERE kit_id=target;
    PERFORM gh_keeper_revoke(target,'认养关系已变动，请重新核对关爱计划。');
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_private_adoption ON gh_trial_adoptions;
CREATE TRIGGER gh_keeper_private_adoption AFTER INSERT OR DELETE ON gh_trial_adoptions
 FOR EACH ROW EXECUTE FUNCTION gh_keeper_adoption_changed();
ALTER TABLE gh_keeper_plans ADD COLUMN IF NOT EXISTS consent_binding text;
CREATE OR REPLACE FUNCTION gh_keeper_recheck_repair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO gh_keeper_rechecks(asset_id)
 SELECT id FROM equipment_assets a WHERE NEW.asset_ids ? a.id
   AND a.data#>>'{inventory,condition}' IS DISTINCT FROM 'normal'
 ON CONFLICT DO NOTHING;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS gh_keeper_recheck_history ON equipment_history;
CREATE TRIGGER gh_keeper_recheck_history AFTER INSERT ON equipment_history
 FOR EACH ROW WHEN (NEW.kind IN ('maintain','disable')) EXECUTE FUNCTION gh_keeper_recheck_repair();
