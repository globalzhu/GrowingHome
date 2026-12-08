-- No commercial facts in this projection. An observation follows a stable
-- group ID, never a tank name or a stock tag reassigned to another animal.
CREATE TABLE IF NOT EXISTS aquatic_groups(
 id text PRIMARY KEY, tank_id text NOT NULL REFERENCES aquatic_tanks,
 quantity integer NOT NULL CHECK(quantity>=0), tag text, parent_id text,
 state text NOT NULL CHECK(state IN ('active','sold','lost','merged','moved')),
 CHECK((state='active')=(quantity>0)),CHECK(tag IS NULL OR quantity<=1)
);
CREATE INDEX IF NOT EXISTS aquatic_group_residents ON aquatic_groups(tank_id,state);
CREATE TABLE IF NOT EXISTS aquatic_group_links(
 parent_id text NOT NULL,child_id text NOT NULL,PRIMARY KEY(parent_id,child_id)
);
ALTER TABLE aquatic_events ADD COLUMN IF NOT EXISTS turtle_effect text;
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS carapace_mm integer CHECK(carapace_mm between 1 and 10000);
ALTER TABLE farm_events ADD COLUMN IF NOT EXISTS scale_mm integer CHECK(scale_mm between 1 and 10000);
