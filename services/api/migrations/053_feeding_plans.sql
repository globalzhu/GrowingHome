-- Templates and bindings are append-only. A binding denotes a UTC start date,
-- and the next binding for the same resident is its exclusive end date.
CREATE TABLE IF NOT EXISTS feed_products(
 id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,47}$'),
 name text NOT NULL, species text NOT NULL, kind text NOT NULL CHECK(kind IN ('meal','snack')),
 price int NOT NULL CHECK(price BETWEEN 1 AND 1000000), listed boolean NOT NULL,
 version int NOT NULL DEFAULT 1 CHECK(version>0)
);
CREATE TABLE IF NOT EXISTS feed_grants(
 pet text NOT NULL REFERENCES pets, product_id text NOT NULL REFERENCES feed_products,
 allowed boolean NOT NULL, version int NOT NULL DEFAULT 1 CHECK(version>0),
 PRIMARY KEY(pet,product_id)
);
CREATE TABLE IF NOT EXISTS meal_templates(
 id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,47}$'),
 name text NOT NULL, species text NOT NULL,
 meals jsonb NOT NULL CHECK(jsonb_array_length(meals) BETWEEN 1 AND 6),
 snacks jsonb NOT NULL CHECK(jsonb_array_length(snacks) BETWEEN 0 AND 10)
);
CREATE TABLE IF NOT EXISTS meal_bindings(
 id text PRIMARY KEY, pet text NOT NULL REFERENCES pets,
 template_id text NOT NULL REFERENCES meal_templates,
 effective_day text NOT NULL CHECK(effective_day::date::text=effective_day),
 UNIQUE(pet,effective_day)
);
CREATE TABLE IF NOT EXISTS feeding_requests(request_id text PRIMARY KEY,digest text NOT NULL);
ALTER TABLE slots ADD COLUMN IF NOT EXISTS product_id text REFERENCES feed_products;
ALTER TABLE slots ADD COLUMN IF NOT EXISTS grams int;
ALTER TABLE slots ADD COLUMN IF NOT EXISTS plan_id text REFERENCES meal_bindings;
ALTER TABLE slots ADD COLUMN IF NOT EXISTS product_name text;
ALTER TABLE slots ADD COLUMN IF NOT EXISTS retired boolean NOT NULL DEFAULT false;

-- Multiple snack choices share one daily allowance. Their IDs differ even
-- though they become available at the same midnight. Retain the unique active
-- time for meals and for each legacy snack when upgrading existing data.
ALTER TABLE slots DROP CONSTRAINT IF EXISTS slots_pet_kind_due_ms_key;
CREATE UNIQUE INDEX IF NOT EXISTS meal_slot_at ON slots(pet,due_ms)
 WHERE kind='meal' AND NOT retired;
CREATE UNIQUE INDEX IF NOT EXISTS snack_slot_at ON slots(pet,due_ms,coalesce(product_id,''))
 WHERE kind='snack' AND NOT retired;
CREATE INDEX IF NOT EXISTS feeding_calendar ON slots(pet,day) WHERE NOT retired;
CREATE INDEX IF NOT EXISTS feeding_product_slots ON slots(product_id,day) WHERE NOT retired AND product_id IS NOT NULL;

-- Product listing affects new business only. A withdrawn veterinary approval
-- stops physical fulfilment as well. Never fall back to unapproved legacy
-- inventory when a resident already has a binding for the day.
CREATE OR REPLACE VIEW feeding_slot_access AS
SELECT id, permitted AND listed AS can_reserve, permitted AS can_dispatch FROM (
 SELECT s.id,(NOT s.retired AND p.health<>'departed' AND
    coalesce(p.policy->>'onboarding_hold','false')<>'true' AND
    CASE WHEN s.product_id IS NULL THEN s.plan_id IS NULL AND b.id IS NULL
         ELSE coalesce(s.plan_id=b.id AND g.allowed AND f.species=p.species AND f.kind=s.kind
          AND s.grams BETWEEN 1 AND CASE WHEN s.kind='meal' THEN 200 ELSE 50 END, false)
    END) AS permitted, coalesce(f.listed,s.product_id IS NULL) AS listed
 FROM slots s JOIN pets p ON p.id=s.pet
 LEFT JOIN LATERAL (SELECT mb.id FROM meal_bindings mb WHERE mb.pet=s.pet AND mb.effective_day<=s.day
                     ORDER BY effective_day DESC LIMIT 1) b ON true
 LEFT JOIN feed_products f ON f.id=s.product_id
 LEFT JOIN feed_grants g ON g.pet=s.pet AND g.product_id=s.product_id
) access;
