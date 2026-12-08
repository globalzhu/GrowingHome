-- The sandbox starts with simulated residents, even in a reused database.
-- Only an independently attested resident and habitat may enter a field
-- ledger. No public, simulator, seed, or ordinary form path can attest one.
CREATE TABLE IF NOT EXISTS farm_verified_residents (
  pet text PRIMARY KEY REFERENCES pets,
  habitat_id text NOT NULL REFERENCES habitats,
  verified_ms bigint NOT NULL CHECK (verified_ms>=0),
  verified_by text NOT NULL CHECK(length(btrim(verified_by))>0),
  source text NOT NULL CHECK(length(btrim(source))>0),
  CHECK(pet NOT IN ('moss','clover','pip')),
  CHECK(habitat_id NOT IN ('pond','meadow','orchard'))
);
