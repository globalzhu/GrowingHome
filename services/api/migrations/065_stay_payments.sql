-- Keep each financial reference independent of the applicant and pet.
-- A stay has one capture and at most one reversal: either cancellation or
-- deposit return. Both use the immutable component prices at capture.
CREATE TABLE IF NOT EXISTS stay_finance_entries (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('payment','refund')),
  transport_minor integer NOT NULL CHECK(transport_minor>=0),
  insurance_minor integer NOT NULL CHECK(insurance_minor>=0),
  food_minor integer NOT NULL CHECK(food_minor>=0),
  service_minor integer NOT NULL CHECK(service_minor=transport_minor+insurance_minor+food_minor),
  deposit_minor integer NOT NULL CHECK(deposit_minor>0),
  amount_minor integer NOT NULL CHECK(amount_minor=service_minor+deposit_minor),
  reason text NOT NULL CHECK(
    (kind='payment' AND reason='sandbox' AND service_minor>0) OR
    (kind='refund' AND reason='cancelled' AND service_minor>0) OR
    (kind='refund' AND reason='return' AND service_minor=0)
  ),
  ts bigint NOT NULL,
  UNIQUE(order_id,kind)
);
CREATE INDEX IF NOT EXISTS stay_posting_time ON stay_finance_entries(ts);
CREATE TABLE IF NOT EXISTS stay_sandbox_transactions (
  id text PRIMARY KEY,
  order_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('payment','refund')),
  amount_minor integer NOT NULL CHECK(amount_minor>0),
  ts bigint NOT NULL,
  UNIQUE(order_id,kind)
);
CREATE INDEX IF NOT EXISTS stay_provider_time ON stay_sandbox_transactions(ts);

-- Preserve the existing columns when the startup migrations replay.
-- Anonymous handoff rows can outlive the account. They remain eligible
-- for a deposit return, but no longer belong to an active user's budget.
CREATE OR REPLACE VIEW spending_activity AS
 SELECT * FROM spending_charges
 UNION ALL
 SELECT a.owner_id,'visit'::text,p.order_id,p.order_id,p.ts,p.amount_minor,
        coalesce(r.amount_minor,0)
 FROM visit_finance_entries p JOIN applications a ON a.id=p.order_id AND a.kind='visits'
 LEFT JOIN visit_finance_entries r ON r.order_id=p.order_id AND r.kind='refund'
 WHERE p.kind='payment'
 UNION ALL
 SELECT a.owner_id,'stay'::text,p.order_id,p.order_id,p.ts,p.amount_minor,
        coalesce(r.amount_minor,0)
 FROM stay_finance_entries p JOIN applications a ON a.id=p.order_id AND a.kind='sleepovers'
 JOIN users u ON u.id=a.owner_id AND NOT u.guest
 LEFT JOIN stay_finance_entries r ON r.order_id=p.order_id AND r.kind='refund'
 WHERE p.kind='payment';

CREATE OR REPLACE VIEW reconciliation_entries AS
 SELECT * FROM all_finance_entries
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'visit'::text,NULL::text FROM visit_finance_entries
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'stay'::text,NULL::text FROM stay_finance_entries;
CREATE OR REPLACE VIEW reconciliation_transactions AS
 SELECT * FROM all_sandbox_transactions
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'visit'::text,NULL::text FROM visit_sandbox_transactions
 UNION ALL
 SELECT id,order_id,kind,amount_minor,ts,'stay'::text,NULL::text FROM stay_sandbox_transactions;
