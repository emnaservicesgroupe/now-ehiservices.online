-- 0045_candidate_consent: a candidate's explicit, recorded consent to share their profile with one employer (owner decision D-45, 2026-12-12).
-- Additive. Nothing is deleted or rewritten; rows that exist before this migration are untouched.
--
-- Rules kept here, not on the screen:
--   * No link can be made for a candidate without a live consent for THAT employer. Live = not withdrawn and not expired.
--   * The consent says what may be shown: the photo and the personal contact details are separate yes/no scopes (default: no contact details).
--     The shared page never carries a passport or identity-document number whatever the scope says.
--   * Consent is checked every time a link is used, not only when it is made. Withdrawing it ends the candidate's presence on every live link
--     of that employer at once (page, photo, requests, selection, document upload), and ends any approved access/reservation of that employer.
--   * Withdrawal is recorded with who, when and why. Consent rows are never deleted or edited in place except to withdraw.

CREATE TABLE candidate_consents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id    uuid NOT NULL REFERENCES legal_entities(id),
  candidate_id       uuid NOT NULL REFERENCES candidates(id),
  employer_id        uuid NOT NULL REFERENCES employers(id),
  given_on           date NOT NULL CHECK (given_on >= DATE '2000-01-01'),
  method             text NOT NULL CHECK (method IN ('signed_form', 'recorded_call', 'written_message', 'in_person')),
  share_photo        boolean NOT NULL DEFAULT true,
  share_contacts     boolean NOT NULL DEFAULT false,
  note               text CHECK (note IS NULL OR length(note) <= 1000),
  expires_on         date,
  recorded_by        uuid NOT NULL REFERENCES users(id),
  recorded_at        timestamptz NOT NULL DEFAULT now(),
  withdrawn_at       timestamptz,
  withdrawn_by       uuid REFERENCES users(id),
  withdrawal_reason  text CHECK (withdrawal_reason IS NULL OR length(withdrawal_reason) BETWEEN 3 AND 1000),
  CHECK ((withdrawn_at IS NULL) = (withdrawn_by IS NULL)),
  CHECK ((withdrawn_at IS NULL) = (withdrawal_reason IS NULL)),
  CHECK (expires_on IS NULL OR expires_on >= given_on)
);
-- One live consent per candidate and employer: to change the scope, withdraw and record again (both stay in the history).
CREATE UNIQUE INDEX candidate_consents_one_live ON candidate_consents (candidate_id, employer_id) WHERE withdrawn_at IS NULL;
CREATE INDEX candidate_consents_candidate ON candidate_consents (candidate_id, recorded_at DESC);

CREATE FUNCTION gb.consent_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'consent records are kept' USING ERRCODE = '42501'; END IF;
  -- the only change a row may ever undergo is its withdrawal, once
  IF OLD.withdrawn_at IS NOT NULL
     OR NEW.id <> OLD.id OR NEW.candidate_id <> OLD.candidate_id OR NEW.employer_id <> OLD.employer_id OR NEW.legal_entity_id <> OLD.legal_entity_id
     OR NEW.given_on <> OLD.given_on OR NEW.method <> OLD.method OR NEW.share_photo <> OLD.share_photo OR NEW.share_contacts <> OLD.share_contacts
     OR NEW.note IS DISTINCT FROM OLD.note OR NEW.expires_on IS DISTINCT FROM OLD.expires_on
     OR NEW.recorded_by <> OLD.recorded_by OR NEW.recorded_at <> OLD.recorded_at THEN
    RAISE EXCEPTION 'a consent record cannot be changed, only withdrawn' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidate_consents_guard BEFORE UPDATE OR DELETE ON candidate_consents FOR EACH ROW EXECUTE FUNCTION gb.consent_immutable();

ALTER TABLE candidate_consents ENABLE ROW LEVEL SECURITY; ALTER TABLE candidate_consents FORCE ROW LEVEL SECURITY;
-- Staff read the consents of the candidates they may see; every write goes through the functions below.
CREATE POLICY candidate_consents_select ON candidate_consents FOR SELECT TO gb_app USING (gb.candidate_scope('candidate:view', candidate_id));
GRANT SELECT ON candidate_consents TO gb_app;

-- Is there a live consent from this candidate for this employer? (used by every door of a link)
CREATE FUNCTION gb.consent_live(p_candidate uuid, p_employer uuid) RETURNS candidate_consents
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.* FROM candidate_consents c
   WHERE c.candidate_id = p_candidate AND c.employer_id = p_employer AND c.withdrawn_at IS NULL
     AND (c.expires_on IS NULL OR c.expires_on >= current_date)
$$;
REVOKE ALL ON FUNCTION gb.consent_live(uuid, uuid) FROM PUBLIC;

-- ── record ──────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.record_candidate_consent(p_candidate uuid, p_employer uuid, p_given_on date, p_method text, p_photo boolean,
                                            p_contacts boolean, p_note text, p_expires date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; e employers; v_id uuid;
BEGIN
  IF gb.actor_id() IS NULL OR NOT gb.actor_active() THEN RAISE EXCEPTION 'no actor' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM candidates WHERE id = p_candidate AND archived_at IS NULL AND merged_into IS NULL;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:share', p_candidate) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO e FROM employers WHERE id = p_employer;
  IF NOT FOUND OR e.legal_entity_id <> c.legal_entity_id
     OR NOT gb.has_scope('employer:view', e.legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, e.creator_user_id, e.id, 'employer') THEN
    RAISE EXCEPTION 'employer not found' USING ERRCODE = 'P0002';
  END IF;
  IF p_given_on IS NULL OR p_given_on > current_date THEN RAISE EXCEPTION 'bad date' USING ERRCODE = 'P0001', HINT = 'rule.consent_date'; END IF;
  IF p_expires IS NOT NULL AND p_expires < current_date THEN RAISE EXCEPTION 'already expired' USING ERRCODE = 'P0001', HINT = 'rule.consent_expiry'; END IF;
  IF EXISTS (SELECT 1 FROM candidate_consents WHERE candidate_id = p_candidate AND employer_id = p_employer AND withdrawn_at IS NULL
                AND (expires_on IS NULL OR expires_on >= current_date)) THEN
    RAISE EXCEPTION 'already recorded' USING ERRCODE = 'P0001', HINT = 'rule.consent_exists';
  END IF;
  -- an expired but never-withdrawn row would block the unique index: close it first, with a plain reason
  UPDATE candidate_consents SET withdrawn_at = now(), withdrawn_by = gb.actor_id(), withdrawal_reason = 'expired; replaced by a new consent'
   WHERE candidate_id = p_candidate AND employer_id = p_employer AND withdrawn_at IS NULL;
  INSERT INTO candidate_consents (legal_entity_id, candidate_id, employer_id, given_on, method, share_photo, share_contacts, note, expires_on, recorded_by)
  VALUES (c.legal_entity_id, p_candidate, p_employer, p_given_on, p_method, coalesce(p_photo, true), coalesce(p_contacts, false),
          nullif(btrim(coalesce(p_note, '')), ''), p_expires, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- ── withdraw: ends the candidate's presence on this employer's links and any approved access, now ────────────────────
CREATE FUNCTION gb.withdraw_candidate_consent(p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE k candidate_consents; r record;
BEGIN
  IF gb.actor_id() IS NULL OR NOT gb.actor_active() THEN RAISE EXCEPTION 'no actor' USING ERRCODE = '42501'; END IF;
  SELECT * INTO k FROM candidate_consents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', k.candidate_id) THEN RAISE EXCEPTION 'consent not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:share', k.candidate_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF k.withdrawn_at IS NOT NULL THEN RETURN; END IF;                       -- a repeat changes nothing
  IF length(btrim(coalesce(p_reason, ''))) < 3 THEN RAISE EXCEPTION 'reason needed' USING ERRCODE = 'P0001', HINT = 'rule.consent_reason'; END IF;
  UPDATE candidate_consents SET withdrawn_at = now(), withdrawn_by = gb.actor_id(), withdrawal_reason = btrim(p_reason) WHERE id = p_id;
  -- Approved access and reservations of this employer for this candidate end with the consent (the requests and their history stay).
  FOR r IN SELECT id FROM employer_requests WHERE employer_id = k.employer_id AND candidate_id = k.candidate_id AND state = 'approved' LOOP
    UPDATE employer_access_grants SET revoked_by = gb.actor_id(), revoked_at = now(), revoke_reason = 'candidate withdrew consent'
     WHERE request_id = r.id AND revoked_at IS NULL;
    UPDATE candidate_reservations SET state = 'released', ended_by = gb.actor_id(), ended_at = now(), end_reason = 'candidate withdrew consent'
     WHERE request_id = r.id AND state = 'active';
    UPDATE employer_requests SET state = 'revoked', state_reason = 'candidate withdrew consent' WHERE id = r.id;
    PERFORM gb.request_event(r.id, 'approved', 'revoked', 'candidate withdrew consent');
  END LOOP;
END $$;

-- Which of these candidates have no live consent for this employer? (so the screen can name them)
CREATE FUNCTION gb.share_consent_gaps(p_employer uuid, p_candidates uuid[]) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(array_agg(x), ARRAY[]::uuid[])
    FROM unnest(p_candidates) x
   WHERE gb.candidate_scope('candidate:view', x) AND (gb.consent_live(x, p_employer)).id IS NULL
$$;

REVOKE ALL ON FUNCTION gb.record_candidate_consent(uuid, uuid, date, text, boolean, boolean, text, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION gb.withdraw_candidate_consent(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION gb.share_consent_gaps(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.record_candidate_consent(uuid, uuid, date, text, boolean, boolean, text, date) TO gb_app;
GRANT EXECUTE ON FUNCTION gb.withdraw_candidate_consent(uuid, text) TO gb_app;
GRANT EXECUTE ON FUNCTION gb.share_consent_gaps(uuid, uuid[]) TO gb_app;

-- ── the doors of a link now ask for consent every time ───────────────────────────────────────────────────────────────
-- A candidate with no live consent is simply absent: the page, the photo, the request list, the selection and the file upload all
-- answer "not found" for them, exactly as for an archived person.

CREATE OR REPLACE FUNCTION gb.create_candidate_share(p_entity uuid, p_employer uuid, p_candidates uuid[], p_hide boolean, p_note text,
                                                     p_days integer, p_token_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; v_emp employers; c uuid; n integer := 0;
BEGIN
  IF gb.actor_id() IS NULL THEN RAISE EXCEPTION 'no actor' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_emp FROM employers WHERE id = p_employer;
  IF NOT FOUND OR v_emp.legal_entity_id <> p_entity
     OR NOT gb.has_scope('employer:view', v_emp.legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, v_emp.creator_user_id, v_emp.id, 'employer') THEN
    RAISE EXCEPTION 'employer not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_emp.status <> 'active' THEN RAISE EXCEPTION 'inactive employer' USING ERRCODE = 'P0001', HINT = 'rule.share_employer_inactive'; END IF;
  IF coalesce(array_length(p_candidates, 1), 0) NOT BETWEEN 1 AND 20 OR (SELECT count(DISTINCT x) FROM unnest(p_candidates) x) <> array_length(p_candidates, 1) THEN
    RAISE EXCEPTION 'bad list' USING ERRCODE = 'P0001', HINT = 'rule.share_count';
  END IF;
  IF p_days NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'bad days' USING ERRCODE = 'P0001', HINT = 'rule.share_days'; END IF;
  FOREACH c IN ARRAY p_candidates LOOP
    IF NOT EXISTS (SELECT 1 FROM candidates WHERE id = c AND legal_entity_id = p_entity AND archived_at IS NULL AND merged_into IS NULL)
       OR NOT gb.candidate_scope('candidate:view', c) THEN
      RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT gb.candidate_scope('candidate:share', c) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  END LOOP;
  -- D-45: nobody goes into a link without that person's recorded consent for this employer
  IF cardinality(gb.share_consent_gaps(p_employer, p_candidates)) > 0 THEN
    RAISE EXCEPTION 'consent missing' USING ERRCODE = 'P0001', HINT = 'rule.consent_missing';
  END IF;
  INSERT INTO candidate_shares (legal_entity_id, employer_id, token_hash, hide_contacts, note, expires_at, created_by)
  VALUES (p_entity, p_employer, p_token_hash, coalesce(p_hide, true), nullif(btrim(coalesce(p_note, '')), ''), now() + make_interval(days => p_days), gb.actor_id())
  RETURNING id INTO v_id;
  FOREACH c IN ARRAY p_candidates LOOP
    n := n + 1;
    INSERT INTO candidate_share_items (share_id, candidate_id, position) VALUES (v_id, c, n);
  END LOOP;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION gb.open_candidate_share(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; v_out jsonb;
BEGIN
  s := gb.portal_share(p_token_hash); -- a live link of an active employer, or nothing
  IF s.id IS NULL THEN RETURN NULL; END IF;
  INSERT INTO candidate_share_views (share_id) VALUES (s.id);
  SELECT jsonb_build_object(
    'company', (SELECT le.name FROM legal_entities le WHERE le.id = s.legal_entity_id),
    'entityId', s.legal_entity_id,
    'employer', (SELECT e.name FROM employers e WHERE e.id = s.employer_id),
    'note', s.note, 'expiresAt', s.expires_at, 'hideContacts', s.hide_contacts,
    'candidates', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'fileNo', c.file_no, 'givenNames', c.given_names, 'familyName', c.family_name, 'sex', c.sex,
        'age', CASE WHEN c.date_of_birth IS NULL THEN NULL ELSE extract(year FROM age(current_date, c.date_of_birth))::int END,
        'nationality', c.nationality, 'profession', c.profession, 'destinationCountry', c.destination_country,
        'passportValidUntil', c.passport_expiry,
        'hasPhoto', k.share_photo AND EXISTS (SELECT 1 FROM candidate_photos p WHERE p.candidate_id = c.id),
        'contacts', CASE WHEN s.hide_contacts OR NOT k.share_contacts THEN NULL ELSE (
          SELECT jsonb_agg(jsonb_build_object('kind', ct.kind, 'value', ct.value_raw) ORDER BY ct.kind, ct.is_primary DESC)
            FROM candidate_contacts ct WHERE ct.candidate_id = c.id AND ct.archived_at IS NULL AND ct.scope = 'personal') END
      ) ORDER BY i.position)
      FROM candidate_share_items i
      JOIN candidates c ON c.id = i.candidate_id
      JOIN LATERAL (SELECT * FROM gb.consent_live(c.id, s.employer_id)) k ON k.id IS NOT NULL
     WHERE i.share_id = s.id AND c.archived_at IS NULL AND c.merged_into IS NULL), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION gb.candidate_share_thumb(p_token_hash text, p_candidate uuid) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.thumb FROM candidate_shares s
    JOIN employers e ON e.id = s.employer_id AND e.status = 'active'
    JOIN candidate_share_items i ON i.share_id = s.id AND i.candidate_id = p_candidate
    JOIN candidates c ON c.id = p_candidate AND c.archived_at IS NULL AND c.merged_into IS NULL
    JOIN LATERAL (SELECT * FROM gb.consent_live(p_candidate, s.employer_id)) k ON k.id IS NOT NULL AND k.share_photo
    JOIN candidate_photos p ON p.candidate_id = p_candidate
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
   ORDER BY p.uploaded_at DESC, p.id DESC
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION gb.portal_requests(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares;
BEGIN
  s := gb.portal_share(p_token_hash);
  IF s.id IS NULL THEN RETURN NULL; END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', r.id, 'candidateId', r.candidate_id, 'state', r.state, 'createdAt', r.created_at,
      'canUpload', r.state = 'approved' AND EXISTS (SELECT 1 FROM employer_access_grants g WHERE g.request_id = r.id AND g.revoked_at IS NULL),
      'documents', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'id', d.id, 'kind', d.kind, 'version', d.version_no, 'fileName', d.file_name, 'uploadedAt', d.uploaded_at,
          'review', CASE WHEN d.scan_state = 'blocked' THEN 'blocked' ELSE d.review_state END) ORDER BY d.kind, d.version_no DESC)
        FROM employer_documents d WHERE d.request_id = r.id), '[]'::jsonb)
    ) ORDER BY r.created_at)
    FROM employer_requests r
   WHERE r.employer_id = s.employer_id
     AND r.candidate_id IN (SELECT i.candidate_id FROM candidate_share_items i WHERE i.share_id = s.id)
     AND (gb.consent_live(r.candidate_id, s.employer_id)).id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.id = r.candidate_id AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL))
     AND r.state IN ('pending', 'needs_info', 'approved', 'rejected')), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION gb.portal_select(p_token_hash text, p_candidate uuid, p_comment text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; c candidates; v_id uuid;
BEGIN
  s := gb.portal_share(p_token_hash);
  IF s.id IS NULL OR NOT EXISTS (SELECT 1 FROM candidate_share_items i WHERE i.share_id = s.id AND i.candidate_id = p_candidate)
     OR (gb.consent_live(p_candidate, s.employer_id)).id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT EXISTS (SELECT 1 FROM employers e WHERE e.id = s.employer_id AND e.status = 'active') THEN
    RAISE EXCEPTION 'employer not available' USING ERRCODE = 'P0001', HINT = 'rule.share_employer_inactive';
  END IF;
  SELECT r.id INTO v_id FROM employer_requests r
   WHERE r.employer_id = s.employer_id AND r.candidate_id = p_candidate AND r.state IN ('pending', 'needs_info', 'approved');
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  INSERT INTO employer_requests (legal_entity_id, employer_id, candidate_id, channel, comment, created_by)
  VALUES (c.legal_entity_id, s.employer_id, p_candidate, 'portal', nullif(btrim(left(p_comment, 1000)), ''), s.created_by)
  RETURNING id INTO v_id;
  INSERT INTO employer_request_events (request_id, from_state, to_state, reason, actor_id)
  VALUES (v_id, NULL, 'pending', 'selected by the employer through a shared link', s.created_by);
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (s.created_by, 'employer_request.pending', 'employer_request', v_id, jsonb_build_object('via', 'portal', 'share', s.id));
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION gb.portal_add_document(
  p_token_hash text, p_request uuid, p_kind text, p_file_name text, p_content_type text, p_sha256 text, p_data bytea,
  p_scan_state text, p_scan_note text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; r employer_requests; v_prev employer_documents; v_id uuid;
BEGIN
  s := gb.portal_share(p_token_hash);
  IF s.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO r FROM employer_requests WHERE id = p_request AND employer_id = s.employer_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM candidate_share_items i WHERE i.share_id = s.id AND i.candidate_id = r.candidate_id)
     OR (gb.consent_live(r.candidate_id, s.employer_id)).id IS NULL THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM candidates c WHERE c.id = r.candidate_id AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF r.state <> 'approved' OR NOT EXISTS (SELECT 1 FROM employer_access_grants g WHERE g.request_id = r.id AND g.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'no active access' USING ERRCODE = 'P0001', HINT = 'rule.document_no_access';
  END IF;
  IF p_kind NOT IN ('contract', 'visa', 'work_permit', 'other') THEN RAISE EXCEPTION 'bad kind' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_prev FROM employer_documents d WHERE d.request_id = p_request AND d.kind = p_kind ORDER BY d.version_no DESC LIMIT 1;
  INSERT INTO employer_documents (request_id, candidate_id, employer_id, kind, version_no, supersedes, file_name, content_type,
                                  byte_size, sha256, data, scan_state, scan_note, uploaded_by, uploaded_via)
  VALUES (r.id, r.candidate_id, r.employer_id, p_kind, coalesce(v_prev.version_no, 0) + 1, v_prev.id, p_file_name, p_content_type,
          octet_length(p_data), p_sha256, p_data, p_scan_state, p_scan_note, s.created_by, 'portal')
  RETURNING id INTO v_id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (s.created_by, CASE WHEN p_scan_state = 'blocked' THEN 'employer_document.blocked' ELSE 'employer_document.uploaded' END,
          'employer_document', v_id,
          jsonb_build_object('request', r.id, 'kind', p_kind, 'version', coalesce(v_prev.version_no, 0) + 1, 'via', 'portal', 'share', s.id));
  RETURN v_id;
END $$;
