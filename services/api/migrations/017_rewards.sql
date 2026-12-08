CREATE TABLE IF NOT EXISTS chest_rewards (
  id text primary key,
  owner_id text not null references users,
  day text not null,
  source text not null check (source in ('chest', 'exchange')),
  kind text not null check (kind in ('sticker', 'frame', 'avatar_frame', 'hearts', 'snack')),
  value text not null,
  hearts integer not null check (hearts >= 0),
  unique (owner_id, day, source)
);
CREATE INDEX IF NOT EXISTS snack_issuance ON chest_rewards(day) WHERE kind='snack';
-- A link on the order preserves which voucher was originally presented, even after
-- a refund or deletion of the user's reward inventory. Only one live use is allowed.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reward_id text;
CREATE UNIQUE INDEX IF NOT EXISTS single_live_voucher ON orders(reward_id)
  WHERE reward_id is not null and state in ('pending','paid','served');
-- Transfer pre-migration chest points once, keeping their original value and day.
INSERT INTO chest_rewards(id,owner_id,day,source,kind,value,hearts)
  SELECT 'legacy:'||owner_id||':'||day,owner_id,day,'chest','hearts',points::text,points
  FROM awards WHERE kind='chest'
  ON CONFLICT DO NOTHING;
DELETE FROM awards a WHERE a.kind='chest' AND EXISTS (
  SELECT 1 FROM chest_rewards r WHERE r.id='legacy:'||a.owner_id||':'||a.day
  AND r.owner_id=a.owner_id AND r.day=a.day AND r.hearts=a.points
);
