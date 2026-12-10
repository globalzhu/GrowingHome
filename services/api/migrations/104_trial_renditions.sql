create table if not exists gh_trial_renditions (
  master text primary key, compact text not null
);
create index if not exists gh_trial_renditions_compact on gh_trial_renditions(compact);
