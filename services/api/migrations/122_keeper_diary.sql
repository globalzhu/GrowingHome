-- The original reel remains the single publication and moderation boundary.
-- Legacy reels have neither an edit nor stills until a new HD clip qualifies.
CREATE TABLE IF NOT EXISTS gh_keeper_edits (
  reel uuid PRIMARY KEY REFERENCES gh_keeper_reels(id) ON DELETE CASCADE,
  version uuid NOT NULL,
  scenes jsonb NOT NULL CHECK (jsonb_array_length(scenes) BETWEEN 1 AND 3)
);
CREATE TABLE IF NOT EXISTS gh_keeper_stills (
  reel uuid REFERENCES gh_keeper_edits(reel) ON DELETE CASCADE,
  ordinal int NOT NULL CHECK (ordinal BETWEEN 0 AND 8),
  jpeg bytea NOT NULL,
  PRIMARY KEY(reel,ordinal)
);
