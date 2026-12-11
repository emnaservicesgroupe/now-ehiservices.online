-- 0017_interviews_employer_documents: interviews and employer documents (contract, visa, work permit) on an employer request
-- (blueprint §09, T22, T23). Both hang off the request, so revoking access (0016) stops them without deleting anything.
-- Rules kept here, in the database, so no screen or API path can skip them:
--   * an interview may be PROPOSED before the office approves, but CONFIRMED only once the request is approved;
--   * times are stored once (timestamptz) with the time zone they were agreed in; Europe/Tirane by default;
--   * two live interviews of the same candidate may not overlap unless the owner records an exception with a reason;
--   * an employer document is a new version every time (nothing overwritten); a file that fails the safety check can
--     never be downloaded; reviewing a visa file is NOT proof the visa was issued and never moves the request.

-- ───────────── interviews ─────────────
CREATE TABLE interviews (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id        uuid NOT NULL REFERENCES employer_requests(id),
  candidate_id      uuid NOT NULL REFERENCES candidates(id),
  employer_id       uuid NOT NULL REFERENCES employers(id),
  starts_at         timestamptz NOT NULL,
  duration_min      integer NOT NULL CHECK (duration_min BETWEEN 10 AND 480),
  timezone          text NOT NULL DEFAULT 'Europe/Tirane' CHECK (char_length(timezone) BETWEEN 3 AND 64),
  method            text NOT NULL CHECK (method IN ('video', 'phone', 'in_person')),
  place             text CHECK (place IS NULL OR char_length(place) <= 500),          -- meeting link or address
  interviewer       text CHECK (interviewer IS NULL OR char_length(btrim(interviewer)) BETWEEN 2 AND 120),
  notes             text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  state             text NOT NULL DEFAULT 'proposed'
                    CHECK (state IN ('proposed', 'confirmed', 'reschedule_requested', 'cancelled', 'completed', 'no_show')),
  state_reason      text CHECK (state_reason IS NULL OR char_length(state_reason) <= 500),
  conflict_override text CHECK (conflict_override IS NULL OR char_length(conflict_override) <= 500),
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1
);
CREATE INDEX interviews_request_idx ON interviews (request_id, starts_at);
CREATE INDEX interviews_candidate_live_idx ON interviews (candidate_id, starts_at)
  WHERE state IN ('proposed', 'confirmed', 'reschedule_requested');
CREATE TRIGGER interviews_touch BEFORE UPDATE ON interviews FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE interviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE interviews FORCE ROW LEVEL SECURITY;
-- Visible exactly when the request is visible (the request's own policy applies inside the sub-select).
CREATE POLICY interviews_select ON interviews FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM employer_requests r WHERE r.id = request_id));
GRANT SELECT ON interviews TO gb_app;

CREATE TABLE interview_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interview_id  uuid NOT NULL REFERENCES interviews(id),
  from_state    text,
  to_state      text NOT NULL,
  starts_at     timestamptz NOT NULL,
  timezone      text NOT NULL,
  reason        text,
  actor_id      uuid NOT NULL REFERENCES users(id),
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX interview_events_idx ON interview_events (interview_id, at);
CREATE TRIGGER interview_events_append_only BEFORE UPDATE OR DELETE ON interview_events
  FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE interview_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE interview_events FORCE ROW LEVEL SECURITY;
CREATE POLICY interview_events_select ON interview_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM interviews i WHERE i.id = interview_id));
GRANT SELECT ON interview_events TO gb_app;

CREATE FUNCTION gb.interview_event(p_interview uuid, p_from text, p_to text, p_reason text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  INSERT INTO interview_events (interview_id, from_state, to_state, starts_at, timezone, reason, actor_id)
  SELECT i.id, p_from, p_to, i.starts_at, i.timezone, nullif(btrim(p_reason), ''), gb.actor_id() FROM interviews i WHERE i.id = p_interview;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'interview.' || p_to, 'interview', p_interview,
          jsonb_build_object('from', p_from, 'reason', nullif(btrim(p_reason), '')));
$$;
REVOKE ALL ON FUNCTION gb.interview_event(uuid, text, text, text) FROM PUBLIC;

-- The request behind an interview or document, checked for the signed-in user (not found when they cannot see it).
CREATE FUNCTION gb.visible_request(p_request uuid) RETURNS employer_requests
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests;
BEGIN
  SELECT * INTO r FROM employer_requests WHERE id = p_request;
  IF NOT FOUND OR NOT gb.has_perm_any('employer_request:view') OR NOT gb.candidate_scope('candidate:view', r.candidate_id) THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION gb.visible_request(uuid) FROM PUBLIC;

-- Local wall time in a named zone → one instant. Unknown zones are refused rather than silently treated as UTC.
CREATE FUNCTION gb.zoned_instant(p_local timestamp, p_tz text) RETURNS timestamptz
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
BEGIN
  IF p_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_tz) OR p_tz !~ '/' THEN
    RAISE EXCEPTION 'unknown time zone' USING ERRCODE = 'P0001', HINT = 'rule.interview_timezone';
  END IF;
  RETURN p_local AT TIME ZONE p_tz;
END $$;

-- Overlap with another live interview of the same candidate → refused, unless the owner records an exception.
CREATE FUNCTION gb.interview_conflict_check(p_candidate uuid, p_self uuid, p_start timestamptz, p_minutes integer, p_override text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v record;
BEGIN
  SELECT i.starts_at, i.duration_min, e.name INTO v FROM interviews i JOIN employers e ON e.id = i.employer_id
   WHERE i.candidate_id = p_candidate AND i.id IS DISTINCT FROM p_self
     AND i.state IN ('proposed', 'confirmed', 'reschedule_requested')
     AND tstzrange(i.starts_at, i.starts_at + make_interval(mins => i.duration_min))
         && tstzrange(p_start, p_start + make_interval(mins => p_minutes))
   ORDER BY i.starts_at LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_override IS NULL OR length(btrim(p_override)) < 3 THEN
    RAISE EXCEPTION 'overlaps another interview' USING ERRCODE = 'P0001', HINT = 'rule.interview_conflict',
      DETAIL = json_build_object('employer', v.name, 'startsAt', v.starts_at, 'minutes', v.duration_min)::text;
  END IF;
  IF NOT gb.actor_is_owner() THEN
    RAISE EXCEPTION 'only the owner may allow an overlap' USING ERRCODE = '42501';
  END IF;
  RETURN btrim(p_override);
END $$;
REVOKE ALL ON FUNCTION gb.interview_conflict_check(uuid, uuid, timestamptz, integer, text) FROM PUBLIC;

CREATE FUNCTION gb.propose_interview(
  p_request uuid, p_local timestamp, p_tz text, p_minutes integer, p_method text, p_place text,
  p_interviewer text, p_notes text, p_override text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests; v_start timestamptz; v_ovr text; v_id uuid;
BEGIN
  r := gb.visible_request(p_request);
  IF NOT gb.has_perm_any('interview:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF r.state NOT IN ('pending', 'needs_info', 'approved') THEN
    RAISE EXCEPTION 'request closed' USING ERRCODE = 'P0001', HINT = 'rule.interview_request_closed';
  END IF;
  v_start := gb.zoned_instant(p_local, p_tz);
  IF v_start <= now() THEN RAISE EXCEPTION 'in the past' USING ERRCODE = 'P0001', HINT = 'rule.interview_past'; END IF;
  PERFORM 1 FROM candidates WHERE id = r.candidate_id FOR UPDATE;          -- serialise bookings of this candidate
  v_ovr := gb.interview_conflict_check(r.candidate_id, NULL, v_start, p_minutes, p_override);
  INSERT INTO interviews (request_id, candidate_id, employer_id, starts_at, duration_min, timezone, method, place,
                          interviewer, notes, conflict_override, created_by)
  VALUES (r.id, r.candidate_id, r.employer_id, v_start, p_minutes, p_tz, p_method, nullif(btrim(p_place), ''),
          nullif(btrim(p_interviewer), ''), nullif(btrim(p_notes), ''), v_ovr, gb.actor_id())
  RETURNING id INTO v_id;
  PERFORM gb.interview_event(v_id, NULL, 'proposed', v_ovr);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.propose_interview(uuid, timestamp, text, integer, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.propose_interview(uuid, timestamp, text, integer, text, text, text, text, text) TO gb_app;

-- A new time goes back to "proposed": the other side has to confirm it again.
CREATE FUNCTION gb.reschedule_interview(
  p_id uuid, p_version integer, p_local timestamp, p_tz text, p_minutes integer, p_reason text, p_override text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i interviews; r employer_requests; v_start timestamptz; v_ovr text;
BEGIN
  SELECT * INTO i FROM interviews WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'interview not found' USING ERRCODE = 'P0002'; END IF;
  r := gb.visible_request(i.request_id);
  IF NOT gb.has_perm_any('interview:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM candidates WHERE id = i.candidate_id FOR UPDATE;
  SELECT * INTO i FROM interviews WHERE id = p_id FOR UPDATE;
  IF i.version <> p_version THEN
    RAISE EXCEPTION 'the interview changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = i.version::text;
  END IF;
  IF i.state NOT IN ('proposed', 'confirmed', 'reschedule_requested') THEN
    RAISE EXCEPTION 'closed' USING ERRCODE = 'P0001', HINT = 'rule.interview_closed';
  END IF;
  IF r.state NOT IN ('pending', 'needs_info', 'approved') THEN
    RAISE EXCEPTION 'request closed' USING ERRCODE = 'P0001', HINT = 'rule.interview_request_closed';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.interview_reason';
  END IF;
  v_start := gb.zoned_instant(p_local, p_tz);
  IF v_start <= now() THEN RAISE EXCEPTION 'in the past' USING ERRCODE = 'P0001', HINT = 'rule.interview_past'; END IF;
  v_ovr := gb.interview_conflict_check(i.candidate_id, i.id, v_start, coalesce(p_minutes, i.duration_min), p_override);
  UPDATE interviews SET starts_at = v_start, timezone = p_tz, duration_min = coalesce(p_minutes, duration_min),
         state = 'proposed', state_reason = btrim(p_reason), conflict_override = v_ovr, version = version + 1
   WHERE id = p_id;
  PERFORM gb.interview_event(p_id, i.state, 'proposed', btrim(p_reason));
END $$;
REVOKE ALL ON FUNCTION gb.reschedule_interview(uuid, integer, timestamp, text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reschedule_interview(uuid, integer, timestamp, text, integer, text, text) TO gb_app;

CREATE FUNCTION gb.set_interview_state(p_id uuid, p_version integer, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i interviews; r employer_requests; v_to text; v_from text[];
BEGIN
  SELECT * INTO i FROM interviews WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'interview not found' USING ERRCODE = 'P0002'; END IF;
  r := gb.visible_request(i.request_id);
  IF NOT gb.has_perm_any('interview:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO i FROM interviews WHERE id = p_id FOR UPDATE;
  IF i.version <> p_version THEN
    RAISE EXCEPTION 'the interview changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = i.version::text;
  END IF;
  SELECT t, f INTO v_to, v_from FROM (VALUES
      ('confirm',            'confirmed',            ARRAY['proposed', 'reschedule_requested']),
      ('request_reschedule', 'reschedule_requested', ARRAY['proposed', 'confirmed']),
      ('cancel',             'cancelled',            ARRAY['proposed', 'confirmed', 'reschedule_requested']),
      ('complete',           'completed',            ARRAY['confirmed']),
      ('no_show',            'no_show',              ARRAY['confirmed'])) AS a(k, t, f)
   WHERE a.k = p_action;
  IF v_to IS NULL THEN RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023'; END IF;
  IF NOT (i.state = ANY (v_from)) THEN RAISE EXCEPTION 'not allowed now' USING ERRCODE = 'P0001', HINT = 'rule.interview_state'; END IF;
  -- Confirmation needs the office's approval AND live access; a proposal alone never reveals the candidate.
  IF p_action = 'confirm' AND (r.state <> 'approved' OR NOT EXISTS (
        SELECT 1 FROM employer_access_grants g WHERE g.request_id = r.id AND g.revoked_at IS NULL)) THEN
    RAISE EXCEPTION 'request not approved' USING ERRCODE = 'P0001', HINT = 'rule.interview_not_approved';
  END IF;
  IF p_action = 'confirm' AND i.starts_at <= now() THEN
    RAISE EXCEPTION 'in the past' USING ERRCODE = 'P0001', HINT = 'rule.interview_past';
  END IF;
  IF p_action IN ('complete', 'no_show') AND i.starts_at > now() THEN
    RAISE EXCEPTION 'not started yet' USING ERRCODE = 'P0001', HINT = 'rule.interview_not_started';
  END IF;
  IF p_action IN ('request_reschedule', 'cancel', 'no_show') AND (p_reason IS NULL OR length(btrim(p_reason)) < 3) THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.interview_reason';
  END IF;
  UPDATE interviews SET state = v_to, state_reason = nullif(btrim(p_reason), ''), version = version + 1 WHERE id = p_id;
  PERFORM gb.interview_event(p_id, i.state, v_to, p_reason);
END $$;
REVOKE ALL ON FUNCTION gb.set_interview_state(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_interview_state(uuid, integer, text, text) TO gb_app;

-- ───────────── employer documents ─────────────
CREATE TABLE employer_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id     uuid NOT NULL REFERENCES employer_requests(id),
  candidate_id   uuid NOT NULL REFERENCES candidates(id),
  employer_id    uuid NOT NULL REFERENCES employers(id),
  kind           text NOT NULL CHECK (kind IN ('contract', 'visa', 'work_permit', 'other')),
  version_no     integer NOT NULL CHECK (version_no >= 1),
  supersedes     uuid REFERENCES employer_documents(id),
  file_name      text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 160 AND file_name !~ '[/\\[:cntrl:]]'),
  content_type   text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  byte_size      integer NOT NULL CHECK (byte_size BETWEEN 1 AND 8388608),
  sha256         text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data           bytea NOT NULL,
  -- The safety check is separate from the review: a blocked file stays in the history but can never be opened.
  scan_state     text NOT NULL CHECK (scan_state IN ('passed', 'blocked')),
  scan_note      text CHECK (scan_note IS NULL OR char_length(scan_note) <= 200),
  review_state   text NOT NULL DEFAULT 'pending' CHECK (review_state IN ('pending', 'needs_replacement', 'accepted', 'rejected')),
  review_reason  text CHECK (review_reason IS NULL OR char_length(review_reason) <= 500),
  reviewed_by    uuid REFERENCES users(id),
  reviewed_at    timestamptz,
  uploaded_by    uuid NOT NULL REFERENCES users(id),
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = byte_size),
  UNIQUE (request_id, kind, version_no)
);
CREATE INDEX employer_documents_review_idx ON employer_documents (review_state, uploaded_at) WHERE review_state = 'pending';

-- The file itself never changes and nothing is deleted: only the review columns may move.
CREATE FUNCTION gb.employer_documents_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'employer documents are never deleted' USING ERRCODE = '42501'; END IF;
  IF (NEW.id, NEW.request_id, NEW.candidate_id, NEW.employer_id, NEW.kind, NEW.version_no, NEW.supersedes, NEW.file_name,
      NEW.content_type, NEW.byte_size, NEW.sha256, NEW.scan_state, NEW.scan_note, NEW.uploaded_by, NEW.uploaded_at)
     IS DISTINCT FROM
     (OLD.id, OLD.request_id, OLD.candidate_id, OLD.employer_id, OLD.kind, OLD.version_no, OLD.supersedes, OLD.file_name,
      OLD.content_type, OLD.byte_size, OLD.sha256, OLD.scan_state, OLD.scan_note, OLD.uploaded_by, OLD.uploaded_at)
     OR NEW.data IS DISTINCT FROM OLD.data THEN
    RAISE EXCEPTION 'a stored file is never rewritten' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employer_documents_guard BEFORE UPDATE OR DELETE ON employer_documents FOR EACH ROW EXECUTE FUNCTION gb.employer_documents_guard();
CREATE TRIGGER employer_documents_no_truncate BEFORE TRUNCATE ON employer_documents FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

ALTER TABLE employer_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY employer_documents_select ON employer_documents FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM employer_requests r WHERE r.id = request_id));
-- Metadata only: the bytes are read through gb.employer_document_content, which refuses blocked files.
GRANT SELECT (id, request_id, candidate_id, employer_id, kind, version_no, supersedes, file_name, content_type, byte_size, sha256,
              scan_state, scan_note, review_state, review_reason, reviewed_by, reviewed_at, uploaded_by, uploaded_at)
  ON employer_documents TO gb_app;

-- Upload = a new version for (request, kind). Only on an approved request whose access is live (blueprint §09).
CREATE FUNCTION gb.add_employer_document(
  p_request uuid, p_kind text, p_file_name text, p_content_type text, p_sha256 text, p_data bytea, p_scan_state text, p_scan_note text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests; v_prev employer_documents; v_id uuid;
BEGIN
  r := gb.visible_request(p_request);
  IF NOT gb.has_perm_any('employer_document:upload') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO r FROM employer_requests WHERE id = p_request FOR UPDATE;   -- serialise version numbers
  IF r.state <> 'approved' OR NOT EXISTS (
       SELECT 1 FROM employer_access_grants g WHERE g.request_id = r.id AND g.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'no active access' USING ERRCODE = 'P0001', HINT = 'rule.document_no_access';
  END IF;
  SELECT * INTO v_prev FROM employer_documents d WHERE d.request_id = p_request AND d.kind = p_kind
   ORDER BY d.version_no DESC LIMIT 1;
  INSERT INTO employer_documents (request_id, candidate_id, employer_id, kind, version_no, supersedes, file_name, content_type,
                                  byte_size, sha256, data, scan_state, scan_note, uploaded_by)
  VALUES (r.id, r.candidate_id, r.employer_id, p_kind, coalesce(v_prev.version_no, 0) + 1, v_prev.id, p_file_name, p_content_type,
          octet_length(p_data), p_sha256, p_data, p_scan_state, p_scan_note, gb.actor_id())
  RETURNING id INTO v_id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), CASE WHEN p_scan_state = 'blocked' THEN 'employer_document.blocked' ELSE 'employer_document.uploaded' END,
          'employer_document', v_id,
          jsonb_build_object('request', r.id, 'kind', p_kind, 'version', coalesce(v_prev.version_no, 0) + 1, 'scan', p_scan_note));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.add_employer_document(uuid, text, text, text, text, bytea, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.add_employer_document(uuid, text, text, text, text, bytea, text, text) TO gb_app;

-- Review never changes the request or any stage: an accepted visa FILE is not an issued visa.
CREATE FUNCTION gb.review_employer_document(p_id uuid, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d employer_documents; v_to text;
BEGIN
  SELECT * INTO d FROM employer_documents WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'document not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM gb.visible_request(d.request_id);
  IF NOT gb.has_perm_any('employer_document:review') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO d FROM employer_documents WHERE id = p_id FOR UPDATE;
  v_to := CASE p_action WHEN 'accept' THEN 'accepted' WHEN 'reject' THEN 'rejected' WHEN 'needs_replacement' THEN 'needs_replacement' END;
  IF v_to IS NULL THEN RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023'; END IF;
  IF d.scan_state = 'blocked' AND p_action = 'accept' THEN
    RAISE EXCEPTION 'blocked file' USING ERRCODE = 'P0001', HINT = 'rule.document_blocked';
  END IF;
  IF d.review_state <> 'pending' THEN RAISE EXCEPTION 'already reviewed' USING ERRCODE = 'P0001', HINT = 'rule.document_reviewed'; END IF;
  IF p_action <> 'accept' AND (p_reason IS NULL OR length(btrim(p_reason)) < 3) THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.document_reason';
  END IF;
  UPDATE employer_documents SET review_state = v_to, review_reason = nullif(btrim(p_reason), ''),
         reviewed_by = gb.actor_id(), reviewed_at = now()
   WHERE id = p_id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'employer_document.' || v_to, 'employer_document', p_id, jsonb_build_object('reason', nullif(btrim(p_reason), '')));
END $$;
REVOKE ALL ON FUNCTION gb.review_employer_document(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.review_employer_document(uuid, text, text) TO gb_app;

-- The only way to read a file's bytes: visible request, viewing permission, and a file that passed the safety check.
CREATE FUNCTION gb.employer_document_content(p_id uuid)
RETURNS TABLE (file_name text, content_type text, data bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d employer_documents;
BEGIN
  SELECT * INTO d FROM employer_documents WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'document not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM gb.visible_request(d.request_id);
  IF d.scan_state <> 'passed' THEN RAISE EXCEPTION 'blocked file' USING ERRCODE = 'P0001', HINT = 'rule.document_blocked'; END IF;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'employer_document.downloaded', 'employer_document', p_id, '{}'::jsonb);
  RETURN QUERY SELECT d.file_name, d.content_type, d.data;
END $$;
REVOKE ALL ON FUNCTION gb.employer_document_content(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.employer_document_content(uuid) TO gb_app;
