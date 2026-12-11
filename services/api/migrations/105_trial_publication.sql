alter table gh_trial_videos add column if not exists details jsonb not null default '{}';

create table if not exists gh_trial_publication (
  singleton boolean primary key check (singleton),
  revision bigint not null default 1
);
insert into gh_trial_publication(singleton) values (true) on conflict do nothing;

create or replace function gh_trial_bump_publication() returns trigger language plpgsql as $$
begin
  update gh_trial_publication set revision = revision + 1 where singleton;
  return null;
end;
$$;
drop trigger if exists trial_pet_publication on gh_trial_pets;
create trigger trial_pet_publication after insert or update or delete on gh_trial_pets
  for each statement execute function gh_trial_bump_publication();
drop trigger if exists trial_work_publication on gh_trial_videos;
create trigger trial_work_publication after insert or update or delete on gh_trial_videos
  for each statement execute function gh_trial_bump_publication();
