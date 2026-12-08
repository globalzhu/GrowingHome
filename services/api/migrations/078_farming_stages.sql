-- A species rule is a versioned decision, not a source of feeding parameters.
CREATE TABLE IF NOT EXISTS farm_rules (
  id text PRIMARY KEY,mode text NOT NULL CHECK(mode IN ('simulation','real')),
  species text NOT NULL, version integer NOT NULL CHECK(version>0),
  standard_version integer NOT NULL CHECK(standard_version>0),
  stages jsonb NOT NULL, sale_stages jsonb NOT NULL,
  source text NOT NULL,actor text NOT NULL,recorded_ms bigint NOT NULL,
  UNIQUE(mode,species,version)
);
-- The old implicit grade constraint forced every rated animal to be adult.
DO $$
DECLARE key_name text;
BEGIN
 FOR key_name IN SELECT conname FROM pg_constraint WHERE conrelid='farm_animals'::regclass
 AND contype='c' AND pg_get_constraintdef(oid) LIKE '%graded_ms >= adult_ms%' LOOP
  EXECUTE format('alter table farm_animals drop constraint %I',key_name);
 END LOOP;
END $$;
ALTER TABLE farm_animals ADD COLUMN IF NOT EXISTS stage text CHECK(stage IN ('hatchling','juvenile','subadult','adult'));
ALTER TABLE farm_animals ADD COLUMN IF NOT EXISTS disposition text NOT NULL DEFAULT 'growing'
 CHECK(disposition IN ('growing','premium_hold','breeding','for_sale'));
ALTER TABLE farm_animals ADD COLUMN IF NOT EXISTS grade_event_id text REFERENCES farm_events;
UPDATE farm_animals SET stage=CASE WHEN adult_ms IS NULL THEN 'hatchling' ELSE 'adult' END WHERE stage IS NULL;
ALTER TABLE farm_animals ALTER COLUMN stage SET DEFAULT 'hatchling';
ALTER TABLE farm_animals ALTER COLUMN stage SET NOT NULL;
ALTER TABLE farm_events DROP CONSTRAINT IF EXISTS farm_events_kind_check;
ALTER TABLE farm_events ADD CONSTRAINT farm_events_kind_check CHECK(kind IN ('growth','adult','grade','observation','sale','loss','stage','disposition'));
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS stage text CHECK(stage IN ('hatchling','juvenile','subadult','adult'));
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS disposition text CHECK(disposition IN ('growing','premium_hold','breeding','for_sale'));
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS classification text NOT NULL DEFAULT 'fact' CHECK(classification IN ('fact','ai'));
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS model_version text;
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS evidence_ref text;
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS standard_version integer NOT NULL DEFAULT 1 CHECK(standard_version>0);
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS corrects text REFERENCES farm_events;
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS sequence_no bigint GENERATED ALWAYS AS IDENTITY;
CREATE UNIQUE INDEX IF NOT EXISTS farm_single_correction ON farm_events(corrects) WHERE corrects IS NOT NULL;
CREATE INDEX IF NOT EXISTS farm_as_of ON farm_events(animal_id,recorded_ms,sequence_no);
UPDATE farm_events e SET stage=CASE WHEN a.adult_ms IS NOT NULL AND e.at_ms>=a.adult_ms THEN 'adult' ELSE 'hatchling' END
 FROM farm_animals a WHERE a.id=e.animal_id AND e.stage IS NULL;
ALTER TABLE farm_events ALTER COLUMN stage SET NOT NULL;
UPDATE farm_animals a SET grade_event_id=(SELECT e.id FROM farm_events e
 WHERE e.animal_id=a.id AND e.kind='grade' AND e.classification='fact' AND e.grade=a.grade AND e.at_ms=a.graded_ms AND e.stage=a.stage
 AND NOT EXISTS(SELECT 1 FROM farm_events n WHERE n.corrects=e.id)
 ORDER BY e.recorded_ms DESC,e.sequence_no DESC LIMIT 1)
 WHERE a.grade IS NOT NULL AND a.grade_event_id IS NULL;
