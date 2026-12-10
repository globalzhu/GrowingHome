CREATE INDEX IF NOT EXISTS gh_trial_videos_published_order
  ON gh_trial_videos (created_ms, id) WHERE published;
CREATE INDEX IF NOT EXISTS gh_trial_pets_published_order
  ON gh_trial_pets (sort_order, id) WHERE published;
CREATE INDEX IF NOT EXISTS gh_trial_video_mark_counts
  ON gh_trial_video_marks (video_id, kind);
