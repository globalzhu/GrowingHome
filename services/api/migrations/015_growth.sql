CREATE TABLE IF NOT EXISTS bond_events(
 user_id text NOT NULL REFERENCES users,pet text NOT NULL REFERENCES pets,
 kind text NOT NULL,ref text NOT NULL,points integer NOT NULL CHECK(points>=0),
 day text NOT NULL,ts bigint NOT NULL,primary key(user_id,kind,ref)
);
CREATE INDEX IF NOT EXISTS growth_by_day ON bond_events(user_id,day,kind);
CREATE INDEX IF NOT EXISTS growth_by_pet ON bond_events(pet,day,kind);
CREATE OR REPLACE VIEW bonds AS SELECT user_id,pet,sum(points)::int points FROM bond_events GROUP BY user_id,pet;
CREATE TABLE IF NOT EXISTS watch_tickets(user_id text PRIMARY KEY REFERENCES users,pet text NOT NULL REFERENCES pets,ticket text UNIQUE NOT NULL,started_ms bigint NOT NULL,used boolean NOT NULL default false);
CREATE TABLE IF NOT EXISTS growth_badges(user_id text NOT NULL REFERENCES users,kind text NOT NULL,ts bigint NOT NULL,PRIMARY KEY(user_id,kind));
CREATE TABLE IF NOT EXISTS family_wins(pet text NOT NULL REFERENCES pets,week text NOT NULL,ts bigint NOT NULL,PRIMARY KEY(pet,week));
CREATE TABLE IF NOT EXISTS heart_purchases(user_id text NOT NULL REFERENCES users,idem text NOT NULL,sku text NOT NULL,cost integer NOT NULL CHECK(cost>0),ts bigint NOT NULL,PRIMARY KEY(user_id,idem));
CREATE TABLE IF NOT EXISTS member_cosmetics(user_id text NOT NULL REFERENCES users,kind text NOT NULL,value text NOT NULL,PRIMARY KEY(user_id,kind));
CREATE TABLE IF NOT EXISTS hidden_authors(user_id text NOT NULL REFERENCES users,author text NOT NULL REFERENCES users,PRIMARY KEY(user_id,author));
ALTER TABLE bond_events ADD COLUMN IF NOT EXISTS was_family boolean NOT NULL DEFAULT false;
