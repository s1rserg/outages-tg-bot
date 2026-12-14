CREATE INDEX IF NOT EXISTS schedule_sources_day_queue_post
  ON schedule_sources (day, queue, post_id);
