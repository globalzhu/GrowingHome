-- A zero gap permits a new request after a verified OFF receipt.
-- Existing runs retain their original cooldown.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'gh_feeder_runs'::regclass AND conname = 'gh_feeder_gap_range'
  ) THEN
    ALTER TABLE gh_feeder_runs
      DROP CONSTRAINT IF EXISTS gh_feeder_runs_gap_minutes_check,
      ADD CONSTRAINT gh_feeder_gap_range CHECK (gap_minutes BETWEEN 0 AND 1440);
  END IF;
END $$;
