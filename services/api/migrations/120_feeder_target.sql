-- A short pulse requires positive support on the latest edge report.
-- The target is independent of the relay's 1 s fallback and actual readbacks.
ALTER TABLE gh_unit_feeder
  ADD COLUMN IF NOT EXISTS half_second boolean NOT NULL DEFAULT false;
ALTER TABLE gh_feeder_runs
  ADD COLUMN IF NOT EXISTS target_ms integer CHECK (target_ms IN (500, 1000));
