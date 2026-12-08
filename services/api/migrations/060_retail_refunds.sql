-- An approval belongs to exactly one real order. Keep both foreign keys:
-- a physical line never acquires a synthetic slot or a feeding job.
ALTER TABLE refund_requests ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE refund_requests ADD COLUMN IF NOT EXISTS retail_id text REFERENCES retail;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname='refund_single_order'
                 AND conrelid='refund_requests'::regclass) THEN
    ALTER TABLE refund_requests ADD CONSTRAINT refund_single_order
      CHECK (num_nonnulls(order_id,retail_id)=1);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS retail_pending_refund ON refund_requests(retail_id)
  WHERE retail_id IS NOT NULL AND state='pending';
CREATE INDEX IF NOT EXISTS retail_review_history ON refund_requests(retail_id,created_ms DESC)
  WHERE retail_id IS NOT NULL;

-- Adjustments outside the support desk (e.g. a late provider capture)
-- cannot leave a stale approval applying to the same money.
CREATE OR REPLACE FUNCTION gh_retail_adjust_review() RETURNS trigger AS $$
BEGIN
  IF NEW.refunded_minor > OLD.refunded_minor THEN
    UPDATE refund_requests SET state='superseded'
      WHERE retail_id=NEW.id AND state='pending'
      AND amount_minor > NEW.amount-NEW.refunded_minor;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS adjust_retail_review ON retail;
CREATE TRIGGER adjust_retail_review AFTER UPDATE OF refunded_minor ON retail
  FOR EACH ROW EXECUTE FUNCTION gh_retail_adjust_review();

CREATE OR REPLACE VIEW finance_retail_lines AS
SELECT r.id,r.owner_id,r.ts created_ms,r.state,r.qty,r.amount amount_minor,r.refunded_minor,
       s.name,l.cart_id,h.shipped_ms,h.delivered_ms,
       coalesce((SELECT sum(other.refunded_minor)::int FROM cart_lines linked
         JOIN retail other ON other.id=linked.retail_id AND other.owner_id=r.owner_id
         WHERE linked.cart_id=l.cart_id),r.refunded_minor) checkout_refunded_minor
FROM retail r JOIN retail_snapshots s ON s.retail_id=r.id AND s.kind='physical'
LEFT JOIN cart_lines l ON l.retail_id=r.id LEFT JOIN shipments h ON h.order_id=r.id;

CREATE OR REPLACE VIEW finance_purchases AS
SELECT o.id,o.created_ms,o.state,o.amount_minor,o.refunded_minor,o.slot,s.kind,s.pet,p.name,
       1 AS qty,null::text cart_id,o.refunded_minor checkout_refunded_minor,
       null::bigint shipped_ms,null::bigint delivered_ms
FROM orders o JOIN slots s ON s.id=o.slot JOIN pets p ON p.id=s.pet
UNION ALL
SELECT r.id,r.created_ms,r.state,r.amount_minor,r.refunded_minor,''::text,'physical'::text,''::text,
       r.name,r.qty,r.cart_id,r.checkout_refunded_minor,r.shipped_ms,r.delivered_ms
FROM finance_retail_lines r;

-- A provider transaction is allocated to its lines before reconciliation.
-- Domain tags prevent two payment types with identical external IDs matching.
CREATE OR REPLACE VIEW all_finance_entries AS
SELECT id,order_id,kind,amount_minor,ts,'feeding'::text order_kind,null::text cart_id FROM finance_entries
UNION ALL
SELECT e.id,e.order_id,e.kind,e.amount_minor,e.ts,'physical'::text,l.cart_id
FROM retail_finance_entries e LEFT JOIN cart_lines l ON l.retail_id=e.order_id;
CREATE OR REPLACE VIEW all_sandbox_transactions AS
SELECT id,order_id,kind,amount_minor,ts,'feeding'::text order_kind,null::text cart_id FROM sandbox_transactions
UNION ALL
SELECT e.id,e.order_id,e.kind,e.amount_minor,e.ts,'physical'::text,l.cart_id
FROM retail_sandbox_transactions e LEFT JOIN cart_lines l ON l.retail_id=e.order_id;
