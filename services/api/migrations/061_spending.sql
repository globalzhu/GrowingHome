-- One row per charged item. A cart contributes its individual net line prices
-- to the budget but only a single (kind,subject_id) to the overnight count.
-- A captured payment already consumes the budget while the callback is missing.
CREATE OR REPLACE VIEW spending_charges AS
  SELECT o.user_id,'feeding'::text AS kind,o.id AS subject_id,o.id AS line_id,
    coalesce(f.ts,s.ts) AS ts,coalesce(f.amount_minor,s.amount_minor) AS amount_minor,o.refunded_minor
  FROM orders o
  LEFT JOIN finance_entries f ON f.order_id=o.id AND f.kind='payment'
  LEFT JOIN sandbox_transactions s ON s.order_id=o.id AND s.kind='payment'
  WHERE coalesce(f.ts,s.ts) IS NOT NULL
  UNION ALL
  SELECT r.owner_id,CASE WHEN l.cart_id IS NULL THEN 'retail' ELSE 'cart' END,
    coalesce(l.cart_id,r.id),r.id,coalesce(p.ts,c.ts),
    coalesce(p.amount_minor,a.amount_minor),r.refunded_minor
  FROM retail r JOIN retail_allocations a ON a.order_id=r.id
  LEFT JOIN cart_lines l ON l.retail_id=r.id
  LEFT JOIN retail_postings p ON p.order_id=r.id AND p.kind='payment'
  LEFT JOIN retail_captures c ON c.subject_id=a.subject_id
  WHERE coalesce(p.ts,c.ts) IS NOT NULL
  UNION ALL
  SELECT r.owner_id,'retail',r.id,r.id,coalesce(e.ts,r.ts),r.amount,r.refunded_minor
  FROM retail r JOIN retail_snapshots s ON s.retail_id=r.id AND s.kind='wish'
  LEFT JOIN stock_events e ON e.order_id=r.id AND e.kind='sale'
  WHERE e.ts IS NOT NULL OR r.state IN ('contributed','served');

CREATE INDEX IF NOT EXISTS spending_feed_owner ON orders(user_id,hold_until);
CREATE INDEX IF NOT EXISTS spending_retail_owner ON retail(owner_id,ts);
CREATE TABLE IF NOT EXISTS spending_confirmations(
 user_id text PRIMARY KEY REFERENCES users, kind text NOT NULL, subject_id text NOT NULL,
 confirmed_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS spending_cooldown ON spending_confirmations(confirmed_ms);

-- A durable work list allows delayed confirmations and payments just before
-- UTC midnight to alert exactly once without scanning all historic accounts.
CREATE TABLE IF NOT EXISTS spending_days(
 user_id text NOT NULL REFERENCES users, start_ms bigint NOT NULL,
 PRIMARY KEY(user_id,start_ms)
);
CREATE OR REPLACE FUNCTION gh_spending_day() RETURNS trigger AS $$
DECLARE account text;
BEGIN
  IF TG_TABLE_NAME='retail_captures' THEN
    SELECT r.owner_id INTO account FROM retail_allocations a JOIN retail r ON r.id=a.order_id
      WHERE a.subject_id=NEW.subject_id LIMIT 1;
  ELSIF TG_TABLE_NAME='stock_events' THEN
    SELECT r.owner_id INTO account FROM retail r JOIN retail_snapshots s ON s.retail_id=r.id
      WHERE r.id=NEW.order_id AND s.kind='wish';
  ELSIF TG_TABLE_NAME='retail_postings' THEN
    SELECT owner_id INTO account FROM retail WHERE id=NEW.order_id;
  ELSE
    SELECT user_id INTO account FROM orders WHERE id=NEW.order_id;
  END IF;
  IF account IS NOT NULL THEN
    INSERT INTO spending_days(user_id,start_ms) VALUES(account,(NEW.ts/86400000)*86400000)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS spending_provider ON sandbox_transactions;
CREATE TRIGGER spending_provider AFTER INSERT ON sandbox_transactions
 FOR EACH ROW WHEN (NEW.kind='payment') EXECUTE FUNCTION gh_spending_day();
DROP TRIGGER IF EXISTS spending_payment ON finance_entries;
CREATE TRIGGER spending_payment AFTER INSERT ON finance_entries
 FOR EACH ROW WHEN (NEW.kind='payment') EXECUTE FUNCTION gh_spending_day();
DROP TRIGGER IF EXISTS spending_capture ON retail_captures;
CREATE TRIGGER spending_capture AFTER INSERT ON retail_captures
 FOR EACH ROW EXECUTE FUNCTION gh_spending_day();
DROP TRIGGER IF EXISTS spending_physical ON retail_postings;
CREATE TRIGGER spending_physical AFTER INSERT ON retail_postings
 FOR EACH ROW WHEN (NEW.kind='payment') EXECUTE FUNCTION gh_spending_day();
DROP TRIGGER IF EXISTS spending_wish ON stock_events;
CREATE TRIGGER spending_wish AFTER INSERT ON stock_events
 FOR EACH ROW WHEN (NEW.kind='sale') EXECUTE FUNCTION gh_spending_day();
