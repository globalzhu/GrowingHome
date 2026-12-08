CREATE TABLE IF NOT EXISTS care_telemetry (
 device text NOT NULL, gateway text NOT NULL, pet text NOT NULL REFERENCES pets,
 bucket bigint NOT NULL, at_ms bigint NOT NULL, readings jsonb NOT NULL,
 PRIMARY KEY(device,pet,bucket)
);
CREATE INDEX IF NOT EXISTS telemetry_habitat ON care_telemetry(pet,at_ms DESC);
-- A case is opened by the dispatcher in the same transaction as the
-- unverifiable ACK. No other worker may turn it into a new dispensing command.
CREATE TABLE IF NOT EXISTS care_verifications (
 job text PRIMARY KEY REFERENCES jobs, opened_ms bigint NOT NULL,
 reason text NOT NULL, result text CHECK(result IN ('no_dispense','unresolved')),
 evidence text, actor text, resolved_ms bigint,
 CHECK((result IS NULL)=(resolved_ms IS NULL))
);
