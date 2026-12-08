-- A legacy reservation was a free, immediately public one-person visit.
-- Keep the old booking id, with unknown historical scan and withdrawal times.
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS site_id text NOT NULL DEFAULT 'park';
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS site_name text NOT NULL DEFAULT 'GrowingHome';
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS guide text NOT NULL DEFAULT 'GrowingHome';
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS duration_minutes int NOT NULL DEFAULT 60 CHECK(duration_minutes BETWEEN 30 AND 240);
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS public_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS price_minor int NOT NULL DEFAULT 0 CHECK(price_minor BETWEEN 0 AND 100000);
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS cancelled_ms bigint;
ALTER TABLE visit_slots ADD COLUMN IF NOT EXISTS request_id text;
CREATE UNIQUE INDEX IF NOT EXISTS visit_schedule_request ON visit_slots(request_id);
CREATE INDEX IF NOT EXISTS visit_site_schedule ON visit_slots(site_id,starts_ms);
CREATE TABLE IF NOT EXISTS visit_tickets (
  application text PRIMARY KEY REFERENCES applications ON DELETE CASCADE,
  request_id text UNIQUE, rules_ms bigint, redeemed_ms bigint, cancelled_ms bigint,
  cancelled_reason text
);
INSERT INTO visit_tickets(application) SELECT id FROM applications WHERE kind='visits'
  ON CONFLICT DO NOTHING;
-- 003 also uses the name visit_seat. Keep that name so replay cannot recreate
-- the old unfiltered constraint once an owner has cancelled and rebooked.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname=current_schema()
    AND indexname='visit_seat' AND indexdef LIKE '%declined%') THEN
    DROP INDEX IF EXISTS visit_seat;
    CREATE UNIQUE INDEX visit_seat ON applications(owner_id,slot)
      WHERE slot IS NOT NULL AND state<>'declined';
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS visit_attendance ON applications(slot,state) WHERE kind='visits';
CREATE INDEX IF NOT EXISTS visit_wallet ON applications(owner_id,ts) WHERE kind='visits';
