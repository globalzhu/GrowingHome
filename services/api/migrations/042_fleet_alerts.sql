CREATE TABLE IF NOT EXISTS fleet_alert_rules (
  habitat_id text PRIMARY KEY REFERENCES habitats(id) ON DELETE CASCADE,
  offline_seconds int NOT NULL CHECK(offline_seconds BETWEEN 20 AND 55),
  low_percent int NOT NULL CHECK(low_percent BETWEEN 10 AND 50)
);

-- Start the grace period separately for every newly registered endpoint.
CREATE TABLE IF NOT EXISTS fleet_first_watch (
  habitat_id text NOT NULL REFERENCES habitats(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('gateway','device')),
  endpoint text NOT NULL,
  first_ms bigint NOT NULL,
  PRIMARY KEY(habitat_id,kind,endpoint)
);

-- One observation per ten-second interval. Unknown and maintenance data
-- are omitted from denominators, never counted as successful observations.
CREATE TABLE IF NOT EXISTS fleet_samples (
  habitat_id text NOT NULL REFERENCES habitats(id) ON DELETE CASCADE,
  bucket bigint NOT NULL,
  taken_ms bigint NOT NULL,
  devices_up int NOT NULL CHECK(devices_up>=0),
  devices_total int NOT NULL CHECK(devices_total>=devices_up),
  streams_up int NOT NULL CHECK(streams_up>=0),
  streams_total int NOT NULL CHECK(streams_total>=streams_up),
  PRIMARY KEY(habitat_id,bucket)
);
CREATE INDEX IF NOT EXISTS fleet_samples_time ON fleet_samples(taken_ms);
CREATE INDEX IF NOT EXISTS fleet_refund_audit ON audit(target,ts) WHERE action='payment.refund';

CREATE TABLE IF NOT EXISTS fleet_alerts (
  id text PRIMARY KEY,
  habitat_id text NOT NULL REFERENCES habitats(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('gateway_offline','device_offline','stream_down',
    'low_hopper','fulfillment_failed','fulfillment_backlog','environment_fault')),
  level text NOT NULL CHECK(level IN ('critical','warning')),
  opened_ms bigint NOT NULL,
  ack_ms bigint,
  ack_by text,
  closed_ms bigint,
  CHECK((ack_ms IS NULL)=(ack_by IS NULL)),
  CHECK(ack_ms IS NULL OR ack_ms>=opened_ms),
  CHECK(closed_ms IS NULL OR closed_ms>=coalesce(ack_ms,opened_ms))
);
CREATE UNIQUE INDEX IF NOT EXISTS fleet_active_kind ON fleet_alerts(habitat_id,kind) WHERE closed_ms IS NULL;
CREATE INDEX IF NOT EXISTS fleet_resolved ON fleet_alerts(habitat_id,closed_ms DESC);

-- Transactional local delivery journal. This simulator has no external sender.
CREATE TABLE IF NOT EXISTS fleet_duty_reminders (
  alert_id text PRIMARY KEY REFERENCES fleet_alerts(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK(channel='simulated_mobile'),
  sent_ms bigint NOT NULL
);
