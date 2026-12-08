-- A booking, not the reusable event slot, is the payment subject. Retain
-- random booking references and money after account erasure, never the
-- account, guest name, venue, ticket code or a link that prevents erasure.
CREATE TABLE IF NOT EXISTS visit_finance_entries (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK(amount_minor>0),
  ts bigint NOT NULL,
  reason text NOT NULL CHECK(
    (kind='payment' AND reason='sandbox') OR
    (kind='refund' AND reason IN ('member-cancelled','slot-cancelled','feature-closed',
                                'account-deletion','account-erasure','account-banned'))
  ),
  UNIQUE(order_id,kind)
);
CREATE INDEX IF NOT EXISTS visit_posting_time ON visit_finance_entries(ts);
CREATE TABLE IF NOT EXISTS visit_sandbox_transactions (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK(amount_minor>0),
  ts bigint NOT NULL,
  UNIQUE(order_id,kind)
);
CREATE INDEX IF NOT EXISTS visit_provider_time ON visit_sandbox_transactions(ts);

-- Extend the existing views without replacing their definitions. Earlier
-- migrations can rebuild the underlying projections on every startup.
CREATE OR REPLACE VIEW spending_activity AS
 SELECT * FROM spending_charges
 UNION ALL
 SELECT a.owner_id,'visit'::text,p.order_id,p.order_id,p.ts,p.amount_minor,
        coalesce(r.amount_minor,0)
 FROM visit_finance_entries p JOIN applications a ON a.id=p.order_id AND a.kind='visits'
 LEFT JOIN visit_finance_entries r ON r.order_id=p.order_id AND r.kind='refund'
 WHERE p.kind='payment';

CREATE OR REPLACE VIEW reconciliation_entries AS
 SELECT * FROM all_finance_entries
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'visit'::text,NULL::text FROM visit_finance_entries;
CREATE OR REPLACE VIEW reconciliation_transactions AS
 SELECT * FROM all_sandbox_transactions
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'visit'::text,NULL::text FROM visit_sandbox_transactions;
