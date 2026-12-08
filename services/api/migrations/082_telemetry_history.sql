-- Preserve observations independently of the rolling per-minute projection.
-- A packet timestamp identifies a reading for one resident and physical device.
-- Do not cascade device/gateway removal into the evidence journal.
CREATE TABLE IF NOT EXISTS care_telemetry_raw (
  pet text NOT NULL REFERENCES pets,
  device text NOT NULL,
  gateway text NOT NULL,
  at_ms bigint NOT NULL CHECK(at_ms>=0),
  readings jsonb NOT NULL,
  origin text NOT NULL CHECK(origin IN ('telemetry','minute')),
  recorded_ms bigint,
  PRIMARY KEY (pet,device,at_ms),
  CHECK((origin='minute' AND recorded_ms IS NULL) OR
        (origin='telemetry' AND recorded_ms IS NOT NULL AND recorded_ms>=0))
);
-- Legacy snapshots and local simulator packets never acquire field provenance
-- merely because a resident is attested later.
ALTER TABLE care_telemetry_raw ADD COLUMN IF NOT EXISTS trusted_field boolean NOT NULL DEFAULT false;
ALTER TABLE care_telemetry ADD COLUMN IF NOT EXISTS trusted_field boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS raw_telemetry_time ON care_telemetry_raw(pet,at_ms DESC);

-- Only the single retained reading in each old bucket is known. There is no
-- historical arrival timestamp and no evidence of a particular sampling rate.
INSERT INTO care_telemetry_raw(pet,device,gateway,at_ms,readings,origin)
 SELECT pet,device,gateway,at_ms,readings,'minute' FROM care_telemetry
 ON CONFLICT (pet,device,at_ms) DO NOTHING;

CREATE OR REPLACE FUNCTION gh_immutable_telemetry() RETURNS trigger AS $$
BEGIN
 RAISE EXCEPTION 'Original climate readings cannot be replaced or removed';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS preserve_telemetry ON care_telemetry_raw;
CREATE TRIGGER preserve_telemetry BEFORE UPDATE OR DELETE ON care_telemetry_raw
 FOR EACH ROW EXECUTE FUNCTION gh_immutable_telemetry();
