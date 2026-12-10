-- 0005_applications: employers and employer applications with a database-enforced state machine.
-- Design: a candidate is "applied" ONLY when an application row exists (created by an explicit submit). Every status change is
-- validated, stamped and written to an append-only history by triggers, so no code path (API bug, future module, manual SQL as
-- the app role) can skip validation, reasons or history.

-- Permission check without a record scope: used where visibility is derived from ANOTHER row (the candidate).
CREATE FUNCTION gb.has_perm_any(perm text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE
    WHEN gb.actor_id() IS NULL OR NOT gb.actor_active() THEN false
    WHEN gb.is_owner_only(perm) THEN gb.actor_is_owner()
    ELSE EXISTS (SELECT 1 FROM scope_grants g WHERE g.user_id = gb.actor_id() AND gb.perm_covers(g.permission, perm) AND gb.grant_valid(g.id))
  END
$$;

-- ---------------------------------------------------------------------------------------------- employers
CREATE TABLE employers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 160),
  country          text CHECK (country IS NULL OR char_length(country) BETWEEN 2 AND 80),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX employers_name_unique ON employers (legal_entity_id, lower(btrim(name)));
CREATE TRIGGER employers_touch BEFORE UPDATE ON employers FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE employers ENABLE ROW LEVEL SECURITY;
ALTER TABLE employers FORCE ROW LEVEL SECURITY;
CREATE POLICY employers_select ON employers FOR SELECT TO gb_app
  USING (gb.has_scope('employer:view', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, creator_user_id, id, 'employer'));
CREATE POLICY employers_insert ON employers FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id()
    AND gb.has_scope('employer:create', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, creator_user_id, id, 'employer'));
CREATE POLICY employers_update ON employers FOR UPDATE TO gb_app
  USING (gb.has_scope('employer:update', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, creator_user_id, id, 'employer'))
  WITH CHECK (gb.has_scope('employer:update', legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, creator_user_id, id, 'employer'));
GRANT SELECT, INSERT ON employers TO gb_app;
GRANT UPDATE (name, country, status) ON employers TO gb_app;

-- ---------------------------------------------------------------------------------------------- state machine data
CREATE TABLE application_transitions (
  from_status text NOT NULL,
  to_status   text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
-- Generated from packages/workflows (TRANSITIONS); a parity test fails the build if they ever differ.
INSERT INTO application_transitions (from_status, to_status) VALUES
  ('applied', 'waiting_review'),
  ('applied', 'interview_scheduled'),
  ('applied', 'interview_completed'),
  ('applied', 'documents_required'),
  ('applied', 'accepted'),
  ('applied', 'rejected'),
  ('applied', 'on_hold'),
  ('applied', 'withdrawn'),
  ('applied', 'cancelled'),
  ('waiting_review', 'interview_scheduled'),
  ('waiting_review', 'interview_completed'),
  ('waiting_review', 'documents_required'),
  ('waiting_review', 'accepted'),
  ('waiting_review', 'rejected'),
  ('waiting_review', 'on_hold'),
  ('waiting_review', 'withdrawn'),
  ('waiting_review', 'cancelled'),
  ('interview_scheduled', 'interview_completed'),
  ('interview_scheduled', 'accepted'),
  ('interview_scheduled', 'rejected'),
  ('interview_scheduled', 'on_hold'),
  ('interview_scheduled', 'withdrawn'),
  ('interview_scheduled', 'cancelled'),
  ('interview_completed', 'accepted'),
  ('interview_completed', 'rejected'),
  ('interview_completed', 'on_hold'),
  ('interview_completed', 'withdrawn'),
  ('interview_completed', 'cancelled'),
  ('documents_required', 'waiting_review'),
  ('documents_required', 'rejected'),
  ('documents_required', 'on_hold'),
  ('documents_required', 'withdrawn'),
  ('documents_required', 'cancelled'),
  ('accepted', 'on_hold'),
  ('accepted', 'withdrawn'),
  ('accepted', 'cancelled'),
  ('on_hold', 'waiting_review'),
  ('on_hold', 'interview_scheduled'),
  ('on_hold', 'withdrawn'),
  ('on_hold', 'cancelled');

-- ---------------------------------------------------------------------------------------------- applications
CREATE TABLE employer_applications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id   uuid NOT NULL REFERENCES legal_entities(id),
  candidate_id      uuid NOT NULL REFERENCES candidates(id),
  employer_id       uuid NOT NULL REFERENCES employers(id),
  position          text NOT NULL CHECK (char_length(btrim(position)) BETWEEN 2 AND 120),
  status            text NOT NULL DEFAULT 'applied' CHECK (status IN
                      ('applied','waiting_review','interview_scheduled','interview_completed','documents_required','accepted','rejected','on_hold','withdrawn','cancelled')),
  is_primary        boolean NOT NULL DEFAULT false,
  submitted_by      uuid NOT NULL REFERENCES users(id),
  submitted_at      timestamptz NOT NULL DEFAULT now(),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  CHECK (NOT is_primary OR status = 'accepted')
);
-- one application per (candidate, employer, position): re-submitting is refused, history is never duplicated
CREATE UNIQUE INDEX applications_no_duplicate ON employer_applications (candidate_id, employer_id, lower(btrim(position)));
CREATE UNIQUE INDEX applications_one_primary  ON employer_applications (candidate_id) WHERE is_primary;
CREATE INDEX applications_candidate_idx ON employer_applications (candidate_id);
CREATE INDEX applications_status_idx    ON employer_applications (status);
CREATE TRIGGER applications_touch BEFORE UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.touch();

CREATE TABLE application_status_history (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id      uuid NOT NULL REFERENCES employer_applications(id),
  candidate_id        uuid NOT NULL REFERENCES candidates(id),
  from_status         text,
  to_status           text NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('created', 'transition', 'correction')),
  changed_by          uuid REFERENCES users(id),
  changed_by_is_owner boolean NOT NULL DEFAULT false,
  reason              text,
  note                text,
  at                  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX application_history_app_idx ON application_status_history (application_id, id);
CREATE TRIGGER application_history_no_update BEFORE UPDATE OR DELETE ON application_status_history FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER application_history_no_truncate BEFORE TRUNCATE ON application_status_history FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

-- Validation + stamping. SECURITY DEFINER so it can read the transition table, which the app role cannot.
CREATE FUNCTION gb.application_guard() RETURNS trigger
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
      IF NEW.status IN ('rejected', 'withdrawn', 'cancelled') AND v_reason IS NULL THEN
        RAISE EXCEPTION 'a reason is required for %', NEW.status USING ERRCODE = '23514';
      END IF;
    END IF;
    NEW.status_changed_at := now();
    IF NEW.status <> 'accepted' THEN NEW.is_primary := false; END IF;   -- losing "accepted" loses "primary"
  END IF;

  IF NEW.is_primary AND NOT OLD.is_primary AND NOT gb.has_perm_any('application:set_primary') THEN
    RAISE EXCEPTION 'not allowed to choose the primary application' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_guard BEFORE INSERT OR UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.application_guard();

CREATE FUNCTION gb.application_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO application_status_history (application_id, candidate_id, from_status, to_status, kind, changed_by, changed_by_is_owner)
    VALUES (NEW.id, NEW.candidate_id, NULL, NEW.status, 'created', NEW.submitted_by, coalesce(gb.actor_is_owner(), false));
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO application_status_history (application_id, candidate_id, from_status, to_status, kind, changed_by, changed_by_is_owner, reason, note)
    VALUES (NEW.id, NEW.candidate_id, OLD.status, NEW.status,
            CASE WHEN coalesce(current_setting('app.status_correction', true), '') = 'on' THEN 'correction' ELSE 'transition' END,
            gb.actor_id(), coalesce(gb.actor_is_owner(), false),
            nullif(btrim(coalesce(current_setting('app.status_reason', true), '')), ''),
            nullif(btrim(coalesce(current_setting('app.status_note', true), '')), ''));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER applications_history AFTER INSERT OR UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.application_history();

-- ---------------------------------------------------------------------------------------------- row-level security
-- Visibility of an application = visibility of its CANDIDATE (candidates' own RLS applies inside the sub-select) + a permission.
ALTER TABLE employer_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_applications FORCE ROW LEVEL SECURITY;
CREATE POLICY applications_select ON employer_applications FOR SELECT TO gb_app
  USING (gb.has_perm_any('application:view') AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id));
CREATE POLICY applications_insert ON employer_applications FOR INSERT TO gb_app
  WITH CHECK (submitted_by = gb.actor_id() AND gb.has_perm_any('application:create')
    AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id)
    AND EXISTS (SELECT 1 FROM employers e WHERE e.id = employer_id));
CREATE POLICY applications_update ON employer_applications FOR UPDATE TO gb_app
  USING (gb.has_perm_any('application:update') AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id))
  WITH CHECK (gb.has_perm_any('application:update') AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id));
GRANT SELECT, INSERT ON employer_applications TO gb_app;
GRANT UPDATE (status, is_primary) ON employer_applications TO gb_app;

ALTER TABLE application_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_status_history FORCE ROW LEVEL SECURITY;
CREATE POLICY application_history_select ON application_status_history FOR SELECT TO gb_app
  USING (gb.has_perm_any('application:view') AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id));
GRANT SELECT ON application_status_history TO gb_app;
