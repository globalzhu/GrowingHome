-- The original retail row owns state and tracking. Keep a single tracking
-- reference so anonymization and compatibility reads cannot drift apart.
CREATE TABLE IF NOT EXISTS shipments (
  order_id text PRIMARY KEY REFERENCES retail,
  carrier text,
  shipped_ms bigint CHECK (shipped_ms>=0),
  delivered_ms bigint CHECK (delivered_ms>=0),
  CHECK (shipped_ms IS NULL OR delivered_ms IS NULL OR shipped_ms<=delivered_ms)
);
CREATE INDEX IF NOT EXISTS shipping_queue ON retail(state,ts,id)
  WHERE state IN ('paid','shipped','delivered');
-- A pre-upgrade shipment has no reliable timestamp. Never substitute the
-- purchase time for a missing dispatch or delivery confirmation.
INSERT INTO shipments(order_id)
  SELECT r.id FROM retail r JOIN retail_snapshots s ON s.retail_id=r.id
  WHERE s.kind='physical' AND r.state IN ('shipped','delivered')
  ON CONFLICT DO NOTHING;

-- expireAccounts detaches retail.address before deleting the address book.
-- Remove parcel identifiers in that same transaction. Retain only event times.
CREATE OR REPLACE FUNCTION gh_forget_shipping() RETURNS trigger AS $$
BEGIN
  NEW.tracking:=NULL;
  UPDATE shipments SET carrier=NULL WHERE order_id=NEW.id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS forget_shipping ON retail;
CREATE TRIGGER forget_shipping BEFORE UPDATE OF address ON retail
  FOR EACH ROW WHEN (NEW.address IS NULL) EXECUTE FUNCTION gh_forget_shipping();
-- Also clean any already anonymized pre-migration accounts.
UPDATE retail r SET tracking=NULL FROM users u
 WHERE u.id=r.owner_id AND u.guest AND r.address IS NULL AND r.tracking IS NOT NULL;
