-- Private, shared companionship. Keeper and equipment roles are assigned separately.
CREATE TABLE IF NOT EXISTS gh_trial_adoptions (
  user_id text NOT NULL REFERENCES gh_app_accounts(user_id) ON DELETE CASCADE,
  pet_id text NOT NULL REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
  adopted_ms bigint NOT NULL,
  PRIMARY KEY (user_id, pet_id)
);
CREATE INDEX IF NOT EXISTS gh_trial_adoptions_pet ON gh_trial_adoptions(pet_id);
