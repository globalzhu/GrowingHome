CREATE TABLE IF NOT EXISTS field_media_evidence(
 receipt text PRIMARY KEY REFERENCES receipts, command_id text UNIQUE NOT NULL,
 gateway text NOT NULL, camera text NOT NULL, started_ms bigint NOT NULL, ended_ms bigint NOT NULL,
 source_sha256 text UNIQUE NOT NULL, output_sha256 text UNIQUE NOT NULL,
 signed_payload text NOT NULL, signature text NOT NULL, signer_sha256 text NOT NULL,
 CHECK(ended_ms-started_ms BETWEEN 3000 AND 60000)
);
CREATE TABLE IF NOT EXISTS field_media_attempts(
 job text PRIMARY KEY REFERENCES jobs,
 retry_ms bigint NOT NULL, attempts integer NOT NULL, reason text NOT NULL
);
