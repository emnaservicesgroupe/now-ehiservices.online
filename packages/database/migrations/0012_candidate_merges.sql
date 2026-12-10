-- 0012_candidate_merges: reversible merge of two files that a reviewer confirmed are the same person (DUP-01, BR-02, BR-06).
-- A merge moves NOTHING: the merged file is archived with a pointer to the file that survives (merged_into), keeping
-- its own contacts, passports, family, photos and history untouched (originals are immutable, BR-06). Lists hide it;
-- opening it points to the surviving file; the surviving file lists what was merged into it. Undo clears both.
-- Only people holding `duplicate:merge` (the owner by default) can merge or undo, and only a pair marked "same person".

ALTER TABLE candidates ADD COLUMN merged_into uuid REFERENCES candidates(id);
ALTER TABLE candidates ADD CONSTRAINT candidates_merged_is_archived CHECK (merged_into IS NULL OR archived_at IS NOT NULL);
ALTER TABLE candidates ADD CONSTRAINT candidates_not_merged_into_self CHECK (merged_into IS DISTINCT FROM id);
CREATE INDEX candidates_merged_into_idx ON candidates (merged_into) WHERE merged_into IS NOT NULL;

CREATE TABLE candidate_merges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id    uuid NOT NULL REFERENCES duplicate_reviews(id),
  survivor_id  uuid NOT NULL REFERENCES candidates(id),
  merged_id    uuid NOT NULL REFERENCES candidates(id),
  merged_by    uuid NOT NULL REFERENCES users(id),
  merged_at    timestamptz NOT NULL DEFAULT now(),
  undone_by    uuid REFERENCES users(id),
  undone_at    timestamptz,
  CHECK (survivor_id <> merged_id),
  CHECK ((undone_at IS NULL) = (undone_by IS NULL))
);
-- One live merge per review, and a file is merged away at most once at a time.
CREATE UNIQUE INDEX candidate_merges_live_review ON candidate_merges (review_id) WHERE undone_at IS NULL;
CREATE UNIQUE INDEX candidate_merges_live_merged ON candidate_merges (merged_id) WHERE undone_at IS NULL;
CREATE INDEX candidate_merges_survivor ON candidate_merges (survivor_id) WHERE undone_at IS NULL;
-- History is kept: rows are never deleted; the only change ever made is stamping the undo.
CREATE TRIGGER candidate_merges_no_delete BEFORE DELETE ON candidate_merges FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_merges_no_truncate BEFORE TRUNCATE ON candidate_merges FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

ALTER TABLE candidate_merges ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_merges FORCE ROW LEVEL SECURITY;
CREATE POLICY candidate_merges_select ON candidate_merges FOR SELECT TO gb_app USING (gb.has_perm_any('duplicate:review'));
GRANT SELECT ON candidate_merges TO gb_app;                         -- written only by the two functions below

-- Merge p_merged into p_survivor for review p_review. Errors carry a HINT the API maps to a stable code.
CREATE FUNCTION gb.merge_candidates(p_review uuid, p_survivor uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r duplicate_reviews; v_merged uuid; v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('duplicate:merge') THEN
    RAISE EXCEPTION 'duplicate:merge required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM duplicate_reviews WHERE id = p_review FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'review not found' USING ERRCODE = 'P0002'; END IF;
  IF r.state <> 'same_person' THEN
    RAISE EXCEPTION 'only a pair marked same person can be merged' USING ERRCODE = 'P0001', HINT = 'rule.merge_needs_same_person';
  END IF;
  IF p_survivor NOT IN (r.candidate_a, r.candidate_b) THEN
    RAISE EXCEPTION 'the surviving file must be one of the pair' USING ERRCODE = '23514';
  END IF;
  v_merged := CASE WHEN p_survivor = r.candidate_a THEN r.candidate_b ELSE r.candidate_a END;
  -- Both files must be live, and the one merged away must not itself hold merged files (no chains).
  PERFORM 1 FROM candidates WHERE id IN (p_survivor, v_merged) AND archived_at IS NULL FOR UPDATE;
  IF (SELECT count(*) FROM candidates WHERE id IN (p_survivor, v_merged) AND archived_at IS NULL) <> 2 THEN
    RAISE EXCEPTION 'both files must be live' USING ERRCODE = 'P0001', HINT = 'rule.merge_archived';
  END IF;
  IF EXISTS (SELECT 1 FROM candidates WHERE merged_into = v_merged) THEN
    RAISE EXCEPTION 'merge the files merged into it first' USING ERRCODE = 'P0001', HINT = 'rule.merge_chain';
  END IF;
  -- Applications still in progress would vanish from every list with the archived file: close or move them first.
  IF EXISTS (SELECT 1 FROM employer_applications
              WHERE candidate_id = v_merged AND status NOT IN ('rejected', 'withdrawn', 'cancelled')) THEN
    RAISE EXCEPTION 'the file to merge away has applications in progress' USING ERRCODE = 'P0001', HINT = 'rule.merge_open_applications';
  END IF;
  UPDATE candidates SET archived_at = now(), merged_into = p_survivor WHERE id = v_merged;
  INSERT INTO candidate_merges (review_id, survivor_id, merged_id, merged_by)
  VALUES (p_review, p_survivor, v_merged, gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.merge_candidates(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.merge_candidates(uuid, uuid) TO gb_app;

CREATE FUNCTION gb.undo_merge(p_merge uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m candidate_merges;
BEGIN
  IF NOT gb.has_perm_any('duplicate:merge') THEN
    RAISE EXCEPTION 'duplicate:merge required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO m FROM candidate_merges WHERE id = p_merge FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'merge not found' USING ERRCODE = 'P0002'; END IF;
  IF m.undone_at IS NOT NULL THEN
    RAISE EXCEPTION 'already undone' USING ERRCODE = 'P0001', HINT = 'rule.merge_already_undone';
  END IF;
  UPDATE candidates SET archived_at = NULL, merged_into = NULL WHERE id = m.merged_id AND merged_into = m.survivor_id;
  UPDATE candidate_merges SET undone_by = gb.actor_id(), undone_at = now() WHERE id = p_merge;
END $$;
REVOKE ALL ON FUNCTION gb.undo_merge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.undo_merge(uuid) TO gb_app;

-- The app role may never set the pointer itself (only the functions above, which check the permission and the review).
-- candidates has a table-wide UPDATE grant (0001), so the guard is a trigger.
CREATE FUNCTION gb.candidates_merge_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.merged_into IS DISTINCT FROM OLD.merged_into AND current_user = 'gb_app' THEN
    RAISE EXCEPTION 'use gb.merge_candidates / gb.undo_merge' USING ERRCODE = '42501';
  END IF;
  -- An archived (merged) file cannot be brought back by a plain edit while it points at a survivor.
  IF NEW.merged_into IS NOT NULL AND NEW.archived_at IS NULL THEN
    RAISE EXCEPTION 'undo the merge to restore this file' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_merge_guard BEFORE UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_merge_guard();

-- What a reviewer needs to see for a pair: the live merge, if any.
CREATE FUNCTION gb.review_merge(p_review uuid) RETURNS TABLE (id uuid, survivor_id uuid, merged_id uuid, merged_at timestamptz, merged_by_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT m.id, m.survivor_id, m.merged_id, m.merged_at, u.display_name
    FROM candidate_merges m LEFT JOIN users u ON u.id = m.merged_by
   WHERE m.review_id = p_review AND m.undone_at IS NULL AND gb.has_perm_any('duplicate:review')
$$;
REVOKE ALL ON FUNCTION gb.review_merge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.review_merge(uuid) TO gb_app;

-- A merged pair stays "same person" until the merge is undone: the decision and the merge cannot disagree.
CREATE FUNCTION gb.duplicate_reviews_merge_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.state = 'same_person' AND NEW.state <> 'same_person'
     AND EXISTS (SELECT 1 FROM candidate_merges WHERE review_id = OLD.id AND undone_at IS NULL) THEN
    RAISE EXCEPTION 'undo the merge before changing the decision' USING ERRCODE = 'P0001', HINT = 'rule.merge_undo_first';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER duplicate_reviews_merge_guard BEFORE UPDATE OF state ON duplicate_reviews
  FOR EACH ROW EXECUTE FUNCTION gb.duplicate_reviews_merge_guard();
