-- 0008_public_jobs: the website's job list (WEB-02). Anonymous visitors never touch the jobs table: they read
-- through two SECURITY DEFINER functions that return only open jobs and only the columns meant for the public.
-- Never public: the employer's identity, internal notes, scope/ownership columns, who created or published it.

-- The salary is shown on the website only when staff choose to (default: hidden).
ALTER TABLE jobs ADD COLUMN salary_public boolean NOT NULL DEFAULT false;
GRANT UPDATE (salary_public) ON jobs TO gb_app;

-- "Open" for the public: published, not archived, deadline not passed, employer not archived.
CREATE FUNCTION gb.public_job_rows(p_id uuid, p_q text, p_country text, p_limit int, p_offset int)
RETURNS TABLE (
  id uuid, title text, title_ar text, country text, city text, positions int,
  salary_min numeric, salary_max numeric, currency text, gross_net text, hours_per_week int,
  accommodation boolean, meals boolean, eligibility text, deadline date, description text, published_at timestamptz,
  total bigint
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT j.id, j.title, j.title_ar, j.country, j.city, j.positions,
         CASE WHEN j.salary_public THEN j.salary_min END, CASE WHEN j.salary_public THEN j.salary_max END,
         CASE WHEN j.salary_public THEN j.currency END, CASE WHEN j.salary_public THEN j.gross_net END,
         j.hours_per_week, j.accommodation, j.meals, j.eligibility, j.deadline, j.description, j.published_at,
         count(*) OVER ()
    FROM jobs j JOIN employers e ON e.id = j.employer_id
   WHERE j.publication_status = 'published' AND j.archived_at IS NULL AND e.archived_at IS NULL
     AND (j.deadline IS NULL OR j.deadline >= current_date)
     AND (p_id IS NULL OR j.id = p_id)
     AND (p_country IS NULL OR j.country = p_country)
     AND (p_q IS NULL OR j.title ILIKE '%' || p_q || '%' OR j.title_ar ILIKE '%' || p_q || '%' OR j.city ILIKE '%' || p_q || '%')
   ORDER BY j.published_at DESC, j.id DESC
   LIMIT least(greatest(coalesce(p_limit, 20), 1), 50) OFFSET least(greatest(coalesce(p_offset, 0), 0), 10000)
$$;
REVOKE ALL ON FUNCTION gb.public_job_rows(uuid, text, text, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.public_job_rows(uuid, text, text, int, int) TO gb_app;

-- Countries that currently have open jobs (for the website's filter).
CREATE FUNCTION gb.public_job_countries() RETURNS TABLE (country text, n bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT j.country, count(*) FROM jobs j JOIN employers e ON e.id = j.employer_id
   WHERE j.publication_status = 'published' AND j.archived_at IS NULL AND e.archived_at IS NULL
     AND (j.deadline IS NULL OR j.deadline >= current_date)
   GROUP BY j.country ORDER BY j.country
$$;
REVOKE ALL ON FUNCTION gb.public_job_countries() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.public_job_countries() TO gb_app;
