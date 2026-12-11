-- Employer portal (owner list 2026-12-11 item 11). The employer opens the secret link they were sent (item 9) and can:
--   * select a candidate: this makes a normal employer request (channel 'portal'), decided by the office as usual;
--   * follow the state of what they selected;
--   * once a request is approved and access is live, upload the contract, visa or work permit for that candidate.
-- No employer account: the link is the key, so every function first checks that the link is live and that the candidate
-- belongs to it. Unknown, expired and revoked links all answer the same. Work done through a link is recorded in the
-- history under the staff member who made the link, and marked as coming from the portal.

ALTER TABLE employer_documents ADD COLUMN uploaded_via text NOT NULL DEFAULT 'staff' CHECK (uploaded_via IN ('staff', 'portal'));
GRANT SELECT (uploaded_via) ON employer_documents TO gb_app;

-- The live share for a link, or NULL.
CREATE FUNCTION gb.portal_share(p_token_hash text) RETURNS candidate_shares
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT * FROM candidate_shares WHERE token_hash = p_token_hash AND revoked_at IS NULL AND expires_at > now()
$$;
REVOKE ALL ON FUNCTION gb.portal_share(text) FROM PUBLIC;

-- What the employer selected through this link and where each one stands, with the files they sent.
CREATE FUNCTION gb.portal_requests(p_token_hash text) RETURNS jsonb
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
     AND r.state IN ('pending', 'needs_info', 'approved', 'rejected')), '[]'::jsonb);
END $$;

-- Select a candidate from the link. Returns the request id (an existing live request is returned, never duplicated).
CREATE FUNCTION gb.portal_select(p_token_hash text, p_candidate uuid, p_comment text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; c candidates; v_id uuid;
BEGIN
  s := gb.portal_share(p_token_hash);
  IF s.id IS NULL OR NOT EXISTS (SELECT 1 FROM candidate_share_items i WHERE i.share_id = s.id AND i.candidate_id = p_candidate) THEN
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

-- Upload a contract / visa / work permit for an approved request of this link. Same rules as a staff upload.
CREATE FUNCTION gb.portal_add_document(
  p_token_hash text, p_request uuid, p_kind text, p_file_name text, p_content_type text, p_sha256 text, p_data bytea,
  p_scan_state text, p_scan_note text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; r employer_requests; v_prev employer_documents; v_id uuid;
BEGIN
  s := gb.portal_share(p_token_hash);
  IF s.id IS NULL THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO r FROM employer_requests WHERE id = p_request AND employer_id = s.employer_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM candidate_share_items i WHERE i.share_id = s.id AND i.candidate_id = r.candidate_id) THEN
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

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.portal_requests(text)', 'gb.portal_select(text,uuid,text)',
                           'gb.portal_add_document(text,uuid,text,text,text,text,bytea,text,text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
