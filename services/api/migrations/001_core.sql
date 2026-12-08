CREATE TABLE IF NOT EXISTS users (
 id text primary key, email text unique, password_hash text, nickname text not null, adult boolean not null default false,
 guest boolean not null default true, created_ms bigint not null, deletion_ms bigint, settings jsonb not null default '{}'
);
CREATE TABLE IF NOT EXISTS sessions (
 id text primary key, user_id text not null references users, access_hash text unique not null, refresh_hash text unique not null,
 access_until bigint not null, refresh_until bigint not null
);
CREATE TABLE IF NOT EXISTS challenges (
 email text not null, purpose text not null, digest text not null, expires bigint not null, fails integer not null default 0,
 primary key(email,purpose)
);
CREATE TABLE IF NOT EXISTS attempts (kind text not null, subject text not null, ts bigint not null);
CREATE INDEX IF NOT EXISTS attempts_window ON attempts(kind,subject,ts);
CREATE TABLE IF NOT EXISTS pets (
 id text primary key, habitat text unique not null, name text not null, species text not null, zone text not null,
 health text not null default 'active', fault text not null default 'none', policy jsonb not null
);
CREATE TABLE IF NOT EXISTS slots (
 id text primary key, pet text not null references pets, kind text not null, due_ms bigint not null, day text not null,
 capacity integer not null check(capacity>0), amount_minor integer not null, unique(pet,kind,due_ms)
);
CREATE TABLE IF NOT EXISTS orders (
 id text primary key, user_id text not null references users, slot text not null references slots,
 idem text not null, state text not null, amount_minor integer not null, created_ms bigint not null, hold_until bigint not null,
 unique(user_id,idem)
);
CREATE INDEX IF NOT EXISTS orders_slot ON orders(slot,state);
CREATE TABLE IF NOT EXISTS payment_events (id text primary key, order_id text not null references orders, result text not null);
CREATE TABLE IF NOT EXISTS jobs (
 id text primary key, pet text not null references pets, slot text not null references slots,
 state text not null, due_ms bigint not null, created_ms bigint not null, attempts integer not null default 0,
 served_ms bigint, cause text, clip_attempts integer not null default 0
);
CREATE TABLE IF NOT EXISTS job_orders (job text not null references jobs, order_id text unique not null references orders, primary key(job,order_id));
CREATE TABLE IF NOT EXISTS receipts (id text primary key, job text unique not null references jobs, kind text not null, media jsonb not null, sponsors jsonb not null);
CREATE TABLE IF NOT EXISTS notices (id text primary key,user_id text not null references users,kind text not null,ref text not null,seen boolean not null default false,ts bigint not null);
CREATE TABLE IF NOT EXISTS adoptions (user_id text not null references users,pet text not null references pets,active boolean not null,certificate text not null,started bigint not null,primary key(user_id,pet));
CREATE TABLE IF NOT EXISTS activity(user_id text not null references users,day text not null,kind text not null,primary key(user_id,day,kind));
CREATE TABLE IF NOT EXISTS ledger(id text primary key,job text not null references jobs,kind text not null,units integer not null,ts bigint not null,unique(job,kind));
CREATE TABLE IF NOT EXISTS audit(id text primary key,actor text not null,action text not null,target text not null,detail jsonb not null,ts bigint not null);
CREATE TABLE IF NOT EXISTS share_links(token text primary key,user_id text not null references users,receipt text not null references receipts);
CREATE TABLE IF NOT EXISTS waitlist(email text primary key,ts bigint not null);
CREATE TABLE IF NOT EXISTS messages(id text primary key,user_id text not null references users,pet text not null references pets,body text not null,state text not null,ts bigint not null);
CREATE TABLE IF NOT EXISTS controls(id text primary key,user_id text not null references users,pet text not null references pets,state text not null,created_ms bigint not null,started_ms bigint);
CREATE TABLE IF NOT EXISTS staff_sessions(token text primary key,actor text not null,csrf text not null,expires bigint not null);
