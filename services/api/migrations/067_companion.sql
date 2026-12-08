-- A witness is not a commitment to dispense. Only the care worker creates a job.
CREATE TABLE IF NOT EXISTS meal_witnesses(
 slot text NOT NULL REFERENCES slots(id),user_id text NOT NULL REFERENCES users(id),
 joined_ms bigint NOT NULL, PRIMARY KEY(slot,user_id)
);
CREATE INDEX IF NOT EXISTS witness_album ON meal_witnesses(user_id,joined_ms DESC);
CREATE TABLE IF NOT EXISTS meal_observations(
 job text PRIMARY KEY REFERENCES jobs(id), outcome text NOT NULL CHECK(outcome IN ('observed','unknown')),
 evidence text NOT NULL, actor text NOT NULL, observed_ms bigint NOT NULL
);
ALTER TABLE resident_departures DROP CONSTRAINT IF EXISTS resident_departures_reason_check;
ALTER TABLE resident_departures ADD CONSTRAINT resident_departures_reason_check CHECK(reason IN ('retired','adopted','died','unknown','sold'));
-- Preserve historical charges, reversals and evidence without renewing subscriptions.
UPDATE cards SET state='cancelled' WHERE state='active';
CREATE OR REPLACE VIEW companion_inbox AS SELECT n.* FROM notices n
WHERE split_part(n.kind,'.',1) NOT IN ('order','shop','subscription','wish','spending','visit','refund','stay','placement','application')
 AND n.kind NOT IN ('stay.submitted','stay.approved','stay.ready')
 AND NOT (n.kind IN ('meal.soon','resident.appeared') AND EXISTS (SELECT 1 FROM pets p WHERE p.id=n.pet AND p.health='departed'));
