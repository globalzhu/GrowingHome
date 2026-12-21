-- S4 is manual only. Keep the original three assets, their edge credential
-- and the approved lighting/oxygen schedule independent of this attachment.
ALTER TABLE gh_unit_power
  ADD COLUMN IF NOT EXISTS basking_asset text UNIQUE REFERENCES equipment_assets(id),
  ADD COLUMN IF NOT EXISTS basking_kit_part boolean NOT NULL DEFAULT false;

ALTER TABLE gh_unit_switch_requests
  DROP CONSTRAINT IF EXISTS gh_unit_switch_requests_outlet_check,
  ADD CONSTRAINT gh_unit_switch_requests_outlet_check CHECK(outlet BETWEEN 1 AND 4);
