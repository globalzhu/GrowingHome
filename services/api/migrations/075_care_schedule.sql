-- New feed types and future slots have no quote. Preserve historical amounts
-- independently of the care schedule, even when reopening an older database.
ALTER TABLE feed_products ALTER COLUMN price DROP NOT NULL;
ALTER TABLE slots ALTER COLUMN amount_minor DROP NOT NULL;
