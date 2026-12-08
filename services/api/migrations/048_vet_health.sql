-- Immutable versions retain clinical chart history. Only a summary code and,
-- for explicitly shared weigh-ins, grams can reach the public projection.
CREATE TABLE IF NOT EXISTS pet_health_records (
  id text NOT NULL, version integer NOT NULL CHECK (version>0),
  pet text NOT NULL REFERENCES pets,
  kind text NOT NULL CHECK (kind IN ('weight','vaccine','deworming','visit','medication')),
  at_ms bigint NOT NULL CHECK (at_ms>=0),
  grams integer,
  note text NOT NULL CHECK (length(note)<=1500),
  public_summary text CHECK (public_summary IN ('recorded','completed','follow_up')),
  state text NOT NULL CHECK (state IN ('active','withdrawn')),
  reason text CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  source text NOT NULL CHECK (source IN ('vet','milestone')),
  recorded_by text NOT NULL, recorded_ms bigint NOT NULL CHECK (recorded_ms>=0),
  request_id text UNIQUE, request_digest text,
  PRIMARY KEY(id,version),
  CHECK ((kind='weight' AND grams IS NOT NULL AND grams BETWEEN 1 AND 1000000)
    OR (kind<>'weight' AND grams IS NULL)),
  CHECK ((version=1) = (reason IS NULL)),
  CHECK ((request_id IS NULL) = (request_digest IS NULL)),
  CHECK (request_id IS NOT NULL OR (version=1 AND source='milestone' AND kind='weight')),
  CHECK (state='active' OR public_summary IS NULL)
);
CREATE INDEX IF NOT EXISTS pet_health_versions ON pet_health_records(pet,id,version DESC);
CREATE INDEX IF NOT EXISTS pet_health_dates ON pet_health_records(pet,at_ms DESC,id DESC);

-- The pre-existing milestone interface and the checkup desk both write
-- weigh-ins here. Import those as member-only facts, never anonymous posts.
INSERT INTO pet_health_records(id,version,pet,kind,at_ms,grams,note,state,source,recorded_by,recorded_ms)
  SELECT id,1,pet,'weight',at_ms,grams,'','active','milestone',recorded_by,recorded_ms
  FROM resident_milestones WHERE kind='weigh_in' ON CONFLICT (id,version) DO NOTHING;
CREATE OR REPLACE FUNCTION gh_import_weigh_in() RETURNS trigger AS $$
BEGIN
  INSERT INTO pet_health_records(id,version,pet,kind,at_ms,grams,note,state,source,recorded_by,recorded_ms)
    VALUES(NEW.id,1,NEW.pet,'weight',NEW.at_ms,NEW.grams,'','active','milestone',NEW.recorded_by,NEW.recorded_ms);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_import_weigh_in ON resident_milestones;
CREATE TRIGGER gh_import_weigh_in AFTER INSERT ON resident_milestones
  FOR EACH ROW WHEN (NEW.kind='weigh_in') EXECUTE FUNCTION gh_import_weigh_in();

CREATE OR REPLACE VIEW current_pet_health AS
  SELECT r.* FROM pet_health_records r
  WHERE NOT EXISTS (SELECT 1 FROM pet_health_records newer
    WHERE newer.id=r.id AND newer.version>r.version);
-- The chart can change the public status of a historical weigh-in, but the
-- original care task and version 1 remain evidence of the submitted reading.
CREATE OR REPLACE VIEW member_resident_milestones AS
  SELECT id,pet,kind,at_ms,grams,recorded_ms FROM resident_milestones WHERE kind<>'weigh_in'
  UNION ALL
  SELECT id,pet,'weigh_in'::text,at_ms,grams,recorded_ms FROM current_pet_health
    WHERE kind='weight' AND state='active'
      AND (public_summary IS NOT NULL OR (source='milestone' AND version=1));
