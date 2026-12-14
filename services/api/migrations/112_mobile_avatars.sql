-- One current, revocable reference per public member. Only the re-encoded
-- 256 px JPEG is retained. Profile queries never need to load these bytes.
CREATE TABLE IF NOT EXISTS gh_mobile_avatars (
  user_id text PRIMARY KEY REFERENCES gh_trial_profiles(user_id) ON DELETE CASCADE,
  avatar text NOT NULL,
  jpeg bytea,
  CHECK (
    (avatar IN ('preset:cat','preset:dog','preset:panda','preset:rabbit','preset:fox','preset:bear',
                'preset:frog','preset:penguin','preset:koala','preset:hamster','preset:lion','preset:chick')
      AND jpeg IS NULL)
    OR (avatar ~ '^photo:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      AND jpeg IS NOT NULL AND octet_length(jpeg) BETWEEN 1 AND 98304)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS gh_mobile_photo_reference ON gh_mobile_avatars(avatar) WHERE jpeg IS NOT NULL;
