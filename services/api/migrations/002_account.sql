CREATE TABLE IF NOT EXISTS email_changes(user_id text primary key references users,old_email text not null,new_email text not null,rollback_hash text,until_ms bigint not null);
CREATE TABLE IF NOT EXISTS profile_edits(user_id text not null references users,ts bigint not null);
