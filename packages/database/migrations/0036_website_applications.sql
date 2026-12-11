-- 0036_website_applications: the public application form (owner's prompt, phase C, 2026-12-11).
-- A visitor builds an application as a DRAFT that only they can reach, through a secret code (no e-mail is needed to resume it).
-- Only the SHA-256 of the code is stored. Documents are attached to the draft. On submit the server has already checked that every
-- required field and document is there; the application then lands in the SAME staff inbox as website enquiries (inquiries), so the
-- existing Inside Albania routing and the approval into a candidate keep working, and staff see the data and files.
-- Nothing becomes a candidate by itself: a person in the office approves it.
-- The tables are closed to the application role; every access is through the functions below.
-- Privacy: a draft nobody finished is deleted 7 days after it expires (see gb.purge_expired_application_drafts()).

CREATE TABLE application_drafts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  token_hash      text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  route           text NOT NULL CHECK (route IN ('albania_inside', 'albania_abroad', 'romania', 'canada_job_search', 'tourist_visa')),
  locale          text NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ar')),
  job_id          uuid REFERENCES jobs(id),
  data            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 20000),
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
  consent_version text,
  consent_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '30 days',
  submitted_at    timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CHECK ((status = 'submitted') = (submitted_at IS NOT NULL)),
  CHECK (status <> 'submitted' OR (consent_version IS NOT NULL AND consent_at IS NOT NULL))
);
CREATE INDEX application_drafts_expiry ON application_drafts (expires_at) WHERE status = 'draft';
CREATE TRIGGER application_drafts_touch BEFORE UPDATE ON application_drafts FOR EACH ROW EXECUTE FUNCTION gb.touch();

CREATE TABLE application_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id      uuid NOT NULL REFERENCES application_drafts(id),
  kind          text NOT NULL CHECK (kind IN ('passport_scan', 'cv', 'photo', 'birth_certificate', 'diploma', 'experience_certificate', 'professional_certificate', 'residence_permit')),
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  byte_size     integer NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  original_name text NOT NULL CHECK (char_length(original_name) BETWEEN 1 AND 200),
  scan_engine   text,
  data          bytea NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = byte_size),
  UNIQUE (draft_id, kind)            -- one current file per kind; a new upload replaces it while the application is still a draft
);

ALTER TABLE application_drafts ENABLE ROW LEVEL SECURITY;     ALTER TABLE application_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE application_documents ENABLE ROW LEVEL SECURITY;  ALTER TABLE application_documents FORCE ROW LEVEL SECURITY;

-- The inbox row points at the application it came from.
ALTER TABLE inquiries ADD COLUMN application_id uuid REFERENCES application_drafts(id);
CREATE UNIQUE INDEX inquiries_application_unique ON inquiries (application_id) WHERE application_id IS NOT NULL;

-- ── internal: the JSON a draft is shown as (never granted to the application role) ─────────────────────────────────────────────
CREATE FUNCTION gb.application_draft_json(p_draft uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT jsonb_build_object(
    'id', d.id, 'route', d.route, 'locale', d.locale, 'jobId', d.job_id, 'status', d.status, 'data', d.data,
    'expiresAt', d.expires_at, 'submittedAt', d.submitted_at, 'consentVersion', d.consent_version,
    'documents', coalesce((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'name', x.original_name, 'size', x.byte_size,
                                                               'contentType', x.content_type, 'uploadedAt', x.created_at) ORDER BY x.kind)
                             FROM application_documents x WHERE x.draft_id = d.id), '[]'::jsonb))
    FROM application_drafts d WHERE d.id = p_draft
$$;
REVOKE ALL ON FUNCTION gb.application_draft_json(uuid) FROM PUBLIC;

-- ── privacy: unfinished drafts do not stay forever ───────────────────────────────────────────────────────────────
CREATE FUNCTION gb.purge_expired_application_drafts() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_ids uuid[]; n integer;
BEGIN
  SELECT coalesce(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM (
    SELECT id FROM application_drafts WHERE status = 'draft' AND expires_at < now() - interval '7 days' ORDER BY expires_at LIMIT 200) o;
  DELETE FROM application_documents WHERE draft_id = ANY (v_ids);
  DELETE FROM application_drafts WHERE id = ANY (v_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION gb.purge_expired_application_drafts() FROM PUBLIC;

-- ── applicant side (the secret code is the key; unknown, expired and wrong codes all look the same) ────────────────────────────────
CREATE FUNCTION gb.create_application_draft(p_token_hash text, p_route text, p_locale text, p_job uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_entity uuid; v_until timestamptz;
BEGIN
  SELECT id INTO v_entity FROM legal_entities ORDER BY created_at, id LIMIT 1;
  IF v_entity IS NULL THEN RAISE EXCEPTION 'no legal entity configured' USING ERRCODE = 'P0002'; END IF;
  PERFORM gb.purge_expired_application_drafts();
  IF p_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE id = p_job AND publication_status = 'published' AND archived_at IS NULL) THEN p_job := NULL; END IF;
  INSERT INTO application_drafts (legal_entity_id, token_hash, route, locale, job_id) VALUES (v_entity, p_token_hash, p_route, p_locale, p_job)
  RETURNING expires_at INTO v_until;
  RETURN v_until;
END $$;

CREATE FUNCTION gb.get_application_draft(p_token_hash text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.application_draft_json(d.id) FROM application_drafts d
   WHERE d.token_hash = p_token_hash AND (d.status = 'submitted' OR d.expires_at > now())
$$;

-- Locks the draft for the whole transaction so what was checked is exactly what is submitted. NULL when dead.
CREATE FUNCTION gb.lock_application_draft(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d application_drafts;
BEGIN
  SELECT * INTO d FROM application_drafts WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR (d.status = 'draft' AND d.expires_at <= now()) THEN RETURN NULL; END IF;
  RETURN gb.application_draft_json(d.id);
END $$;

CREATE FUNCTION gb.save_application_draft(p_token_hash text, p_data jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE application_drafts SET data = p_data WHERE token_hash = p_token_hash AND status = 'draft' AND expires_at > now();
  RETURN FOUND;
END $$;

CREATE FUNCTION gb.add_application_document(p_token_hash text, p_kind text, p_name text, p_content_type text, p_sha256 text, p_data bytea, p_scan_engine text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d application_drafts; v_same uuid; v_other bigint; v_id uuid;
BEGIN
  SELECT * INTO d FROM application_drafts WHERE token_hash = p_token_hash AND status = 'draft' AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'draft not found' USING ERRCODE = 'P0002'; END IF;
  SELECT id INTO v_same FROM application_documents WHERE draft_id = d.id AND kind = p_kind AND sha256 = p_sha256;
  IF v_same IS NOT NULL THEN RETURN v_same; END IF;          -- the same file again changes nothing
  SELECT coalesce(sum(byte_size), 0) INTO v_other FROM application_documents WHERE draft_id = d.id AND kind <> p_kind;
  IF v_other + octet_length(p_data) > 41943040 THEN RAISE EXCEPTION 'too much data' USING ERRCODE = 'P0001', HINT = 'rule.application_too_big'; END IF;
  INSERT INTO application_documents (draft_id, kind, content_type, byte_size, sha256, original_name, scan_engine, data)
  VALUES (d.id, p_kind, p_content_type, octet_length(p_data), p_sha256, p_name, p_scan_engine, p_data)
  ON CONFLICT (draft_id, kind) DO UPDATE SET content_type = EXCLUDED.content_type, byte_size = EXCLUDED.byte_size, sha256 = EXCLUDED.sha256,
        original_name = EXCLUDED.original_name, scan_engine = EXCLUDED.scan_engine, data = EXCLUDED.data, created_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE FUNCTION gb.remove_application_document(p_token_hash text, p_doc uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d application_drafts;
BEGIN
  SELECT * INTO d FROM application_drafts WHERE token_hash = p_token_hash AND status = 'draft' AND expires_at > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM application_documents WHERE id = p_doc AND draft_id = d.id;
  RETURN FOUND;
END $$;

-- Submit: the server has already checked completeness (and holds the lock from gb.lock_application_draft in the same transaction).
-- The inbox row is made here, with the same routing as a website enquiry (see 0015 gb.submit_inquiry). Submitting twice changes nothing.
CREATE FUNCTION gb.submit_application_draft(
  p_token_hash text, p_consent_version text, p_full_name text, p_email text, p_phone text, p_residence text, p_nationality text, p_message text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d application_drafts; v_id uuid; v_route text; v_conflict boolean; v_res text := nullif(btrim(p_residence), '');
BEGIN
  SELECT * INTO d FROM application_drafts WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR (d.status = 'draft' AND d.expires_at <= now()) THEN RAISE EXCEPTION 'draft not found' USING ERRCODE = 'P0002'; END IF;
  IF d.status = 'submitted' THEN RETURN d.id; END IF;
  v_route := CASE d.route WHEN 'albania_inside' THEN 'inside_albania' ELSE 'abroad' END;
  v_conflict := v_res IS NOT NULL AND ((lower(v_res) IN ('albania', 'al')) <> (v_route = 'inside_albania'));
  INSERT INTO inquiries (legal_entity_id, interest, full_name, email, phone, country, message, locale, source, consent_version, consent_at,
                         route, residence_country, nationality, route_conflict, application_id)
  VALUES (d.legal_entity_id, d.route, p_full_name, p_email, nullif(p_phone, ''), v_res, nullif(p_message, ''), d.locale, 'website',
          p_consent_version, now(), v_route, v_res, nullif(btrim(p_nationality), ''), v_conflict, d.id)
  RETURNING id INTO v_id;
  UPDATE application_drafts SET status = 'submitted', submitted_at = now(), consent_version = p_consent_version, consent_at = now(),
         expires_at = greatest(expires_at, now()) WHERE id = d.id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (NULL, 'application.submitted', 'inquiry', v_id,
          jsonb_build_object('application', d.id, 'route', d.route, 'locale', d.locale, 'consent', p_consent_version, 'documents',
                             (SELECT count(*) FROM application_documents WHERE draft_id = d.id)));
  IF v_route = 'inside_albania' THEN PERFORM gb.route_inside_albania(v_id, NULL); END IF;
  RETURN d.id;
END $$;

-- ── staff side: the same people who may see the enquiry may see its application and files ──────────────────────────────────────────
CREATE FUNCTION gb.inquiry_application(p_inquiry uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries;
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry;
  IF NOT FOUND OR NOT gb.has_scope('inquiry:view', i.legal_entity_id, NULL, i.assigned_user_id, NULL, NULL, i.id, 'inquiry') THEN RETURN NULL; END IF;
  IF i.application_id IS NULL THEN RETURN NULL; END IF;
  RETURN gb.application_draft_json(i.application_id);
END $$;

CREATE FUNCTION gb.inquiry_application_document(p_inquiry uuid, p_doc uuid)
RETURNS TABLE (content_type text, original_name text, data bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries; x application_documents;
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry;
  IF NOT FOUND OR i.application_id IS NULL
     OR NOT gb.has_scope('inquiry:view', i.legal_entity_id, NULL, i.assigned_user_id, NULL, NULL, i.id, 'inquiry') THEN RETURN; END IF;
  SELECT * INTO x FROM application_documents WHERE id = p_doc AND draft_id = i.application_id;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'inquiry.application_document_downloaded', 'inquiry', i.id, jsonb_build_object('documentId', x.id, 'kind', x.kind, 'sha256', x.sha256));
  RETURN QUERY SELECT x.content_type, x.original_name, x.data;
END $$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY[
    'gb.create_application_draft(text,text,text,uuid)', 'gb.get_application_draft(text)', 'gb.lock_application_draft(text)',
    'gb.save_application_draft(text,jsonb)', 'gb.add_application_document(text,text,text,text,text,bytea,text)',
    'gb.remove_application_document(text,uuid)', 'gb.submit_application_draft(text,text,text,text,text,text,text,text)',
    'gb.inquiry_application(uuid)', 'gb.inquiry_application_document(uuid,uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
