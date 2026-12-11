-- 0016_employer_requests: an employer asks for a candidate; the office decides; approval reserves the candidate and grants
-- the employer a defined set of fields; access can be revoked and explicitly restored (blueprint §09, C07, T19–T21, T25).
-- Decided by Mohamed 2026-12-10: several employers may request (and later interview) the same candidate, but there is ONE
-- active reservation per candidate at a time.

-- ───────────── requests ─────────────
CREATE TABLE employer_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  employer_id      uuid NOT NULL REFERENCES employers(id),
  candidate_id     uuid NOT NULL REFERENCES candidates(id),
  job_id           uuid REFERENCES jobs(id),
  contact_name     text CHECK (contact_name IS NULL OR char_length(btrim(contact_name)) BETWEEN 2 AND 120),
  channel          text NOT NULL DEFAULT 'staff' CHECK (channel IN ('staff', 'email', 'whatsapp', 'phone', 'portal')),
  comment          text CHECK (comment IS NULL OR char_length(comment) <= 1000),
  state            text NOT NULL DEFAULT 'pending'
                   CHECK (state IN ('pending', 'needs_info', 'approved', 'rejected', 'withdrawn', 'revoked')),
  state_reason     text CHECK (state_reason IS NULL OR char_length(state_reason) <= 500),
  created_by       uuid NOT NULL REFERENCES users(id),
  decided_by       uuid REFERENCES users(id),
  decided_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
-- No second live request for the same employer and candidate: the existing one is shown instead.
CREATE UNIQUE INDEX employer_requests_one_live ON employer_requests (employer_id, candidate_id)
  WHERE state IN ('pending', 'needs_info', 'approved');
CREATE INDEX employer_requests_state_idx ON employer_requests (state, created_at DESC);
CREATE INDEX employer_requests_candidate_idx ON employer_requests (candidate_id);
CREATE TRIGGER employer_requests_touch BEFORE UPDATE ON employer_requests FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE employer_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_requests FORCE ROW LEVEL SECURITY;
-- Seen by whoever may see requests AND the candidate; nobody writes directly.
CREATE POLICY employer_requests_select ON employer_requests FOR SELECT TO gb_app
  USING (gb.has_perm_any('employer_request:view') AND gb.candidate_scope('candidate:view', candidate_id));
GRANT SELECT ON employer_requests TO gb_app;

-- Append-only history of every state change.
CREATE TABLE employer_request_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id  uuid NOT NULL REFERENCES employer_requests(id),
  from_state  text,
  to_state    text NOT NULL,
  reason      text,
  actor_id    uuid NOT NULL REFERENCES users(id),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX employer_request_events_idx ON employer_request_events (request_id, at);
CREATE TRIGGER employer_request_events_append_only BEFORE UPDATE OR DELETE ON employer_request_events
  FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE employer_request_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_request_events FORCE ROW LEVEL SECURITY;
CREATE POLICY employer_request_events_select ON employer_request_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM employer_requests r WHERE r.id = request_id));
GRANT SELECT ON employer_request_events TO gb_app;

-- ───────────── reservations: at most one active per candidate ─────────────
CREATE TABLE candidate_reservations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  uuid NOT NULL REFERENCES candidates(id),
  request_id    uuid NOT NULL REFERENCES employer_requests(id),
  employer_id   uuid NOT NULL REFERENCES employers(id),
  starts_at     timestamptz NOT NULL DEFAULT now(),
  ends_at       timestamptz NOT NULL,
  state         text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released', 'expired')),
  created_by    uuid NOT NULL REFERENCES users(id),
  ended_by      uuid REFERENCES users(id),
  ended_at      timestamptz,
  end_reason    text,
  CHECK (ends_at > starts_at)
);
CREATE UNIQUE INDEX candidate_reservations_one_active ON candidate_reservations (candidate_id) WHERE state = 'active';
CREATE INDEX candidate_reservations_request_idx ON candidate_reservations (request_id);
ALTER TABLE candidate_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY candidate_reservations_select ON candidate_reservations FOR SELECT TO gb_app
  USING (gb.candidate_scope('candidate:view', candidate_id));
GRANT SELECT ON candidate_reservations TO gb_app;

-- ───────────── what the employer may see: name and professional details by default; identity items one by one ─────────────
CREATE TABLE employer_access_grants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id    uuid NOT NULL REFERENCES employer_requests(id),
  employer_id   uuid NOT NULL REFERENCES employers(id),
  candidate_id  uuid NOT NULL REFERENCES candidates(id),
  fields        text[] NOT NULL DEFAULT ARRAY['name', 'professional']
                CHECK (fields <@ ARRAY['name', 'professional', 'passport', 'birth', 'contact']::text[] AND cardinality(fields) > 0),
  granted_by    uuid NOT NULL REFERENCES users(id),
  granted_at    timestamptz NOT NULL DEFAULT now(),
  revoked_by    uuid REFERENCES users(id),
  revoked_at    timestamptz,
  revoke_reason text,
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE UNIQUE INDEX employer_access_one_live ON employer_access_grants (employer_id, candidate_id) WHERE revoked_at IS NULL;
ALTER TABLE employer_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_access_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY employer_access_grants_select ON employer_access_grants FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM employer_requests r WHERE r.id = request_id));
GRANT SELECT ON employer_access_grants TO gb_app;

-- Lapsed reservations stop counting as soon as anyone looks (no background job needed for correctness).
CREATE FUNCTION gb.expire_reservations(p_candidate uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE candidate_reservations SET state = 'expired', ended_at = ends_at, end_reason = 'period ended'
   WHERE candidate_id = p_candidate AND state = 'active' AND ends_at <= now()
$$;
REVOKE ALL ON FUNCTION gb.expire_reservations(uuid) FROM PUBLIC;

CREATE FUNCTION gb.request_event(p_request uuid, p_from text, p_to text, p_reason text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  INSERT INTO employer_request_events (request_id, from_state, to_state, reason, actor_id)
  VALUES (p_request, p_from, p_to, nullif(btrim(p_reason), ''), gb.actor_id());
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'employer_request.' || p_to, 'employer_request', p_request,
          jsonb_build_object('from', p_from, 'reason', nullif(btrim(p_reason), '')));
$$;
REVOKE ALL ON FUNCTION gb.request_event(uuid, text, text, text) FROM PUBLIC;

-- ───────────── create ─────────────
CREATE FUNCTION gb.create_employer_request(
  p_employer uuid, p_candidate uuid, p_job uuid, p_contact text, p_channel text, p_comment text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('employer_request:create') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) OR c.merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
  END IF;
  IF c.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'archived' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM employers e WHERE e.id = p_employer AND e.legal_entity_id = c.legal_entity_id AND e.status = 'active'
                   AND gb.has_scope('employer:view', e.legal_entity_id, NULL, NULL, NULL, e.creator_user_id, e.id, 'employer')) THEN
    RAISE EXCEPTION 'employer not available' USING ERRCODE = 'P0001', HINT = 'rule.request_employer';
  END IF;
  IF p_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = p_job AND j.employer_id = p_employer) THEN
    RAISE EXCEPTION 'job belongs to another employer' USING ERRCODE = 'P0001', HINT = 'rule.request_job';
  END IF;
  SELECT r.id INTO v_id FROM employer_requests r
   WHERE r.employer_id = p_employer AND r.candidate_id = p_candidate AND r.state IN ('pending', 'needs_info', 'approved');
  IF v_id IS NOT NULL THEN
    RAISE EXCEPTION 'a live request exists' USING ERRCODE = 'P0001', HINT = 'rule.request_exists', DETAIL = v_id::text;
  END IF;
  INSERT INTO employer_requests (legal_entity_id, employer_id, candidate_id, job_id, contact_name, channel, comment, created_by)
  VALUES (c.legal_entity_id, p_employer, p_candidate, p_job, nullif(btrim(p_contact), ''), coalesce(p_channel, 'staff'),
          nullif(btrim(p_comment), ''), gb.actor_id())
  RETURNING id INTO v_id;
  PERFORM gb.request_event(v_id, NULL, 'pending', NULL);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_employer_request(uuid, uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_employer_request(uuid, uuid, uuid, text, text, text) TO gb_app;

-- ───────────── decide: approve (owner: reservation:approve), reject, needs_info, withdraw ─────────────
CREATE FUNCTION gb.decide_employer_request(
  p_request uuid, p_version integer, p_action text, p_reason text, p_days integer, p_fields text[]
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests; v_other record; v_to text;
BEGIN
  SELECT * INTO r FROM employer_requests WHERE id = p_request;
  IF NOT FOUND OR NOT gb.has_perm_any('employer_request:view') OR NOT gb.candidate_scope('candidate:view', r.candidate_id) THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002';
  END IF;
  -- Approving reserves the candidate: lock the CANDIDATE first so two employers' approvals serialize (T20).
  PERFORM 1 FROM candidates WHERE id = r.candidate_id FOR UPDATE;
  SELECT * INTO r FROM employer_requests WHERE id = p_request FOR UPDATE;
  IF r.version <> p_version THEN
    RAISE EXCEPTION 'the request changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = r.version::text;
  END IF;
  v_to := CASE p_action WHEN 'approve' THEN 'approved' WHEN 'reject' THEN 'rejected' WHEN 'needs_info' THEN 'needs_info'
                        WHEN 'withdraw' THEN 'withdrawn' END;
  IF v_to IS NULL THEN RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023'; END IF;
  IF p_action IN ('approve', 'reject') AND NOT gb.actor_is_owner() THEN
    RAISE EXCEPTION 'approval is the office decision' USING ERRCODE = '42501';
  END IF;
  IF p_action IN ('needs_info', 'withdraw') AND NOT gb.has_perm_any('employer_request:update') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF r.state NOT IN ('pending', 'needs_info') OR (p_action = 'needs_info' AND r.state = 'needs_info') THEN
    RAISE EXCEPTION 'not open' USING ERRCODE = 'P0001', HINT = 'rule.request_not_open';
  END IF;
  IF p_action IN ('reject', 'needs_info', 'withdraw') AND (p_reason IS NULL OR length(btrim(p_reason)) < 3) THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.request_reason';
  END IF;
  IF p_action = 'approve' THEN
    IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 180 THEN
      RAISE EXCEPTION 'reservation period' USING ERRCODE = 'P0001', HINT = 'rule.reservation_days';
    END IF;
    IF EXISTS (SELECT 1 FROM candidates c WHERE c.id = r.candidate_id AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL)) THEN
      RAISE EXCEPTION 'archived' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived';
    END IF;
    PERFORM gb.expire_reservations(r.candidate_id);
    SELECT x.ends_at, e.name INTO v_other FROM candidate_reservations x JOIN employers e ON e.id = x.employer_id
     WHERE x.candidate_id = r.candidate_id AND x.state = 'active';
    IF FOUND THEN
      RAISE EXCEPTION 'reserved' USING ERRCODE = 'P0001', HINT = 'rule.candidate_reserved',
        DETAIL = json_build_object('employer', v_other.name, 'until', v_other.ends_at)::text;
    END IF;
    INSERT INTO candidate_reservations (candidate_id, request_id, employer_id, ends_at, created_by)
    VALUES (r.candidate_id, r.id, r.employer_id, now() + make_interval(days => p_days), gb.actor_id());
    INSERT INTO employer_access_grants (request_id, employer_id, candidate_id, fields, granted_by)
    VALUES (r.id, r.employer_id, r.candidate_id, coalesce(p_fields, ARRAY['name', 'professional']), gb.actor_id());
  END IF;
  UPDATE employer_requests SET state = v_to, state_reason = nullif(btrim(p_reason), ''),
         decided_by = CASE WHEN p_action IN ('approve', 'reject') THEN gb.actor_id() ELSE decided_by END,
         decided_at = CASE WHEN p_action IN ('approve', 'reject') THEN now() ELSE decided_at END
   WHERE id = p_request;
  PERFORM gb.request_event(p_request, r.state, v_to, p_reason);
END $$;
REVOKE ALL ON FUNCTION gb.decide_employer_request(uuid, integer, text, text, integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.decide_employer_request(uuid, integer, text, text, integer, text[]) TO gb_app;

-- ───────────── revoke / restore access (owner) ─────────────
-- Revoking ends the employer's grant and the reservation; the candidate, the request and the history stay inside.
CREATE FUNCTION gb.revoke_employer_access(p_request uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner revokes access' USING ERRCODE = '42501'; END IF;
  SELECT * INTO r FROM employer_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002'; END IF;
  IF r.state = 'revoked' THEN RETURN; END IF;                   -- a repeat changes nothing
  IF r.state <> 'approved' THEN RAISE EXCEPTION 'not approved' USING ERRCODE = 'P0001', HINT = 'rule.request_not_approved'; END IF;
  UPDATE employer_access_grants SET revoked_by = gb.actor_id(), revoked_at = now(), revoke_reason = nullif(btrim(p_reason), '')
   WHERE request_id = p_request AND revoked_at IS NULL;
  UPDATE candidate_reservations SET state = 'released', ended_by = gb.actor_id(), ended_at = now(), end_reason = 'access revoked'
   WHERE request_id = p_request AND state = 'active';
  UPDATE employer_requests SET state = 'revoked', state_reason = nullif(btrim(p_reason), '') WHERE id = p_request;
  PERFORM gb.request_event(p_request, 'approved', 'revoked', p_reason);
END $$;
REVOKE ALL ON FUNCTION gb.revoke_employer_access(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.revoke_employer_access(uuid, text) TO gb_app;

-- Restoring is explicit and recorded: a NEW grant; the reservation comes back only if the candidate is free.
CREATE FUNCTION gb.restore_employer_access(p_request uuid, p_reason text, p_days integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r employer_requests; g employer_access_grants; v_reserved boolean := false;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner restores access' USING ERRCODE = '42501'; END IF;
  SELECT * INTO r FROM employer_requests WHERE id = p_request;
  IF NOT FOUND THEN RAISE EXCEPTION 'request not found' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM candidates WHERE id = r.candidate_id FOR UPDATE;
  SELECT * INTO r FROM employer_requests WHERE id = p_request FOR UPDATE;
  IF r.state <> 'revoked' THEN RAISE EXCEPTION 'not revoked' USING ERRCODE = 'P0001', HINT = 'rule.request_not_revoked'; END IF;
  IF EXISTS (SELECT 1 FROM employer_requests x WHERE x.employer_id = r.employer_id AND x.candidate_id = r.candidate_id
               AND x.id <> r.id AND x.state IN ('pending', 'needs_info', 'approved')) THEN
    RAISE EXCEPTION 'a newer request exists' USING ERRCODE = 'P0001', HINT = 'rule.request_exists';
  END IF;
  SELECT * INTO g FROM employer_access_grants WHERE request_id = p_request ORDER BY granted_at DESC LIMIT 1;
  INSERT INTO employer_access_grants (request_id, employer_id, candidate_id, fields, granted_by)
  VALUES (r.id, r.employer_id, r.candidate_id, coalesce(g.fields, ARRAY['name', 'professional']), gb.actor_id());
  PERFORM gb.expire_reservations(r.candidate_id);
  IF p_days BETWEEN 1 AND 180 AND NOT EXISTS (SELECT 1 FROM candidate_reservations x WHERE x.candidate_id = r.candidate_id AND x.state = 'active') THEN
    INSERT INTO candidate_reservations (candidate_id, request_id, employer_id, ends_at, created_by)
    VALUES (r.candidate_id, r.id, r.employer_id, now() + make_interval(days => p_days), gb.actor_id());
    v_reserved := true;
  END IF;
  UPDATE employer_requests SET state = 'approved', state_reason = nullif(btrim(p_reason), '') WHERE id = p_request;
  PERFORM gb.request_event(p_request, 'revoked', 'approved', coalesce(nullif(btrim(p_reason), ''), 'access restored'));
  RETURN v_reserved;
END $$;
REVOKE ALL ON FUNCTION gb.restore_employer_access(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.restore_employer_access(uuid, text, integer) TO gb_app;

-- Ending a reservation early without revoking access (e.g. the employer chose someone else).
CREATE FUNCTION gb.release_reservation(p_candidate uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_req uuid;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner releases reservations' USING ERRCODE = '42501'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.request_reason';
  END IF;
  UPDATE candidate_reservations SET state = 'released', ended_by = gb.actor_id(), ended_at = now(), end_reason = btrim(p_reason)
   WHERE candidate_id = p_candidate AND state = 'active' RETURNING request_id INTO v_req;
  IF v_req IS NULL THEN RAISE EXCEPTION 'no active reservation' USING ERRCODE = 'P0001', HINT = 'rule.no_reservation'; END IF;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'reservation.released', 'candidate', p_candidate, jsonb_build_object('request', v_req, 'reason', btrim(p_reason)));
END $$;
REVOKE ALL ON FUNCTION gb.release_reservation(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.release_reservation(uuid, text) TO gb_app;

-- Availability for a visible candidate: available / reserved (by whom, until when) / unavailable (archived or merged).
CREATE FUNCTION gb.candidate_availability(p_candidate uuid)
RETURNS TABLE (state text, employer_name text, request_id uuid, until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.candidate_scope('candidate:view', p_candidate) THEN RETURN; END IF;
  PERFORM gb.expire_reservations(p_candidate);
  IF EXISTS (SELECT 1 FROM candidates c WHERE c.id = p_candidate AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL)) THEN
    RETURN QUERY SELECT 'unavailable'::text, NULL::text, NULL::uuid, NULL::timestamptz; RETURN;
  END IF;
  RETURN QUERY
    SELECT 'reserved'::text, e.name, x.request_id, x.ends_at FROM candidate_reservations x JOIN employers e ON e.id = x.employer_id
     WHERE x.candidate_id = p_candidate AND x.state = 'active';
  IF NOT FOUND THEN RETURN QUERY SELECT 'available'::text, NULL::text, NULL::uuid, NULL::timestamptz; END IF;
END $$;
REVOKE ALL ON FUNCTION gb.candidate_availability(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_availability(uuid) TO gb_app;
