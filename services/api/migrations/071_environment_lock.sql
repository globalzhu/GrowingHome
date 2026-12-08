-- Keep even the last clear measurement. Telemetry and alarms use different
-- sequence counters and a delayed alarm must not replace a newer measurement.
CREATE TABLE IF NOT EXISTS environment_locks (
  habitat_id text NOT NULL, gateway_id text NOT NULL, device_id text NOT NULL,
  at_ms bigint NOT NULL CHECK (at_ms>=0),
  leak boolean NOT NULL, low_water boolean NOT NULL, interlock boolean NOT NULL,
  PRIMARY KEY(habitat_id,gateway_id,device_id)
);
CREATE INDEX IF NOT EXISTS active_environment_locks ON environment_locks(habitat_id)
  WHERE leak OR low_water OR interlock;

-- Upgrade gateways with already accepted, unresolved signals. A restart must
-- not roll back a later clear, nor bump the configuration a second time.
WITH seeded AS (
  INSERT INTO environment_locks(habitat_id,gateway_id,device_id,at_ms,leak,low_water,interlock)
  SELECT d.habitat_id,d.gateway_id,d.id,greatest(d.last_seen_ms,e.at_ms),
    d.readings @> '{"leak":true}' OR coalesce(e.leak,false),
    d.readings @> '{"low_water":true}' OR coalesce(e.low_water,false),
    d.readings @> '{"interlock":true}' OR coalesce(e.interlock,false)
  FROM devices d JOIN gateways g ON g.id=d.gateway_id AND g.habitat_id=d.habitat_id
  LEFT JOIN LATERAL (
    SELECT max(ts_ms) at_ms,bool_or(kind='leak') leak,bool_or(kind='low_water') low_water,
      bool_or(kind='interlock') interlock
    FROM fleet_events e WHERE e.device_id=d.id AND e.gateway_id=d.gateway_id
      AND e.active AND e.kind IN ('leak','low_water','interlock')
      AND e.ts_ms>=coalesce(d.last_seen_ms,0)
  ) e ON true
  WHERE d.type='sensor' AND d.capabilities ? 'env.read'
    AND (e.at_ms IS NOT NULL OR d.last_seen_ms IS NOT NULL)
  ON CONFLICT DO NOTHING RETURNING gateway_id,leak,low_water,interlock
)
UPDATE gateways SET version=version+1 WHERE id IN
  (SELECT gateway_id FROM seeded WHERE leak OR low_water OR interlock);
