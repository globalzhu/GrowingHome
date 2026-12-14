-- A follow belongs to the husbandry unit, never a camera, channel or individual
-- member. Independent editorial pages retain their existing page-level marks.
CREATE TABLE IF NOT EXISTS gh_unit_follows (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
  subscription uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(user_id, kit_id)
);
CREATE INDEX IF NOT EXISTS gh_unit_follows_kit ON gh_unit_follows(kit_id);

-- Canonical accounts remain attached even when the camera is not shared.
-- Older catalogues instead associated several pages through the live mapping.
CREATE OR REPLACE VIEW gh_trial_pet_units AS
  SELECT p.id pet_id, coalesce(p.kit_id,m.kit_id) kit_id
  FROM gh_trial_pets p LEFT JOIN gh_unit_live_pages m ON m.pet_id=p.id
  WHERE p.kit_id IS NOT NULL OR m.kit_id IS NOT NULL;

-- Only use published names. The equipment desk's unit name is private.
CREATE OR REPLACE VIEW gh_public_unit_titles AS
  SELECT u.kit_id, coalesce(
    max(nullif(trim(p.content->>'name'),'')) FILTER (WHERE p.kit_id IS NOT NULL),
    string_agg(nullif(trim(p.content->>'name'),''),'、' ORDER BY p.sort_order,p.id),
    '饲养单元') title
  FROM gh_trial_pet_units u JOIN gh_trial_pets p ON p.id=u.pet_id
  WHERE p.published GROUP BY u.kit_id;

-- Atomically consume only the bound, legacy follow rows. Re-running this
-- migration after an unfollow cannot resurrect an old page subscription.
CREATE OR REPLACE FUNCTION gh_promote_unit_follows(target text) RETURNS void LANGUAGE sql AS $$
  WITH moved AS (
    DELETE FROM gh_trial_marks f USING gh_trial_pet_units u
    WHERE f.kind='follow' AND f.pet_id=u.pet_id AND (target IS NULL OR f.pet_id=target)
    RETURNING f.user_id,u.kit_id
  )
  INSERT INTO gh_unit_follows(user_id,kit_id)
    SELECT DISTINCT user_id,kit_id FROM moved ON CONFLICT DO NOTHING;
$$;
SELECT gh_promote_unit_follows(NULL);

-- Handle both binding a previously independent page and importing old marks
-- into an already-bound catalogue. Unbinding leaves the unit follow in place.
CREATE OR REPLACE FUNCTION gh_promote_page_follows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='gh_trial_pets' THEN
    PERFORM gh_promote_unit_follows(NEW.id);
  ELSE
    PERFORM gh_promote_unit_follows(NEW.pet_id);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS gh_promote_bound_follows ON gh_unit_live_pages;
CREATE TRIGGER gh_promote_bound_follows AFTER INSERT OR UPDATE ON gh_unit_live_pages
  FOR EACH ROW EXECUTE FUNCTION gh_promote_page_follows();
DROP TRIGGER IF EXISTS gh_promote_account_follows ON gh_trial_pets;
CREATE TRIGGER gh_promote_account_follows AFTER UPDATE OF kit_id ON gh_trial_pets
  FOR EACH ROW WHEN (NEW.kit_id IS NOT NULL) EXECUTE FUNCTION gh_promote_page_follows();
DROP TRIGGER IF EXISTS gh_promote_imported_follows ON gh_trial_marks;
CREATE TRIGGER gh_promote_imported_follows AFTER INSERT ON gh_trial_marks
  FOR EACH ROW WHEN (NEW.kind='follow') EXECUTE FUNCTION gh_promote_page_follows();
