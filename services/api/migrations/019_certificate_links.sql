CREATE TABLE IF NOT EXISTS certificate_links (
 certificate text primary key references adoption_periods(certificate) on delete cascade,
 token text not null unique
);
