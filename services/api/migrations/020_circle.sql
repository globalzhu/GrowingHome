CREATE TABLE IF NOT EXISTS circle_preferences (
  user_id text NOT NULL,pet text NOT NULL, visibility text NOT NULL CHECK(visibility IN ('named','anonymous','off')),
  PRIMARY KEY(user_id,pet),FOREIGN KEY(user_id,pet) REFERENCES adoptions(user_id,pet) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS circle_announcements (
  pet text PRIMARY KEY REFERENCES pets,body text NOT NULL CHECK(length(body) BETWEEN 1 AND 500),
  actor text NOT NULL,updated_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS adoption_group ON adoptions(pet,active,started DESC);
CREATE INDEX IF NOT EXISTS following_me ON follows(other_id,owner_id);
CREATE OR REPLACE FUNCTION notify_circle_members() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts)
    SELECT 'user:'||a.user_id,'family.changed',jsonb_build_object('pet',a.pet), (EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint
    FROM adoptions a JOIN users u ON u.id=a.user_id WHERE (a.active OR a.user_id=NEW.user_id) AND a.pet=NEW.pet AND u.deletion_ms IS NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS circle_welcome ON adoption_periods;
CREATE TRIGGER circle_welcome AFTER INSERT ON adoption_periods FOR EACH ROW EXECUTE FUNCTION notify_circle_members();
DROP TRIGGER IF EXISTS circle_leave ON adoptions;
CREATE TRIGGER circle_leave AFTER UPDATE OF active ON adoptions FOR EACH ROW WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION notify_circle_members();
