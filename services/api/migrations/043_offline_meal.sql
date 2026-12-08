-- Keep the coverage of an acknowledged 48-hour schedule. An acknowledgement
-- after a reboot may use a newer configuration version than the original plan.
CREATE TABLE IF NOT EXISTS offline_meal_plans (
  slot text NOT NULL REFERENCES slots,
  device_id text NOT NULL,
  gateway_id text NOT NULL,
  version int NOT NULL CHECK(version>0),
  issued_ms bigint NOT NULL,
  expires_ms bigint NOT NULL CHECK(expires_ms>issued_ms),
  PRIMARY KEY(slot,device_id,gateway_id,version)
);

-- Sequence numbers change on every retry. Deduplicate by physical action
-- instead, including rejected events so they cannot flood the audit log.
CREATE TABLE IF NOT EXISTS offline_meal_reports (
  device_id text NOT NULL,
  command_id text NOT NULL,
  served_ms bigint NOT NULL,
  received_ms bigint NOT NULL,
  reason text NOT NULL,
  stock text CHECK(stock IN ('applied','newer_stock','insufficient')),
  PRIMARY KEY(device_id,command_id,served_ms,reason),
  CHECK((reason='served')=(stock IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS offline_meal_once ON offline_meal_reports(command_id) WHERE reason='served';
