-- All money is in USD cents. The subject is either a stand-alone physical
-- retail ID or the ID of its parent cart. A capture is unique per subject,
-- while the ledger and refunds are attributed to immutable merchandise lines.
ALTER TABLE retail ADD COLUMN IF NOT EXISTS refunded_minor integer NOT NULL DEFAULT 0
  CHECK(refunded_minor BETWEEN 0 AND amount);
CREATE TABLE IF NOT EXISTS retail_intents(
  subject_id text PRIMARY KEY, amount_minor integer NOT NULL CHECK(amount_minor>0),
  next_ms bigint, attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS retail_checks_due ON retail_intents(next_ms) WHERE next_ms IS NOT NULL;
CREATE TABLE IF NOT EXISTS retail_allocations(
  order_id text PRIMARY KEY REFERENCES retail, subject_id text NOT NULL REFERENCES retail_intents,
  amount_minor integer NOT NULL CHECK(amount_minor>0)
);
CREATE INDEX IF NOT EXISTS retail_by_subject ON retail_allocations(subject_id);
CREATE TABLE IF NOT EXISTS retail_pay_requests(
  operation text NOT NULL, key_hash text NOT NULL, subject_id text NOT NULL REFERENCES retail_intents,
  PRIMARY KEY(operation,key_hash)
);
CREATE TABLE IF NOT EXISTS retail_captures(
  id text PRIMARY KEY, subject_id text NOT NULL UNIQUE REFERENCES retail_intents,
  amount_minor integer NOT NULL CHECK(amount_minor>0), ts bigint NOT NULL, event_id text UNIQUE
);
CREATE TABLE IF NOT EXISTS retail_callbacks(
  id text PRIMARY KEY, subject_id text NOT NULL REFERENCES retail_intents,
  result text NOT NULL CHECK(result IN ('succeeded','failed')), ts bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS retail_callback_history ON retail_callbacks(subject_id,ts);
CREATE TABLE IF NOT EXISTS retail_provider_refunds(
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES retail, amount_minor integer NOT NULL CHECK(amount_minor>0),
  ts bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS retail_postings(
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES retail,
  kind text NOT NULL CHECK(kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK(amount_minor>0), ts bigint NOT NULL, reason text NOT NULL, refund_id text UNIQUE
);
CREATE UNIQUE INDEX IF NOT EXISTS retail_one_charge ON retail_postings(order_id) WHERE kind='payment';
CREATE INDEX IF NOT EXISTS retail_line_postings ON retail_postings(order_id,ts);
CREATE INDEX IF NOT EXISTS retail_posting_time ON retail_postings(ts);
CREATE INDEX IF NOT EXISTS retail_capture_time ON retail_captures(ts);
CREATE INDEX IF NOT EXISTS retail_refund_time ON retail_provider_refunds(ts);

CREATE OR REPLACE VIEW retail_finance_entries AS
 SELECT id,order_id,kind,amount_minor,ts,reason,refund_id FROM retail_postings;
-- Preserve the provider total without reporting negative payments. Fund
-- later lines first, so a shortage consumes the first line, then the next.
-- Only the first line can receive more than its allocation (an overcharge).
CREATE OR REPLACE VIEW retail_sandbox_transactions AS
 SELECT 'shop-charge-'||a.order_id AS id,a.order_id,'payment'::text AS kind,
   greatest(0,least(
     CASE WHEN row_number() OVER lines=1 THEN c.amount_minor ELSE a.amount_minor END,
     c.amount_minor-coalesce(sum(a.amount_minor) OVER
       (lines ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING),0)
   ))::int AS amount_minor,
   c.ts,c.event_id
 FROM retail_captures c JOIN retail_allocations a ON a.subject_id=c.subject_id
 WINDOW lines AS (PARTITION BY c.id ORDER BY a.order_id)
 UNION ALL
 SELECT id,order_id,'refund',amount_minor,ts,NULL::text FROM retail_provider_refunds;
CREATE OR REPLACE VIEW retail_payment_events AS
 SELECT e.id,a.order_id,e.result,e.ts FROM retail_callbacks e
 JOIN retail_allocations a ON e.subject_id=a.subject_id;

-- Retain historical local sales. Only cart_payments provides a historical
-- provider authorization. Do not invent a callback or an external charge for
-- a legacy sale that has only local evidence.
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM finance_upgrades WHERE version=58) THEN
  INSERT INTO retail_intents(subject_id,amount_minor,next_ms)
    SELECT coalesce(l.cart_id,r.id),sum(r.amount)::int,min(r.ts+300000) FILTER(WHERE r.state='pending')
    FROM retail r JOIN retail_snapshots s ON s.retail_id=r.id AND s.kind='physical'
    LEFT JOIN cart_lines l ON l.retail_id=r.id GROUP BY coalesce(l.cart_id,r.id);
  INSERT INTO retail_allocations(order_id,subject_id,amount_minor)
    SELECT r.id,coalesce(l.cart_id,r.id),r.amount FROM retail r
    JOIN retail_snapshots s ON s.retail_id=r.id AND s.kind='physical'
    LEFT JOIN cart_lines l ON l.retail_id=r.id;
  INSERT INTO retail_captures(id,subject_id,amount_minor,ts)
    SELECT p.id,p.cart_id,p.amount,p.paid_ms FROM cart_payments p JOIN retail_intents i ON i.subject_id=p.cart_id;
  INSERT INTO retail_postings(id,order_id,kind,amount_minor,ts,reason)
    SELECT 'shop-charge-'||r.id,r.id,'payment',r.amount,coalesce(c.ts,e.ts,r.ts),'legacy'
    FROM retail r JOIN retail_allocations a ON a.order_id=r.id
    LEFT JOIN retail_captures c ON c.subject_id=a.subject_id
    LEFT JOIN stock_events e ON e.order_id=r.id AND e.kind='sale'
    WHERE r.state IN ('paid','shipped','delivered');
  INSERT INTO finance_dirty_days(day)
    SELECT DISTINCT to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD') FROM retail_postings
    ON CONFLICT DO NOTHING;
  INSERT INTO finance_upgrades(version) VALUES(58);
 END IF;
END;
$$;
