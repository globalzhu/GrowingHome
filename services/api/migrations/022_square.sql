ALTER TABLE users ADD COLUMN IF NOT EXISTS garden_visible boolean not null default false;
ALTER TABLE contributions ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS official text;
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS category text;
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS photo_id text REFERENCES snapshots ON DELETE SET NULL;
ALTER TABLE contributions ADD COLUMN IF NOT EXISTS receipt_id text REFERENCES receipts;
CREATE INDEX IF NOT EXISTS community_stream ON contributions(channel,state,ts DESC,id DESC);
CREATE INDEX IF NOT EXISTS thread_comments ON contributions(parent,state);
CREATE INDEX IF NOT EXISTS shared_photos ON contributions(photo_id) WHERE photo_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reported_content ON reports(post);
CREATE TABLE IF NOT EXISTS community_mutes (
  user_id text primary key references users, until_ms bigint NOT NULL,
  reason text not null, actor text not null, created_ms bigint not null
);
-- A withdrawn account must disappear from the public feed during the cooling-off period.
CREATE OR REPLACE VIEW visible_contributions AS
  SELECT c.* FROM contributions c LEFT JOIN users u ON u.id=c.owner_id
  WHERE c.state='published' AND (c.official is not null OR (u.id is not null AND u.deletion_ms is null AND NOT u.guest));
CREATE OR REPLACE VIEW community_blocks AS
  SELECT user_id AS viewer,author AS hidden FROM hidden_authors
  UNION SELECT author,user_id FROM hidden_authors;
-- Removing a private snapshot withdraws the matching posts in the same transaction.
CREATE OR REPLACE FUNCTION gh_remove_photo_posts() RETURNS trigger AS $$
BEGIN
  UPDATE contributions SET state='removed', body='[removed]', photo_id=null WHERE photo_id=OLD.id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS withdraw_photo_posts ON snapshots;
CREATE TRIGGER withdraw_photo_posts BEFORE DELETE ON snapshots FOR EACH ROW EXECUTE FUNCTION gh_remove_photo_posts();

-- Refresh other signed-in devices after a block change without listing either account.
CREATE OR REPLACE FUNCTION gh_refresh_community() RETURNS trigger AS $$
DECLARE source_id text;
DECLARE other_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN source_id=OLD.user_id; other_id=OLD.author;
  ELSE source_id=NEW.user_id; other_id=NEW.author; END IF;
  INSERT INTO event_outbox(channel,kind,detail,ts)
    SELECT 'user:'||id,'community.changed','{}'::jsonb,(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint
    FROM users WHERE id IN (source_id,other_id) AND deletion_ms IS NULL;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS refresh_community ON hidden_authors;
CREATE TRIGGER refresh_community AFTER INSERT OR DELETE ON hidden_authors FOR EACH ROW EXECUTE FUNCTION gh_refresh_community();
