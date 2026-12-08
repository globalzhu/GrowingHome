CREATE TABLE IF NOT EXISTS user_factors (
 user_id text primary key references users, secret_box text not null, active boolean not null default false,
 setup_until bigint not null, last_step bigint not null default -1
);
CREATE TABLE IF NOT EXISTS recovery_codes (
 user_id text not null references user_factors(user_id) on delete cascade, digest text not null,
 primary key(user_id,digest)
);
CREATE TABLE IF NOT EXISTS factor_challenges (
 digest text primary key, user_id text not null references user_factors(user_id) on delete cascade,
 expires_ms bigint not null, tries integer not null default 0
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_label text not null default 'Unknown device';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_active_ms bigint not null default 0;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_hash text;
CREATE TABLE IF NOT EXISTS known_devices (
 user_id text not null references users, digest text not null, network_hash text not null,
 seen_ms bigint not null, primary key(user_id,digest)
);
