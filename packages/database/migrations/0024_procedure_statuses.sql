-- 0024_procedure_statuses: the procedure after an employer accepts a candidate, and passport expiry suggestions.
--
-- 1. New application statuses after "accepted": contract_signed -> visa_applied (waiting for the visa) -> visa_received
--    -> travelled, plus visa_refused (needs a reason, like rejected). travelled and visa_refused are final; only an owner
--    correction can leave them. The primary application may now sit anywhere from accepted to travelled.
--    packages/workflows (TRANSITIONS) holds the same table; the parity test fails the build if they differ.
-- 2. passports.expiry_confirmed: false while the expiry is only the suggestion "issue date + 5 years" and nobody has
--    checked it against the passport. Existing rows were typed from the passport, so they stay confirmed (no bulk change).

CREATE FUNCTION gb.application_accepted_or_later(s text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT s IN ('accepted', 'contract_signed', 'visa_applied', 'visa_received', 'travelled') $$;

ALTER TABLE employer_applications DROP CONSTRAINT employer_applications_status_check;
ALTER TABLE employer_applications ADD CONSTRAINT employer_applications_status_check CHECK (status IN
  ('applied','waiting_review','interview_scheduled','interview_completed','documents_required',
   'accepted','contract_signed','visa_applied','visa_received','visa_refused','travelled',
   'rejected','on_hold','withdrawn','cancelled'));
ALTER TABLE employer_applications DROP CONSTRAINT employer_applications_check;
ALTER TABLE employer_applications ADD CONSTRAINT employer_applications_primary_accepted
  CHECK (NOT is_primary OR gb.application_accepted_or_later(status));

INSERT INTO application_transitions (from_status, to_status) VALUES
  ('accepted', 'contract_signed'),
  ('accepted', 'visa_applied'),
  ('contract_signed', 'visa_applied'),
  ('contract_signed', 'on_hold'),
  ('contract_signed', 'withdrawn'),
  ('contract_signed', 'cancelled'),
  ('visa_applied', 'visa_received'),
  ('visa_applied', 'visa_refused'),
  ('visa_applied', 'on_hold'),
  ('visa_applied', 'withdrawn'),
  ('visa_applied', 'cancelled'),
  ('visa_received', 'travelled'),
  ('visa_received', 'on_hold'),
  ('visa_received', 'withdrawn'),
  ('visa_received', 'cancelled'),
  ('on_hold', 'accepted'),
  ('on_hold', 'contract_signed'),
  ('on_hold', 'visa_applied');

CREATE OR REPLACE FUNCTION gb.application_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  c_entity uuid; e_entity uuid; corr boolean; v_reason text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT legal_entity_id INTO c_entity FROM candidates WHERE id = NEW.candidate_id;
    SELECT legal_entity_id INTO e_entity FROM employers  WHERE id = NEW.employer_id;
    IF c_entity IS NULL OR e_entity IS NULL OR c_entity <> e_entity THEN
      RAISE EXCEPTION 'candidate and employer must belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
    NEW.legal_entity_id := c_entity;
    NEW.status := 'applied';
    NEW.is_primary := false;
    NEW.status_changed_at := now();
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.candidate_id <> OLD.candidate_id OR NEW.employer_id <> OLD.employer_id OR NEW.position <> OLD.position THEN
    RAISE EXCEPTION 'an application cannot be moved to another candidate, employer or position' USING ERRCODE = '23514';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    corr := coalesce(current_setting('app.status_correction', true), '') = 'on';
    v_reason := nullif(btrim(coalesce(current_setting('app.status_reason', true), '')), '');
    IF corr THEN
      IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner may correct a status' USING ERRCODE = '42501'; END IF;
      IF v_reason IS NULL THEN RAISE EXCEPTION 'a correction requires a reason' USING ERRCODE = '23514'; END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM application_transitions WHERE from_status = OLD.status AND to_status = NEW.status) THEN
        RAISE EXCEPTION 'transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
      END IF;
      IF NEW.status IN ('rejected', 'visa_refused', 'withdrawn', 'cancelled') AND v_reason IS NULL THEN
        RAISE EXCEPTION 'a reason is required for %', NEW.status USING ERRCODE = '23514';
      END IF;
    END IF;
    NEW.status_changed_at := now();
    IF NOT gb.application_accepted_or_later(NEW.status) THEN NEW.is_primary := false; END IF;   -- leaving the accepted procedure loses "primary"
  END IF;

  IF NEW.is_primary AND NOT OLD.is_primary AND NOT gb.has_perm_any('application:set_primary') THEN
    RAISE EXCEPTION 'not allowed to choose the primary application' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------------------------- passport expiry
ALTER TABLE passports ADD COLUMN expiry_confirmed boolean NOT NULL DEFAULT true;
GRANT UPDATE (expiry_confirmed) ON passports TO gb_app;
-- A suggested expiry is never "verified": verifying the passport also confirms its expiry.
CREATE FUNCTION gb.passports_expiry_confirm() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.verification_status = 'verified' THEN NEW.expiry_confirmed := true; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER passports_zz_expiry_confirm BEFORE INSERT OR UPDATE ON passports FOR EACH ROW EXECUTE FUNCTION gb.passports_expiry_confirm();
