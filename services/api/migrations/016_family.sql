CREATE TABLE IF NOT EXISTS adoption_periods(
  certificate text primary key,user_id text not null,pet text not null,started bigint not null,
  ended_ms bigint,end_reason text,agreement_version text not null,
  foreign key(user_id,pet) references adoptions(user_id,pet) on delete cascade
);
INSERT INTO adoption_periods(certificate,user_id,pet,started,agreement_version)
  SELECT certificate,user_id,pet,started,'legacy' FROM adoptions WHERE active ON CONFLICT DO NOTHING;
ALTER TABLE diaries ADD COLUMN IF NOT EXISTS body_en text;
ALTER TABLE diaries ADD COLUMN IF NOT EXISTS generated_by text NOT NULL DEFAULT 'simulation';
ALTER TABLE diaries ADD COLUMN IF NOT EXISTS reviewed_by text;
ALTER TABLE diaries ADD COLUMN IF NOT EXISTS published_ms bigint;
CREATE TABLE IF NOT EXISTS diary_photos(
  id text primary key, pet text not null, day text not null, camera text not null, image text not null,
  unique(pet,day,camera),foreign key(pet,day) references diaries(pet,day) on delete cascade
);
CREATE TABLE IF NOT EXISTS diary_deliveries(
  user_id text not null,pet text not null,day text not null,primary key(user_id,pet,day),
  foreign key(user_id,pet) references adoptions(user_id,pet) on delete cascade,
  foreign key(pet,day) references diaries(pet,day) on delete cascade
);
CREATE TABLE IF NOT EXISTS diary_reads(
  user_id text not null references users,pet text not null,day text not null,read_ms bigint not null,
  primary key(user_id,pet,day),foreign key(pet,day) references diaries(pet,day) on delete cascade
);
