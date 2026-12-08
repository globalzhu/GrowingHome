ALTER TABLE pets ADD COLUMN IF NOT EXISTS welfare_version int NOT NULL DEFAULT 1;
-- After the first versioned edit an old, still-open staff client may no
-- longer overwrite the reviewed state. Emergency stop remains independent.
ALTER TABLE pets ADD COLUMN IF NOT EXISTS welfare_managed boolean NOT NULL DEFAULT false;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS return_ms bigint;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS public_note text NOT NULL DEFAULT '';
-- Cover edits made through the emergency stop, older policy API and departure, too.
CREATE OR REPLACE FUNCTION gh_welfare_revision() RETURNS trigger AS $$
BEGIN
 IF NEW.health <> 'away' THEN NEW.return_ms := null; END IF;
 IF NEW.health = 'departed' THEN NEW.public_note := ''; END IF;
 IF (OLD.health,OLD.policy,OLD.return_ms,OLD.public_note,OLD.habitat,OLD.species)
    IS DISTINCT FROM (NEW.health,NEW.policy,NEW.return_ms,NEW.public_note,NEW.habitat,NEW.species)
 THEN NEW.welfare_version := OLD.welfare_version+1; END IF;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS welfare_revision ON pets;
CREATE TRIGGER welfare_revision BEFORE UPDATE ON pets FOR EACH ROW EXECUTE FUNCTION gh_welfare_revision();
CREATE INDEX IF NOT EXISTS welfare_review ON audit(target,ts DESC) WHERE action IN ('welfare.dispatch','welfare.reserve','welfare.weight','welfare.adjust');

-- Refresh an existing public room when only the return estimate or message changes.
DROP TRIGGER IF EXISTS welfare_note_changed ON pets;
CREATE TRIGGER welfare_note_changed AFTER UPDATE OF return_ms,public_note ON pets FOR EACH ROW
 WHEN (OLD.health IS NOT DISTINCT FROM NEW.health AND
       (OLD.return_ms IS DISTINCT FROM NEW.return_ms OR OLD.public_note IS DISTINCT FROM NEW.public_note))
 EXECUTE FUNCTION gh_habitat_state_event();
