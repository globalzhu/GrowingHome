-- Publication metadata only. Asset ownership is resolved from the current kit parts.
CREATE TABLE IF NOT EXISTS gh_unit_live (
 kit_id text PRIMARY KEY REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 asset_id text REFERENCES equipment_assets(id) ON DELETE SET NULL,
 channel uuid NOT NULL UNIQUE, enabled boolean NOT NULL, revision integer NOT NULL
);
CREATE TABLE IF NOT EXISTS gh_unit_live_pages (
 pet_id text PRIMARY KEY REFERENCES gh_trial_pets(id) ON DELETE CASCADE,
 kit_id text NOT NULL REFERENCES gh_unit_live(kit_id) ON DELETE CASCADE
);
