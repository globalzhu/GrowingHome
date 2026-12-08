ALTER TABLE gh_app_groups ADD COLUMN IF NOT EXISTS clip text;
CREATE TABLE IF NOT EXISTS gh_app_follows (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id text NOT NULL REFERENCES gh_app_groups(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id,group_id)
);
