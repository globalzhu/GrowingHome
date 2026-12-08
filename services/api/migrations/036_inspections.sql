-- A null shift is an immediate incident, never a substitute for either round.
CREATE TABLE IF NOT EXISTS inspection_reports (
  id text PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  request_hash text NOT NULL,
  pet text NOT NULL REFERENCES pets,
  day text NOT NULL,
  shift text CHECK (shift IN ('am','pm')),
  checks jsonb,
  issue boolean NOT NULL,
  note text NOT NULL CHECK (length(note)<=500),
  photo_id text NOT NULL UNIQUE REFERENCES care_photos(id),
  created_ms bigint NOT NULL,
  actor text NOT NULL,
  CHECK (NOT issue OR length(btrim(note))>0),
  CHECK ((shift IS NULL AND checks IS NULL AND issue) OR
         (shift IS NOT NULL AND checks IS NOT NULL AND jsonb_typeof(checks)='object'
          AND checks ?& ARRAY['water','food','environment','resident']
          AND checks->>'water' IN ('ok','issue') AND checks->>'food' IN ('ok','issue')
          AND checks->>'environment' IN ('ok','issue') AND checks->>'resident' IN ('ok','issue')
          AND issue=('issue' IN (checks->>'water',checks->>'food',checks->>'environment',checks->>'resident')))),
  UNIQUE(day,pet,shift)
);

-- The report and its veterinary task share the evidence and identifier.
-- Do not cascade on staff logout: cases outlive a shift and remain actionable.
CREATE TABLE IF NOT EXISTS vet_cases (
  report_id text PRIMARY KEY REFERENCES inspection_reports(id),
  claim_session text,
  claimed_ms bigint,
  claim_until_ms bigint,
  resolution text,
  closed_ms bigint,
  closed_by text,
  CHECK ((claim_session IS NULL AND claimed_ms IS NULL AND claim_until_ms IS NULL) OR
         (claim_session IS NOT NULL AND claimed_ms IS NOT NULL AND claim_until_ms IS NOT NULL AND claim_until_ms>claimed_ms)),
  CHECK ((closed_ms IS NULL AND closed_by IS NULL AND resolution IS NULL) OR
         (closed_ms IS NOT NULL AND closed_by IS NOT NULL AND resolution IS NOT NULL
          AND length(btrim(resolution)) BETWEEN 1 AND 500 AND claimed_ms IS NOT NULL
          AND closed_ms>=claimed_ms AND closed_ms<claim_until_ms))
);
CREATE INDEX IF NOT EXISTS case_review_queue ON vet_cases(closed_ms,claim_until_ms);
