CREATE TABLE IF NOT EXISTS adoption_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  maximum integer NOT NULL CHECK(maximum>0)
);
INSERT INTO adoption_policy(maximum) VALUES(3) ON CONFLICT DO NOTHING;

-- Requests and staff decisions belong to one agreement, not to all future
-- agreements between the same member and resident.
CREATE TABLE IF NOT EXISTS adoption_requests (
  request_hash text PRIMARY KEY,
  certificate text NOT NULL REFERENCES adoption_periods(certificate) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS adoption_request_by_certificate ON adoption_requests(certificate);
CREATE TABLE IF NOT EXISTS adoption_releases (
  certificate text PRIMARY KEY REFERENCES adoption_periods(certificate) ON DELETE CASCADE,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 300), actor text NOT NULL
);
CREATE INDEX IF NOT EXISTS adoption_history_by_resident ON adoption_periods(pet,started DESC);
