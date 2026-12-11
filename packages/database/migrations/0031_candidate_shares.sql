-- 0031_candidate_shares: send several candidates to an employer in one link (item 9 of the owner's 2026-12-11 list).
-- Staff pick up to 20 candidates, an employer, and whether e-mail and phone are hidden (hidden by default). The employer
-- opens a read-only page with a secret link that expires; only the SHA-256 of the link's token is stored, so a database
-- reader cannot rebuild the link. Shares are never edited: they expire or are revoked, and every view is logged.

CREATE TABLE candidate_shares (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  employer_id     uuid NOT NULL REFERENCES employers(id),
  token_hash      text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  hide_contacts   boolean NOT NULL DEFAULT true,
  note            text CHECK (note IS NULL OR char_length(note) <= 500),
  expires_at      timestamptz NOT NULL,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  revoked_by      uuid REFERENCES users(id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '61 days')
);
CREATE INDEX candidate_shares_entity ON candidate_shares (legal_entity_id, created_at DESC);

CREATE TABLE candidate_share_items (
  share_id     uuid NOT NULL REFERENCES candidate_shares(id),
  candidate_id uuid NOT NULL REFERENCES candidates(id),
  position     integer NOT NULL,
  PRIMARY KEY (share_id, candidate_id)
);

CREATE TABLE candidate_share_views (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  share_id  uuid NOT NULL REFERENCES candidate_shares(id),
  viewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX candidate_share_views_share ON candidate_share_views (share_id, viewed_at DESC);

CREATE TRIGGER candidate_share_items_append_only BEFORE UPDATE OR DELETE ON candidate_share_items FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_share_views_append_only BEFORE UPDATE OR DELETE ON candidate_share_views FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_shares_no_delete BEFORE DELETE ON candidate_shares FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();

-- Staff read shares through the functions below; the tables themselves are closed to the app role.
ALTER TABLE candidate_shares ENABLE ROW LEVEL SECURITY;      ALTER TABLE candidate_shares FORCE ROW LEVEL SECURITY;
ALTER TABLE candidate_share_items ENABLE ROW LEVEL SECURITY; ALTER TABLE candidate_share_items FORCE ROW LEVEL SECURITY;
ALTER TABLE candidate_share_views ENABLE ROW LEVEL SECURITY; ALTER TABLE candidate_share_views FORCE ROW LEVEL SECURITY;

-- ── create (staff with candidate:share on every chosen candidate) ───────────────────────────────────────────────────
CREATE FUNCTION gb.create_candidate_share(p_entity uuid, p_employer uuid, p_candidates uuid[], p_hide boolean, p_note text,
                                          p_days integer, p_token_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; v_emp employers; c uuid; n integer := 0;
BEGIN
  IF gb.actor_id() IS NULL THEN RAISE EXCEPTION 'no actor' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_emp FROM employers WHERE id = p_employer;
  IF NOT FOUND OR v_emp.legal_entity_id <> p_entity
     OR NOT gb.has_scope('employer:view', v_emp.legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, v_emp.creator_user_id, v_emp.id, 'employer') THEN
    RAISE EXCEPTION 'employer not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_emp.status <> 'active' THEN RAISE EXCEPTION 'inactive employer' USING ERRCODE = 'P0001', HINT = 'rule.share_employer_inactive'; END IF;
  IF coalesce(array_length(p_candidates, 1), 0) NOT BETWEEN 1 AND 20 OR (SELECT count(DISTINCT x) FROM unnest(p_candidates) x) <> array_length(p_candidates, 1) THEN
    RAISE EXCEPTION 'bad list' USING ERRCODE = 'P0001', HINT = 'rule.share_count';
  END IF;
  IF p_days NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'bad days' USING ERRCODE = 'P0001', HINT = 'rule.share_days'; END IF;
  FOREACH c IN ARRAY p_candidates LOOP
    -- A candidate this user cannot see looks exactly like one that does not exist.
    IF NOT EXISTS (SELECT 1 FROM candidates WHERE id = c AND legal_entity_id = p_entity AND archived_at IS NULL AND merged_into IS NULL)
       OR NOT gb.candidate_scope('candidate:view', c) THEN
      RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT gb.candidate_scope('candidate:share', c) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  END LOOP;
  INSERT INTO candidate_shares (legal_entity_id, employer_id, token_hash, hide_contacts, note, expires_at, created_by)
  VALUES (p_entity, p_employer, p_token_hash, coalesce(p_hide, true), nullif(btrim(coalesce(p_note, '')), ''), now() + make_interval(days => p_days), gb.actor_id())
  RETURNING id INTO v_id;
  FOREACH c IN ARRAY p_candidates LOOP
    n := n + 1;
    INSERT INTO candidate_share_items (share_id, candidate_id, position) VALUES (v_id, c, n);
  END LOOP;
  RETURN v_id;
END $$;

-- ── revoke (who made it, or the owner) ──────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.revoke_candidate_share(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares;
BEGIN
  SELECT * INTO s FROM candidate_shares WHERE id = p_id;
  IF NOT FOUND OR NOT (gb.actor_is_owner() OR s.created_by = gb.actor_id()) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF s.revoked_at IS NULL THEN UPDATE candidate_shares SET revoked_at = now(), revoked_by = gb.actor_id() WHERE id = p_id; END IF;
END $$;

-- ── list (the owner sees all; staff see their own) ──────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.list_candidate_shares(p_entity uuid)
RETURNS TABLE (id uuid, employer_id uuid, employer_name text, hide_contacts boolean, note text, expires_at timestamptz, created_at timestamptz,
               created_by_name text, revoked_at timestamptz, candidates jsonb, views bigint, last_viewed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.id, e.id, e.name, s.hide_contacts, s.note, s.expires_at, s.created_at, u.display_name, s.revoked_at,
         (SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.given_names || ' ' || c.family_name, 'fileNo', c.file_no) ORDER BY i.position)
            FROM candidate_share_items i JOIN candidates c ON c.id = i.candidate_id WHERE i.share_id = s.id),
         (SELECT count(*) FROM candidate_share_views v WHERE v.share_id = s.id),
         (SELECT max(v.viewed_at) FROM candidate_share_views v WHERE v.share_id = s.id)
    FROM candidate_shares s JOIN employers e ON e.id = s.employer_id LEFT JOIN users u ON u.id = s.created_by
   WHERE s.legal_entity_id = p_entity AND (gb.actor_is_owner() OR s.created_by = gb.actor_id())
   ORDER BY s.created_at DESC
   LIMIT 200
$$;

-- ── the employer's page (no login: the secret link is the key) ──────────────────────────────────────────────────────
-- Returns NULL for an unknown, expired or revoked link (all look the same) and logs each successful view.
CREATE FUNCTION gb.open_candidate_share(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s candidate_shares; v_out jsonb;
BEGIN
  SELECT * INTO s FROM candidate_shares WHERE token_hash = p_token_hash AND revoked_at IS NULL AND expires_at > now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO candidate_share_views (share_id) VALUES (s.id);
  SELECT jsonb_build_object(
    'company', (SELECT le.name FROM legal_entities le WHERE le.id = s.legal_entity_id),
    'entityId', s.legal_entity_id,
    'employer', (SELECT e.name FROM employers e WHERE e.id = s.employer_id),
    'note', s.note, 'expiresAt', s.expires_at, 'hideContacts', s.hide_contacts,
    'candidates', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', c.id, 'fileNo', c.file_no, 'givenNames', c.given_names, 'familyName', c.family_name, 'sex', c.sex,
        'age', CASE WHEN c.date_of_birth IS NULL THEN NULL ELSE extract(year FROM age(current_date, c.date_of_birth))::int END,
        'nationality', c.nationality, 'profession', c.profession, 'destinationCountry', c.destination_country,
        'passportValidUntil', c.passport_expiry,
        'hasPhoto', EXISTS (SELECT 1 FROM candidate_photos p WHERE p.candidate_id = c.id),
        'contacts', CASE WHEN s.hide_contacts THEN NULL ELSE (
          SELECT jsonb_agg(jsonb_build_object('kind', k.kind, 'value', k.value_raw) ORDER BY k.kind, k.is_primary DESC)
            FROM candidate_contacts k WHERE k.candidate_id = c.id AND k.archived_at IS NULL AND k.scope = 'personal') END
      ) ORDER BY i.position)
      FROM candidate_share_items i JOIN candidates c ON c.id = i.candidate_id
     WHERE i.share_id = s.id AND c.archived_at IS NULL AND c.merged_into IS NULL), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END $$;

-- Small photo of one candidate of a live share (the list picture only, never the full-size photo).
CREATE FUNCTION gb.candidate_share_thumb(p_token_hash text, p_candidate uuid) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.thumb FROM candidate_shares s
    JOIN candidate_share_items i ON i.share_id = s.id AND i.candidate_id = p_candidate
    JOIN candidate_photos p ON p.candidate_id = p_candidate
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
   ORDER BY p.uploaded_at DESC, p.id DESC
   LIMIT 1
$$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.create_candidate_share(uuid,uuid,uuid[],boolean,text,integer,text)', 'gb.revoke_candidate_share(uuid)',
                           'gb.list_candidate_shares(uuid)', 'gb.open_candidate_share(text)', 'gb.candidate_share_thumb(text,uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
