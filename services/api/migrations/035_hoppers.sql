-- The simulator has one combined feed bin per occupied habitat. Stock is
-- measured in whole grams. A job can serve several sponsors with one portion.
CREATE TABLE IF NOT EXISTS hoppers (
  pet text PRIMARY KEY REFERENCES pets,
  capacity_g integer NOT NULL DEFAULT 1000 CHECK (capacity_g BETWEEN 100 AND 100000),
  remaining_g integer NOT NULL DEFAULT 1000 CHECK (remaining_g BETWEEN 0 AND capacity_g),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0)
);

CREATE TABLE IF NOT EXISTS hopper_dispenses (
  job text PRIMARY KEY REFERENCES jobs,
  pet text NOT NULL REFERENCES hoppers,
  grams integer NOT NULL CHECK (grams > 0),
  ts bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS hopper_recent_dispense ON hopper_dispenses(pet, ts DESC);

CREATE TABLE IF NOT EXISTS hopper_refills (
  id text PRIMARY KEY,
  pet text NOT NULL REFERENCES hoppers,
  created_ms bigint NOT NULL,
  due_ms bigint NOT NULL CHECK (due_ms >= created_ms),
  completed_ms bigint,
  grams integer CHECK (grams > 0),
  photo_id text UNIQUE REFERENCES care_photos(id),
  actor text,
  CHECK ((completed_ms IS NULL AND grams IS NULL AND photo_id IS NULL AND actor IS NULL)
      OR (completed_ms IS NOT NULL AND grams IS NOT NULL AND photo_id IS NOT NULL AND actor IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS hopper_open_refill ON hopper_refills(pet) WHERE completed_ms IS NULL;
CREATE INDEX IF NOT EXISTS hopper_refill_history ON hopper_refills(pet, completed_ms DESC);
