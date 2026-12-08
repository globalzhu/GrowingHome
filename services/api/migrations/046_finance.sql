-- Finance amounts are integral USD cents. A refund never erases a serving.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_minor integer NOT NULL DEFAULT 0
  CHECK (refunded_minor BETWEEN 0 AND amount_minor);
ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS ts bigint;
CREATE TABLE IF NOT EXISTS refund_requests (
  id text PRIMARY KEY, request_id text NOT NULL UNIQUE,
  ticket_id text NOT NULL REFERENCES tickets, order_id text NOT NULL REFERENCES orders,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  created_ms bigint NOT NULL, requester_session text, reviewer_session text,
  required_role text NOT NULL CHECK (required_role IN ('finance','admin')),
  state text NOT NULL CHECK (state IN ('pending','approved','rejected','superseded')),
  reviewed_ms bigint, note text,
  CHECK (requester_session IS NULL OR reviewer_session IS NULL OR requester_session<>reviewer_session)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_refund ON refund_requests(order_id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS refund_ticket ON refund_requests(ticket_id,created_ms);
CREATE INDEX IF NOT EXISTS refund_queue ON refund_requests(state,created_ms DESC,id DESC);
CREATE INDEX IF NOT EXISTS finance_orders ON orders(created_ms DESC,id DESC);

-- Provider records and local postings have independent lifecycles. The sandbox
-- can capture a payment without delivering its callback to the local ledger.
CREATE TABLE IF NOT EXISTS sandbox_transactions (
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders,
  kind text NOT NULL CHECK (kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK (amount_minor > 0), ts bigint NOT NULL,
  event_id text UNIQUE
);
CREATE UNIQUE INDEX IF NOT EXISTS sandbox_charge ON sandbox_transactions(order_id) WHERE kind='payment';
CREATE INDEX IF NOT EXISTS provider_posting_time ON sandbox_transactions(ts);
CREATE TABLE IF NOT EXISTS finance_entries (
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders,
  kind text NOT NULL CHECK (kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK (amount_minor > 0), ts bigint NOT NULL,
  reason text NOT NULL, refund_id text UNIQUE REFERENCES refund_requests
);
CREATE UNIQUE INDEX IF NOT EXISTS local_charge ON finance_entries(order_id) WHERE kind='payment';
CREATE INDEX IF NOT EXISTS finance_posting_time ON finance_entries(ts);
CREATE INDEX IF NOT EXISTS finance_by_order ON finance_entries(order_id,ts);
CREATE TABLE IF NOT EXISTS payment_checks (
  order_id text PRIMARY KEY REFERENCES orders, next_ms bigint NOT NULL,
  attempts int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS payment_check_time ON payment_checks(next_ms);
CREATE TABLE IF NOT EXISTS finance_daily (
  day text PRIMARY KEY, net_minor bigint NOT NULL, provider_net_minor bigint NOT NULL,
  discrepancies integer NOT NULL, checked_ms bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS finance_dirty_days(day text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS finance_upgrades(version int PRIMARY KEY);

-- Preserve historical local receipts, including the original refund time when
-- available. Only existing payment events/audits substantiate provider totals.
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM finance_upgrades WHERE version=1) THEN
    UPDATE payment_events e SET ts=o.created_ms FROM orders o WHERE o.id=e.order_id AND e.ts IS NULL;
    UPDATE orders SET refunded_minor=amount_minor WHERE state='refunded';
    INSERT INTO finance_entries(id,order_id,kind,amount_minor,ts,reason)
      SELECT 'charge-'||id,id,'payment',amount_minor,created_ms,'legacy'
      FROM orders WHERE state IN ('paid','served','refunded') AND amount_minor>0;
    INSERT INTO sandbox_transactions(id,order_id,kind,amount_minor,ts,event_id)
      SELECT l.id,l.order_id,l.kind,l.amount_minor,l.ts,e.id
      FROM finance_entries l JOIN LATERAL
        (SELECT id FROM payment_events WHERE order_id=l.order_id AND result='succeeded' ORDER BY id LIMIT 1) e ON true;
    INSERT INTO finance_entries(id,order_id,kind,amount_minor,ts,reason)
      SELECT 'legacy-refund-'||o.id,o.id,'refund',o.amount_minor,
        coalesce((SELECT max(ts) FROM audit WHERE action='payment.refund' AND target=o.id),o.created_ms),'legacy'
      FROM orders o WHERE o.state='refunded' AND o.amount_minor>0;
    INSERT INTO sandbox_transactions(id,order_id,kind,amount_minor,ts)
      SELECT id,order_id,kind,amount_minor,ts FROM finance_entries l WHERE kind='refund'
        AND EXISTS(SELECT 1 FROM audit a WHERE a.action='payment.refund' AND a.target=l.order_id);
    INSERT INTO payment_checks(order_id,next_ms)
      SELECT id,created_ms+300000 FROM orders WHERE state='pending' AND amount_minor>0;
    INSERT INTO finance_dirty_days SELECT DISTINCT to_char(to_timestamp(ts/1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD') FROM finance_entries;
    INSERT INTO finance_upgrades VALUES(1);
  END IF;
END $$;
