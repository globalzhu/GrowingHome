CREATE TABLE IF NOT EXISTS gh_unit_care_reviews (
 id uuid PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_kits(id) ON DELETE CASCADE,
 kit_revision integer NOT NULL, created_ms bigint NOT NULL, baseline text NOT NULL,
 evidence jsonb NOT NULL, provider text NOT NULL, model text NOT NULL,
 result jsonb, state text NOT NULL CHECK (state IN ('pending','ready','accepted','dismissed','failed'))
);
CREATE INDEX IF NOT EXISTS gh_unit_reviews_recent ON gh_unit_care_reviews(kit_id,created_ms DESC);
