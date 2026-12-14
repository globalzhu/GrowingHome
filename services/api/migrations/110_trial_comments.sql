-- Store the text, moderation state and removal history in contributions.
-- Both primary pet cards and additional works use the feed's stable card IDs.
CREATE TABLE IF NOT EXISTS gh_trial_comments (
  id text PRIMARY KEY REFERENCES contributions(id) ON DELETE CASCADE,
  work_id text NOT NULL,
  user_id text NOT NULL REFERENCES gh_app_accounts(user_id) ON DELETE CASCADE,
  request_id text NOT NULL,
  ordinal bigserial UNIQUE NOT NULL,
  UNIQUE(user_id,request_id)
);
CREATE INDEX IF NOT EXISTS gh_trial_comments_work ON gh_trial_comments(work_id,ordinal DESC);
CREATE INDEX IF NOT EXISTS gh_trial_comments_rate ON contributions(owner_id,ts DESC) WHERE channel='trial_comment';
