CREATE FUNCTION clear_deliveries_for_queue_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  DELETE FROM deliveries WHERE chat_id = NEW.chat_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER subscriber_queue_change AFTER UPDATE OF queue ON subscribers
FOR EACH ROW WHEN (NEW.queue IS DISTINCT FROM OLD.queue)
EXECUTE FUNCTION clear_deliveries_for_queue_change();

CREATE FUNCTION enqueue_schedule_deliveries() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM deliveries WHERE scope = NEW.scope AND day = NEW.day AND queue = NEW.queue;
  END IF;
  INSERT INTO deliveries (scope, day, queue, revision, chat_id)
    SELECT NEW.scope, NEW.day, NEW.queue, NEW.revision, chat_id
    FROM subscribers WHERE queue = NEW.queue;
  RETURN NEW;
END;
$$;

CREATE TRIGGER schedule_insert AFTER INSERT ON schedules
FOR EACH ROW EXECUTE FUNCTION enqueue_schedule_deliveries();
CREATE TRIGGER schedule_change AFTER UPDATE OF revision ON schedules
FOR EACH ROW WHEN (NEW.revision IS DISTINCT FROM OLD.revision)
EXECUTE FUNCTION enqueue_schedule_deliveries();

CREATE FUNCTION enqueue_notice_deliveries() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM notice_deliveries WHERE post_id = NEW.post_id;
  END IF;
  INSERT INTO notice_deliveries (post_id, revision, chat_id)
    SELECT NEW.post_id, NEW.revision, chat_id FROM subscribers;
  RETURN NEW;
END;
$$;

CREATE TRIGGER notice_insert AFTER INSERT ON notices
FOR EACH ROW EXECUTE FUNCTION enqueue_notice_deliveries();
CREATE TRIGGER notice_change AFTER UPDATE OF revision ON notices
FOR EACH ROW WHEN (NEW.revision IS DISTINCT FROM OLD.revision)
EXECUTE FUNCTION enqueue_notice_deliveries();
