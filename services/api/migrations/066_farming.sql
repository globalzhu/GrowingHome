-- Private farming ledger. No public profile or member order references this
-- data. Monetary amounts are CNY fen, never converted from the old sandbox.
CREATE TABLE IF NOT EXISTS farm_batches (
  id text PRIMARY KEY, mode text NOT NULL CHECK (mode IN ('simulation','real')),
  name text NOT NULL, species text NOT NULL, source text NOT NULL,
  started_ms bigint NOT NULL, recorded_ms bigint NOT NULL CHECK (recorded_ms >= started_ms),
  UNIQUE(mode,name)
);
CREATE TABLE IF NOT EXISTS farm_animals (
  id text PRIMARY KEY, batch_id text NOT NULL REFERENCES farm_batches,
  tag text NOT NULL, pet text UNIQUE REFERENCES pets, source text NOT NULL,
  started_ms bigint NOT NULL, recorded_ms bigint NOT NULL CHECK (recorded_ms >= started_ms),
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','sold','lost')),
  adult_ms bigint, grade text CHECK (grade IN ('premium','standard')), graded_ms bigint,
  ended_ms bigint, departed_ms bigint,
  UNIQUE(batch_id,tag), UNIQUE(batch_id,id),
  CHECK ((grade IS NULL) = (graded_ms IS NULL)),
  CHECK (graded_ms IS NULL OR (adult_ms IS NOT NULL AND graded_ms >= adult_ms)),
  CHECK (adult_ms IS NULL OR adult_ms >= started_ms),
  CHECK ((state = 'active') = (ended_ms IS NULL)),
  CHECK ((state = 'active') = (departed_ms IS NULL)),
  CHECK (ended_ms IS NULL OR (ended_ms >= started_ms AND departed_ms >= ended_ms)),
  CHECK (state <> 'sold' OR (grade IS NOT NULL AND ended_ms >= graded_ms))
);
CREATE TABLE IF NOT EXISTS farm_events (
  id text PRIMARY KEY, animal_id text NOT NULL REFERENCES farm_animals,
  kind text NOT NULL CHECK(kind IN ('growth','observation','adult','grade','sale','loss')),
  at_ms bigint NOT NULL, recorded_ms bigint NOT NULL CHECK (recorded_ms>=at_ms),
  actor text NOT NULL, source text NOT NULL, note text NOT NULL,
  weight_g int CHECK(weight_g>0), grade text CHECK(grade IN ('premium','standard')),
  habitat_id text, device_id text, gateway_id text, readings jsonb, observed_ms bigint,
  CHECK ((kind='grade')=(grade IS NOT NULL)),
  CHECK (weight_g IS NULL OR kind='growth'),
  CHECK (device_id IS NULL OR (kind='observation' AND observed_ms IS NOT NULL AND
    readings IS NOT NULL AND gateway_id IS NOT NULL AND habitat_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS farm_event_timeline ON farm_events(animal_id,at_ms,id);
CREATE UNIQUE INDEX IF NOT EXISTS farm_terminal_event ON farm_events(animal_id) WHERE kind IN ('sale','loss');
CREATE UNIQUE INDEX IF NOT EXISTS farm_adult_confirmation ON farm_events(animal_id) WHERE kind='adult';
CREATE TABLE IF NOT EXISTS farm_sales (
  animal_id text PRIMARY KEY REFERENCES farm_animals, event_id text UNIQUE NOT NULL REFERENCES farm_events,
  amount_minor int NOT NULL CHECK(amount_minor>0), buyer text
);
CREATE TABLE IF NOT EXISTS farm_costs (
  id text PRIMARY KEY, batch_id text NOT NULL REFERENCES farm_batches,
  category text NOT NULL CHECK(category IN ('stock','feed','utilities','labor','medical','depreciation','loss','operations')),
  basis text NOT NULL CHECK (basis IN ('actual','budget')),
  amount_minor int NOT NULL CHECK(amount_minor>=0), minutes int CHECK(minutes>=0),
  source text NOT NULL, at_ms bigint NOT NULL, recorded_ms bigint NOT NULL,
  rule text NOT NULL CHECK(rule IN ('direct','equal')), loss_type text,
  UNIQUE(batch_id,id), CHECK ((category='labor')=(minutes IS NOT NULL)),
  CHECK (category<>'loss' OR amount_minor=0 OR loss_type IS NOT DISTINCT FROM 'incremental'),
  CHECK (basis='budget' OR at_ms<=recorded_ms)
);
CREATE TABLE IF NOT EXISTS farm_allocations (
  batch_id text NOT NULL, cost_id text NOT NULL, animal_id text NOT NULL,
  amount_minor int NOT NULL CHECK(amount_minor>=0), minutes int CHECK(minutes>=0),
  PRIMARY KEY(cost_id,animal_id), FOREIGN KEY(batch_id,cost_id) REFERENCES farm_costs(batch_id,id),
  FOREIGN KEY(batch_id,animal_id) REFERENCES farm_animals(batch_id,id)
);
CREATE INDEX IF NOT EXISTS farm_cost_timeline ON farm_costs(batch_id,at_ms,id);
CREATE INDEX IF NOT EXISTS farm_animal_costs ON farm_allocations(batch_id,animal_id);
-- One key identifies the whole immutable entry including its allocations.
CREATE TABLE IF NOT EXISTS farm_requests (
  request_id text PRIMARY KEY, fingerprint text NOT NULL, result_id text NOT NULL
);
