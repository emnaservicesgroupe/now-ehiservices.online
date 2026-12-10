-- 0009_jobs: job orders per employer, an optional link from an application to the job it answers,
-- and the read-only public view of open jobs for the website (docs/03 §2.4 `jobs`; docs/11 JOB-00, WEB-02).
--
-- Visibility: a job is visible to someone who holds job:view AND can see its employer (the employers' own RLS
-- applies inside the sub-select), exactly as applications follow their candidate.

CREATE TABLE jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id    uuid NOT NULL REFERENCES legal_entities(id),
  employer_id        uuid NOT NULL REFERENCES employers(id),
  title              text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 120),
  title_ar           text CHECK (title_ar IS NULL OR char_length(btrim(title_ar)) BETWEEN 2 AND 120),
  country            text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  city               text CHECK (city IS NULL OR char_length(btrim(city)) BETWEEN 1 AND 120),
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
  description        text CHECK (description IS NULL OR char_length(description) <= 5000),
  publication_status text NOT NULL DEFAULT 'draft' CHECK (publication_status IN ('draft', 'published', 'paused', 'filled', 'expired')),
  published_at       timestamptz,
  salary_public      boolean NOT NULL DEFAULT false,   -- the website shows the salary only when staff opt in
  archived_at        timestamptz,
  creator_user_id    uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  version            integer NOT NULL DEFAULT 1,
  CHECK (salary_min IS NULL OR salary_max IS NULL OR salary_min <= salary_max),
  CHECK ((salary_min IS NULL AND salary_max IS NULL) OR currency IS NOT NULL),
  CHECK (publication_status = 'draft' OR published_at IS NOT NULL)
);
CREATE TRIGGER jobs_touch BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX jobs_list_idx ON jobs (created_at DESC, id DESC) WHERE archived_at IS NULL;
CREATE INDEX jobs_employer_idx ON jobs (employer_id) WHERE archived_at IS NULL;
CREATE INDEX jobs_title_trgm ON jobs USING gin (title gin_trgm_ops);

-- Entity always copied from the employer; first publication stamped once.
CREATE FUNCTION gb.jobs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE ent uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT legal_entity_id INTO ent FROM employers WHERE id = NEW.employer_id;
    IF ent IS NULL THEN RAISE EXCEPTION 'employer not found' USING ERRCODE = '23503'; END IF;
    NEW.legal_entity_id := ent;
  ELSIF NEW.employer_id <> OLD.employer_id THEN
    RAISE EXCEPTION 'a job cannot be moved to another employer' USING ERRCODE = '23514';
  END IF;
  IF NEW.publication_status <> 'draft' AND NEW.published_at IS NULL THEN NEW.published_at := now(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_guard BEFORE INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION gb.jobs_guard();

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY jobs_select ON jobs FOR SELECT TO gb_app
  USING (gb.has_perm_any('job:view') AND EXISTS (SELECT 1 FROM employers e WHERE e.id = employer_id));
CREATE POLICY jobs_insert ON jobs FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND gb.has_perm_any('job:create')
    AND EXISTS (SELECT 1 FROM employers e WHERE e.id = employer_id));
CREATE POLICY jobs_update ON jobs FOR UPDATE TO gb_app
  USING (gb.has_perm_any('job:update') AND EXISTS (SELECT 1 FROM employers e WHERE e.id = employer_id))
  WITH CHECK (gb.has_perm_any('job:update') AND EXISTS (SELECT 1 FROM employers e WHERE e.id = employer_id));
GRANT SELECT, INSERT ON jobs TO gb_app;   -- never DELETE: archive instead
GRANT UPDATE (title, title_ar, country, city, positions, salary_min, salary_max, currency, gross_net, hours_per_week,
              accommodation, meals, eligibility, deadline, description, publication_status, salary_public, archived_at) ON jobs TO gb_app;

-- ---------------------------------------------------------------------------------------------- applications → job
-- Optional: an application may answer a specific job order. The link is fixed at creation and must match the employer;
-- a new application to a job needs the job to be open (published, not archived, deadline not passed).
ALTER TABLE employer_applications ADD COLUMN job_id uuid REFERENCES jobs(id);
CREATE INDEX applications_job_idx ON employer_applications (job_id) WHERE job_id IS NOT NULL;

CREATE FUNCTION gb.application_job_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE j record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.job_id IS DISTINCT FROM OLD.job_id THEN
      RAISE EXCEPTION 'an application cannot be moved to another job' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.job_id IS NULL THEN RETURN NEW; END IF;
  SELECT employer_id, publication_status, deadline, archived_at INTO j FROM jobs WHERE id = NEW.job_id;
  IF NOT FOUND OR j.employer_id <> NEW.employer_id THEN
    RAISE EXCEPTION 'the job does not belong to this employer' USING ERRCODE = '23514';
  END IF;
  IF j.publication_status <> 'published' OR j.archived_at IS NOT NULL OR (j.deadline IS NOT NULL AND j.deadline < current_date) THEN
    RAISE EXCEPTION 'this job is not open for applications' USING ERRCODE = 'P0001', HINT = 'rule.job_closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_job_guard BEFORE INSERT OR UPDATE ON employer_applications FOR EACH ROW EXECUTE FUNCTION gb.application_job_guard();

-- ---------------------------------------------------------------------------------------------- public website
-- The ONLY way an anonymous visitor reads jobs. Never returns the employer, staff or internal fields; salary only when opted in.
CREATE FUNCTION gb.public_job_rows(p_id uuid, p_q text, p_country text, p_limit integer, p_offset integer)
RETURNS TABLE (id uuid, title text, title_ar text, country text, city text, positions integer,
               salary_min numeric, salary_max numeric, currency text, gross_net text, hours_per_week smallint,
               accommodation boolean, meals boolean, eligibility text, deadline date, description text,
               published_at timestamptz, total bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT j.id, j.title, j.title_ar, j.country, j.city, j.positions,
         CASE WHEN j.salary_public THEN j.salary_min END, CASE WHEN j.salary_public THEN j.salary_max END,
         CASE WHEN j.salary_public THEN j.currency END, CASE WHEN j.salary_public THEN j.gross_net END,
         j.hours_per_week, j.accommodation, j.meals, j.eligibility, j.deadline, j.description, j.published_at,
         count(*) OVER ()
  FROM jobs j JOIN employers e ON e.id = j.employer_id
  WHERE j.publication_status = 'published' AND j.archived_at IS NULL AND e.status = 'active'
    AND (j.deadline IS NULL OR j.deadline >= current_date)
    AND (p_id IS NULL OR j.id = p_id)
    AND (p_country IS NULL OR j.country = p_country)
    AND (p_q IS NULL OR j.title ILIKE '%' || p_q || '%' ESCAPE '\' OR j.title_ar ILIKE '%' || p_q || '%' ESCAPE '\'
         OR j.city ILIKE '%' || p_q || '%' ESCAPE '\')
  ORDER BY j.published_at DESC, j.id
  LIMIT least(greatest(coalesce(p_limit, 20), 1), 50) OFFSET greatest(coalesce(p_offset, 0), 0)
$$;
CREATE FUNCTION gb.public_job_countries() RETURNS TABLE (country text, count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT j.country, count(*) FROM jobs j JOIN employers e ON e.id = j.employer_id
  WHERE j.publication_status = 'published' AND j.archived_at IS NULL AND e.status = 'active'
    AND (j.deadline IS NULL OR j.deadline >= current_date)
  GROUP BY j.country ORDER BY j.country
$$;
REVOKE ALL ON FUNCTION gb.public_job_rows(uuid, text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION gb.public_job_countries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.public_job_rows(uuid, text, text, integer, integer) TO gb_app;
GRANT EXECUTE ON FUNCTION gb.public_job_countries() TO gb_app;
