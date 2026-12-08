ALTER TABLE controls ADD COLUMN IF NOT EXISTS ended_ms bigint;
ALTER TABLE controls ADD COLUMN IF NOT EXISTS last_cmd bigint;
CREATE TABLE IF NOT EXISTS toy_commands(id text primary key,session_id text not null references controls,pet text not null references pets,mode text not null,ts bigint not null);
CREATE TABLE IF NOT EXISTS manual_proofs(job text primary key references jobs,stored_name text not null,ts bigint not null);
