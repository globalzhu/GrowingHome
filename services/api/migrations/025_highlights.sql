CREATE TABLE IF NOT EXISTS highlight_clips(
  id text PRIMARY KEY, pet text NOT NULL REFERENCES pets, source text NOT NULL UNIQUE,
  kind text NOT NULL CHECK(kind IN ('meal','play','activity','stretch','receipt')),
  post_id text REFERENCES contributions, captured_ms bigint NOT NULL,
  score real NOT NULL CHECK(score BETWEEN 0 AND 1),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','rendering','failed','pending','published','rejected','withdrawn')),
  attempts integer NOT NULL DEFAULT 0, retry_ms bigint NOT NULL DEFAULT 0,
  title text, published_ms bigint,
  CHECK((kind='receipt')=(post_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS highlight_feed ON highlight_clips(state,published_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS highlight_render ON highlight_clips(state,retry_ms,captured_ms);
CREATE INDEX IF NOT EXISTS highlight_sources ON highlight_clips(post_id) WHERE post_id IS NOT NULL;
CREATE OR REPLACE VIEW available_highlights AS
 SELECT h.*,p.name, r.media->>'landscape' AS receipt_file
 FROM highlight_clips h JOIN pets p ON p.id=h.pet
 LEFT JOIN visible_contributions c ON h.post_id=c.id AND c.channel='post' AND c.pet=h.pet
 LEFT JOIN receipts r ON r.id=c.receipt_id AND r.kind='video'
 WHERE h.post_id IS NULL OR r.media->>'landscape' IS NOT NULL;
