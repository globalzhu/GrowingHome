-- Published pet identities can be linked to unit cameras independently of demo content.
CREATE TABLE IF NOT EXISTS gh_trial_pets (
 id text PRIMARY KEY, species text NOT NULL, sort_order int NOT NULL,
 revision int NOT NULL DEFAULT 1, published boolean NOT NULL DEFAULT true,
 content jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS gh_trial_invites (
 digest text PRIMARY KEY, expires_ms bigint NOT NULL, remaining int NOT NULL CHECK(remaining>=0)
);
CREATE TABLE IF NOT EXISTS gh_trial_marks (
 user_id text REFERENCES users(id) ON DELETE CASCADE,
 pet_id text REFERENCES gh_trial_pets(id), kind text CHECK(kind IN ('heart','save','follow')),
 PRIMARY KEY(user_id,pet_id,kind)
);
CREATE TABLE IF NOT EXISTS gh_trial_messages (
 id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 pet_id text NOT NULL REFERENCES gh_trial_pets(id), body text NOT NULL, created_ms bigint NOT NULL,
 seen boolean NOT NULL DEFAULT false, request_id text, action text, day date,
 UNIQUE(user_id,request_id)
);
CREATE INDEX IF NOT EXISTS gh_trial_inbox ON gh_trial_messages(user_id,created_ms DESC);
