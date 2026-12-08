-- Legacy packets omit grams. Preserve the difference between an omitted
-- quantity and an explicit signed dose, even when both work out to 20 g.
ALTER TABLE offline_meal_plans ADD COLUMN IF NOT EXISTS grams integer
  CHECK (grams BETWEEN 1 AND 200);
CREATE INDEX IF NOT EXISTS offline_meal_grant_revision
  ON offline_meal_plans(gateway_id,version,expires_ms);
