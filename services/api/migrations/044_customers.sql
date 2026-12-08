CREATE TABLE IF NOT EXISTS customer_bans (
  user_id text PRIMARY KEY REFERENCES users,
  created_ms bigint NOT NULL, actor text NOT NULL, reason text NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_revocations (
  user_id text PRIMARY KEY REFERENCES users, revoked_ms bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS customer_reviews (
  user_id text PRIMARY KEY REFERENCES users,
  deadline_ms bigint NOT NULL, reviewed_ms bigint NOT NULL, actor text NOT NULL
);
-- Reasons and notes are private case records, not general-purpose audit text.
CREATE TABLE IF NOT EXISTS customer_notes (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users,
  action text NOT NULL, body text NOT NULL, actor text NOT NULL, created_ms bigint NOT NULL,
  CHECK(length(btrim(body)) BETWEEN 1 AND 500)
);
CREATE INDEX IF NOT EXISTS customer_notes_recent ON customer_notes(user_id,created_ms DESC,id);
CREATE INDEX IF NOT EXISTS customer_directory ON users(created_ms DESC,id DESC) WHERE NOT guest;
