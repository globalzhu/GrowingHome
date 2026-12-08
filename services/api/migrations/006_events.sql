CREATE TABLE IF NOT EXISTS event_outbox(seq bigserial primary key,channel text not null,kind text not null,detail jsonb not null,ts bigint not null);
CREATE INDEX IF NOT EXISTS event_outbox_time ON event_outbox(ts);
CREATE OR REPLACE FUNCTION gh_notice_event() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts) VALUES('user:'||NEW.user_id,NEW.kind,jsonb_build_object('ref',NEW.ref),NEW.ts);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS notice_created ON notices;
CREATE TRIGGER notice_created AFTER INSERT ON notices FOR EACH ROW EXECUTE FUNCTION gh_notice_event();
