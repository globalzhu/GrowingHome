-- Preserve historic unknowns. The configured pulse is never a measurement.
ALTER TABLE gh_feeder_runs
  ADD COLUMN IF NOT EXISTS timing_source text,
  ADD COLUMN IF NOT EXISTS on_ms bigint,
  ADD COLUMN IF NOT EXISTS off_ms bigint,
  ADD COLUMN IF NOT EXISTS duration_ms integer;
CREATE INDEX IF NOT EXISTS gh_feeder_history
  ON gh_feeder_runs (kit_id,sent_ms DESC,id DESC)
  WHERE kind='feed' AND sent_ms IS NOT NULL;
