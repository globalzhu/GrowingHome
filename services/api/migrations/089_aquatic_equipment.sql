-- A detached serial must not make a previously inventoried device look like
-- an untracked, grandfathered device. A fresh installation must be accepted.
CREATE OR REPLACE VIEW aquatic_equipment_gate AS
 WITH known AS (
   SELECT data->>'device_id' device_id FROM equipment_assets
   UNION SELECT data->>'device_id' FROM equipment_history WHERE kind='install'
 )
 SELECT k.device_id,a.data->>'gateway_id' gateway_id,a.data->>'tank_id' tank_id,
 CASE WHEN a.data->>'state'='accepted' AND length(trim(a.data->>'reference'))>0
      THEN encode(sha256(convert_to(a.data::text,'UTF8')),'hex') END fingerprint,
 CASE WHEN a.data->>'state'='accepted' AND a.data->>'calibration_due' IS NOT NULL
      THEN (least((a.data->>'calibration_due')::date,(a.data->>'maintenance_due')::date) - date '1970-01-01')::bigint*86400000 END valid_until_ms
 FROM known k LEFT JOIN equipment_assets a ON a.data->>'device_id'=k.device_id
 AND a.data->>'state' NOT IN('retired','returned','disabled') WHERE k.device_id IS NOT NULL;
