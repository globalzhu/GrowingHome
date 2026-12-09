-- Distinguish sends committed within the same millisecond, including a quick reply.
ALTER TABLE gh_trial_dm ADD COLUMN IF NOT EXISTS ordinal bigint GENERATED ALWAYS AS IDENTITY;
