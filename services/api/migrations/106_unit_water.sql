-- The last physical reading survives restarts. A new publication must receive its own sample.
CREATE TABLE IF NOT EXISTS gh_unit_water (
  kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
  asset_id text NOT NULL REFERENCES equipment_assets(id) ON DELETE CASCADE,
  channel uuid NOT NULL,
  observed_ms bigint NOT NULL,
  celsius double precision NOT NULL CHECK (celsius BETWEEN -55 AND 125),
  PRIMARY KEY (kit_id, asset_id)
);
