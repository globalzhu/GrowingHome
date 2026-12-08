-- Aggregates contain no member identifiers. An account deletion never undoes
-- the group's work or allows a started goal to be rewritten.
CREATE TABLE IF NOT EXISTS family_goals(
  pet text NOT NULL REFERENCES pets, week text NOT NULL,
  kind text NOT NULL DEFAULT 'pat' CHECK(kind IN ('pat','treat')),
  target integer NOT NULL DEFAULT 10000 CHECK(target BETWEEN 1 AND 1000000),
  progress integer NOT NULL DEFAULT 0 CHECK(progress>=0),
  actor text, updated_ms bigint,
  PRIMARY KEY(pet,week)
);
CREATE TABLE IF NOT EXISTS family_goal_jobs(
  job text PRIMARY KEY REFERENCES jobs,pet text NOT NULL,week text NOT NULL,
  FOREIGN KEY(pet,week) REFERENCES family_goals(pet,week)
);
-- Bring forward the pre-configuration, UTC Monday-based pat goals once.
INSERT INTO family_goals(pet,week,progress)
SELECT pet,date_trunc('week',day::timestamp)::date::text,count(*)::int
FROM bond_events WHERE was_family AND kind='pat' GROUP BY 1,2
ON CONFLICT(pet,week) DO NOTHING;

-- Only new rows from the idempotent growth ledger are visible to this trigger.
-- A statement-level transition table also handles batch imports in one update.
CREATE OR REPLACE FUNCTION credit_family_pats() RETURNS trigger AS $$
BEGIN
  INSERT INTO family_goals(pet,week,progress)
    SELECT pet,date_trunc('week',day::timestamp)::date::text,count(*)::int
    FROM new_events WHERE was_family AND kind='pat' GROUP BY 1,2
    ON CONFLICT(pet,week) DO UPDATE SET progress=family_goals.progress+excluded.progress
      WHERE family_goals.kind='pat';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS credit_pats ON bond_events;
CREATE TRIGGER credit_pats AFTER INSERT ON bond_events
  REFERENCING NEW TABLE AS new_events FOR EACH STATEMENT EXECUTE FUNCTION credit_family_pats();
