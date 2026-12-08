CREATE TABLE IF NOT EXISTS gh_app_accounts (
  username text PRIMARY KEY,
  user_id text UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
-- Never publish newly added units automatically. Only select the existing group on first deploy.
DO $$ BEGIN
  IF to_regclass('gh_app_groups') IS NULL THEN
    CREATE TABLE gh_app_groups (
      id text PRIMARY KEY, kit_id text UNIQUE NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
      species text NOT NULL
    );
    INSERT INTO gh_app_groups
      SELECT 'pond', min(id), '东部锦龟' FROM gh_unit_kits
      WHERE data#>>'{unit,purpose}' = 'occupied' AND data#>>'{unit,species}' = '东部锦龟'
      HAVING count(*)=1;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS gh_app_visits (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id text NOT NULL REFERENCES gh_app_groups(id) ON DELETE CASCADE,
  day date NOT NULL, kind text NOT NULL CHECK(kind IN ('heart','hello')),
  PRIMARY KEY(user_id,group_id,day,kind)
);
CREATE INDEX IF NOT EXISTS gh_app_daily ON gh_app_visits(group_id,day,kind);
