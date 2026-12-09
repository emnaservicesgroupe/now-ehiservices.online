-- 0006_jobs_applications: job orders per employer, and candidates' applications to them
-- (docs/03 §2.4 `jobs` + `employer_applications`; docs/01 APP-01/APP-02; docs/04 `application:submit`).
--
-- Deliberate simplification until service cases and the workflow engine land (WF-01, CAN-01 "service cases"):
-- an application points at the candidate directly (case_id is added later and back-filled), and its status
-- is a small fixed state machine enforced here in the database rather than by workflow_versions.
--
-- Visibility: a job is visible only to someone who may see it (job:view) AND its employer (employer:view);
-- an application only to someone who may see it (application:view) AND its candidate (candidate:view).

-- ───────────── jobs ─────────────
CREATE TABLE jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id    uuid NOT NULL REFERENCES legal_entities(id),
  employer_id        uuid NOT NULL REFERENCES employers(id),
  title              text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 200),
  title_ar           text CHECK (title_ar IS NULL OR length(btrim(title_ar)) BETWEEN 2 AND 200),
  country            text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  city               text CHECK (city IS NULL OR length(city) <= 120),
  positions          integer NOT NULL DEFAULT 1 CHECK (positions BETWEEN 1 AND 10000),
  salary_min         numeric(12,2) CHECK (salary_min IS NULL OR salary_min >= 0),
  salary_max         numeric(12,2) CHECK (salary_max IS NULL OR salary_max >= 0),
  currency           text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  gross_net          text CHECK (gross_net IS NULL OR gross_net IN ('gross', 'net')),
  hours_per_week     smallint CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 84),
  accommodation      boolean,
  meals              boolean,
  eligibility        text NOT NULL DEFAULT 'both' CHECK (eligibility IN ('inside', 'outside', 'both')),  -- inside / outside Albania
  deadline           date,
  description        text CHECK (description IS NULL OR length(description) <= 5000),
  publication_status text NOT NULL DEFAULT 'draft' CHECK (publication_status IN ('draft', 'published', 'paused', 'filled', 'expired')),
  published_at       timestamptz,
  department_id      uuid REFERENCES departments(id),
  creator_user_id    uuid NOT NULL REFERENCES users(id),
  owner_user_id      uuid REFERENCES users(id),
  assignee_user_id   uuid REFERENCES users(id),
  archived_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  version            integer NOT NULL DEFAULT 1,
  CHECK (salary_min IS NULL OR salary_max IS NULL OR salary_min <= salary_max),
  CHECK ((salary_min IS NULL AND salary_max IS NULL) OR currency IS NOT NULL),     -- an amount always has a currency
  CHECK (publication_status = 'draft' OR published_at IS NOT NULL)
);
CREATE TRIGGER jobs_touch BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX jobs_list_idx ON jobs (created_at DESC, id DESC) WHERE archived_at IS NULL;
CREATE INDEX jobs_employer_idx ON jobs (employer_id) WHERE archived_at IS NULL;
CREATE INDEX jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);

-- The first publication is stamped once; the job's entity always matches its employer's.
CREATE FUNCTION gb.jobs_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE ent uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT legal_entity_id INTO ent FROM employers WHERE id = NEW.employer_id AND archived_at IS NULL;
    IF ent IS NULL THEN RAISE EXCEPTION 'employer not found or archived' USING ERRCODE = '23503'; END IF;
    IF ent <> NEW.legal_entity_id THEN RAISE EXCEPTION 'job and employer belong to different legal entities' USING ERRCODE = '23514'; END IF;
  END IF;
  IF NEW.publication_status <> 'draft' AND NEW.published_at IS NULL THEN NEW.published_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_guard BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION gb.jobs_guard();

CREATE FUNCTION gb.job_scope(perm text, p_job uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM jobs j WHERE j.id = p_job
      AND gb.has_scope(perm, j.legal_entity_id, j.department_id, j.assignee_user_id, j.owner_user_id, j.creator_user_id, j.id, 'job')
      AND gb.employer_scope('employer:view', j.employer_id))
$$;
REVOKE ALL ON FUNCTION gb.job_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.job_scope(text, uuid) TO gb_app;

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY jobs_select ON jobs FOR SELECT TO gb_app
  USING (gb.has_scope('job:view', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'job')
         AND gb.employer_scope('employer:view', employer_id));
CREATE POLICY jobs_insert ON jobs FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id()
    AND gb.has_scope('job:create', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'job')
    AND gb.employer_scope('employer:view', employer_id));
CREATE POLICY jobs_update ON jobs FOR UPDATE TO gb_app
  USING (gb.has_scope('job:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'job')
         AND gb.employer_scope('employer:view', employer_id))
  WITH CHECK (gb.has_scope('job:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'job'));

GRANT SELECT, INSERT ON jobs TO gb_app;                                   -- never DELETE
-- The employer link, entity, authorship and publication stamp are fixed through the app role.
GRANT UPDATE (title, title_ar, country, city, positions, salary_min, salary_max, currency, gross_net, hours_per_week,
              accommodation, meals, eligibility, deadline, description, publication_status, department_id, archived_at) ON jobs TO gb_app;

-- ───────────── applications ─────────────
CREATE FUNCTION gb.candidate_scope(perm text, p_candidate uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM candidates c WHERE c.id = p_candidate
      AND gb.has_scope(perm, c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate'))
$$;
REVOKE ALL ON FUNCTION gb.candidate_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_scope(text, uuid) TO gb_app;

CREATE TABLE employer_applications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id   uuid NOT NULL REFERENCES legal_entities(id),
  candidate_id      uuid NOT NULL REFERENCES candidates(id),
  job_id            uuid NOT NULL REFERENCES jobs(id),
  employer_id       uuid NOT NULL REFERENCES employers(id),           -- copied from the job by the guard trigger
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'withdrawn', 'cancelled')),
  employer_response text NOT NULL DEFAULT 'none' CHECK (employer_response IN ('none', 'awaiting', 'accepted', 'rejected')),
  submitted_at      timestamptz,
  submitted_by      uuid REFERENCES users(id),
  decision_reason   text CHECK (decision_reason IS NULL OR length(decision_reason) <= 1000),
  is_primary        boolean NOT NULL DEFAULT false,
  notes             text CHECK (notes IS NULL OR length(notes) <= 2000),
  department_id     uuid REFERENCES departments(id),
  creator_user_id   uuid NOT NULL REFERENCES users(id),
  owner_user_id     uuid REFERENCES users(id),
  assignee_user_id  uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  -- "Submitted" is a fact with a time and a person; a draft never counts as submitted (docs/03 §3).
  CHECK ((submitted_at IS NULL) = (submitted_by IS NULL)),
  CHECK (status = 'draft' OR status = 'cancelled' OR submitted_at IS NOT NULL),
  CHECK (status <> 'draft' OR submitted_at IS NULL),
  CHECK (employer_response = 'none' OR submitted_at IS NOT NULL),
  CHECK (employer_response <> 'rejected' OR decision_reason IS NOT NULL)
);
CREATE TRIGGER employer_applications_touch BEFORE UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.touch();
-- BR-10/25: a candidate is never put forward twice for the same job.
CREATE UNIQUE INDEX employer_applications_unique ON employer_applications (candidate_id, employer_id, job_id);
-- One primary application per candidate.
CREATE UNIQUE INDEX employer_applications_one_primary ON employer_applications (candidate_id) WHERE is_primary;
CREATE INDEX employer_applications_job_idx ON employer_applications (job_id, created_at DESC);
CREATE INDEX employer_applications_list_idx ON employer_applications (created_at DESC, id DESC);

-- Central rules for an application (until the workflow engine takes over):
--   draft → submitted | cancelled;  submitted → withdrawn;  withdrawn and cancelled are final.
--   Submitting needs `application:submit` and an open job (published, deadline not passed).
--   The employer's answer is recorded only on a submitted application; a rejection carries a reason.
CREATE FUNCTION gb.applications_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE j jobs%ROWTYPE; c candidates%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO j FROM jobs WHERE id = NEW.job_id AND archived_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'job not found or archived' USING ERRCODE = '23503'; END IF;
    SELECT * INTO c FROM candidates WHERE id = NEW.candidate_id AND archived_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'candidate not found or archived' USING ERRCODE = '23503'; END IF;
    IF j.legal_entity_id <> c.legal_entity_id OR NEW.legal_entity_id <> c.legal_entity_id THEN
      RAISE EXCEPTION 'candidate, job and application belong to different legal entities' USING ERRCODE = '23514';
    END IF;
    IF j.publication_status IN ('filled', 'expired') THEN
      RAISE EXCEPTION 'job_closed' USING ERRCODE = 'P0001', HINT = 'job_closed';
    END IF;
    NEW.employer_id := j.employer_id;
    NEW.status := 'draft'; NEW.employer_response := 'none'; NEW.submitted_at := NULL; NEW.submitted_by := NULL;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF NEW.status <> OLD.status THEN
    IF NOT ((OLD.status = 'draft' AND NEW.status IN ('submitted', 'cancelled'))
         OR (OLD.status = 'submitted' AND NEW.status = 'withdrawn')) THEN
      RAISE EXCEPTION 'transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'P0001', HINT = 'invalid_transition';
    END IF;
    IF NEW.status = 'submitted' THEN
      IF NOT gb.has_scope('application:submit', NEW.legal_entity_id, NEW.department_id, NEW.assignee_user_id, NEW.owner_user_id, NEW.creator_user_id, NEW.id, 'application') THEN
        RAISE EXCEPTION 'not allowed to submit' USING ERRCODE = '42501';
      END IF;
      SELECT * INTO j FROM jobs WHERE id = NEW.job_id;
      IF j.archived_at IS NOT NULL OR j.publication_status <> 'published' OR (j.deadline IS NOT NULL AND j.deadline < current_date) THEN
        RAISE EXCEPTION 'job_not_open' USING ERRCODE = 'P0001', HINT = 'job_not_open';
      END IF;
      NEW.submitted_at := now(); NEW.submitted_by := gb.actor_id(); NEW.employer_response := 'awaiting';
    END IF;
  ELSE
    NEW.submitted_at := OLD.submitted_at; NEW.submitted_by := OLD.submitted_by;  -- never rewritten
  END IF;
  IF NEW.employer_response <> OLD.employer_response
     AND NOT (NEW.status = 'submitted' AND OLD.status = 'submitted' AND NEW.employer_response <> 'none')
     AND NOT (OLD.status = 'draft' AND NEW.status = 'submitted') THEN
    RAISE EXCEPTION 'the employer response is recorded only on a submitted application' USING ERRCODE = 'P0001', HINT = 'not_submitted';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employer_applications_guard BEFORE INSERT OR UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.applications_guard();

ALTER TABLE employer_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_applications FORCE ROW LEVEL SECURITY;
CREATE POLICY employer_applications_select ON employer_applications FOR SELECT TO gb_app
  USING (gb.has_scope('application:view', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'application')
         AND gb.candidate_scope('candidate:view', candidate_id));
CREATE POLICY employer_applications_insert ON employer_applications FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id()
    AND gb.has_scope('application:create', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'application')
    AND gb.candidate_scope('candidate:view', candidate_id)
    AND gb.job_scope('job:view', job_id));
CREATE POLICY employer_applications_update ON employer_applications FOR UPDATE TO gb_app
  USING (gb.has_scope('application:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'application')
         AND gb.candidate_scope('candidate:view', candidate_id))
  WITH CHECK (gb.has_scope('application:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'application'));

GRANT SELECT, INSERT ON employer_applications TO gb_app;                  -- never DELETE
GRANT UPDATE (status, employer_response, decision_reason, is_primary, notes, department_id) ON employer_applications TO gb_app;
