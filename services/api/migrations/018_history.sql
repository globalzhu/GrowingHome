CREATE TABLE IF NOT EXISTS resident_milestones(
  id text primary key, pet text NOT NULL REFERENCES pets,
  kind text NOT NULL CHECK(kind IN ('arrival','first_climb','weigh_in','new_home')),
  at_ms bigint NOT NULL CHECK(at_ms>=0),grams int,
  recorded_by text NOT NULL,recorded_ms bigint NOT NULL,
  UNIQUE(pet,kind,at_ms),
  CHECK((kind='weigh_in' AND grams IS NOT NULL AND grams BETWEEN 1 AND 1000000) OR (kind<>'weigh_in' AND grams IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS resident_firsts ON resident_milestones(pet,kind) WHERE kind IN ('arrival','first_climb');
CREATE INDEX IF NOT EXISTS history_by_pet ON resident_milestones(pet,at_ms DESC);
