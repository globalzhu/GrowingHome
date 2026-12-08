-- A cohort is a snapshot. Later changes to the parents do not rewrite ancestry.
CREATE TABLE IF NOT EXISTS farm_broods (
 id text PRIMARY KEY, batch_id text UNIQUE NOT NULL REFERENCES farm_batches,
 mode text NOT NULL CHECK(mode IN ('simulation','real')), species text NOT NULL,
 source text NOT NULL, started_ms bigint NOT NULL, hatched_ms bigint NOT NULL,
 recorded_ms bigint NOT NULL, actor text NOT NULL,
 dam_id text REFERENCES farm_animals, sire_id text REFERENCES farm_animals,
 dam_grade_id text REFERENCES farm_events, sire_grade_id text REFERENCES farm_events,
 dam_unknown text, sire_unknown text,
 CHECK (started_ms<=hatched_ms AND hatched_ms<=recorded_ms),
 CHECK ((dam_id IS NULL)=(dam_grade_id IS NULL) AND (dam_id IS NULL)=(dam_unknown IS NOT NULL)),
 CHECK ((sire_id IS NULL)=(sire_grade_id IS NULL) AND (sire_id IS NULL)=(sire_unknown IS NOT NULL)),
 CHECK (dam_id IS NULL OR sire_id IS NULL OR dam_id<>sire_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS unique_brood_source ON farm_broods(mode, lower(btrim(source)));
CREATE TABLE IF NOT EXISTS farm_offspring (
 animal_id text PRIMARY KEY REFERENCES farm_animals, brood_id text NOT NULL REFERENCES farm_broods
);
CREATE INDEX IF NOT EXISTS farm_offspring_by_brood ON farm_offspring(brood_id);
-- Costs live only in farm_costs. This table attributes the same voucher to
-- its cohort and remembers when the outlay occurred, including before birth.
CREATE TABLE IF NOT EXISTS farm_brood_costs (
 cost_id text PRIMARY KEY REFERENCES farm_costs, brood_id text NOT NULL REFERENCES farm_broods,
 voucher text NOT NULL, basis text NOT NULL CHECK(basis IN ('budget','actual')), incurred_ms bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS farm_passports (
 token_hash text PRIMARY KEY, animal_id text NOT NULL REFERENCES farm_animals,
 issued_ms bigint NOT NULL, expires_ms bigint NOT NULL, revoked_ms bigint,
 CHECK (expires_ms>issued_ms)
);
CREATE INDEX IF NOT EXISTS farm_passports_animal ON farm_passports(animal_id);
-- Public mutations only create fresh child IDs. Also protect bulk imports
-- against self-links and ancestry cycles, independently of the HTTP layer.
CREATE OR REPLACE FUNCTION gh_validate_offspring() RETURNS trigger AS $$
BEGIN
 IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Immutable lineage'; END IF;
 IF EXISTS (
  WITH RECURSIVE ancestors(id) AS (
    SELECT unnest(ARRAY[b.dam_id,b.sire_id]) FROM farm_broods b WHERE b.id=NEW.brood_id
    UNION
    SELECT unnest(ARRAY[b.dam_id,b.sire_id]) FROM ancestors a
     JOIN farm_offspring o ON o.animal_id=a.id JOIN farm_broods b ON b.id=o.brood_id
  ) SELECT 1 FROM ancestors WHERE id=NEW.animal_id
 ) THEN RAISE EXCEPTION 'Lineage cycle'; END IF;
 IF NOT EXISTS(SELECT 1 FROM farm_broods b JOIN farm_animals a ON a.batch_id=b.batch_id
   WHERE b.id=NEW.brood_id AND a.id=NEW.animal_id AND a.started_ms=b.hatched_ms)
 THEN RAISE EXCEPTION 'Offspring cohort mismatch'; END IF;
 RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_offspring_origin ON farm_offspring;
CREATE TRIGGER gh_offspring_origin BEFORE INSERT OR UPDATE ON farm_offspring
 FOR EACH ROW EXECUTE FUNCTION gh_validate_offspring();
CREATE OR REPLACE FUNCTION gh_preserve_parentage() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Immutable parentage'; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_brood_origin ON farm_broods;
CREATE TRIGGER gh_brood_origin BEFORE UPDATE ON farm_broods FOR EACH ROW EXECUTE FUNCTION gh_preserve_parentage();
