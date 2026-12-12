-- 0043_candidate_portal: the candidate signs in with the FILE NUMBER and a short access code that staff issue, sees where the file stands
-- (the same page as the private tracking link) and sends the missing documents. Additive: new tables and functions; the only change to an
-- existing object is that gb.open_tracking now delegates to gb.tracking_overview (same output).
--
-- Rules, all enforced here:
--   * the access code is shown once; only a scrypt hash is stored (computed by the API); one live access per candidate; it expires (1-30 days);
--   * 5 wrong codes lock the access until staff issue a new one; every failure looks the same (no hint whether the file number exists);
--   * a sign-in gives a 30-minute opaque session token (only its SHA-256 is stored), never a staff token and never any staff permission;
--   * what a candidate uploads goes to a STAGING table. It never becomes a version of the file, and never replaces a verified document,
--     until staff with document:upload + document:review accept it; staff can reject it with a reason;
--   * the candidate sees only their own procedure, what they paid, what is missing and the state of their own uploads.

-- ───────────────────────── the tracking overview, factored out so the portal can reuse it (same JSON as before) ─────────────────────────
CREATE FUNCTION gb.tracking_overview(p_candidate uuid, p_expires timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; v_out jsonb;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object(
    'company', (SELECT le.name FROM legal_entities le WHERE le.id = c.legal_entity_id),
    'fileNo', c.file_no, 'givenNames', c.given_names, 'destinationCountry', c.destination_country, 'expiresAt', p_expires,
    'applications', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'employer', e.name, 'position', a.position, 'status', a.status, 'since', a.status_changed_at) ORDER BY a.is_primary DESC, a.status_changed_at DESC)
      FROM employer_applications a JOIN employers e ON e.id = a.employer_id
     WHERE a.candidate_id = c.id AND a.status NOT IN ('withdrawn', 'cancelled')), '[]'::jsonb),
    'services', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'number', o.number, 'name', s.name, 'country', s.country, 'paidBy', o.payer_kind,
        'money', CASE WHEN o.payer_kind <> 'candidate' THEN NULL ELSE (
          SELECT jsonb_build_object('price', o.agreed_price, 'currency', o.currency, 'paid', m.confirmed, 'waiting', m.pending,
                                    'remaining', greatest(o.agreed_price - m.confirmed, 0.00), 'paidInFull', m.confirmed >= o.agreed_price)
            FROM (SELECT coalesce(sum(CASE WHEN p.status = 'confirmed' THEN (CASE p.direction WHEN 'received' THEN p.amount ELSE -p.amount END) END), 0.00) AS confirmed,
                         coalesce(sum(CASE WHEN p.status = 'recorded' AND p.direction = 'received' THEN p.amount END), 0.00) AS pending
                    FROM payments p WHERE p.service_order_id = o.id) m) END,
        'documents', coalesce((SELECT jsonb_agg(jsonb_build_object('label', r.label, 'optional', r.optional, 'status',
            CASE
              WHEN r.doc_kind = 'photo' THEN CASE WHEN EXISTS (SELECT 1 FROM candidate_photos ph WHERE ph.candidate_id = c.id) THEN 'received' ELSE 'missing' END
              WHEN r.doc_kind IS NOT NULL THEN coalesce((
                SELECT CASE WHEN rv.status = 'rejected' THEN 'rejected' WHEN d.expires_on < current_date THEN 'expired' ELSE 'received' END
                  FROM candidate_documents d
                  LEFT JOIN LATERAL (SELECT x.status FROM candidate_document_reviews x WHERE x.document_id = d.id ORDER BY x.reviewed_at DESC, x.id DESC LIMIT 1) rv ON true
                 WHERE d.candidate_id = c.id AND d.kind = r.doc_kind ORDER BY d.version_no DESC LIMIT 1), 'missing')
              ELSE CASE WHEN (SELECT k.received FROM required_document_checks k WHERE k.service_order_id = o.id AND k.item_id = r.id
                               ORDER BY k.checked_at DESC, k.id DESC LIMIT 1) THEN 'received' ELSE 'missing' END
            END) ORDER BY r.position, r.label)
          FROM service_required_documents r WHERE r.service_id = o.service_id AND r.active), '[]'::jsonb)
      ) ORDER BY o.created_at)
      FROM service_orders o JOIN services s ON s.id = o.service_id
     WHERE o.candidate_id = c.id AND o.status = 'submitted'), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION gb.open_tracking(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE l candidate_tracking_links; v_out jsonb;
BEGIN
  SELECT * INTO l FROM candidate_tracking_links WHERE token_hash = p_token_hash AND revoked_at IS NULL AND expires_at > now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_out := gb.tracking_overview(l.candidate_id, l.expires_at);
  IF v_out IS NULL THEN RETURN NULL; END IF;
  INSERT INTO candidate_tracking_views (link_id) VALUES (l.id);
  RETURN v_out;
END $$;

-- ───────────────────────── tables ─────────────────────────
CREATE TABLE candidate_portal_access (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id    uuid NOT NULL REFERENCES candidates(id),
  code_hash       text NOT NULL CHECK (code_hash ~ '^scrypt[$][A-Za-z0-9_-]+[$][A-Za-z0-9_-]+$'),
  issued_by       uuid NOT NULL REFERENCES users(id),
  issued_at       timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_at       timestamptz,
  last_login_at   timestamptz,
  revoked_at      timestamptz,
  revoked_by      uuid REFERENCES users(id),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '31 days')
);
CREATE UNIQUE INDEX candidate_portal_access_one_live ON candidate_portal_access (candidate_id) WHERE revoked_at IS NULL;
CREATE TRIGGER candidate_portal_access_no_delete BEFORE DELETE ON candidate_portal_access FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_portal_access_no_truncate BEFORE TRUNCATE ON candidate_portal_access FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_portal_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_portal_access FORCE ROW LEVEL SECURITY;

CREATE TABLE candidate_portal_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  access_id    uuid NOT NULL REFERENCES candidate_portal_access(id),
  candidate_id uuid NOT NULL REFERENCES candidates(id),
  token_hash   text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '2 hours')
);
CREATE INDEX candidate_portal_sessions_access_idx ON candidate_portal_sessions (access_id);
CREATE TRIGGER candidate_portal_sessions_no_delete BEFORE DELETE ON candidate_portal_sessions FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_portal_sessions_no_truncate BEFORE TRUNCATE ON candidate_portal_sessions FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_portal_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_portal_sessions FORCE ROW LEVEL SECURITY;

CREATE TABLE candidate_portal_uploads (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  uuid NOT NULL REFERENCES candidates(id),
  kind          text NOT NULL CHECK (kind IN ('passport_scan','visa','residence_permit','national_id','driving_licence','cv','birth_certificate','diploma','experience_certificate','professional_certificate')),
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  byte_size     integer NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  original_name text NOT NULL CHECK (char_length(original_name) BETWEEN 1 AND 200),
  data          bytea NOT NULL,
  quality       jsonb,
  scan_result   text CHECK (scan_result IS NULL OR scan_result = 'clean'),
  scan_engine   text,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  reject_reason text CHECK (reject_reason IS NULL OR char_length(btrim(reject_reason)) BETWEEN 3 AND 500),
  document_id   uuid REFERENCES candidate_documents(id),
  CHECK (octet_length(data) = byte_size),
  CHECK ((status = 'pending') = (decided_by IS NULL)),
  CHECK (status <> 'rejected' OR reject_reason IS NOT NULL),
  CHECK (status <> 'accepted' OR document_id IS NOT NULL)
);
CREATE INDEX candidate_portal_uploads_candidate_idx ON candidate_portal_uploads (candidate_id, uploaded_at DESC);
CREATE INDEX candidate_portal_uploads_pending_idx ON candidate_portal_uploads (candidate_id) WHERE status = 'pending';
CREATE TRIGGER candidate_portal_uploads_no_delete BEFORE DELETE ON candidate_portal_uploads FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_portal_uploads_no_truncate BEFORE TRUNCATE ON candidate_portal_uploads FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_portal_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_portal_uploads FORCE ROW LEVEL SECURITY;
-- Staff read a staged file exactly as they would read a document of that candidate (document:view); nobody writes it directly.
CREATE POLICY candidate_portal_uploads_select ON candidate_portal_uploads FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id
    AND gb.has_scope('document:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')));
GRANT SELECT ON candidate_portal_uploads TO gb_app;

-- ───────────────────────── staff side ─────────────────────────
CREATE FUNCTION gb.portal_issue(p_candidate uuid, p_code_hash text, p_days integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; v_until timestamptz;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR c.merged_into IS NOT NULL OR NOT gb.candidate_scope('candidate:update', p_candidate) THEN
    RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
  END IF;
  IF c.archived_at IS NOT NULL THEN RAISE EXCEPTION 'archived' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived'; END IF;
  IF p_days IS NULL OR p_days < 1 OR p_days > 30 THEN RAISE EXCEPTION 'days' USING ERRCODE = 'P0001', HINT = 'rule.portal_days'; END IF;
  UPDATE candidate_portal_sessions SET revoked_at = now() WHERE revoked_at IS NULL
     AND access_id IN (SELECT id FROM candidate_portal_access WHERE candidate_id = p_candidate AND revoked_at IS NULL);
  UPDATE candidate_portal_access SET revoked_at = now(), revoked_by = gb.actor_id() WHERE candidate_id = p_candidate AND revoked_at IS NULL;
  v_until := now() + make_interval(days => p_days);
  INSERT INTO candidate_portal_access (candidate_id, code_hash, issued_by, expires_at) VALUES (p_candidate, p_code_hash, gb.actor_id(), v_until);
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'candidate.portal_access_issued', 'candidate', p_candidate, jsonb_build_object('days', p_days));
  RETURN v_until;
END $$;

CREATE FUNCTION gb.portal_revoke(p_candidate uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE candidate_portal_sessions SET revoked_at = now() WHERE revoked_at IS NULL
     AND access_id IN (SELECT id FROM candidate_portal_access WHERE candidate_id = p_candidate AND revoked_at IS NULL);
  UPDATE candidate_portal_access SET revoked_at = now(), revoked_by = gb.actor_id() WHERE candidate_id = p_candidate AND revoked_at IS NULL;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'candidate.portal_access_revoked', 'candidate', p_candidate, '{}'::jsonb);
END $$;

-- The candidate's current access for the staff card (never the code), plus the uploads waiting for a decision.
CREATE FUNCTION gb.portal_info(p_candidate uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN NOT gb.candidate_scope('candidate:view', p_candidate) THEN NULL ELSE (
    SELECT jsonb_build_object('issuedAt', a.issued_at, 'expiresAt', a.expires_at, 'expired', a.expires_at <= now(), 'locked', a.locked_at IS NOT NULL,
             'failedAttempts', a.failed_attempts, 'lastLoginAt', a.last_login_at,
             'issuedByName', (SELECT u.display_name FROM users u WHERE u.id = a.issued_by))
      FROM candidate_portal_access a WHERE a.candidate_id = p_candidate AND a.revoked_at IS NULL) END
$$;

-- Accepting or rejecting a staged file. The API inserts the new document version first (as the staff member, who needs document:upload) and passes its id.
CREATE FUNCTION gb.portal_decide_upload(p_upload uuid, p_accept boolean, p_reason text, p_document uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE u candidate_portal_uploads; c candidates;
BEGIN
  SELECT * INTO u FROM candidate_portal_uploads WHERE id = p_upload FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'upload not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO c FROM candidates WHERE id = u.candidate_id;
  IF NOT gb.has_scope('document:review', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate') THEN
    RAISE EXCEPTION 'upload not found' USING ERRCODE = 'P0002';
  END IF;
  IF u.status <> 'pending' THEN RAISE EXCEPTION 'already decided' USING ERRCODE = 'P0001', HINT = 'rule.portal_upload_decided'; END IF;
  IF p_accept AND (p_document IS NULL OR NOT EXISTS (SELECT 1 FROM candidate_documents d WHERE d.id = p_document AND d.candidate_id = u.candidate_id AND d.sha256 = u.sha256)) THEN
    RAISE EXCEPTION 'document missing' USING ERRCODE = 'P0001', HINT = 'rule.portal_upload_document';
  END IF;
  IF NOT p_accept AND (p_reason IS NULL OR char_length(btrim(p_reason)) < 3) THEN
    RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.portal_reject_reason';
  END IF;
  UPDATE candidate_portal_uploads SET status = CASE WHEN p_accept THEN 'accepted' ELSE 'rejected' END, decided_by = gb.actor_id(), decided_at = now(),
         reject_reason = CASE WHEN p_accept THEN NULL ELSE btrim(p_reason) END, document_id = CASE WHEN p_accept THEN p_document END WHERE id = p_upload;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), CASE WHEN p_accept THEN 'candidate.portal_upload_accepted' ELSE 'candidate.portal_upload_rejected' END, 'candidate', u.candidate_id,
          jsonb_build_object('uploadId', p_upload, 'kind', u.kind));
END $$;

-- ───────────────────────── the candidate's side (no staff identity: the access code is the credential) ─────────────────────────
-- The live accesses for a file number, with their hash, so the API can compare in constant time. 'usable' folds revoked/expired/locked together.
CREATE FUNCTION gb.portal_lookup(p_file_no text) RETURNS TABLE (access_id uuid, candidate_id uuid, code_hash text, usable boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT a.id, a.candidate_id, a.code_hash, (a.revoked_at IS NULL AND a.expires_at > now() AND a.locked_at IS NULL)
    FROM candidate_portal_access a JOIN candidates c ON c.id = a.candidate_id
   WHERE a.revoked_at IS NULL AND upper(btrim(c.file_no)) = upper(btrim(p_file_no)) AND c.archived_at IS NULL AND c.merged_into IS NULL
$$;

CREATE FUNCTION gb.portal_fail(p_access uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE candidate_portal_access SET failed_attempts = failed_attempts + 1,
         locked_at = CASE WHEN failed_attempts + 1 >= 5 THEN coalesce(locked_at, now()) ELSE locked_at END
   WHERE id = p_access AND revoked_at IS NULL
$$;

CREATE FUNCTION gb.portal_open(p_access uuid, p_token_hash text, p_minutes integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a candidate_portal_access; v_until timestamptz;
BEGIN
  SELECT * INTO a FROM candidate_portal_access WHERE id = p_access FOR UPDATE;
  IF NOT FOUND OR a.revoked_at IS NOT NULL OR a.expires_at <= now() OR a.locked_at IS NOT NULL THEN RAISE EXCEPTION 'closed' USING ERRCODE = 'P0001', HINT = 'rule.portal_closed'; END IF;
  IF p_minutes IS NULL OR p_minutes < 1 OR p_minutes > 60 THEN RAISE EXCEPTION 'minutes' USING ERRCODE = 'P0001', HINT = 'rule.portal_closed'; END IF;
  v_until := least(now() + make_interval(mins => p_minutes), a.expires_at);
  UPDATE candidate_portal_access SET failed_attempts = 0, last_login_at = now() WHERE id = p_access;
  INSERT INTO candidate_portal_sessions (access_id, candidate_id, token_hash, expires_at) VALUES (p_access, a.candidate_id, p_token_hash, v_until);
  RETURN v_until;
END $$;

CREATE FUNCTION gb.portal_close(p_token_hash text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE candidate_portal_sessions SET revoked_at = now() WHERE token_hash = p_token_hash AND revoked_at IS NULL
$$;

-- The candidate behind a live session (session open, access still live and not locked, candidate still active), else NULL.
CREATE FUNCTION gb.portal_session(p_token_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.candidate_id FROM candidate_portal_sessions s
    JOIN candidate_portal_access a ON a.id = s.access_id
    JOIN candidates c ON c.id = s.candidate_id
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
     AND a.revoked_at IS NULL AND a.expires_at > now() AND a.locked_at IS NULL AND c.archived_at IS NULL AND c.merged_into IS NULL
$$;

-- What the candidate sees: the tracking page plus what they can still send and the state of what they already sent.
CREATE FUNCTION gb.portal_overview(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_cand uuid := gb.portal_session(p_token_hash); v_exp timestamptz; v_out jsonb;
BEGIN
  IF v_cand IS NULL THEN RETURN NULL; END IF;
  SELECT s.expires_at INTO v_exp FROM candidate_portal_sessions s WHERE s.token_hash = p_token_hash;
  v_out := gb.tracking_overview(v_cand, v_exp);
  IF v_out IS NULL THEN RETURN NULL; END IF;
  RETURN v_out || jsonb_build_object(
    'uploadable', coalesce((
      SELECT jsonb_agg(jsonb_build_object('kind', x.doc_kind, 'label', x.label, 'status', x.st) ORDER BY x.label)
        FROM (SELECT DISTINCT ON (r.doc_kind) r.doc_kind, r.label,
                coalesce((SELECT CASE WHEN rv.status = 'rejected' THEN 'rejected' WHEN d.expires_on < current_date THEN 'expired' ELSE 'received' END
                            FROM candidate_documents d
                            LEFT JOIN LATERAL (SELECT y.status FROM candidate_document_reviews y WHERE y.document_id = d.id ORDER BY y.reviewed_at DESC, y.id DESC LIMIT 1) rv ON true
                           WHERE d.candidate_id = v_cand AND d.kind = r.doc_kind ORDER BY d.version_no DESC LIMIT 1), 'missing') AS st
                FROM service_orders o JOIN service_required_documents r ON r.service_id = o.service_id AND r.active
               WHERE o.candidate_id = v_cand AND o.status = 'submitted'
                 AND r.doc_kind IN ('passport_scan','visa','residence_permit','national_id','driving_licence','cv','birth_certificate','diploma','experience_certificate','professional_certificate')
               ORDER BY r.doc_kind, r.position) x
       WHERE x.st <> 'received'), '[]'::jsonb),
    'uploads', coalesce((
      SELECT jsonb_agg(jsonb_build_object('kind', u.kind, 'name', u.original_name, 'status', u.status, 'at', u.uploaded_at, 'reason', u.reject_reason) ORDER BY u.uploaded_at DESC)
        FROM (SELECT * FROM candidate_portal_uploads WHERE candidate_id = v_cand ORDER BY uploaded_at DESC LIMIT 30) u), '[]'::jsonb));
END $$;

-- Staging a file. The API has already checked its bytes (type from content, PDF rules, antivirus). At most 20 waiting at once and 30 a day per candidate;
-- the same file sent twice for the same kind while it waits changes nothing.
CREATE FUNCTION gb.portal_stage_upload(p_token_hash text, p_kind text, p_name text, p_type text, p_sha text, p_data bytea, p_quality jsonb, p_scan_engine text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_cand uuid := gb.portal_session(p_token_hash); v_id uuid;
BEGIN
  IF v_cand IS NULL THEN RAISE EXCEPTION 'closed' USING ERRCODE = 'P0001', HINT = 'rule.portal_closed'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('portal:' || v_cand::text, 0));
  SELECT id INTO v_id FROM candidate_portal_uploads WHERE candidate_id = v_cand AND kind = p_kind AND sha256 = p_sha AND status = 'pending';
  IF v_id IS NOT NULL THEN RETURN jsonb_build_object('id', v_id, 'replayed', true); END IF;
  IF (SELECT count(*) FROM candidate_portal_uploads WHERE candidate_id = v_cand AND status = 'pending') >= 20
     OR (SELECT count(*) FROM candidate_portal_uploads WHERE candidate_id = v_cand AND uploaded_at > now() - interval '1 day') >= 30 THEN
    RAISE EXCEPTION 'too many' USING ERRCODE = 'P0001', HINT = 'rule.portal_upload_limit';
  END IF;
  INSERT INTO candidate_portal_uploads (candidate_id, kind, content_type, byte_size, sha256, original_name, data, quality, scan_result, scan_engine)
  VALUES (v_cand, p_kind, p_type, octet_length(p_data), p_sha, p_name, p_data, p_quality, CASE WHEN p_scan_engine IS NULL THEN NULL ELSE 'clean' END, p_scan_engine)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'replayed', false);
END $$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.tracking_overview(uuid,timestamptz)', 'gb.portal_issue(uuid,text,integer)', 'gb.portal_revoke(uuid)', 'gb.portal_info(uuid)',
    'gb.portal_decide_upload(uuid,boolean,text,uuid)', 'gb.portal_lookup(text)', 'gb.portal_fail(uuid)', 'gb.portal_open(uuid,text,integer)',
    'gb.portal_close(text)', 'gb.portal_session(text)', 'gb.portal_overview(text)', 'gb.portal_stage_upload(text,text,text,text,text,bytea,jsonb,text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
