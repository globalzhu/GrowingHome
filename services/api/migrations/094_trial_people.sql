ALTER TABLE gh_trial_invites ADD COLUMN IF NOT EXISTS code_id text;
ALTER TABLE gh_trial_invites ADD COLUMN IF NOT EXISTS suffix text;
ALTER TABLE gh_trial_invites ADD COLUMN IF NOT EXISTS used_ms bigint;
ALTER TABLE gh_trial_invites ADD COLUMN IF NOT EXISTS disabled_ms bigint;
ALTER TABLE gh_trial_invites ADD COLUMN IF NOT EXISTS created_ms bigint;
-- The old counter did not record original capacity or redemption history. Retire every legacy code once.
UPDATE gh_trial_invites SET code_id=digest, remaining=0,disabled_ms=(extract(epoch from now())*1000)::bigint
WHERE code_id IS NULL;
ALTER TABLE gh_trial_invites ALTER COLUMN code_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS gh_invite_admin_id ON gh_trial_invites(code_id);
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='gh_trial_single_use') THEN
 ALTER TABLE gh_trial_invites ADD CONSTRAINT gh_trial_single_use CHECK(remaining BETWEEN 0 AND 1);
END IF; END $$;
CREATE TABLE IF NOT EXISTS gh_trial_profiles(
 public_id text PRIMARY KEY DEFAULT gen_random_uuid()::text, user_id text UNIQUE NOT NULL REFERENCES gh_app_accounts(user_id) ON DELETE CASCADE,
 nickname text NOT NULL
);
INSERT INTO gh_trial_profiles(user_id,nickname)
 SELECT user_id,'陪伴者·'||substr(md5(user_id),1,6) FROM gh_app_accounts ON CONFLICT(user_id) DO NOTHING;
ALTER TABLE gh_trial_pets ADD COLUMN IF NOT EXISTS adoptable boolean NOT NULL DEFAULT false;
ALTER TABLE gh_trial_pets ADD COLUMN IF NOT EXISTS adopter text REFERENCES gh_trial_profiles(public_id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS gh_trial_dm(
 id text PRIMARY KEY, sender text NOT NULL REFERENCES gh_trial_profiles(public_id) ON DELETE CASCADE,
 recipient text NOT NULL REFERENCES gh_trial_profiles(public_id) ON DELETE CASCADE,
 body text NOT NULL, created_ms bigint NOT NULL, request_id text NOT NULL, seen boolean NOT NULL DEFAULT false,
 UNIQUE(sender,request_id), CHECK(sender<>recipient)
);
CREATE INDEX IF NOT EXISTS gh_trial_dm_from ON gh_trial_dm(sender,recipient,created_ms DESC);
CREATE INDEX IF NOT EXISTS gh_trial_dm_to ON gh_trial_dm(recipient,sender,created_ms DESC);
