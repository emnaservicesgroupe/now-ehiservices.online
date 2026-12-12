-- 0042_job_lifecycle: a job offer is written, reviewed, approved, and only then published; plus a category (incl. tailor/seamstress) and a
-- sex requirement that exists only when the employer stated it. Additive: new columns with safe defaults (every existing job counts as
-- approved, since it was already live or a draft nobody has asked to publish), a replaced trigger function, no data touched.
--
--   draft -> in_review -> approved -> (publication_status) published <-> paused -> filled | expired -> archived (archived_at)
--
-- Rules, enforced here so no screen and no script can skip them:
--   * a job leaves 'draft' publication only when it is approved;
--   * approval needs the job:approve permission (the owner always has it) and a second person: whoever wrote the job cannot approve it, except the owner;
--   * only the owner may approve straight from draft (or create a job already approved), skipping the review step;
--   * sending a job back to draft needs a written note and is not possible while it is live (pause it first);
--   * editing the content of a paused job sends it back to draft (needs approval again); a live (published) or closed (filled/expired) job
--     cannot have its content edited at all: pause it first, or create a new one. Only the head-count, the deadline and the salary
--     visibility can change on a live job. What was approved is what is published;
--   * "female only" / "male only" can be set only together with the employer's own statement (who said it, how), never as our default.

ALTER TABLE jobs
  ADD COLUMN approval_state    text NOT NULL DEFAULT 'approved' CHECK (approval_state IN ('draft', 'in_review', 'approved')),
  ADD COLUMN approved_by       uuid REFERENCES users(id),
  ADD COLUMN approved_at       timestamptz,
  ADD COLUMN review_note       text CHECK (review_note IS NULL OR char_length(btrim(review_note)) BETWEEN 3 AND 500),
  ADD COLUMN category          text CHECK (category IS NULL OR category ~ '^[a-z][a-z0-9_]{2,40}$'),
  ADD COLUMN gender_requirement text NOT NULL DEFAULT 'any' CHECK (gender_requirement IN ('any', 'female', 'male')),
  ADD COLUMN gender_statement  text CHECK (gender_statement IS NULL OR char_length(btrim(gender_statement)) BETWEEN 5 AND 500),
  ADD CONSTRAINT jobs_gender_needs_statement CHECK (gender_requirement = 'any' OR gender_statement IS NOT NULL);
-- Existing rows keep 'approved' (they were already live, or drafts nobody asked to publish); every NEW job starts as a draft.
ALTER TABLE jobs ALTER COLUMN approval_state SET DEFAULT 'draft';
CREATE INDEX jobs_category_idx ON jobs (category) WHERE archived_at IS NULL AND category IS NOT NULL;
CREATE INDEX jobs_review_idx ON jobs (approval_state) WHERE archived_at IS NULL AND approval_state <> 'approved';

GRANT UPDATE (category, gender_requirement, gender_statement, approval_state, review_note) ON jobs TO gb_app;

CREATE OR REPLACE FUNCTION gb.jobs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  ent uuid;
  actor uuid := gb.actor_id();
  owner boolean := gb.actor_is_owner();
  approver boolean := gb.actor_is_owner() OR gb.has_perm_any('job:approve');
  content_changed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT legal_entity_id INTO ent FROM employers WHERE id = NEW.employer_id;
    IF ent IS NULL THEN RAISE EXCEPTION 'employer not found' USING ERRCODE = '23503'; END IF;
    NEW.legal_entity_id := ent;
    IF NEW.approval_state = 'in_review' THEN
      RAISE EXCEPTION 'a new job starts as a draft' USING ERRCODE = 'P0001', HINT = 'rule.job_review_transition';
    ELSIF NEW.approval_state = 'approved' THEN
      IF NOT owner THEN RAISE EXCEPTION 'only the owner can create an approved job' USING ERRCODE = '42501'; END IF;
      NEW.approved_by := actor; NEW.approved_at := now();
    END IF;
  ELSE
    IF NEW.employer_id <> OLD.employer_id THEN
      RAISE EXCEPTION 'a job cannot be moved to another employer' USING ERRCODE = '23514';
    END IF;
    IF NEW.approval_state IS DISTINCT FROM OLD.approval_state THEN
      IF NEW.approval_state = 'in_review' THEN
        IF OLD.approval_state <> 'draft' THEN RAISE EXCEPTION 'only a draft can be sent for review' USING ERRCODE = 'P0001', HINT = 'rule.job_review_transition'; END IF;
      ELSIF NEW.approval_state = 'approved' THEN
        IF NOT approver THEN RAISE EXCEPTION 'you may not approve jobs' USING ERRCODE = '42501'; END IF;
        IF OLD.approval_state = 'draft' AND NOT owner THEN RAISE EXCEPTION 'a job must be sent for review before it is approved' USING ERRCODE = 'P0001', HINT = 'rule.job_review_transition'; END IF;
        IF actor = NEW.creator_user_id AND NOT owner THEN RAISE EXCEPTION 'the person who wrote a job cannot approve it' USING ERRCODE = '42501'; END IF;
        NEW.approved_by := actor; NEW.approved_at := now();
      ELSE  -- back to draft
        IF NEW.review_note IS NULL OR NEW.review_note IS NOT DISTINCT FROM OLD.review_note THEN
          RAISE EXCEPTION 'say why the job is sent back' USING ERRCODE = 'P0001', HINT = 'rule.job_return_needs_note';
        END IF;
        IF OLD.publication_status <> 'draft' THEN RAISE EXCEPTION 'pause the job before sending it back' USING ERRCODE = 'P0001', HINT = 'rule.job_pause_first'; END IF;
        NEW.approved_by := NULL; NEW.approved_at := NULL;
      END IF;
    ELSE
      content_changed := ROW(NEW.title, NEW.title_ar, NEW.country, NEW.city, NEW.salary_min, NEW.salary_max, NEW.currency, NEW.gross_net,
                             NEW.hours_per_week, NEW.accommodation, NEW.meals, NEW.eligibility, NEW.description, NEW.category,
                             NEW.gender_requirement, NEW.gender_statement)
                    IS DISTINCT FROM
                         ROW(OLD.title, OLD.title_ar, OLD.country, OLD.city, OLD.salary_min, OLD.salary_max, OLD.currency, OLD.gross_net,
                             OLD.hours_per_week, OLD.accommodation, OLD.meals, OLD.eligibility, OLD.description, OLD.category,
                             OLD.gender_requirement, OLD.gender_statement);
      IF content_changed THEN
        IF OLD.publication_status = 'published' THEN
          RAISE EXCEPTION 'pause the job before changing what it says' USING ERRCODE = 'P0001', HINT = 'rule.job_live_locked';
        ELSIF OLD.publication_status IN ('filled', 'expired') THEN
          RAISE EXCEPTION 'a closed job cannot be edited' USING ERRCODE = 'P0001', HINT = 'rule.job_closed_locked';
        ELSIF OLD.approval_state <> 'draft' THEN
          -- what was approved is what gets published: a changed job starts again as a draft (a paused one is withdrawn too)
          NEW.approval_state := 'draft'; NEW.approved_by := NULL; NEW.approved_at := NULL;
          IF NEW.publication_status = 'paused' THEN NEW.publication_status := 'draft'; END IF;
        END IF;
      END IF;
    END IF;
  END IF;
  IF NEW.publication_status <> 'draft' AND NEW.approval_state <> 'approved' THEN
    RAISE EXCEPTION 'a job must be approved before it is published' USING ERRCODE = 'P0001', HINT = 'rule.job_not_approved';
  END IF;
  IF NEW.publication_status <> 'draft' AND NEW.published_at IS NULL THEN NEW.published_at := now(); END IF;
  RETURN NEW;
END $$;
