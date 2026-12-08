-- A missing profile represents the original revision of a legacy pet. Do not
-- add private fields to pets, which is read by existing room and edge code.
CREATE TABLE IF NOT EXISTS resident_profiles (
  pet text PRIMARY KEY REFERENCES pets,
  revision int NOT NULL DEFAULT 1 CHECK (revision > 0),
  breed text NOT NULL DEFAULT '',
  sex text NOT NULL DEFAULT 'unknown' CHECK (sex IN ('unknown','male','female')),
  birthday_est date,
  origin text NOT NULL DEFAULT '',
  tags jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tags)='array'),
  intro text NOT NULL DEFAULT ''
);

-- Only a single sanitized rendition is retained. Rotating its id invalidates
-- every link to a previous photo, without retaining the original upload.
CREATE TABLE IF NOT EXISTS resident_avatars (
  pet text PRIMARY KEY REFERENCES pets,
  id text UNIQUE NOT NULL,
  image bytea NOT NULL
);

-- A confirmed birthday supersedes any approximation. Clearing that date must
-- not make an obsolete estimate reappear, or leave a stale editor usable.
CREATE OR REPLACE FUNCTION gh_profile_date_changed() RETURNS trigger AS $$
DECLARE
  resident_id text;
BEGIN
  IF TG_OP='DELETE' THEN resident_id := OLD.pet;
  ELSE resident_id := NEW.pet;
  END IF;
  INSERT INTO resident_profiles(pet,revision) VALUES(resident_id,2)
  ON CONFLICT(pet) DO UPDATE SET revision=resident_profiles.revision+1,
    birthday_est=CASE WHEN TG_TABLE_NAME='resident_birthdays' THEN NULL ELSE resident_profiles.birthday_est END;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS profile_birthday_changed ON resident_birthdays;
CREATE TRIGGER profile_birthday_changed AFTER INSERT OR UPDATE OR DELETE ON resident_birthdays
  FOR EACH ROW EXECUTE FUNCTION gh_profile_date_changed();
DROP TRIGGER IF EXISTS profile_arrival_changed ON resident_milestones;
CREATE TRIGGER profile_arrival_changed AFTER INSERT ON resident_milestones
  FOR EACH ROW WHEN (NEW.kind='arrival') EXECUTE FUNCTION gh_profile_date_changed();

-- State is an invalidation hint. Consumers refetch the authorized projection.
-- Neither uploaded bytes nor private/source text belongs in the outbox.
CREATE OR REPLACE FUNCTION gh_resident_profile_event() RETURNS trigger AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.revision<=OLD.revision THEN
    -- Saving an arrival through the editor already emitted this revision via
    -- the milestone trigger. The whole transaction becomes visible together.
    RETURN NULL;
  END IF;
  INSERT INTO event_outbox(channel,kind,detail,ts)
  SELECT 'habitat:'||p.habitat,'state',jsonb_build_object(
    'pet',p.id,'health',CASE WHEN p.maintenance AND p.health='active' THEN 'maintenance' ELSE p.health END,
    'available',p.health='active' AND p.fault='none' AND NOT p.maintenance AND NOT p.stream_paused
  ),(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint FROM pets p WHERE p.id=NEW.pet;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS resident_profile_event ON resident_profiles;
CREATE TRIGGER resident_profile_event AFTER INSERT OR UPDATE ON resident_profiles
  FOR EACH ROW EXECUTE FUNCTION gh_resident_profile_event();

CREATE OR REPLACE FUNCTION gh_resident_room_vacated() RETURNS trigger AS $$
BEGIN
  INSERT INTO event_outbox(channel,kind,detail,ts)
  VALUES('habitat:'||OLD.habitat,'state',
    jsonb_build_object('pet',NEW.id,'health',NEW.health,'available',false),
    (EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS resident_room_vacated ON pets;
CREATE TRIGGER resident_room_vacated AFTER UPDATE OF habitat ON pets
  FOR EACH ROW WHEN (OLD.habitat IS DISTINCT FROM NEW.habitat) EXECUTE FUNCTION gh_resident_room_vacated();
