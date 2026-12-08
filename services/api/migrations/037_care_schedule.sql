-- A cleaning session is operational state. It must never replace a veterinary decision.
ALTER TABLE pets ADD COLUMN IF NOT EXISTS maintenance boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS care_schedule (
  id text PRIMARY KEY,
  pet text NOT NULL REFERENCES pets,
  kind text NOT NULL CHECK (kind IN ('cleaning','checkup')),
  day date NOT NULL,
  state text NOT NULL DEFAULT 'scheduled'
    CHECK (state IN ('scheduled','in_progress','completed','cancelled')),
  scheduled_ms bigint NOT NULL,
  scheduled_by text NOT NULL,
  started_ms bigint,
  started_by text,
  finished_ms bigint,
  finished_by text,
  checked boolean,
  grams integer,
  milestone_id text UNIQUE REFERENCES resident_milestones,
  cancelled_ms bigint,
  cancelled_by text,
  cancel_reason text,
  UNIQUE (pet,kind,day),
  CHECK ((started_ms IS NULL) = (started_by IS NULL)),
  CHECK ((finished_ms IS NULL) = (finished_by IS NULL)),
  CHECK ((state='completed') = (finished_ms IS NOT NULL)),
  CHECK ((state='cancelled') = (cancelled_ms IS NOT NULL)),
  CHECK ((state='cancelled') = (cancelled_by IS NOT NULL)),
  CHECK ((state='cancelled') = (cancel_reason IS NOT NULL)),
  CHECK (state='cancelled' OR (state='scheduled') = (started_ms IS NULL)),
  CHECK (started_ms IS NULL OR started_ms>=scheduled_ms),
  CHECK (finished_ms IS NULL OR finished_ms>=started_ms),
  CHECK (
    (state<>'completed' AND checked IS NULL AND grams IS NULL AND milestone_id IS NULL)
    OR (state='completed' AND kind='cleaning' AND checked IS TRUE AND grams IS NULL AND milestone_id IS NULL)
    OR (state='completed' AND kind='checkup' AND checked IS NULL AND grams IS NOT NULL
        AND grams BETWEEN 1 AND 1000000 AND milestone_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS care_one_active ON care_schedule(pet) WHERE state='in_progress';
CREATE INDEX IF NOT EXISTS care_pending_by_day ON care_schedule(day,pet) WHERE state IN ('scheduled','in_progress');
CREATE INDEX IF NOT EXISTS care_by_pet_day ON care_schedule(pet,day DESC);

-- Preserve the original event shape for existing clients and the interaction-pause trigger.
CREATE OR REPLACE FUNCTION gh_habitat_state_event() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts)
  VALUES('habitat:'||NEW.habitat,'state',jsonb_build_object(
    'pet',NEW.id,
    'health',CASE WHEN NEW.maintenance AND NEW.health='active' THEN 'maintenance' ELSE NEW.health END,
    'available',NEW.health='active' AND NEW.fault='none' AND NOT NEW.maintenance
  ),(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS habitat_state_changed ON pets;
CREATE TRIGGER habitat_state_changed AFTER UPDATE OF health,fault,policy,maintenance ON pets FOR EACH ROW
WHEN (OLD.health IS DISTINCT FROM NEW.health OR OLD.fault IS DISTINCT FROM NEW.fault
  OR OLD.policy IS DISTINCT FROM NEW.policy OR OLD.maintenance IS DISTINCT FROM NEW.maintenance)
EXECUTE FUNCTION gh_habitat_state_event();
