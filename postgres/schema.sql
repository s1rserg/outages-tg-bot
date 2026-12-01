CREATE TABLE subscribers (
  chat_id bigint PRIMARY KEY,
  queue text NOT NULL DEFAULT '2.2',
  reminders integer NOT NULL DEFAULT 0
);
CREATE TABLE schedules (
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  post_id bigint NOT NULL,
  hours text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  day_complete integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, day, queue)
);
CREATE TABLE deliveries (
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  revision integer NOT NULL,
  chat_id bigint NOT NULL REFERENCES subscribers(chat_id) ON DELETE CASCADE,
  PRIMARY KEY (scope, day, queue, revision, chat_id)
);
CREATE TABLE gemini_post_cache (
  source_hash text PRIMARY KEY,
  rows_json text NOT NULL,
  cached_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now()))
);
CREATE TABLE notices (
  post_id bigint PRIMARY KEY,
  text text NOT NULL,
  day text NOT NULL,
  revision integer NOT NULL DEFAULT 1
);
CREATE TABLE notice_deliveries (
  post_id bigint NOT NULL,
  revision integer NOT NULL,
  chat_id bigint NOT NULL REFERENCES subscribers(chat_id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, revision, chat_id)
);
CREATE TABLE schedule_sources (
  post_id bigint NOT NULL,
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  hours text NOT NULL,
  published text NOT NULL,
  is_update integer NOT NULL,
  PRIMARY KEY (post_id, scope, day, queue)
);
CREATE TABLE reminder_sent (
  chat_id bigint NOT NULL REFERENCES subscribers(chat_id) ON DELETE CASCADE,
  day text NOT NULL,
  queue text NOT NULL,
  start text NOT NULL,
  PRIMARY KEY (chat_id, day, queue, start)
);

CREATE INDEX subscribers_queue ON subscribers(queue);
CREATE INDEX subscribers_reminders_queue ON subscribers(queue) WHERE reminders = 1;
CREATE INDEX deliveries_chat ON deliveries(chat_id);
CREATE INDEX deliveries_day ON deliveries(day) WHERE day <> '';
CREATE INDEX notices_day ON notices(day);
CREATE INDEX notice_deliveries_chat ON notice_deliveries(chat_id);
CREATE INDEX schedule_sources_lookup ON schedule_sources(scope, day, queue, post_id);

ALTER TABLE subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE gemini_post_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE notice_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE schedule_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_sent ENABLE ROW LEVEL SECURITY;
