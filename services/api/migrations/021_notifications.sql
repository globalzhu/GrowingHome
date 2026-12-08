CREATE TABLE IF NOT EXISTS notification_preferences (
 user_id text primary key references users,
 prefs jsonb not null
);
ALTER TABLE notices ADD COLUMN IF NOT EXISTS event_key text;
ALTER TABLE notices ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'relationship';
ALTER TABLE notices ADD COLUMN IF NOT EXISTS pet text references pets;
CREATE UNIQUE INDEX IF NOT EXISTS notice_once ON notices(user_id,kind,event_key);
CREATE INDEX IF NOT EXISTS notice_inbox ON notices(user_id,ts DESC);
CREATE TABLE IF NOT EXISTS notification_deliveries (
 notice_id text not null references notices ON DELETE CASCADE,
 channel text not null CHECK(channel IN ('inbox','push','email')),
 state text not null CHECK(state IN ('pending','delivered','simulated','suppressed')),
 reason text,
 finished_ms bigint,
 primary key(notice_id,channel)
);
CREATE INDEX IF NOT EXISTS pending_notifications ON notification_deliveries(state) WHERE state='pending';
CREATE INDEX IF NOT EXISTS counted_pushes ON notification_deliveries(finished_ms)
 WHERE channel='push' AND state='simulated';
-- Label existing inbox entries without creating historical pushes or emails on upgrade.
UPDATE notices SET category='transaction' WHERE event_key IS NULL AND category<>'transaction'
 AND (kind='refund' OR split_part(kind,'.',1) IN ('order','receipt','shop','subscription'));
UPDATE notices SET category='activity' WHERE event_key IS NULL AND category<>'activity'
 AND split_part(kind,'.',1) IN ('wish','activity','event','poll','application');
