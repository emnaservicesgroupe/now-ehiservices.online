-- 0037_application_to_candidate: approving an enquiry that carries a website application now creates the candidate from the
-- application (names as typed, birth date, nationality, destination, profession, parents' names) and copies the applicant's
-- files in as the first version of each document. Only the "create a new candidate" path does this; linking an existing candidate
-- changes nothing on that candidate. CREATE OR REPLACE keeps the grants and the same signature, so nothing else changes.

CREATE OR REPLACE FUNCTION gb.convert_inquiry(p_inquiry uuid, p_candidate uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries; v_cand uuid; v_given text; v_family text; v_dept uuid; v_parts text[];
  -- from a website application (all NULL for an ordinary enquiry)
  v_route text; v_data jsonb; v_sex text := 'unknown'; v_dob date; v_nat text; v_dest text; v_prof text; v_father text; v_mother text;
  v_docs integer := 0;
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry FOR UPDATE;
  IF NOT FOUND OR NOT gb.has_scope('inquiry:view', i.legal_entity_id, NULL, i.assigned_user_id, NULL, NULL, i.id, 'inquiry') THEN
    RAISE EXCEPTION 'inquiry not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT gb.has_scope('inquiry:convert', i.legal_entity_id, NULL, NULL, NULL, NULL, i.id, 'inquiry')
     OR (i.assigned_user_id = gb.actor_id() AND NOT gb.actor_is_owner()) THEN
    RAISE EXCEPTION 'approval belongs to the office' USING ERRCODE = '42501';
  END IF;
  IF i.candidate_id IS NOT NULL THEN RETURN i.candidate_id; END IF;   -- a second or concurrent approval changes nothing
  IF p_candidate IS NOT NULL THEN
    SELECT c.id INTO v_cand FROM candidates c
     WHERE c.id = p_candidate AND c.merged_into IS NULL AND c.archived_at IS NULL
       AND gb.has_scope('candidate:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate');
    IF v_cand IS NULL THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0001', HINT = 'rule.inquiry_candidate'; END IF;
    IF EXISTS (SELECT 1 FROM inquiries x WHERE x.candidate_id = v_cand) THEN
      RAISE EXCEPTION 'candidate already linked to another request' USING ERRCODE = 'P0001', HINT = 'rule.inquiry_candidate_linked';
    END IF;
  ELSE
    IF NOT gb.has_scope('candidate:create', i.legal_entity_id, NULL, NULL, NULL, gb.actor_id(), NULL, 'candidate') THEN
      RAISE EXCEPTION 'cannot create candidates' USING ERRCODE = '42501';
    END IF;
    v_parts := regexp_split_to_array(btrim(i.full_name), '\s+');
    IF array_length(v_parts, 1) > 1 THEN
      v_given := array_to_string(v_parts[1:array_length(v_parts, 1) - 1], ' ');
      v_family := v_parts[array_length(v_parts, 1)];
    ELSE
      v_given := v_parts[1]; v_family := v_parts[1];
    END IF;
    IF i.route = 'inside_albania' THEN SELECT h.department_id INTO v_dept FROM gb.inside_albania_handler() h; END IF;
    -- An enquiry that carries a website application is turned into a file from what the person actually filled in, not from the
    -- one-line summary: names exactly as typed, birth date, nationality, destination, profession, parents' names.
    IF i.application_id IS NOT NULL THEN
      SELECT d.route, d.data INTO v_route, v_data FROM application_drafts d WHERE d.id = i.application_id;
      IF v_data IS NOT NULL THEN
        v_given  := coalesce(nullif(btrim(v_data->>'givenNames'), ''), v_given);
        v_family := coalesce(nullif(btrim(v_data->>'familyName'), ''), v_family);
        v_sex    := coalesce(nullif(v_data->>'sex', ''), 'unknown');
        v_dob    := nullif(v_data->>'dateOfBirth', '')::date;
        v_nat    := nullif(v_data->>'nationality', '');
        v_prof   := nullif(btrim(v_data->>'profession'), '');
        v_father := nullif(btrim(v_data->>'fatherGivenNames'), '');
        v_mother := nullif(btrim(v_data->>'motherGivenNames'), '');
        -- Which forms apply follows the destination (docs/10 D-40): the Albanian paths go to Albania, the others to their own country.
        v_dest := CASE v_route WHEN 'albania_inside' THEN 'AL' WHEN 'albania_abroad' THEN 'AL' WHEN 'romania' THEN 'RO'
                               WHEN 'canada_job_search' THEN 'CA' WHEN 'tourist_visa' THEN nullif(v_data->>'destinationCountry', '') END;
      END IF;
    END IF;
    INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, department_id, creator_user_id, owner_user_id, assignee_user_id,
                            sex, date_of_birth, nationality, destination_country, profession, father_given_names, mother_given_names)
    VALUES (i.legal_entity_id, gb.next_file_no(i.legal_entity_id), v_given, v_family, v_dept, gb.actor_id(), gb.actor_id(),
            CASE WHEN i.assignment_state = 'assigned' THEN i.assigned_user_id END,
            v_sex, v_dob, v_nat, v_dest, v_prof, v_father, v_mother)
    RETURNING id INTO v_cand;
    INSERT INTO candidate_contacts (candidate_id, kind, value_raw, is_primary, creator_user_id)
    VALUES (v_cand, 'email', i.email::text, true, gb.actor_id());
    IF i.phone IS NOT NULL THEN
      BEGIN
        INSERT INTO candidate_contacts (candidate_id, kind, value_raw, is_primary, creator_user_id)
        VALUES (v_cand, 'phone', i.phone, true, gb.actor_id());
      EXCEPTION WHEN OTHERS THEN NULL;  -- an odd number stays on the request
      END;
    END IF;
    -- The applicant's files become the first version of each document, unreviewed until someone checks them. The photo is not here:
    -- it needs picture processing (thumbnail, size rules), so the API imports it right after this function returns.
    IF i.application_id IS NOT NULL THEN
      INSERT INTO candidate_documents (candidate_id, kind, version_no, content_type, byte_size, sha256, original_name, data, uploaded_by,
                                       scan_result, scan_engine, scanned_at)
      SELECT v_cand, a.kind, 1, a.content_type, a.byte_size, a.sha256, a.original_name, a.data, gb.actor_id(),
             CASE WHEN a.scan_engine IS NOT NULL THEN 'clean' END, a.scan_engine, CASE WHEN a.scan_engine IS NOT NULL THEN a.created_at END
        FROM application_documents a WHERE a.draft_id = i.application_id AND a.kind <> 'photo';
      GET DIAGNOSTICS v_docs = ROW_COUNT;
    END IF;
  END IF;
  UPDATE inquiries SET approval_state = 'converted', candidate_id = v_cand, converted_by = gb.actor_id(), converted_at = now()
   WHERE id = p_inquiry;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'inquiry.converted', 'inquiry', p_inquiry,
          jsonb_build_object('candidateId', v_cand, 'linkedExisting', p_candidate IS NOT NULL,
                             'fromApplication', i.application_id IS NOT NULL AND p_candidate IS NULL, 'documentsCopied', v_docs));
  RETURN v_cand;
END $$;

-- The applicant's photo, for the person who has just approved the enquiry and only while the new candidate has no photo yet.
-- Narrow on purpose (not the staff download function: this is an import, not a download, and must not be logged as one).
CREATE FUNCTION gb.application_photo_for_import(p_inquiry uuid)
RETURNS TABLE (content_type text, data bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries;
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry;
  IF NOT FOUND OR i.application_id IS NULL OR i.candidate_id IS NULL OR i.approval_state <> 'converted' OR i.converted_by IS DISTINCT FROM gb.actor_id()
     OR NOT gb.has_scope('inquiry:convert', i.legal_entity_id, NULL, NULL, NULL, NULL, i.id, 'inquiry')
     OR EXISTS (SELECT 1 FROM candidate_photos p WHERE p.candidate_id = i.candidate_id) THEN RETURN; END IF;
  RETURN QUERY SELECT a.content_type, a.data FROM application_documents a WHERE a.draft_id = i.application_id AND a.kind = 'photo';
END $$;
REVOKE ALL ON FUNCTION gb.application_photo_for_import(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.application_photo_for_import(uuid) TO gb_app;
