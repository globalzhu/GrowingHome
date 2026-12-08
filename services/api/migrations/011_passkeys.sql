CREATE TABLE IF NOT EXISTS passkeys (
 id text primary key,user_id text not null references users,public_key text not null,
 counter bigint not null,name text not null,created_ms bigint not null,last_used_ms bigint
);
CREATE TABLE IF NOT EXISTS passkey_requests (
 id text primary key,kind text not null check(kind in ('register','login')),
 user_id text references users,session_id text references sessions on delete cascade,challenge text not null,expires_ms bigint not null
);
