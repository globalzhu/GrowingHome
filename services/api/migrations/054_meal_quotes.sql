-- The quote describes what a sponsor selected. Moving a reservation to a
-- later time must not silently replace its food or follow a later price edit.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS feed_product_id text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS feed_name text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS feed_kind text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS feed_grams integer;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS quoted_minor integer;
UPDATE orders o SET feed_product_id=s.product_id,feed_name=s.product_name,
  feed_kind=s.kind,feed_grams=coalesce(s.grams,case s.kind when 'meal' then 20 else 5 end),
  quoted_minor=case when o.amount_minor>0 then o.amount_minor else s.amount_minor end
  FROM slots s WHERE s.id=o.slot AND o.quoted_minor IS NULL;
CREATE OR REPLACE FUNCTION gh_quote_meal() RETURNS trigger AS $$
BEGIN
  SELECT s.product_id,s.product_name,s.kind,coalesce(s.grams,case s.kind when 'meal' then 20 else 5 end),
     case when NEW.amount_minor>0 then NEW.amount_minor else s.amount_minor end
  INTO NEW.feed_product_id, NEW.feed_name, NEW.feed_kind, NEW.feed_grams, NEW.quoted_minor
  FROM slots s WHERE s.id=NEW.slot;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS quote_meal ON orders;
CREATE TRIGGER quote_meal BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION gh_quote_meal();
CREATE INDEX IF NOT EXISTS meal_day_capacity ON slots(pet,day,kind);
CREATE INDEX IF NOT EXISTS meal_active_holds ON orders(slot,state,hold_until);
