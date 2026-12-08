CREATE TABLE IF NOT EXISTS voice_notes (
 id text primary key, user_id text not null references users, pet text not null references pets,
 day text not null, created_ms bigint not null, played_ms bigint, language text not null,
 duration_ms integer not null check(duration_ms between 1 and 10000),
 state text not null check(state in ('transcribing','review','approved','played','rejected','suppressed')),
 pcm text, transcript text, source text, reviewer text, cause text, retries integer not null default 0,
 unique(user_id,day)
);
CREATE INDEX IF NOT EXISTS voice_work ON voice_notes(state,created_ms);
CREATE INDEX IF NOT EXISTS voice_hour ON voice_notes(pet,played_ms);
