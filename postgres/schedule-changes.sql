BEGIN;
ALTER TABLE outages_bot.deliveries ADD COLUMN IF NOT EXISTS previous_hours text;

CREATE OR REPLACE FUNCTION outages_bot.enqueue_schedule() RETURNS trigger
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

COMMIT;
