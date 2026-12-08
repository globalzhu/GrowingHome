-- Daily meal plans reuse the existing deterministic meal job and ledger.
CREATE TABLE IF NOT EXISTS meal_preparations (
 slot text PRIMARY KEY REFERENCES slots, preparation text NOT NULL CHECK(preparation IN ('fresh','wet')),
 updated_ms bigint NOT NULL, actor text NOT NULL
);
CREATE TABLE IF NOT EXISTS wish_deliveries (
 good text PRIMARY KEY REFERENCES goods, arrived_ms bigint NOT NULL, opened_ms bigint,
 evidence text UNIQUE, actor text, CHECK((opened_ms IS NULL) = (evidence IS NULL))
);
