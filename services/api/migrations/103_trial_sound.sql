alter table gh_trial_pets add column if not exists play_clip text;
alter table gh_trial_videos add column if not exists play_clip text;
alter table gh_trial_videos add column if not exists sound jsonb;
alter table gh_trial_videos add column if not exists retired boolean not null default false;
