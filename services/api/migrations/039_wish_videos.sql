-- Carry outstanding deliveries forward from the previous commerce workflow.
-- Its audit timestamp is the original arrival time. A legacy row with no
-- audit trail gets a fresh window on migration, never an invented approval.
INSERT INTO wish_deliveries(good,arrived_ms)
SELECT g.id, coalesce((SELECT max(a.ts) FROM audit a WHERE a.action='fulfilWish'
  AND a.target=g.id AND a.detail->>'state'='arrived'),
  floor(extract(epoch FROM now())*1000)::bigint)
FROM goods g WHERE g.kind='wish' AND g.state='arrived'
ON CONFLICT(good) DO NOTHING;

CREATE TABLE IF NOT EXISTS wish_video_reviews (
  evidence text PRIMARY KEY,
  good text NOT NULL REFERENCES wish_deliveries(good),
  submitted_ms bigint NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','approved','rejected','withdrawn')),
  reviewed_ms bigint,
  reviewer text,
  CHECK ((state='pending' AND reviewed_ms IS NULL AND reviewer IS NULL)
      OR (state<>'pending' AND reviewed_ms IS NOT NULL AND reviewer IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS wish_current_video ON wish_video_reviews(good)
  WHERE state IN ('pending','approved');

-- Only hashes of the short-lived media tickets are persisted. Staff previews
-- and contributor viewing are disjoint, and end with their parent session.
CREATE TABLE IF NOT EXISTS wish_video_grants (
  token text PRIMARY KEY,
  evidence text NOT NULL REFERENCES wish_video_reviews(evidence),
  staff_session text REFERENCES staff_sessions(token) ON DELETE CASCADE,
  member_session text REFERENCES sessions(id) ON DELETE CASCADE,
  retail_id text REFERENCES retail(id),
  expires_ms bigint NOT NULL,
  viewed boolean NOT NULL DEFAULT false,
  CHECK ((staff_session IS NOT NULL AND member_session IS NULL AND retail_id IS NULL)
      OR (staff_session IS NULL AND member_session IS NOT NULL AND retail_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS wish_grant_expiry ON wish_video_grants(expires_ms);
