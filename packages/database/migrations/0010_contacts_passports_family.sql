-- 0010_contacts_passports_family: a candidate's contacts, passports and family (docs/03 §candidate, docs/05 §PII).
-- All three follow their candidate: you see them only if you see the candidate, and you change them only if you
-- may update the candidate. Nothing is deleted: "remove" means archive.
--
-- Passport numbers are never stored in clear. The API encrypts the number with a key kept outside the database
-- (number_enc, AES-256-GCM) and stores a keyed HMAC of the normalized number (number_hash) so duplicates can be
-- found without decrypting anything. Reading the full number is a separate, audited request.
-- The current passport's expiry is copied to candidates.passport_expiry (0008), which drives the list filters.
-- Father and mother stay on the candidate (0006, I-Form fields); family_members holds spouse, children and siblings.

-- Scope check against one candidate (the candidate's own visibility rules, evaluated as the signed-in user).
CREATE FUNCTION gb.candidate_scope(perm text, p_candidate uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM candidates c WHERE c.id = p_candidate
      AND gb.has_scope(perm, c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate'))
$$;
REVOKE ALL ON FUNCTION gb.candidate_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_scope(text, uuid) TO gb_app;

-- ───────────── contacts ─────────────
CREATE TABLE candidate_contacts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id     uuid NOT NULL REFERENCES candidates(id),
  kind             text NOT NULL CHECK (kind IN ('phone', 'whatsapp', 'email')),
  value_raw        text NOT NULL CHECK (length(btrim(value_raw)) BETWEEN 3 AND 254),
  value_norm       text NOT NULL,                                            -- set by gb.contacts_normalize
  scope            text NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'agency_official')),
  is_primary       boolean NOT NULL DEFAULT false,
  verified_at      timestamptz,                                              -- set only by a verification flow (later)
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE TRIGGER candidate_contacts_touch BEFORE UPDATE ON candidate_contacts FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX candidate_contacts_candidate_idx ON candidate_contacts (candidate_id) WHERE archived_at IS NULL;
-- The same number on two candidates is a duplicate SIGNAL, not an error (families share phones): only indexed.
CREATE INDEX candidate_contacts_value_idx ON candidate_contacts (kind, value_norm) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX candidate_contacts_one_primary ON candidate_contacts (candidate_id, kind) WHERE is_primary AND archived_at IS NULL;

-- Phones are kept in international form (+ and 7-15 digits, "00" prefix accepted); e-mails lower-cased.
-- Changing the value drops any verification.
CREATE FUNCTION gb.contacts_normalize() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE raw text := btrim(NEW.value_raw); digits text;
BEGIN
  IF NEW.kind = 'email' THEN
    NEW.value_norm := lower(raw);
    IF NEW.value_norm !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RAISE EXCEPTION 'invalid e-mail' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF raw !~ '^(\+|00)[0-9 ()./-]+$' THEN
      RAISE EXCEPTION 'phone must be in international form' USING ERRCODE = '23514';
    END IF;
    digits := regexp_replace(raw, '[^0-9]', '', 'g');
    IF left(raw, 2) = '00' THEN digits := substr(digits, 3); END IF;
    IF length(digits) NOT BETWEEN 7 AND 15 OR left(digits, 1) = '0' THEN
      RAISE EXCEPTION 'invalid phone number' USING ERRCODE = '23514';
    END IF;
    NEW.value_norm := '+' || digits;
  END IF;
  NEW.value_raw := raw;
  IF TG_OP = 'UPDATE' AND (NEW.value_norm IS DISTINCT FROM OLD.value_norm OR NEW.kind IS DISTINCT FROM OLD.kind) THEN
    NEW.verified_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidate_contacts_normalize BEFORE INSERT OR UPDATE ON candidate_contacts
  FOR EACH ROW EXECUTE FUNCTION gb.contacts_normalize();

-- Duplicate signals for a contact (BR-02, docs/04 §7). Matching runs across ALL candidates, but what comes back is
-- reduced: a count of the matching candidates the caller may see, and only a yes/no for the ones they may not
-- (shown as a fixed "contact administration" message: no name, owner, agency or count).
CREATE FUNCTION gb.contact_matches(p_kind text, p_norm text, p_candidate uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN NOT gb.candidate_scope('candidate:view', p_candidate) THEN 0 ELSE (
    SELECT count(DISTINCT cc.candidate_id)::int FROM candidate_contacts cc JOIN candidates c ON c.id = cc.candidate_id
     WHERE cc.kind = p_kind AND cc.value_norm = p_norm AND cc.archived_at IS NULL
       AND cc.candidate_id <> p_candidate AND c.archived_at IS NULL
       AND gb.candidate_scope('candidate:view', cc.candidate_id)) END
$$;
REVOKE ALL ON FUNCTION gb.contact_matches(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.contact_matches(text, text, uuid) TO gb_app;

CREATE FUNCTION gb.contact_match_elsewhere(p_kind text, p_norm text, p_candidate uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.candidate_scope('candidate:view', p_candidate) AND EXISTS (
    SELECT 1 FROM candidate_contacts cc JOIN candidates c ON c.id = cc.candidate_id
     WHERE cc.kind = p_kind AND cc.value_norm = p_norm AND cc.archived_at IS NULL
       AND cc.candidate_id <> p_candidate AND c.archived_at IS NULL
       AND NOT gb.candidate_scope('candidate:view', cc.candidate_id))
$$;
REVOKE ALL ON FUNCTION gb.contact_match_elsewhere(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.contact_match_elsewhere(text, text, uuid) TO gb_app;

ALTER TABLE candidate_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY candidate_contacts_select ON candidate_contacts FOR SELECT TO gb_app
  USING (gb.candidate_scope('candidate:view', candidate_id));
CREATE POLICY candidate_contacts_insert ON candidate_contacts FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND verified_at IS NULL AND gb.candidate_scope('candidate:update', candidate_id));
CREATE POLICY candidate_contacts_update ON candidate_contacts FOR UPDATE TO gb_app
  USING (gb.candidate_scope('candidate:update', candidate_id))
  WITH CHECK (gb.candidate_scope('candidate:update', candidate_id));
GRANT SELECT, INSERT ON candidate_contacts TO gb_app;
GRANT UPDATE (value_raw, scope, is_primary, archived_at) ON candidate_contacts TO gb_app;

-- ───────────── passports ─────────────
CREATE TABLE passports (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id        uuid NOT NULL REFERENCES candidates(id),
  number_enc          text NOT NULL CHECK (number_enc LIKE 'v1.%'),       -- AES-256-GCM envelope; key outside the DB
  number_hash         text NOT NULL CHECK (number_hash ~ '^[0-9a-f]{64}$'), -- HMAC-SHA256 of the normalized number
  number_last4        text NOT NULL CHECK (number_last4 ~ '^[A-Z0-9]{1,4}$'),
  issuing_country     text NOT NULL CHECK (issuing_country ~ '^[A-Z]{2}$'),
  authority           text CHECK (authority IS NULL OR length(authority) <= 120),
  issue_date          date,
  expiry_date         date NOT NULL,                                       -- as printed
  verification_status text NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('unverified', 'verified', 'rejected')),
  verified_by         uuid REFERENCES users(id),
  verified_at         timestamptz,
  is_current          boolean NOT NULL DEFAULT true,
  creator_user_id     uuid NOT NULL REFERENCES users(id),
  archived_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  version             integer NOT NULL DEFAULT 1,
  CHECK (issue_date IS NULL OR issue_date < expiry_date),
  CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
  CHECK ((verification_status = 'unverified') = (verified_at IS NULL))
);
CREATE TRIGGER passports_touch BEFORE UPDATE ON passports FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX passports_candidate_idx ON passports (candidate_id) WHERE archived_at IS NULL;
-- The hard duplicate (docs/03): one live current passport per number and issuing country, across all candidates.
CREATE UNIQUE INDEX passports_unique_number ON passports (issuing_country, number_hash) WHERE is_current AND archived_at IS NULL;
-- One current passport per candidate.
CREATE UNIQUE INDEX passports_one_current ON passports (candidate_id) WHERE is_current AND archived_at IS NULL;
CREATE INDEX passports_expiry_idx ON passports (expiry_date) WHERE is_current AND archived_at IS NULL;

-- New passports start unverified. Verifying or rejecting needs `candidate:verify` on the candidate and records who
-- and when. Changing the printed data of a checked passport sends it back to unverified.
CREATE FUNCTION gb.passports_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM candidates WHERE id = NEW.candidate_id AND archived_at IS NULL) THEN
      RAISE EXCEPTION 'candidate not found or archived' USING ERRCODE = '23503';
    END IF;
    NEW.verification_status := 'unverified'; NEW.verified_by := NULL; NEW.verified_at := NULL;
    RETURN NEW;
  END IF;
  IF NEW.candidate_id <> OLD.candidate_id THEN
    RAISE EXCEPTION 'a passport cannot move to another candidate' USING ERRCODE = '23514';
  END IF;
  IF (NEW.number_hash, NEW.issuing_country, NEW.issue_date, NEW.expiry_date, NEW.authority)
     IS DISTINCT FROM (OLD.number_hash, OLD.issuing_country, OLD.issue_date, OLD.expiry_date, OLD.authority) THEN
    NEW.verification_status := 'unverified'; NEW.verified_by := NULL; NEW.verified_at := NULL;
  ELSIF NEW.verification_status IS DISTINCT FROM OLD.verification_status THEN
    IF NOT gb.candidate_scope('candidate:verify', NEW.candidate_id) THEN
      RAISE EXCEPTION 'candidate:verify required' USING ERRCODE = '42501';
    END IF;
    IF NEW.verification_status = 'unverified' THEN
      NEW.verified_by := NULL; NEW.verified_at := NULL;
    ELSE
      NEW.verified_by := gb.actor_id(); NEW.verified_at := now();
    END IF;
  ELSE
    NEW.verified_by := OLD.verified_by; NEW.verified_at := OLD.verified_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER passports_guard BEFORE INSERT OR UPDATE ON passports FOR EACH ROW EXECUTE FUNCTION gb.passports_guard();

-- Keep candidates.passport_expiry equal to the current passport's printed expiry (unchanged when there is none).
CREATE FUNCTION gb.passports_sync_expiry() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE cur date;
BEGIN
  SELECT expiry_date INTO cur FROM passports
   WHERE candidate_id = NEW.candidate_id AND is_current AND archived_at IS NULL;
  IF FOUND THEN
    UPDATE candidates SET passport_expiry = cur WHERE id = NEW.candidate_id AND passport_expiry IS DISTINCT FROM cur;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER passports_sync_expiry AFTER INSERT OR UPDATE ON passports FOR EACH ROW EXECUTE FUNCTION gb.passports_sync_expiry();

ALTER TABLE passports ENABLE ROW LEVEL SECURITY;
ALTER TABLE passports FORCE ROW LEVEL SECURITY;
CREATE POLICY passports_select ON passports FOR SELECT TO gb_app
  USING (gb.candidate_scope('candidate:view', candidate_id));
CREATE POLICY passports_insert ON passports FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND gb.candidate_scope('candidate:update', candidate_id));
CREATE POLICY passports_update ON passports FOR UPDATE TO gb_app
  USING (gb.candidate_scope('candidate:update', candidate_id))
  WITH CHECK (gb.candidate_scope('candidate:update', candidate_id));
GRANT SELECT, INSERT ON passports TO gb_app;
GRANT UPDATE (number_enc, number_hash, number_last4, issuing_country, authority, issue_date, expiry_date,
              verification_status, is_current, archived_at) ON passports TO gb_app;

-- ───────────── family members ─────────────
CREATE TABLE family_members (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id     uuid NOT NULL REFERENCES candidates(id),
  relation         text NOT NULL CHECK (relation IN ('spouse', 'child', 'sibling', 'other')),
  given_names      text NOT NULL CHECK (length(btrim(given_names)) BETWEEN 1 AND 120),
  family_name      text CHECK (family_name IS NULL OR length(family_name) <= 120),
  dob              date CHECK (dob IS NULL OR dob >= DATE '1900-01-01'),
  birth_place      text CHECK (birth_place IS NULL OR length(birth_place) <= 120),
  gender           text NOT NULL DEFAULT 'unknown' CHECK (gender IN ('male', 'female', 'unknown')),
  in_care          boolean NOT NULL DEFAULT false,                         -- depends on the candidate
  as_printed       boolean NOT NULL DEFAULT false,                         -- names copied exactly from a document
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE TRIGGER family_members_touch BEFORE UPDATE ON family_members FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX family_members_candidate_idx ON family_members (candidate_id) WHERE archived_at IS NULL;

ALTER TABLE family_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE family_members FORCE ROW LEVEL SECURITY;
CREATE POLICY family_members_select ON family_members FOR SELECT TO gb_app
  USING (gb.candidate_scope('candidate:view', candidate_id));
CREATE POLICY family_members_insert ON family_members FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND gb.candidate_scope('candidate:update', candidate_id));
CREATE POLICY family_members_update ON family_members FOR UPDATE TO gb_app
  USING (gb.candidate_scope('candidate:update', candidate_id))
  WITH CHECK (gb.candidate_scope('candidate:update', candidate_id));
GRANT SELECT, INSERT ON family_members TO gb_app;
GRANT UPDATE (relation, given_names, family_name, dob, birth_place, gender, in_care, as_printed, archived_at) ON family_members TO gb_app;
