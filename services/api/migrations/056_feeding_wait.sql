-- A snack retains its order and execution ID. Its next-meal anchor is a
-- reference only; it never takes a share of the resident's regular meal.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS timeout_action text NOT NULL DEFAULT 'next_meal'
  CHECK(timeout_action IN ('next_meal','refund'));
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS waiting_since_ms bigint;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deferred_until_ms bigint;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deferred_meal text REFERENCES slots;
CREATE INDEX IF NOT EXISTS deferred_snack_meal ON jobs(deferred_meal)
  WHERE deferred_meal IS NOT NULL;
