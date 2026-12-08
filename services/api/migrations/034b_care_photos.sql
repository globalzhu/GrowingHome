CREATE TABLE IF NOT EXISTS care_photos (
  id text PRIMARY KEY, pet text NOT NULL REFERENCES pets, kind text NOT NULL,
  actor text NOT NULL, created_ms bigint NOT NULL, image bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS care_photo_pet ON care_photos(pet,created_ms);
