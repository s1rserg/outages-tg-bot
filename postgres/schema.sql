CREATE SCHEMA outages_bot;
REVOKE ALL ON SCHEMA outages_bot FROM PUBLIC;

CREATE TABLE outages_bot.subscribers (
  chat_id bigint PRIMARY KEY,
  queue text NOT NULL DEFAULT '2.2',
  outage_reminders integer NOT NULL DEFAULT 0 CHECK (outage_reminders IN (0, 1)),
  reminders integer NOT NULL DEFAULT 0
);

CREATE TABLE outages_bot.schedules (
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  post_id bigint NOT NULL,
  hours text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  day_complete integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, day, queue)
);

CREATE TABLE outages_bot.deliveries (
  previous_hours text,
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  revision integer NOT NULL,
  chat_id bigint NOT NULL REFERENCES outages_bot.subscribers(chat_id) ON DELETE CASCADE,
  PRIMARY KEY (scope, day, queue, revision, chat_id)
);

CREATE TABLE outages_bot.gemini_post_cache (
  source_hash text PRIMARY KEY,
  rows_json text NOT NULL,
  cached_at bigint NOT NULL DEFAULT floor(extract(epoch FROM now()))
);

CREATE TABLE outages_bot.notices (
  post_id bigint PRIMARY KEY,
  text text NOT NULL,
  day text NOT NULL,
  revision integer NOT NULL DEFAULT 1
);

CREATE TABLE outages_bot.notice_deliveries (
  post_id bigint NOT NULL,
  revision integer NOT NULL,
  chat_id bigint NOT NULL REFERENCES outages_bot.subscribers(chat_id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, revision, chat_id)
);

CREATE TABLE outages_bot.outage_reminder_deliveries (
  day text NOT NULL,
  minute integer NOT NULL,
  chat_id bigint NOT NULL REFERENCES outages_bot.subscribers(chat_id) ON DELETE CASCADE,
  PRIMARY KEY (day, minute, chat_id)
);

CREATE TABLE outages_bot.schedule_sources (
  post_id bigint NOT NULL,
  scope text NOT NULL,
  day text NOT NULL,
  queue text NOT NULL,
  hours text NOT NULL,
  published text NOT NULL,
  is_update integer NOT NULL,
  PRIMARY KEY (post_id, scope, day, queue)
);

CREATE TABLE outages_bot.reminder_sent (
  chat_id bigint NOT NULL REFERENCES outages_bot.subscribers(chat_id) ON DELETE CASCADE,
  day text NOT NULL,
  queue text NOT NULL,
  start text NOT NULL,
  PRIMARY KEY (chat_id, day, queue, start)
);

CREATE INDEX subscribers_queue ON outages_bot.subscribers (queue);
CREATE INDEX deliveries_chat ON outages_bot.deliveries (chat_id);
CREATE INDEX notice_deliveries_chat ON outages_bot.notice_deliveries (chat_id);
CREATE INDEX outage_reminder_deliveries_chat ON outages_bot.outage_reminder_deliveries (chat_id);
CREATE INDEX schedule_sources_day_queue_post ON outages_bot.schedule_sources (day, queue, post_id);

CREATE FUNCTION outages_bot.clear_deliveries_on_queue_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM outages_bot.deliveries WHERE chat_id = NEW.chat_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER subscriber_queue_change AFTER UPDATE OF queue ON outages_bot.subscribers
FOR EACH ROW WHEN (NEW.queue <> OLD.queue)
EXECUTE FUNCTION outages_bot.clear_deliveries_on_queue_change();

CREATE FUNCTION outages_bot.enqueue_schedule() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM outages_bot.deliveries WHERE scope = NEW.scope AND day = NEW.day AND queue = NEW.queue;
  END IF;
  INSERT INTO outages_bot.deliveries (scope, day, queue, revision, chat_id, previous_hours)
    SELECT NEW.scope, NEW.day, NEW.queue, NEW.revision, chat_id,
      CASE WHEN TG_OP = 'UPDATE' AND OLD.day_complete = 1 AND NEW.day_complete = 1 THEN OLD.hours END
    FROM outages_bot.subscribers WHERE queue = NEW.queue;
  RETURN NEW;
END;
$$;

CREATE TRIGGER schedule_insert AFTER INSERT ON outages_bot.schedules
FOR EACH ROW EXECUTE FUNCTION outages_bot.enqueue_schedule();

CREATE TRIGGER schedule_change AFTER UPDATE OF revision ON outages_bot.schedules
FOR EACH ROW WHEN (NEW.revision <> OLD.revision) EXECUTE FUNCTION outages_bot.enqueue_schedule();

CREATE FUNCTION outages_bot.enqueue_notice() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM outages_bot.notice_deliveries WHERE post_id = NEW.post_id;
  END IF;
  INSERT INTO outages_bot.notice_deliveries (post_id, revision, chat_id)
    SELECT NEW.post_id, NEW.revision, chat_id FROM outages_bot.subscribers;
  RETURN NEW;
END;
$$;

CREATE TRIGGER notice_insert AFTER INSERT ON outages_bot.notices
FOR EACH ROW EXECUTE FUNCTION outages_bot.enqueue_notice();

CREATE TRIGGER notice_change AFTER UPDATE OF revision ON outages_bot.notices
FOR EACH ROW WHEN (NEW.revision <> OLD.revision) EXECUTE FUNCTION outages_bot.enqueue_notice();
