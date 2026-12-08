CREATE TABLE IF NOT EXISTS tickets (
 id text primary key, user_id text not null references users, order_id text references orders,
 category text not null check(category in ('order','feeding','report','welfare','other')),
 state text not null check(state in ('open','claimed','waiting','resolved')),
 claim_session text references staff_sessions(token) on delete set null, claim_until_ms bigint,
 created_ms bigint not null, updated_ms bigint not null, erased_ms bigint
);
CREATE INDEX IF NOT EXISTS tickets_owner ON tickets(user_id,updated_ms desc,id desc);
CREATE INDEX IF NOT EXISTS tickets_queue ON tickets(updated_ms desc,id desc) WHERE erased_ms IS NULL;
CREATE TABLE IF NOT EXISTS ticket_messages (
 seq bigserial primary key, id text unique not null, ticket_id text not null references tickets,
 author text not null check(author in ('member','support')), body text not null, created_ms bigint not null
);
CREATE INDEX IF NOT EXISTS ticket_thread ON ticket_messages(ticket_id,seq);
CREATE TABLE IF NOT EXISTS ticket_requests (
 principal text not null, request_id text not null, digest text not null, ticket_id text not null references tickets,
 primary key(principal,request_id)
);
