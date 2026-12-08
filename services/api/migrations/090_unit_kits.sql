CREATE TABLE IF NOT EXISTS gh_unit_kits (
 id text PRIMARY KEY, revision integer NOT NULL, data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS gh_unit_kit_events (
 request_id text PRIMARY KEY, kit_id text NOT NULL REFERENCES gh_unit_kits(id),
 revision integer NOT NULL, fingerprint text NOT NULL, action text NOT NULL,
 actor text NOT NULL, at_ms bigint NOT NULL, snapshot jsonb NOT NULL,
 UNIQUE(kit_id,revision)
);
