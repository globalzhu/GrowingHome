-- Available units exclude unpaid reservations. A paid unit does not take
-- stock a second time. An independent version protects staff stock edits.
ALTER TABLE goods ADD COLUMN IF NOT EXISTS listed boolean NOT NULL DEFAULT true;
ALTER TABLE goods ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version>0);
CREATE OR REPLACE FUNCTION gh_good_version() RETURNS trigger AS $$
BEGIN
  NEW.version := OLD.version+1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS good_revision ON goods;
CREATE TRIGGER good_revision BEFORE UPDATE ON goods FOR EACH ROW EXECUTE FUNCTION gh_good_version();

CREATE TABLE IF NOT EXISTS catalogue_requests (
  request_id text PRIMARY KEY, digest text NOT NULL, response jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS retail_snapshots (
  retail_id text PRIMARY KEY REFERENCES retail, name text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('physical','wish')),
  pet text REFERENCES pets, unit_price integer NOT NULL CHECK(unit_price>0)
);
-- Older orders have a known total and quantity. Preserve their implied
-- price; their product name can only be recovered as of this migration.
INSERT INTO retail_snapshots(retail_id,name,kind,pet,unit_price)
 SELECT r.id,g.name,g.kind,g.pet,r.amount/r.qty FROM retail r JOIN goods g ON g.id=r.good
 ON CONFLICT(retail_id) DO NOTHING;
CREATE OR REPLACE FUNCTION gh_retail_snapshot() RETURNS trigger AS $$
BEGIN
  INSERT INTO retail_snapshots(retail_id,name,kind,pet,unit_price)
    SELECT NEW.id,g.name,g.kind,g.pet,NEW.amount/NEW.qty FROM goods g WHERE g.id=NEW.good;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS retail_snapshot ON retail;
CREATE TRIGGER retail_snapshot AFTER INSERT ON retail FOR EACH ROW EXECUTE FUNCTION gh_retail_snapshot();

CREATE TABLE IF NOT EXISTS stock_events (
 seq bigserial PRIMARY KEY, good text NOT NULL REFERENCES goods,
 kind text NOT NULL CHECK(kind IN ('opening','adjust','reserve','release','sale')),
 delta int NOT NULL, balance int NOT NULL CHECK(balance>=0),
 quantity int NOT NULL CHECK(quantity>=0), reason text, order_id text REFERENCES retail,
 actor text NOT NULL, ts bigint NOT NULL,
 CHECK ((kind IN ('reserve','release','sale'))=(order_id IS NOT NULL)),
 CHECK ((kind='opening' AND delta=quantity) OR (kind='adjust' AND delta<>0 AND quantity=abs(delta)) OR
        (kind='reserve' AND delta=-quantity AND quantity>0) OR
        (kind='release' AND delta=quantity AND quantity>0) OR (kind='sale' AND delta=0 AND quantity>0)),
 UNIQUE(order_id,kind)
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_opening ON stock_events(good) WHERE kind='opening';
CREATE INDEX IF NOT EXISTS stock_by_good ON stock_events(good,seq DESC);
CREATE INDEX IF NOT EXISTS pending_retail ON retail(ts,id) WHERE state='pending';
CREATE INDEX IF NOT EXISTS retail_totals ON retail(good,state);
-- Start from a truthful balance. Do not fabricate a purchase/expiry history
-- for rows created before the stock ledger existed.
INSERT INTO stock_events(good,kind,delta,balance,quantity,reason,actor,ts)
 SELECT g.id,'opening',g.stock,g.stock,g.stock,'migration','system',(extract(epoch from now())*1000)::bigint
 FROM goods g WHERE NOT EXISTS (SELECT 1 FROM stock_events e WHERE e.good=g.id AND e.kind='opening')
 ON CONFLICT DO NOTHING;
