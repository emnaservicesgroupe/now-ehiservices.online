-- 0018_agencies: recruitment agencies, who owns each relationship, daily follow-ups, and the agency-candidate contact rule
-- (blueprint §10, C03, C04, T03). Flat agencies only: sub-agencies wait for Mohamed's policy (blueprint §10, C11).
-- Rules kept in the database:
--   * staff see the agencies they are responsible for; the owner sees all; an agency the owner adds stays with management
--     until it is explicitly given to someone. The creator is kept, but creating an agency is not a reason to see it later;
--   * only the owner changes who is responsible; open follow-ups move with the agency; the history is append-only;
--   * an agency becomes active only with an official phone or WhatsApp AND an e-mail; a draft may be incomplete;
--   * a candidate linked to an agency is reached through the agency: no personal phone or e-mail may be stored for them;
--   * a possible duplicate agency is flagged for management review without telling staff whose agency it matches.

CREATE FUNCTION gb.normalize_phone(raw text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE r text := btrim(raw); digits text;
BEGIN
  IF r IS NULL OR r = '' THEN RETURN NULL; END IF;
  IF r !~ '^(\+|00)[0-9 ()./-]+$' THEN RAISE EXCEPTION 'phone must be in international form' USING ERRCODE = 'P0001', HINT = 'rule.agency_phone'; END IF;
  digits := regexp_replace(r, '[^0-9]', '', 'g');
  IF left(r, 2) = '00' THEN digits := substr(digits, 3); END IF;
  IF length(digits) NOT BETWEEN 7 AND 15 OR left(digits, 1) = '0' THEN
    RAISE EXCEPTION 'invalid phone' USING ERRCODE = 'P0001', HINT = 'rule.agency_phone';
  END IF;
  RETURN '+' || digits;
END $$;

CREATE FUNCTION gb.normalize_email(raw text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE e text := lower(btrim(raw));
BEGIN
  IF e IS NULL OR e = '' THEN RETURN NULL; END IF;
  IF e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR length(e) > 254 THEN
    RAISE EXCEPTION 'invalid e-mail' USING ERRCODE = 'P0001', HINT = 'rule.agency_email';
  END IF;
  RETURN e;
END $$;

CREATE TABLE agencies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 160),
  country          text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  city             text CHECK (city IS NULL OR char_length(city) <= 120),
  address          text CHECK (address IS NULL OR char_length(address) <= 300),
  contact_person   text CHECK (contact_person IS NULL OR char_length(contact_person) <= 120),
  phone            text,                       -- official, international form (gb.normalize_phone)
  whatsapp         text,
  email            text,                       -- official, lower-case
  website          text CHECK (website IS NULL OR (char_length(website) <= 300 AND website ~* '^https?://')),
  notes            text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'suspended', 'archived')),
  owner_user_id    uuid REFERENCES users(id),  -- "responsible for the relationship"; NULL = management only
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  needs_review     boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  CHECK (status <> 'active' OR ((phone IS NOT NULL OR whatsapp IS NOT NULL) AND email IS NOT NULL))
);
CREATE INDEX agencies_owner_idx ON agencies (owner_user_id, status);
CREATE INDEX agencies_country_idx ON agencies (country);
CREATE INDEX agencies_phone_idx ON agencies (phone) WHERE phone IS NOT NULL;
CREATE INDEX agencies_whatsapp_idx ON agencies (whatsapp) WHERE whatsapp IS NOT NULL;
CREATE INDEX agencies_email_idx ON agencies (email) WHERE email IS NOT NULL;
CREATE INDEX agencies_name_idx ON agencies (country, lower(btrim(name)));
CREATE TRIGGER agencies_touch BEFORE UPDATE ON agencies FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE agencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE agencies FORCE ROW LEVEL SECURITY;
-- The creator is deliberately NOT passed: after a reassignment the previous person loses access.
CREATE FUNCTION gb.agency_visible(perm text, p_agency uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM agencies a WHERE a.id = p_agency
                   AND gb.has_scope(perm, a.legal_entity_id, NULL, a.owner_user_id, NULL, NULL, a.id, 'agency'))
$$;
REVOKE ALL ON FUNCTION gb.agency_visible(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.agency_visible(text, uuid) TO gb_app;
CREATE POLICY agencies_select ON agencies FOR SELECT TO gb_app
  USING (gb.has_scope('agency:view', legal_entity_id, NULL, owner_user_id, NULL, NULL, id, 'agency'));
GRANT SELECT ON agencies TO gb_app;

CREATE TABLE agency_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id   uuid NOT NULL REFERENCES agencies(id),
  kind        text NOT NULL CHECK (kind IN ('created', 'details', 'contacts', 'status', 'owner')),
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason      text,
  actor_id    uuid NOT NULL REFERENCES users(id),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agency_events_idx ON agency_events (agency_id, at);
CREATE TRIGGER agency_events_append_only BEFORE UPDATE OR DELETE ON agency_events FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE agency_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_events FORCE ROW LEVEL SECURITY;
CREATE POLICY agency_events_select ON agency_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM agencies a WHERE a.id = agency_id));
GRANT SELECT ON agency_events TO gb_app;

CREATE FUNCTION gb.agency_event(p_agency uuid, p_kind text, p_detail jsonb, p_reason text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  INSERT INTO agency_events (agency_id, kind, detail, reason, actor_id)
  VALUES (p_agency, p_kind, coalesce(p_detail, '{}'::jsonb), nullif(btrim(p_reason), ''), gb.actor_id());
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'agency.' || p_kind, 'agency', p_agency, coalesce(p_detail, '{}'::jsonb));
$$;
REVOKE ALL ON FUNCTION gb.agency_event(uuid, text, jsonb, text) FROM PUBLIC;

-- Same official phone/WhatsApp/e-mail, or the same name in the same country, on ANOTHER agency → management review.
CREATE FUNCTION gb.agency_flag_duplicates(p_agency uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; v_hit boolean;
BEGIN
  SELECT * INTO a FROM agencies WHERE id = p_agency;
  SELECT EXISTS (
    SELECT 1 FROM agencies o WHERE o.id <> a.id AND o.status <> 'archived' AND (
         (a.phone IS NOT NULL AND (o.phone = a.phone OR o.whatsapp = a.phone))
      OR (a.whatsapp IS NOT NULL AND (o.whatsapp = a.whatsapp OR o.phone = a.whatsapp))
      OR (a.email IS NOT NULL AND o.email = a.email)
      OR (o.country = a.country AND lower(btrim(o.name)) = lower(btrim(a.name))))) INTO v_hit;
  IF v_hit AND NOT a.needs_review THEN UPDATE agencies SET needs_review = true WHERE id = a.id; END IF;
  RETURN v_hit;
END $$;
REVOKE ALL ON FUNCTION gb.agency_flag_duplicates(uuid) FROM PUBLIC;

CREATE FUNCTION gb.create_agency(
  p_entity uuid, p_name text, p_country text, p_city text, p_address text, p_contact text,
  p_phone text, p_whatsapp text, p_email text, p_website text, p_notes text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('agency:create') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO agencies (legal_entity_id, name, country, city, address, contact_person, phone, whatsapp, email, website, notes,
                        owner_user_id, creator_user_id)
  VALUES (p_entity, btrim(p_name), upper(p_country), nullif(btrim(p_city), ''), nullif(btrim(p_address), ''),
          nullif(btrim(p_contact), ''), gb.normalize_phone(p_phone), gb.normalize_phone(p_whatsapp), gb.normalize_email(p_email),
          nullif(btrim(p_website), ''), nullif(btrim(p_notes), ''),
          CASE WHEN gb.actor_is_owner() THEN NULL ELSE gb.actor_id() END, gb.actor_id())
  RETURNING id INTO v_id;
  PERFORM gb.agency_event(v_id, 'created', jsonb_build_object('name', btrim(p_name), 'country', upper(p_country)), NULL);
  PERFORM gb.agency_flag_duplicates(v_id);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_agency(uuid, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_agency(uuid, text, text, text, text, text, text, text, text, text, text) TO gb_app;

-- Partial update: only the keys present in p change. Contact changes are recorded on their own (blueprint §10).
-- Staff may move a draft to active and back; suspending, archiving and clearing the review flag are the owner's.
CREATE FUNCTION gb.update_agency(p_id uuid, p_version integer, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; n agencies;
BEGIN
  IF NOT gb.agency_visible('agency:update', p_id) THEN
    IF gb.agency_visible('agency:view', p_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
    RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO a FROM agencies WHERE id = p_id FOR UPDATE;
  IF a.version <> p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = a.version::text;
  END IF;
  IF p ? 'status' AND p->>'status' IN ('suspended', 'archived') AND NOT gb.actor_is_owner() THEN
    RAISE EXCEPTION 'only the owner suspends or archives' USING ERRCODE = '42501';
  END IF;
  IF a.status IN ('suspended', 'archived') AND p ? 'status' AND NOT gb.actor_is_owner() THEN
    RAISE EXCEPTION 'only the owner reactivates' USING ERRCODE = '42501';
  END IF;
  IF p ? 'needsReview' AND NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  n := a;
  IF p ? 'name' THEN n.name := btrim(p->>'name'); END IF;
  IF p ? 'country' THEN n.country := upper(p->>'country'); END IF;
  IF p ? 'city' THEN n.city := nullif(btrim(p->>'city'), ''); END IF;
  IF p ? 'address' THEN n.address := nullif(btrim(p->>'address'), ''); END IF;
  IF p ? 'contactPerson' THEN n.contact_person := nullif(btrim(p->>'contactPerson'), ''); END IF;
  IF p ? 'phone' THEN n.phone := gb.normalize_phone(p->>'phone'); END IF;
  IF p ? 'whatsapp' THEN n.whatsapp := gb.normalize_phone(p->>'whatsapp'); END IF;
  IF p ? 'email' THEN n.email := gb.normalize_email(p->>'email'); END IF;
  IF p ? 'website' THEN n.website := nullif(btrim(p->>'website'), ''); END IF;
  IF p ? 'notes' THEN n.notes := nullif(btrim(p->>'notes'), ''); END IF;
  IF p ? 'status' THEN n.status := p->>'status'; END IF;
  IF p ? 'needsReview' THEN n.needs_review := (p->>'needsReview')::boolean; END IF;
  IF n.status = 'active' AND ((n.phone IS NULL AND n.whatsapp IS NULL) OR n.email IS NULL) THEN
    RAISE EXCEPTION 'official contacts missing' USING ERRCODE = 'P0001', HINT = 'rule.agency_contacts_required';
  END IF;
  UPDATE agencies SET name = n.name, country = n.country, city = n.city, address = n.address, contact_person = n.contact_person,
         phone = n.phone, whatsapp = n.whatsapp, email = n.email, website = n.website, notes = n.notes, status = n.status,
         needs_review = n.needs_review, version = version + 1
   WHERE id = p_id;
  IF (n.phone, n.whatsapp, n.email) IS DISTINCT FROM (a.phone, a.whatsapp, a.email) THEN
    PERFORM gb.agency_event(p_id, 'contacts', jsonb_build_object(
      'from', jsonb_build_object('phone', a.phone, 'whatsapp', a.whatsapp, 'email', a.email),
      'to', jsonb_build_object('phone', n.phone, 'whatsapp', n.whatsapp, 'email', n.email)), NULL);
  END IF;
  IF n.status IS DISTINCT FROM a.status THEN
    PERFORM gb.agency_event(p_id, 'status', jsonb_build_object('from', a.status, 'to', n.status), NULL);
  END IF;
  IF (n.name, n.country, n.city, n.address, n.contact_person, n.website, n.notes)
     IS DISTINCT FROM (a.name, a.country, a.city, a.address, a.contact_person, a.website, a.notes) THEN
    PERFORM gb.agency_event(p_id, 'details', '{}'::jsonb, NULL);
  END IF;
  IF (n.phone, n.whatsapp, n.email, n.name, n.country) IS DISTINCT FROM (a.phone, a.whatsapp, a.email, a.name, a.country) THEN
    PERFORM gb.agency_flag_duplicates(p_id);
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.update_agency(uuid, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_agency(uuid, integer, jsonb) TO gb_app;

-- ───────────── follow-ups: an internal work list, never automatic messages ─────────────
CREATE TABLE agency_follow_ups (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id         uuid NOT NULL REFERENCES agencies(id),
  assignee_user_id  uuid REFERENCES users(id),
  due_at            timestamptz NOT NULL,
  purpose           text NOT NULL CHECK (char_length(btrim(purpose)) BETWEEN 3 AND 300),
  state             text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'cancelled')),
  outcome           text CHECK (outcome IS NULL OR char_length(outcome) <= 1000),
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  closed_by         uuid REFERENCES users(id),
  closed_at         timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1
);
CREATE INDEX agency_follow_ups_open_idx ON agency_follow_ups (assignee_user_id, due_at) WHERE state = 'open';
CREATE INDEX agency_follow_ups_agency_idx ON agency_follow_ups (agency_id, due_at);
CREATE TRIGGER agency_follow_ups_touch BEFORE UPDATE ON agency_follow_ups FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE agency_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_follow_ups FORCE ROW LEVEL SECURITY;
CREATE POLICY agency_follow_ups_select ON agency_follow_ups FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM agencies a WHERE a.id = agency_id));
GRANT SELECT ON agency_follow_ups TO gb_app;

CREATE TABLE agency_follow_up_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  follow_up_id  uuid NOT NULL REFERENCES agency_follow_ups(id),
  kind          text NOT NULL CHECK (kind IN ('created', 'rescheduled', 'done', 'cancelled', 'reassigned')),
  from_due      timestamptz,
  to_due        timestamptz,
  note          text,
  actor_id      uuid NOT NULL REFERENCES users(id),
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agency_follow_up_events_idx ON agency_follow_up_events (follow_up_id, at);
CREATE TRIGGER agency_follow_up_events_append_only BEFORE UPDATE OR DELETE ON agency_follow_up_events
  FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE agency_follow_up_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_follow_up_events FORCE ROW LEVEL SECURITY;
CREATE POLICY agency_follow_up_events_select ON agency_follow_up_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM agency_follow_ups f WHERE f.id = follow_up_id));
GRANT SELECT ON agency_follow_up_events TO gb_app;

CREATE FUNCTION gb.add_agency_follow_up(p_agency uuid, p_due timestamptz, p_purpose text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; v_id uuid;
BEGIN
  IF NOT gb.agency_visible('agency:update', p_agency) THEN
    IF gb.agency_visible('agency:view', p_agency) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
    RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO a FROM agencies WHERE id = p_agency;
  IF a.status = 'archived' THEN RAISE EXCEPTION 'archived' USING ERRCODE = 'P0001', HINT = 'rule.agency_archived'; END IF;
  INSERT INTO agency_follow_ups (agency_id, assignee_user_id, due_at, purpose, created_by)
  VALUES (p_agency, coalesce(a.owner_user_id, gb.actor_id()), p_due, btrim(p_purpose), gb.actor_id())
  RETURNING id INTO v_id;
  INSERT INTO agency_follow_up_events (follow_up_id, kind, to_due, actor_id) VALUES (v_id, 'created', p_due, gb.actor_id());
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.add_agency_follow_up(uuid, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.add_agency_follow_up(uuid, timestamptz, text) TO gb_app;

-- done (with what happened), rescheduled (new time + why) or cancelled (why). Reading a follow-up never completes it.
CREATE FUNCTION gb.change_agency_follow_up(p_id uuid, p_version integer, p_action text, p_note text, p_due timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE f agency_follow_ups;
BEGIN
  SELECT * INTO f FROM agency_follow_ups WHERE id = p_id;
  IF NOT FOUND OR NOT gb.agency_visible('agency:view', f.agency_id) THEN
    RAISE EXCEPTION 'follow-up not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT gb.agency_visible('agency:update', f.agency_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO f FROM agency_follow_ups WHERE id = p_id FOR UPDATE;
  IF f.version <> p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = f.version::text;
  END IF;
  IF f.state <> 'open' THEN RAISE EXCEPTION 'closed' USING ERRCODE = 'P0001', HINT = 'rule.follow_up_closed'; END IF;
  IF p_note IS NULL OR length(btrim(p_note)) < 3 THEN
    RAISE EXCEPTION 'a note is required' USING ERRCODE = 'P0001', HINT = 'rule.follow_up_note';
  END IF;
  IF p_action = 'done' THEN
    UPDATE agency_follow_ups SET state = 'done', outcome = btrim(p_note), closed_by = gb.actor_id(), closed_at = now(), version = version + 1
     WHERE id = p_id;
    INSERT INTO agency_follow_up_events (follow_up_id, kind, note, actor_id) VALUES (p_id, 'done', btrim(p_note), gb.actor_id());
  ELSIF p_action = 'cancel' THEN
    UPDATE agency_follow_ups SET state = 'cancelled', outcome = btrim(p_note), closed_by = gb.actor_id(), closed_at = now(), version = version + 1
     WHERE id = p_id;
    INSERT INTO agency_follow_up_events (follow_up_id, kind, note, actor_id) VALUES (p_id, 'cancelled', btrim(p_note), gb.actor_id());
  ELSIF p_action = 'reschedule' THEN
    IF p_due IS NULL THEN RAISE EXCEPTION 'new time' USING ERRCODE = 'P0001', HINT = 'rule.follow_up_due'; END IF;
    UPDATE agency_follow_ups SET due_at = p_due, version = version + 1 WHERE id = p_id;
    INSERT INTO agency_follow_up_events (follow_up_id, kind, from_due, to_due, note, actor_id)
    VALUES (p_id, 'rescheduled', f.due_at, p_due, btrim(p_note), gb.actor_id());
  ELSE
    RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.change_agency_follow_up(uuid, integer, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.change_agency_follow_up(uuid, integer, text, text, timestamptz) TO gb_app;

-- ───────────── who is responsible: the owner's decision only ─────────────
CREATE FUNCTION gb.reassign_agency(p_id uuid, p_version integer, p_user uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; v_moved integer;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner reassigns agencies' USING ERRCODE = '42501'; END IF;
  SELECT * INTO a FROM agencies WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002'; END IF;
  IF a.version <> p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = a.version::text;
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.agency_reason';
  END IF;
  IF p_user IS NOT DISTINCT FROM a.owner_user_id THEN
    RAISE EXCEPTION 'no change' USING ERRCODE = 'P0001', HINT = 'rule.agency_no_change';
  END IF;
  IF p_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND u.status = 'active') THEN
    RAISE EXCEPTION 'inactive user' USING ERRCODE = 'P0001', HINT = 'rule.agency_user_inactive';
  END IF;
  UPDATE agencies SET owner_user_id = p_user, version = version + 1 WHERE id = p_id;
  -- Open follow-ups go with the agency (to management when it goes back to management).
  WITH moved AS (
    UPDATE agency_follow_ups SET assignee_user_id = coalesce(p_user, gb.actor_id()), version = version + 1
     WHERE agency_id = p_id AND state = 'open' RETURNING id
  ), ev AS (
    INSERT INTO agency_follow_up_events (follow_up_id, kind, note, actor_id)
    SELECT id, 'reassigned', btrim(p_reason), gb.actor_id() FROM moved RETURNING 1
  ) SELECT count(*) INTO v_moved FROM ev;
  PERFORM gb.agency_event(p_id, 'owner', jsonb_build_object('from', a.owner_user_id, 'to', p_user, 'followUpsMoved', v_moved), p_reason);
END $$;
REVOKE ALL ON FUNCTION gb.reassign_agency(uuid, integer, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reassign_agency(uuid, integer, uuid, text) TO gb_app;

-- ───────────── candidates of an agency ─────────────
ALTER TABLE candidates ADD COLUMN agency_id uuid REFERENCES agencies(id);
CREATE INDEX candidates_agency_idx ON candidates (agency_id) WHERE agency_id IS NOT NULL;

-- A candidate who comes through an agency is reached through the agency: no personal phone/WhatsApp/e-mail.
CREATE FUNCTION gb.agency_candidate_contact_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.scope = 'personal' AND NEW.archived_at IS NULL
     AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = NEW.candidate_id AND c.agency_id IS NOT NULL) THEN
    RAISE EXCEPTION 'agency candidate' USING ERRCODE = 'P0001', HINT = 'rule.agency_candidate_contact';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidate_contacts_agency_guard BEFORE INSERT OR UPDATE ON candidate_contacts
  FOR EACH ROW EXECUTE FUNCTION gb.agency_candidate_contact_guard();

-- Linking to an agency or switching back to direct is an explicit, recorded step. Switching back is the owner's.
CREATE FUNCTION gb.set_candidate_agency(p_candidate uuid, p_agency uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; ag agencies;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate FOR UPDATE;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN
    RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF p_agency IS NOT DISTINCT FROM c.agency_id THEN
    RAISE EXCEPTION 'no change' USING ERRCODE = 'P0001', HINT = 'rule.agency_no_change';
  END IF;
  IF p_agency IS NULL THEN
    IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner switches to direct' USING ERRCODE = '42501'; END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN
      RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.agency_reason';
    END IF;
  ELSE
    IF NOT gb.agency_visible('agency:view', p_agency) THEN RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO ag FROM agencies WHERE id = p_agency;
    IF ag.status <> 'active' THEN RAISE EXCEPTION 'agency not active' USING ERRCODE = 'P0001', HINT = 'rule.agency_not_active'; END IF;
    IF ag.legal_entity_id <> c.legal_entity_id THEN
      RAISE EXCEPTION 'other company' USING ERRCODE = 'P0001', HINT = 'rule.agency_not_active';
    END IF;
    IF EXISTS (SELECT 1 FROM candidate_contacts k WHERE k.candidate_id = p_candidate AND k.scope = 'personal' AND k.archived_at IS NULL) THEN
      RAISE EXCEPTION 'personal contacts present' USING ERRCODE = 'P0001', HINT = 'rule.agency_personal_contacts';
    END IF;
  END IF;
  UPDATE candidates SET agency_id = p_agency WHERE id = p_candidate;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), CASE WHEN p_agency IS NULL THEN 'candidate.agency_removed' ELSE 'candidate.agency_linked' END,
          'candidate', p_candidate, jsonb_build_object('from', c.agency_id, 'to', p_agency, 'reason', nullif(btrim(p_reason), '')));
END $$;
REVOKE ALL ON FUNCTION gb.set_candidate_agency(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_candidate_agency(uuid, uuid, text) TO gb_app;

-- What someone working on the candidate sees: the agency name always; its official contacts only if they may see the agency
-- (otherwise they ask the person responsible). Never a personal contact for an agency candidate.
CREATE FUNCTION gb.candidate_agency(p_candidate uuid)
RETURNS TABLE (agency_id uuid, name text, country text, status text, phone text, whatsapp text, email text, contacts_visible boolean,
               responsible text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v boolean;
BEGIN
  IF NOT gb.candidate_scope('candidate:view', p_candidate) THEN RETURN; END IF;
  RETURN QUERY
    SELECT a.id, a.name, a.country, a.status,
           CASE WHEN gb.agency_visible('agency:view', a.id) THEN a.phone END,
           CASE WHEN gb.agency_visible('agency:view', a.id) THEN a.whatsapp END,
           CASE WHEN gb.agency_visible('agency:view', a.id) THEN a.email END,
           gb.agency_visible('agency:view', a.id),
           (SELECT u.display_name FROM users u WHERE u.id = a.owner_user_id)
      FROM candidates c JOIN agencies a ON a.id = c.agency_id WHERE c.id = p_candidate;
END $$;
REVOKE ALL ON FUNCTION gb.candidate_agency(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_agency(uuid) TO gb_app;

-- The app role cannot change the agency link directly: only gb.set_candidate_agency (with its rules) can.
CREATE FUNCTION gb.candidates_agency_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user = 'gb_app' AND NEW.agency_id IS DISTINCT FROM OLD.agency_id THEN
    RAISE EXCEPTION 'use gb.set_candidate_agency' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_agency_guard BEFORE UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_agency_guard();
