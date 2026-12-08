-- Only a confirmed date belongs here. No birthday is inferred from a profile or a first visit.
CREATE TABLE IF NOT EXISTS resident_birthdays (
  pet text PRIMARY KEY REFERENCES pets,
  birthday date NOT NULL,
  recorded_by text NOT NULL,
  recorded_ms bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS anniversary_cards (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users,
  pet text NOT NULL REFERENCES pets,
  certificate text NOT NULL REFERENCES adoption_periods(certificate) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('adoption','birthday','arrival')),
  day text NOT NULL,
  source_day text NOT NULL,
  years integer,
  created_ms bigint NOT NULL,
  CHECK ((kind='adoption' AND years IS NULL) OR (kind<>'adoption' AND years IS NOT NULL AND years>0)),
  UNIQUE(user_id,pet,kind,day)
);
CREATE INDEX IF NOT EXISTS anniversary_by_member ON anniversary_cards(user_id,pet,day DESC);

-- Binding the period to the current certificate prevents stale pushes after re-adoption.
CREATE OR REPLACE VIEW active_anniversary_periods AS
 SELECT a.user_id,a.pet,a.certificate,ap.started,
        to_char(to_timestamp(ap.started / 1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD') AS adopted,
        to_char(to_timestamp(m.at_ms / 1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD') AS arrival,
        CASE WHEN m.at_ms IS NULL OR b.birthday <= (to_timestamp(m.at_ms / 1000.0) AT TIME ZONE 'UTC')::date
             THEN to_char(b.birthday,'YYYY-MM-DD') END AS birthday
 FROM adoptions a JOIN users u ON u.id=a.user_id JOIN pets p ON p.id=a.pet
 JOIN adoption_periods ap ON ap.certificate=a.certificate AND ap.user_id=a.user_id AND ap.pet=a.pet
 LEFT JOIN resident_birthdays b ON b.pet=a.pet
 LEFT JOIN resident_milestones m ON m.pet=a.pet AND m.kind='arrival'
 WHERE a.active AND ap.ended_ms IS NULL AND NOT u.guest AND u.deletion_ms IS NULL AND p.health <> 'departed';
