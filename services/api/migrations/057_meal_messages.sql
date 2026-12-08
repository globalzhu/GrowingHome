-- The request flag stays immutable for idempotent retries. The effective
-- privacy flag can only tighten, including when account settings change.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requested_anonymous boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS anonymous boolean;
-- Old receipts only stored an array of display names. Do not try to infer
-- which sponsor at a shared table was hidden when identity is ambiguous.
-- NULL identifies the pre-upgrade rows on the first migration only.
UPDATE orders o SET anonymous =
  coalesce(u.settings->>'anonymous'='true',false) OR u.deletion_ms IS NOT NULL
  OR (u.guest AND u.nickname='Anonymous')
  OR EXISTS(
    SELECT 1 FROM job_orders jo JOIN receipts r ON r.job=jo.job
    WHERE jo.order_id=o.id AND r.sponsors ? 'Anonymous'
    AND (NOT r.sponsors ? u.nickname OR EXISTS(
      SELECT 1 FROM job_orders peers JOIN orders other ON other.id=peers.order_id
      JOIN users peer ON peer.id=other.user_id WHERE peers.job=r.job
      AND peers.order_id<>o.id AND peer.nickname=u.nickname)))
  FROM users u WHERE u.id=o.user_id AND o.anonymous IS NULL;
ALTER TABLE orders ALTER COLUMN anonymous SET DEFAULT false;
ALTER TABLE orders ALTER COLUMN anonymous SET NOT NULL;
CREATE TABLE IF NOT EXISTS meal_messages (
  id text PRIMARY KEY, order_id text NOT NULL UNIQUE REFERENCES orders ON DELETE CASCADE,
  pet text NOT NULL REFERENCES pets, message text NOT NULL CHECK(char_length(message) BETWEEN 1 AND 80),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected')),
  created_ms bigint NOT NULL, reviewed_ms bigint, reviewer text, reason text,
  CHECK ((state='pending')=(reviewed_ms IS NULL)),
  CHECK ((state='pending')=(reviewer IS NULL)),
  CHECK ((state='rejected')=(reason IS NOT NULL)),
  CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 120)
);
CREATE INDEX IF NOT EXISTS meal_message_queue ON meal_messages(state,created_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS meal_message_time ON meal_messages(created_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS meal_privacy_owner ON orders(user_id) WHERE NOT anonymous;

CREATE OR REPLACE FUNCTION gh_lock_meal_privacy() RETURNS trigger AS $$
BEGIN
  NEW.anonymous := NEW.anonymous OR NEW.requested_anonymous
      OR (TG_OP='UPDATE' AND OLD.anonymous)
      OR EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND
        (settings->>'anonymous'='true' OR deletion_ms IS NOT NULL));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS lock_meal_privacy ON orders;
CREATE TRIGGER lock_meal_privacy BEFORE INSERT OR UPDATE OF anonymous,requested_anonymous ON orders
FOR EACH ROW EXECUTE FUNCTION gh_lock_meal_privacy();

-- A message follows a reschedule for the same resident. A transfer of the
-- food does not transfer permission to publish words addressed to another.
CREATE OR REPLACE VIEW meal_message_status AS
SELECT o.id order_id,o.anonymous,m.state message_state
FROM orders o JOIN slots s ON s.id=o.slot LEFT JOIN meal_messages m
  ON m.order_id=o.id AND m.pet=s.pet AND o.state IN ('pending','paid','served');

CREATE OR REPLACE VIEW meal_sponsors AS
SELECT jo.job,o.id order_id,o.created_ms,u.id user_id,
  CASE WHEN o.anonymous OR u.deletion_ms IS NOT NULL OR u.settings->>'anonymous'='true'
       THEN 'Anonymous' ELSE u.nickname END nickname
FROM job_orders jo JOIN orders o ON o.id=jo.order_id JOIN users u ON u.id=o.user_id
WHERE o.state='served';

-- A privacy change may race the asynchronous clip renderer. Apply it again
-- at commit time and when masking an already committed name list.
CREATE OR REPLACE FUNCTION gh_mask_meal_sponsors() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM meal_sponsors WHERE job=NEW.job AND nickname='Anonymous') THEN
    SELECT jsonb_agg(nickname ORDER BY created_ms,order_id) INTO NEW.sponsors
      FROM meal_sponsors WHERE job=NEW.job;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS mask_meal_sponsors ON receipts;
CREATE TRIGGER mask_meal_sponsors BEFORE INSERT OR UPDATE OF sponsors ON receipts
FOR EACH ROW EXECUTE FUNCTION gh_mask_meal_sponsors();

CREATE OR REPLACE FUNCTION gh_meal_account_privacy() RETURNS trigger AS $$
BEGIN
  IF (NEW.settings->>'anonymous'='true' AND OLD.settings->>'anonymous' IS DISTINCT FROM 'true')
     OR (NEW.deletion_ms IS NOT NULL AND OLD.deletion_ms IS NULL)
     OR (NEW.guest AND NOT OLD.guest) THEN
    UPDATE orders SET anonymous=true WHERE user_id=NEW.id AND NOT anonymous;
    UPDATE receipts r SET sponsors=r.sponsors WHERE EXISTS(
      SELECT 1 FROM job_orders jo JOIN orders o ON o.id=jo.order_id
      WHERE jo.job=r.job AND o.user_id=NEW.id);
  END IF;
  IF NEW.guest AND NOT OLD.guest THEN
    DELETE FROM meal_messages m USING orders o WHERE m.order_id=o.id AND o.user_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS meal_account_privacy ON users;
CREATE TRIGGER meal_account_privacy AFTER UPDATE OF settings,deletion_ms,guest ON users
FOR EACH ROW EXECUTE FUNCTION gh_meal_account_privacy();
UPDATE receipts r SET sponsors=r.sponsors
  WHERE (SELECT count(*) FROM meal_sponsors ms WHERE ms.job=r.job AND ms.nickname='Anonymous')
       >(SELECT count(*) FROM jsonb_array_elements_text(r.sponsors) n WHERE n.value='Anonymous');
