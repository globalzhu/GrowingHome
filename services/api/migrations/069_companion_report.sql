-- Keep execution provenance independent from media. A missing clip must not
-- remove the executed meal from the denominator. Legacy rows stay unclassified.
CREATE TABLE IF NOT EXISTS meal_execution_provenance (
  job text PRIMARY KEY REFERENCES jobs,
  source text NOT NULL CHECK(source IN ('simulator','field')),
  execution_ref text NOT NULL CHECK(btrim(execution_ref)<>''),
  recorded_ms bigint NOT NULL CHECK(recorded_ms>=0),
  UNIQUE(source,execution_ref)
);
CREATE UNIQUE INDEX IF NOT EXISTS receipt_id_job ON receipts(id,job);
CREATE TABLE IF NOT EXISTS receipt_provenance (
  receipt text PRIMARY KEY, job text NOT NULL UNIQUE,
  source text NOT NULL CHECK(source IN ('simulator','field')),
  media_ref text NOT NULL CHECK(btrim(media_ref)<>''),
  recorded_ms bigint NOT NULL CHECK(recorded_ms>=0),
  FOREIGN KEY(receipt,job) REFERENCES receipts(id,job),
  UNIQUE(source,media_ref)
);
CREATE INDEX IF NOT EXISTS companion_follow_start ON adoption_periods(started,user_id,pet);
CREATE INDEX IF NOT EXISTS companion_qualified_visit ON bond_events(user_id,pet,ts) WHERE kind='visit';
