-- The local exercise starts closed. Neither existing feature flags nor an
-- unclassified cat/dog imply that a site or a resident is eligible.
CREATE TABLE IF NOT EXISTS placement_access (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  qualified boolean NOT NULL DEFAULT false, changed_ms bigint, actor text
);
INSERT INTO placement_access(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS placement_profiles (
  pet text PRIMARY KEY REFERENCES pets, rescue boolean NOT NULL,
  adoptable boolean NOT NULL CHECK(NOT adoptable OR rescue),
  changed_ms bigint NOT NULL,actor text NOT NULL
);
CREATE TABLE IF NOT EXISTS placement_reviews (
  application text PRIMARY KEY REFERENCES applications ON DELETE CASCADE,
  certificate text REFERENCES adoption_periods(certificate) ON DELETE CASCADE,
  guardian boolean NOT NULL,
  reviewed_ms bigint, reviewed_by text, completed_ms bigint, handed_over_by text, reason text
);
CREATE INDEX IF NOT EXISTS placement_queue ON applications(pet,state,ts) WHERE kind='real_adoption';
CREATE INDEX IF NOT EXISTS placement_owner ON applications(owner_id,pet,ts) WHERE kind='real_adoption';

-- Unfinished applications cannot outlive the exact family agreement or hold
-- a resident while the applicant is closing their account. Undoing an account
-- closure never resurrects a previous handoff decision.
CREATE OR REPLACE FUNCTION withdraw_expired_placement() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME='adoptions' THEN
    UPDATE applications SET state='withdrawn'
     WHERE kind='real_adoption' AND state IN ('submitted','approved')
       AND owner_id=OLD.user_id AND pet=OLD.pet;
  ELSE
    UPDATE applications SET state='withdrawn'
     WHERE kind='real_adoption' AND state IN ('submitted','approved') AND owner_id=OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS placement_agreement_ended ON adoptions;
CREATE TRIGGER placement_agreement_ended AFTER UPDATE OF active,certificate ON adoptions
 FOR EACH ROW WHEN (OLD.active AND (NOT NEW.active OR OLD.certificate IS DISTINCT FROM NEW.certificate))
 EXECUTE FUNCTION withdraw_expired_placement();
DROP TRIGGER IF EXISTS placement_account_closing ON users;
CREATE TRIGGER placement_account_closing AFTER UPDATE OF deletion_ms ON users
 FOR EACH ROW WHEN (OLD.deletion_ms IS NULL AND NEW.deletion_ms IS NOT NULL)
 EXECUTE FUNCTION withdraw_expired_placement();
