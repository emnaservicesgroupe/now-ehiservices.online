-- 0013_calendar: one calendar event per appointment, edited from the candidate card and from the calendar (CAL-01, BR-14).
-- Reminders are rows owned by the database: one per (event, offset), recomputed on every reschedule and cancelled with the
-- event, so a reminder can never be duplicated or left behind. Delivery (e-mail/WhatsApp) is a later worker; the CRM shows
-- reminders that are due.

CREATE TABLE calendar_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id      uuid REFERENCES candidates(id),
  application_id    uuid REFERENCES employer_applications(id),
  kind              text NOT NULL DEFAULT 'appointment'
                      CHECK (kind IN ('interview', 'appointment', 'document_deadline', 'visa', 'other')),
  title             text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 160),
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz,
  time_zone         text NOT NULL DEFAULT 'Europe/Tirane' CHECK (char_length(time_zone) BETWEEN 3 AND 64),
  location          text CHECK (location IS NULL OR char_length(location) <= 200),
  notes             text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  status            text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'done', 'cancelled')),
  cancel_reason     text CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 300),
  reminder_offsets  integer[] NOT NULL DEFAULT '{1440,60}'
                      CHECK (cardinality(reminder_offsets) <= 3 AND 5 <= ALL (reminder_offsets) AND 20160 >= ALL (reminder_offsets)),
  creator_user_id   uuid NOT NULL REFERENCES users(id),
  assignee_user_id  uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  CHECK (ends_at IS NULL OR ends_at >= starts_at),
  CHECK (application_id IS NULL OR candidate_id IS NOT NULL),
  CHECK ((status = 'cancelled') OR cancel_reason IS NULL)
);
CREATE TRIGGER calendar_events_touch BEFORE UPDATE ON calendar_events FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX calendar_events_starts_idx ON calendar_events (starts_at) WHERE status <> 'cancelled';
CREATE INDEX calendar_events_candidate_idx ON calendar_events (candidate_id) WHERE candidate_id IS NOT NULL;
CREATE INDEX calendar_events_assignee_idx ON calendar_events (assignee_user_id, starts_at);

-- An event linked to an application must be about that application's candidate; the candidate never changes afterwards.
CREATE FUNCTION gb.calendar_events_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.candidate_id IS DISTINCT FROM OLD.candidate_id OR NEW.creator_user_id IS DISTINCT FROM OLD.creator_user_id) THEN
    RAISE EXCEPTION 'the candidate and creator of an event cannot change' USING ERRCODE = '42501';
  END IF;
  IF NEW.application_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM employer_applications a WHERE a.id = NEW.application_id AND a.candidate_id = NEW.candidate_id) THEN
    RAISE EXCEPTION 'the application belongs to another candidate' USING ERRCODE = '23514';
  END IF;
  IF NEW.candidate_id IS NOT NULL AND TG_OP = 'INSERT'
     AND NOT EXISTS (SELECT 1 FROM candidates WHERE id = NEW.candidate_id AND archived_at IS NULL) THEN
    RAISE EXCEPTION 'the candidate is archived' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER calendar_events_guard BEFORE INSERT OR UPDATE ON calendar_events FOR EACH ROW EXECUTE FUNCTION gb.calendar_events_guard();

-- Who sees an event: for a candidate's event, whoever may see the candidate; otherwise its creator and assignee
-- (and anyone with calendar:view_all, the owner by default).
CREATE FUNCTION gb.event_visible(p_candidate uuid, p_creator uuid, p_assignee uuid, perm text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE
    WHEN gb.actor_id() IS NULL OR NOT gb.actor_active() THEN false
    WHEN gb.has_perm_any('calendar:view_all') THEN true
    WHEN p_candidate IS NOT NULL THEN gb.candidate_scope(perm, p_candidate)
    ELSE gb.actor_id() IN (p_creator, p_assignee)
  END
$$;
REVOKE ALL ON FUNCTION gb.event_visible(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.event_visible(uuid, uuid, uuid, text) TO gb_app;

ALTER TABLE calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE calendar_events FORCE ROW LEVEL SECURITY;
CREATE POLICY calendar_events_select ON calendar_events FOR SELECT TO gb_app
  USING (gb.event_visible(candidate_id, creator_user_id, assignee_user_id, 'candidate:view'));
CREATE POLICY calendar_events_insert ON calendar_events FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND gb.event_visible(candidate_id, creator_user_id, assignee_user_id, 'candidate:update'));
CREATE POLICY calendar_events_update ON calendar_events FOR UPDATE TO gb_app
  USING (gb.event_visible(candidate_id, creator_user_id, assignee_user_id, 'candidate:update'))
  WITH CHECK (gb.event_visible(candidate_id, creator_user_id, assignee_user_id, 'candidate:update'));
GRANT SELECT, INSERT ON calendar_events TO gb_app;
GRANT UPDATE (application_id, kind, title, starts_at, ends_at, time_zone, location, notes, status, cancel_reason, reminder_offsets, assignee_user_id)
  ON calendar_events TO gb_app;

-- ───────────── reminders: written only by the trigger below ─────────────
CREATE TABLE reminders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        uuid NOT NULL REFERENCES calendar_events(id),
  offset_minutes  integer NOT NULL,
  due_at          timestamptz NOT NULL,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'cancelled')),
  sent_at         timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, offset_minutes)                                       -- a reminder exists once (docs/03 §dedupe)
);
CREATE INDEX reminders_due_idx ON reminders (due_at) WHERE state = 'pending';
ALTER TABLE reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY reminders_select ON reminders FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM calendar_events e WHERE e.id = event_id));   -- the event's own RLS decides
GRANT SELECT ON reminders TO gb_app;

CREATE FUNCTION gb.sync_reminders() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status = 'scheduled' THEN
    INSERT INTO reminders (event_id, offset_minutes, due_at)
    SELECT NEW.id, o, NEW.starts_at - make_interval(mins => o) FROM unnest(NEW.reminder_offsets) AS o
    ON CONFLICT (event_id, offset_minutes) DO UPDATE
      SET due_at = EXCLUDED.due_at,
          -- a new time means the reminder is due again; an unchanged time keeps a reminder already sent as sent
          state = CASE WHEN reminders.due_at <> EXCLUDED.due_at OR reminders.state = 'cancelled' THEN 'pending' ELSE reminders.state END,
          sent_at = CASE WHEN reminders.due_at <> EXCLUDED.due_at OR reminders.state = 'cancelled' THEN NULL ELSE reminders.sent_at END,
          updated_at = now();
    UPDATE reminders SET state = 'cancelled', updated_at = now()
     WHERE event_id = NEW.id AND state = 'pending' AND NOT (offset_minutes = ANY (NEW.reminder_offsets));
  ELSE
    UPDATE reminders SET state = 'cancelled', updated_at = now() WHERE event_id = NEW.id AND state = 'pending';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER calendar_events_reminders AFTER INSERT OR UPDATE OF starts_at, status, reminder_offsets ON calendar_events
  FOR EACH ROW EXECUTE FUNCTION gb.sync_reminders();
