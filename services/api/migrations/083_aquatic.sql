-- The private append-only log owns fish inventory. Tanks are also projected
-- transactionally for the care scheduler and physical safety interlocks.
CREATE TABLE IF NOT EXISTS aquatic_tanks(
 id text PRIMARY KEY, mode text NOT NULL CHECK(mode IN ('simulation','real')),
 name text NOT NULL, kind text NOT NULL CHECK(kind IN ('fish','turtle')),
 habitat_id text UNIQUE REFERENCES habitats, species text NOT NULL,
 stage text NOT NULL CHECK(stage IN ('hatchling','juvenile','subadult','adult')),
 quantity integer NOT NULL CHECK(quantity>=0),revision integer NOT NULL CHECK(revision>0),
 UNIQUE(mode,name)
);
CREATE TABLE IF NOT EXISTS aquatic_events(
 id text PRIMARY KEY,request_id text UNIQUE NOT NULL, mode text NOT NULL,
 revision integer NOT NULL,actor text NOT NULL,recorded_ms bigint NOT NULL,
 data jsonb NOT NULL,allocated_minor bigint,lot_ids jsonb NOT NULL, fingerprint text NOT NULL,
 UNIQUE(mode,revision)
);
CREATE TABLE IF NOT EXISTS aquatic_turtles(
 animal_id text PRIMARY KEY REFERENCES farm_animals,tank_id text NOT NULL REFERENCES aquatic_tanks
);
CREATE OR REPLACE FUNCTION gh_keep_aquatic_log() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Aquatic event journal is append-only'; END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS gh_aquatic_history ON aquatic_events;
CREATE TRIGGER gh_aquatic_history BEFORE UPDATE OR DELETE ON aquatic_events
 FOR EACH ROW EXECUTE FUNCTION gh_keep_aquatic_log();
