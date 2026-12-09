-- 0003_inquiries: leads from the public website. The ONLY write path for anonymous visitors is the
-- SECURITY DEFINER function below (validated, de-duplicated, consent recorded). Staff read/triage under RLS.

CREATE TABLE inquiries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'closed')),
  interest         text NOT NULL CHECK (interest IN ('albania_inside', 'albania_abroad', 'romania', 'canada_job_search', 'tourist_visa', 'employer', 'agency', 'other')),
  full_name        text NOT NULL CHECK (char_length(full_name) BETWEEN 2 AND 120),
  email            citext NOT NULL CHECK (char_length(email) <= 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone            text CHECK (phone IS NULL OR phone ~ '^\+?[0-9 ()\-]{6,24}$'),
  country          text CHECK (country IS NULL OR char_length(country) BETWEEN 2 AND 80),
  message          text CHECK (message IS NULL OR char_length(message) <= 1000),
  locale           text NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ar')),
  source           text NOT NULL DEFAULT 'website',
  email_verified   boolean NOT NULL DEFAULT false,          -- becomes true once the OTP flow ships; never assumed
  consent_version  text NOT NULL,                           -- which privacy notice the visitor accepted
  consent_at       timestamptz NOT NULL,
  handled_by       uuid REFERENCES users(id),
  handled_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE INDEX inquiries_created_idx ON inquiries (created_at DESC, id DESC);
CREATE INDEX inquiries_dedupe_idx  ON inquiries (email, interest, created_at DESC);
CREATE TRIGGER inquiries_touch BEFORE UPDATE ON inquiries FOR EACH ROW EXECUTE FUNCTION gb.touch();

-- ENABLE (not FORCE): the SECURITY DEFINER writer below runs as the table owner; every other role is subject to RLS.
ALTER TABLE inquiries ENABLE ROW LEVEL SECURITY;
CREATE POLICY inquiries_select ON inquiries FOR SELECT TO gb_app
  USING (gb.has_scope('inquiry:view', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, id, 'inquiry'));
CREATE POLICY inquiries_update ON inquiries FOR UPDATE TO gb_app
  USING (gb.has_scope('inquiry:update', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, id, 'inquiry'))
  WITH CHECK (gb.has_scope('inquiry:update', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, id, 'inquiry'));
-- No INSERT/DELETE for the business role: visitors go through submit_inquiry(); nothing is ever deleted here.

-- Staff may change ONLY the triage fields. Name/email/consent are immutable evidence of what the visitor submitted.
GRANT SELECT ON inquiries TO gb_app;
GRANT UPDATE (status, handled_by, handled_at) ON inquiries TO gb_app;

-- The single anonymous write path. Returns the stored id, or the existing id for a same-email, same-interest
-- submission in the last 24 h (so a double-submit or a flood cannot bury staff in duplicates).
CREATE FUNCTION gb.submit_inquiry(
  p_interest text, p_full_name text, p_email text, p_phone text, p_country text, p_message text, p_locale text, p_consent_version text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_entity uuid; v_id uuid;
BEGIN
  SELECT id INTO v_entity FROM legal_entities ORDER BY created_at, id LIMIT 1;
  IF v_entity IS NULL THEN RAISE EXCEPTION 'no legal entity configured' USING ERRCODE = 'P0002'; END IF;
  SELECT id INTO v_id FROM inquiries
   WHERE email = p_email AND interest = p_interest AND created_at > now() - interval '24 hours'
   ORDER BY created_at DESC LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  INSERT INTO inquiries (legal_entity_id, interest, full_name, email, phone, country, message, locale, consent_version, consent_at)
  VALUES (v_entity, p_interest, p_full_name, p_email, NULLIF(p_phone, ''), NULLIF(p_country, ''), NULLIF(p_message, ''), p_locale, p_consent_version, now())
  RETURNING id INTO v_id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (NULL, 'inquiry.received', 'inquiry', v_id, jsonb_build_object('interest', p_interest, 'locale', p_locale, 'consent', p_consent_version));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.submit_inquiry(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.submit_inquiry(text, text, text, text, text, text, text, text) TO gb_app;
