ALTER TABLE pets ADD COLUMN IF NOT EXISTS stay_approved boolean not null default false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_checked boolean not null default false;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS household_checked boolean not null default false;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS insured boolean not null default false;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS deposit_checked boolean not null default false;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS departure_ms bigint;
