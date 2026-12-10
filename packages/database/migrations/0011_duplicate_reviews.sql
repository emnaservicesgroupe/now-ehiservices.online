-- 0011_duplicate_reviews: the duplicate engine (BR-02, docs/04 §7, docs/03 duplicate_reviews).
-- Matching runs across ALL candidates, inside the database, whenever a candidate's name/date of birth, a contact or a
-- passport is written, so no code path can skip it. Every pair found becomes ONE review row for the owner queue
-- (people holding `duplicate:review`). Staff only ever learn about matches they could already see; anything else is
-- reduced to a yes/no that the app shows as the fixed "contact administration" message.
--
-- Signals: passport (issuing country + number hash), personal phone / WhatsApp / e-mail, full name + date of birth.
-- Never a signal: a name alone, or an agency's official contact shared by several candidates (BR-02, A10).
-- Nothing is merged here: a reviewer marks a pair "same person" or "not the same person". Merging comes later.

CREATE TABLE duplicate_reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_a    uuid NOT NULL REFERENCES candidates(id),
  candidate_b    uuid NOT NULL REFERENCES candidates(id),
  signals        text[] NOT NULL CHECK (cardinality(signals) > 0
                   AND signals <@ ARRAY['passport', 'phone', 'whatsapp', 'email', 'name_dob']::text[]),
  state          text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'same_person', 'not_duplicate')),
  decided_by     uuid REFERENCES users(id),
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  version        integer NOT NULL DEFAULT 1,
  CHECK (candidate_a < candidate_b),                                 -- one row per unordered pair
  CHECK ((state = 'open') = (decided_at IS NULL)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL))
);
CREATE UNIQUE INDEX duplicate_reviews_pair ON duplicate_reviews (candidate_a, candidate_b);
CREATE INDEX duplicate_reviews_open ON duplicate_reviews (created_at DESC) WHERE state = 'open';
CREATE INDEX duplicate_reviews_b ON duplicate_reviews (candidate_b);
CREATE TRIGGER duplicate_reviews_touch BEFORE UPDATE ON duplicate_reviews FOR EACH ROW EXECUTE FUNCTION gb.touch();

-- Comparable full name: lower case, single spaces.
CREATE FUNCTION gb.name_key(given text, family text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(regexp_replace(btrim(coalesce(given, '') || ' ' || coalesce(family, '')), '\s+', ' ', 'g'))
$$;

-- Find every other live candidate sharing a signal with p_candidate and record/extend the pair's review.
-- A pair already decided "not the same person" is reopened only when a NEW kind of signal appears.
CREATE FUNCTION gb.scan_duplicates(p_candidate uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM candidates WHERE id = p_candidate AND archived_at IS NULL) THEN RETURN; END IF;
  FOR m IN
    WITH hits AS (
      SELECT o.candidate_id AS other, 'passport'::text AS signal
        FROM passports me JOIN passports o ON o.issuing_country = me.issuing_country AND o.number_hash = me.number_hash
       WHERE me.candidate_id = p_candidate AND me.archived_at IS NULL AND o.archived_at IS NULL AND o.candidate_id <> p_candidate
      UNION
      SELECT o.candidate_id, me.kind
        FROM candidate_contacts me JOIN candidate_contacts o ON o.kind = me.kind AND o.value_norm = me.value_norm
       WHERE me.candidate_id = p_candidate AND me.archived_at IS NULL AND o.archived_at IS NULL AND o.candidate_id <> p_candidate
         AND me.scope = 'personal' AND o.scope = 'personal'
      UNION
      SELECT o.id, 'name_dob'
        FROM candidates me JOIN candidates o
          ON o.date_of_birth = me.date_of_birth AND gb.name_key(o.given_names, o.family_name) = gb.name_key(me.given_names, me.family_name)
       WHERE me.id = p_candidate AND me.date_of_birth IS NOT NULL AND o.id <> p_candidate
    )
    SELECT h.other, array_agg(DISTINCT h.signal ORDER BY h.signal) AS signals
      FROM hits h JOIN candidates c ON c.id = h.other AND c.archived_at IS NULL
     GROUP BY h.other
  LOOP
    INSERT INTO duplicate_reviews (candidate_a, candidate_b, signals)
    VALUES (least(p_candidate, m.other), greatest(p_candidate, m.other), m.signals)
    ON CONFLICT (candidate_a, candidate_b) DO UPDATE
      SET signals = ARRAY(SELECT DISTINCT unnest(duplicate_reviews.signals || EXCLUDED.signals) ORDER BY 1),
          state = CASE WHEN duplicate_reviews.state = 'not_duplicate' AND NOT (EXCLUDED.signals <@ duplicate_reviews.signals)
                       THEN 'open' ELSE duplicate_reviews.state END,
          decided_by = CASE WHEN duplicate_reviews.state = 'not_duplicate' AND NOT (EXCLUDED.signals <@ duplicate_reviews.signals)
                            THEN NULL ELSE duplicate_reviews.decided_by END,
          decided_at = CASE WHEN duplicate_reviews.state = 'not_duplicate' AND NOT (EXCLUDED.signals <@ duplicate_reviews.signals)
                            THEN NULL ELSE duplicate_reviews.decided_at END
      WHERE NOT (EXCLUDED.signals <@ duplicate_reviews.signals);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION gb.scan_duplicates(uuid) FROM PUBLIC;

CREATE FUNCTION gb.scan_duplicates_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  -- (plpgsql resolves every field reference in an expression, so the two tables take separate branches)
  IF TG_TABLE_NAME = 'candidates' THEN
    PERFORM gb.scan_duplicates(NEW.id);
  ELSE
    PERFORM gb.scan_duplicates(NEW.candidate_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER candidates_scan_duplicates AFTER INSERT OR UPDATE OF given_names, family_name, date_of_birth, archived_at ON candidates
  FOR EACH ROW EXECUTE FUNCTION gb.scan_duplicates_trigger();
CREATE TRIGGER candidate_contacts_scan_duplicates AFTER INSERT OR UPDATE OF value_raw, kind, scope, archived_at ON candidate_contacts
  FOR EACH ROW EXECUTE FUNCTION gb.scan_duplicates_trigger();
CREATE TRIGGER passports_scan_duplicates AFTER INSERT OR UPDATE OF number_hash, issuing_country, archived_at ON passports
  FOR EACH ROW EXECUTE FUNCTION gb.scan_duplicates_trigger();

-- What a member of staff may learn about one candidate they can see: the matching candidates they can ALSO see,
-- with the signal kinds, plus a bare yes/no for matches they cannot see. Open and "same person" pairs only.
CREATE FUNCTION gb.candidate_duplicates(p_candidate uuid)
RETURNS TABLE (other_id uuid, signals text[], visible boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH pairs AS (
    SELECT CASE WHEN r.candidate_a = p_candidate THEN r.candidate_b ELSE r.candidate_a END AS other, r.signals
      FROM duplicate_reviews r
     WHERE (r.candidate_a = p_candidate OR r.candidate_b = p_candidate) AND r.state <> 'not_duplicate'
  ), scoped AS (
    SELECT p.other, p.signals, gb.candidate_scope('candidate:view', p.other) AS visible
      FROM pairs p JOIN candidates c ON c.id = p.other AND c.archived_at IS NULL
     WHERE gb.candidate_scope('candidate:view', p_candidate)
  )
  SELECT other, signals, true FROM scoped WHERE visible
  UNION ALL
  -- hidden matches collapse to ONE anonymous row: no id, no signals, no count
  SELECT NULL::uuid, NULL::text[], false WHERE EXISTS (SELECT 1 FROM scoped WHERE NOT visible)
$$;
REVOKE ALL ON FUNCTION gb.candidate_duplicates(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_duplicates(uuid) TO gb_app;

-- The review queue itself: reviewers only. Reviewers see every pair, both sides (that is the point of the queue).
ALTER TABLE duplicate_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE duplicate_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY duplicate_reviews_select ON duplicate_reviews FOR SELECT TO gb_app USING (gb.has_perm_any('duplicate:review'));
CREATE POLICY duplicate_reviews_update ON duplicate_reviews FOR UPDATE TO gb_app
  USING (gb.has_perm_any('duplicate:review')) WITH CHECK (gb.has_perm_any('duplicate:review') AND (decided_by IS NULL OR decided_by = gb.actor_id()));
GRANT SELECT ON duplicate_reviews TO gb_app;                        -- rows are only ever created by the engine
GRANT UPDATE (state, decided_by, decided_at, decision_note) ON duplicate_reviews TO gb_app;

-- A reviewer must be able to read both candidates of a pair, even outside their normal candidate scope.
CREATE FUNCTION gb.duplicate_review_side(p_candidate uuid)
RETURNS TABLE (id uuid, file_no text, given_names text, family_name text, date_of_birth date, nationality text, creator_name text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.id, c.file_no, c.given_names, c.family_name, c.date_of_birth, c.nationality, u.display_name, c.created_at
    FROM candidates c LEFT JOIN users u ON u.id = c.creator_user_id
   WHERE c.id = p_candidate AND gb.has_perm_any('duplicate:review')
     AND EXISTS (SELECT 1 FROM duplicate_reviews r WHERE r.candidate_a = p_candidate OR r.candidate_b = p_candidate)
$$;
REVOKE ALL ON FUNCTION gb.duplicate_review_side(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.duplicate_review_side(uuid) TO gb_app;

-- The per-contact hint from 0010 follows the review: a pair decided "not the same person" no longer warns staff.
CREATE OR REPLACE FUNCTION gb.contact_match_elsewhere(p_kind text, p_norm text, p_candidate uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.candidate_scope('candidate:view', p_candidate) AND EXISTS (
    SELECT 1 FROM candidate_contacts cc JOIN candidates c ON c.id = cc.candidate_id
     WHERE cc.kind = p_kind AND cc.value_norm = p_norm AND cc.archived_at IS NULL
       AND cc.candidate_id <> p_candidate AND c.archived_at IS NULL
       AND NOT gb.candidate_scope('candidate:view', cc.candidate_id)
       AND NOT EXISTS (SELECT 1 FROM duplicate_reviews r
                        WHERE r.candidate_a = least(p_candidate, cc.candidate_id) AND r.candidate_b = greatest(p_candidate, cc.candidate_id)
                          AND r.state = 'not_duplicate'))
$$;
