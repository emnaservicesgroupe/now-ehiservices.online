-- 0047_company_forms: the owner's own company details and a replaceable I-Form template.
--
--   * company_profile    the company's legal name, registration and tax numbers, address, e-mail, phones and website. Nothing is
--                        invented: every field starts empty (the printed documents keep their old defaults until the owner
--                        fills a field in) and only the owner can change it. Registration and tax numbers are for staff only;
--                        the public pages get the contact lines and never the numbers.
--   * form_templates     versions of the blank I-Form (a Word file). A new upload becomes a new version and the one in use;
--                        older versions are never deleted and can be switched back to. A version is marked OFFICIAL only when the
--                        owner says so, with a note of where it came from: until then every filled form still carries the
--                        "DRAFT - NOT OFFICIAL FORM" line (decision D-44). The system never declares a form official by itself.

CREATE FUNCTION gb.require_owner() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (gb.actor_active() AND gb.actor_is_owner()) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION gb.require_owner() FROM PUBLIC;

-- ───────────── company profile ─────────────
CREATE TABLE company_profile (
  legal_entity_id uuid PRIMARY KEY REFERENCES legal_entities(id),
  legal_name      text CHECK (legal_name IS NULL OR char_length(btrim(legal_name)) BETWEEN 2 AND 160),
  registration_no text CHECK (registration_no IS NULL OR char_length(registration_no) BETWEEN 2 AND 60),
  tax_no          text CHECK (tax_no IS NULL OR char_length(tax_no) BETWEEN 2 AND 60),
  address         text CHECK (address IS NULL OR char_length(address) BETWEEN 3 AND 200),
  city            text CHECK (city IS NULL OR char_length(city) BETWEEN 2 AND 120),
  email           text CHECK (email IS NULL OR (char_length(email) <= 160 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  phone           text CHECK (phone IS NULL OR phone ~ '^\+[0-9][0-9 ]{5,19}$'),
  whatsapp        text CHECK (whatsapp IS NULL OR whatsapp ~ '^\+[0-9][0-9 ]{5,19}$'),
  website         text CHECK (website IS NULL OR (char_length(website) <= 200 AND website ~ '^https://[^\s]+$')),
  updated_by      uuid REFERENCES users(id),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  version         integer NOT NULL DEFAULT 1
);
ALTER TABLE company_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_profile FORCE ROW LEVEL SECURITY;
CREATE POLICY company_profile_select ON company_profile FOR SELECT TO gb_app USING (gb.actor_active());
GRANT SELECT ON company_profile TO gb_app;

-- Insert (p_version = 0) or update (p_version = the version the owner saw). Empty text clears a field.
CREATE FUNCTION gb.company_profile_set(p_entity uuid, p jsonb, p_version integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v integer;
        f_legal text := nullif(btrim(p->>'legalName'), ''); f_reg text := nullif(btrim(p->>'registrationNo'), ''); f_tax text := nullif(btrim(p->>'taxNo'), '');
        f_addr text := nullif(btrim(p->>'address'), ''); f_city text := nullif(btrim(p->>'city'), ''); f_mail text := nullif(btrim(p->>'email'), '');
        f_phone text := nullif(btrim(p->>'phone'), ''); f_wa text := nullif(btrim(p->>'whatsapp'), ''); f_web text := nullif(btrim(p->>'website'), '');
BEGIN
  PERFORM gb.require_owner();
  IF NOT EXISTS (SELECT 1 FROM legal_entities WHERE id = p_entity) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  SELECT version INTO v FROM company_profile WHERE legal_entity_id = p_entity FOR UPDATE;
  IF NOT FOUND THEN
    IF p_version <> 0 THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = '0'; END IF;
    INSERT INTO company_profile (legal_entity_id, legal_name, registration_no, tax_no, address, city, email, phone, whatsapp, website, updated_by)
    VALUES (p_entity, f_legal, f_reg, f_tax, f_addr, f_city, f_mail, f_phone, f_wa, f_web, gb.actor_id());
    RETURN 1;
  END IF;
  IF v <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = v::text; END IF;
  UPDATE company_profile SET legal_name = f_legal, registration_no = f_reg, tax_no = f_tax, address = f_addr, city = f_city, email = f_mail,
         phone = f_phone, whatsapp = f_wa, website = f_web, updated_by = gb.actor_id(), updated_at = now(), version = v + 1
   WHERE legal_entity_id = p_entity;
  RETURN v + 1;
END $$;
REVOKE ALL ON FUNCTION gb.company_profile_set(uuid, jsonb, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.company_profile_set(uuid, jsonb, integer) TO gb_app;

-- What a visitor may read: the contact lines of the first legal entity (the one this installation runs). Never the numbers.
CREATE FUNCTION gb.company_public()
RETURNS TABLE (legal_name text, address text, city text, email text, phone text, whatsapp text, website text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.legal_name, p.address, p.city, p.email, p.phone, p.whatsapp, p.website
    FROM company_profile p WHERE p.legal_entity_id = (SELECT id FROM legal_entities ORDER BY created_at, id LIMIT 1)
$$;
REVOKE ALL ON FUNCTION gb.company_public() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.company_public() TO gb_app;

-- ───────────── form templates ─────────────
CREATE TABLE form_templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  kind            text NOT NULL CHECK (kind IN ('i_form')),
  version         integer NOT NULL CHECK (version > 0),
  file_name       text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 160),
  size_bytes      integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256          text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content         bytea NOT NULL,
  official        boolean NOT NULL DEFAULT false,
  official_note   text CHECK (official_note IS NULL OR char_length(official_note) BETWEEN 3 AND 300),
  active          boolean NOT NULL DEFAULT false,
  uploaded_by     uuid NOT NULL REFERENCES users(id),
  uploaded_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (official = (official_note IS NOT NULL)),
  UNIQUE (legal_entity_id, kind, version)
);
CREATE UNIQUE INDEX form_templates_one_active ON form_templates (legal_entity_id, kind) WHERE active;

-- A version is a record: never edited, never deleted. Only which one is in use can change.
CREATE FUNCTION gb.form_templates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a form template version is a record' USING ERRCODE = 'P0001'; END IF;
  IF (to_jsonb(NEW) - 'active') IS DISTINCT FROM (to_jsonb(OLD) - 'active') THEN
    RAISE EXCEPTION 'a form template version cannot be edited' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER form_templates_guard BEFORE UPDATE OR DELETE ON form_templates FOR EACH ROW EXECUTE FUNCTION gb.form_templates_guard();
CREATE TRIGGER form_templates_no_truncate BEFORE TRUNCATE ON form_templates FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE form_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE form_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY form_templates_select ON form_templates FOR SELECT TO gb_app USING (gb.actor_active());
GRANT SELECT ON form_templates TO gb_app;

-- Add a new version and make it the one in use. "Official" needs the owner's note of where the blank form came from.
CREATE FUNCTION gb.form_template_add(p_entity uuid, p_kind text, p_file_name text, p_sha256 text, p_content bytea, p_official boolean, p_note text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; v_next integer; v_note text := nullif(btrim(p_note), '');
BEGIN
  PERFORM gb.require_owner();
  IF NOT EXISTS (SELECT 1 FROM legal_entities WHERE id = p_entity) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF p_official AND (v_note IS NULL OR char_length(v_note) < 3) THEN
    RAISE EXCEPTION 'official needs a note' USING ERRCODE = 'P0001', HINT = 'rule.template_official_note';
  END IF;
  IF NOT p_official THEN v_note := NULL; END IF;
  SELECT coalesce(max(version), 0) + 1 INTO v_next FROM form_templates WHERE legal_entity_id = p_entity AND kind = p_kind;
  UPDATE form_templates SET active = false WHERE legal_entity_id = p_entity AND kind = p_kind AND active;
  INSERT INTO form_templates (legal_entity_id, kind, version, file_name, size_bytes, sha256, content, official, official_note, active, uploaded_by)
  VALUES (p_entity, p_kind, v_next, p_file_name, length(p_content), p_sha256, p_content, p_official, v_note, true, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.form_template_add(uuid, text, text, text, bytea, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.form_template_add(uuid, text, text, text, bytea, boolean, text) TO gb_app;

-- Switch back to an earlier version (or forward again).
CREATE FUNCTION gb.form_template_activate(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE t form_templates;
BEGIN
  PERFORM gb.require_owner();
  SELECT * INTO t FROM form_templates WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE form_templates SET active = false WHERE legal_entity_id = t.legal_entity_id AND kind = t.kind AND active AND id <> p_id;
  UPDATE form_templates SET active = true WHERE id = p_id;
END $$;
REVOKE ALL ON FUNCTION gb.form_template_activate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.form_template_activate(uuid) TO gb_app;

-- Go back to the built-in draft template (no version in use).
CREATE FUNCTION gb.form_template_use_builtin(p_entity uuid, p_kind text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM gb.require_owner();
  UPDATE form_templates SET active = false WHERE legal_entity_id = p_entity AND kind = p_kind AND active;
END $$;
REVOKE ALL ON FUNCTION gb.form_template_use_builtin(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.form_template_use_builtin(uuid, text) TO gb_app;
