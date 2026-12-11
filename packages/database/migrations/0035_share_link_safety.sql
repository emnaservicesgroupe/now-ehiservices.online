-- 0035_share_link_safety: a link must not outlive the standing of what it shows (owner's prompt, phase A, 2026-12-11).
-- Found by the safety suite (candidate-shares-safety.test.ts), before this change:
--   * after a link was made, deactivating the employer did not close it: the page, the requests list and file upload still worked
--     (only "select" checked the employer);
--   * an archived or merged candidate still had a photo served through a live link, still counted in the portal's requests, and
--     could still receive an employer's file.
-- Now every door of a link goes through gb.portal_share(), which answers only for a live link of an ACTIVE employer, and every door that
-- names a candidate leaves out archived and merged ones. Dead links of every kind keep answering alike (not found).
-- Nothing is deleted: reactivating the employer makes the same unexpired, unrevoked link work again.

CREATE OR REPLACE FUNCTION gb.portal_share(p_token_hash text) RETURNS candidate_shares
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.* FROM candidate_shares s
    JOIN employers e ON e.id = s.employer_id AND e.status = 'active'
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
$$;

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
        'hasPhoto', EXISTS (SELECT 1 FROM candidate_photos p WHERE p.candidate_id = c.id),
        'contacts', CASE WHEN s.hide_contacts THEN NULL ELSE (
          SELECT jsonb_agg(jsonb_build_object('kind', k.kind, 'value', k.value_raw) ORDER BY k.kind, k.is_primary DESC)
            FROM candidate_contacts k WHERE k.candidate_id = c.id AND k.archived_at IS NULL AND k.scope = 'personal') END
      ) ORDER BY i.position)
      FROM candidate_share_items i JOIN candidates c ON c.id = i.candidate_id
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
     AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.id = r.candidate_id AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL))
     AND r.state IN ('pending', 'needs_info', 'approved', 'rejected')), '[]'::jsonb);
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
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM candidate_share_items i WHERE i.share_id = s.id AND i.candidate_id = r.candidate_id) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM candidates c WHERE c.id = r.candidate_id AND (c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; -- an archived or merged candidate receives no new files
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
