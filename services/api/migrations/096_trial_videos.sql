CREATE TABLE IF NOT EXISTS gh_trial_videos (
 id text PRIMARY KEY, pet_id text NOT NULL REFERENCES gh_trial_pets(id),
 title text NOT NULL, intro text NOT NULL, clip text NOT NULL, poster text NOT NULL,
 published boolean NOT NULL, revision integer NOT NULL DEFAULT 1,
 created_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS gh_trial_videos_pet ON gh_trial_videos(pet_id,created_ms,id);
CREATE TABLE IF NOT EXISTS gh_trial_video_marks (
 user_id text REFERENCES users(id) ON DELETE CASCADE,
 video_id text REFERENCES gh_trial_videos(id) ON DELETE CASCADE,
 kind text CHECK (kind IN ('heart','save')), PRIMARY KEY(user_id,video_id,kind)
);
