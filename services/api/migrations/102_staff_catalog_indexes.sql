CREATE INDEX IF NOT EXISTS gh_trial_pets_staff_page
 ON gh_trial_pets (sort_order, id);
CREATE INDEX IF NOT EXISTS gh_trial_invites_page
 ON gh_trial_invites (coalesce(created_ms,-1) DESC, code_id DESC);
CREATE INDEX IF NOT EXISTS gh_unit_kits_page
 ON gh_unit_kits (((data->>'updated')::bigint) DESC, id DESC);
CREATE INDEX IF NOT EXISTS gh_equipment_assets_order
 ON equipment_assets ((data->>'order_id'));
