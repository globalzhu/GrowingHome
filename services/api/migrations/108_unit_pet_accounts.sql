-- One public account per unit, independent of whether the camera is currently shared.
-- Unlinked rows are legacy editorial fixtures.
ALTER TABLE gh_trial_pets ADD COLUMN IF NOT EXISTS kit_id text REFERENCES gh_unit_kits(id);
CREATE UNIQUE INDEX IF NOT EXISTS gh_trial_account_per_unit ON gh_trial_pets(kit_id);
