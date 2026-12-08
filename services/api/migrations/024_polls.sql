CREATE TABLE IF NOT EXISTS polls (
  id text PRIMARY KEY, pet text NOT NULL REFERENCES pets,
  kind text NOT NULL CHECK(kind IN ('naming','birthday','wish')),
  title text NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  starts_ms bigint NOT NULL, ends_ms bigint NOT NULL CHECK(ends_ms>starts_ms),
  created_ms bigint NOT NULL, actor text NOT NULL, cancelled_ms bigint,
  request_id text NOT NULL, request_hash text NOT NULL, UNIQUE(pet,request_id)
);
CREATE INDEX IF NOT EXISTS resident_polls ON polls(pet,starts_ms DESC);
CREATE INDEX IF NOT EXISTS pending_polls ON polls(starts_ms,ends_ms) WHERE cancelled_ms IS NULL;
CREATE TABLE IF NOT EXISTS poll_options (
  poll text NOT NULL REFERENCES polls, choice smallint NOT NULL CHECK(choice BETWEEN 0 AND 7),
  label text NOT NULL CHECK(length(label) BETWEEN 1 AND 60),
  PRIMARY KEY(poll,choice), UNIQUE(poll,label)
);
CREATE TABLE IF NOT EXISTS poll_votes (
  poll text NOT NULL, user_id text REFERENCES users ON DELETE SET NULL,
  choice smallint NOT NULL, cast_ms bigint NOT NULL,
  FOREIGN KEY(poll,choice) REFERENCES poll_options(poll,choice),
  UNIQUE(poll,user_id)
);
-- A deleted account's vote becomes anonymous, preserving published totals.
CREATE INDEX IF NOT EXISTS votes_by_user ON poll_votes(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS votes_by_option ON poll_votes(poll,choice);
