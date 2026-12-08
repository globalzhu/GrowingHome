-- A legacy switch or pet flag alone is never authority to start a stay.
CREATE TABLE IF NOT EXISTS stay_access(
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 agreement boolean NOT NULL DEFAULT false, transport boolean NOT NULL DEFAULT false,
 accident boolean NOT NULL DEFAULT false, liability boolean NOT NULL DEFAULT false,
 rabbit_cases boolean NOT NULL DEFAULT false, hotline text NOT NULL DEFAULT '',
 changed_ms bigint
);
INSERT INTO stay_access(singleton) VALUES(true) ON CONFLICT DO NOTHING;
UPDATE flags SET enabled=false WHERE name='sleepovers' AND enabled AND NOT EXISTS
 (SELECT 1 FROM stay_access WHERE agreement AND transport AND accident AND liability AND hotline<>'');
CREATE TABLE IF NOT EXISTS stay_clearances(
 pet text PRIMARY KEY REFERENCES pets, species text NOT NULL,
 adult boolean NOT NULL, stable boolean NOT NULL, individual boolean NOT NULL,
 monthly_limit integer NOT NULL CHECK(monthly_limit BETWEEN 0 AND 2), reviewed_ms bigint NOT NULL
);
UPDATE pets p SET stay_approved=false WHERE stay_approved AND NOT EXISTS
 (SELECT 1 FROM stay_clearances c WHERE c.pet=p.id AND c.species=p.species);
CREATE TABLE IF NOT EXISTS stay_plans(
 application text PRIMARY KEY REFERENCES applications ON DELETE CASCADE,
 starts_ms bigint NOT NULL,ends_ms bigint NOT NULL,
 transport_minor int NOT NULL CHECK(transport_minor>=0),
 insurance_minor int NOT NULL CHECK(insurance_minor>=0),
 food_minor int NOT NULL CHECK(food_minor>=0),
 deposit_minor int NOT NULL CHECK(deposit_minor>0),
 request_id text UNIQUE, request_hash text, certificate text,
 agreement_version text, accepted_ms bigint, questionnaire jsonb,
 address text, phone text, hotline text, reviewed_ms bigint, returned_ms bigint,
 video boolean NOT NULL DEFAULT false, accident_policy text, liability_policy text,
 reason text, collar text NOT NULL DEFAULT 'unknown' CHECK(collar IN ('unknown','online','offline')),
 collar_ms bigint, completed_ms bigint,
 CHECK(ends_ms-starts_ms IN (86400000,172800000))
);
CREATE INDEX IF NOT EXISTS stay_schedule ON stay_plans(starts_ms,ends_ms);
CREATE INDEX IF NOT EXISTS stay_pet_history ON applications(pet,state,departure_ms) WHERE kind='sleepovers';
CREATE INDEX IF NOT EXISTS stay_member_history ON applications(owner_id,ts) WHERE kind='sleepovers';
-- The original checkins table may contain text-only legacy entries.
CREATE TABLE IF NOT EXISTS stay_photos(
 checkin text PRIMARY KEY REFERENCES checkins(id) ON DELETE CASCADE,
 application text NOT NULL REFERENCES applications ON DELETE CASCADE,
 day text NOT NULL, request_id text NOT NULL, request_hash text NOT NULL, image bytea NOT NULL,
 UNIQUE(application,day), UNIQUE(application,request_id)
);
