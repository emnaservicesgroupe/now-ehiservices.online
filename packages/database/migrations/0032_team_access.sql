-- 0032_team_access: the owner's access settings and agency portal accounts (item 10 of the owner's 2026-12-11 list).
-- * The owner opens accounts (staff or agency) from the CRM. A new account has no password: the owner hands over a
--   one-time setup link (7 days; only its SHA-256 is stored) and the person chooses a password.
-- * The owner grants each staff member permissions per department (or all / own files), and withdraws them. Grants are
--   never deleted: a withdrawn grant keeps its revoked_at, so the history of who could do what stays.
-- * An agency account sees and works on the candidates of its agency and of its sub-agencies only. Candidates it adds
--   are tied to its agency automatically, and it cannot move a candidate to another agency.

CREATE TABLE user_setup_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id),
  code_hash  text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_setup_codes_user ON user_setup_codes (user_id, created_at DESC);
ALTER TABLE user_setup_codes ENABLE ROW LEVEL SECURITY; ALTER TABLE user_setup_codes FORCE ROW LEVEL SECURITY;

CREATE TABLE agency_users (
  user_id    uuid PRIMARY KEY REFERENCES users(id),
  agency_id  uuid NOT NULL REFERENCES agencies(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER agency_users_append_only BEFORE UPDATE OR DELETE ON agency_users FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE agency_users ENABLE ROW LEVEL SECURITY; ALTER TABLE agency_users FORCE ROW LEVEL SECURITY;

-- Who granted what (scope_grants has no author column; the owner is the only one who grants from the CRM).
ALTER TABLE scope_grants ADD COLUMN granted_by uuid REFERENCES users(id);
ALTER TABLE scope_grants ADD COLUMN revoked_by uuid REFERENCES users(id);

-- ── agency scope ────────────────────────────────────────────────────────────────────────────────────────────────────
-- True when the actor holds `perm` with scope 'agency' on the candidate's agency or on its parent agency.
CREATE FUNCTION gb.agency_scope(perm text, p_agency uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p_agency IS NOT NULL AND gb.actor_id() IS NOT NULL AND gb.actor_active() AND NOT gb.is_owner_only(perm) AND EXISTS (
    SELECT 1 FROM scope_grants g
     WHERE g.user_id = gb.actor_id() AND g.scope_kind = 'agency' AND gb.perm_covers(g.permission, perm) AND gb.grant_valid(g.id)
       AND (g.scope_ref = p_agency OR g.scope_ref = (SELECT a.parent_agency_id FROM agencies a WHERE a.id = p_agency)))
$$;
REVOKE ALL ON FUNCTION gb.agency_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.agency_scope(text, uuid) TO gb_app;

DROP POLICY candidates_select ON candidates;
CREATE POLICY candidates_select ON candidates FOR SELECT TO gb_app USING (
  gb.has_scope('candidate:view', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate')
  OR gb.agency_scope('candidate:view', agency_id));
DROP POLICY candidates_update ON candidates;
CREATE POLICY candidates_update ON candidates FOR UPDATE TO gb_app
  USING (gb.has_scope('candidate:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate')
         OR gb.agency_scope('candidate:update', agency_id))
  WITH CHECK (gb.has_scope('candidate:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate')
         OR gb.agency_scope('candidate:update', agency_id));

CREATE OR REPLACE FUNCTION gb.candidate_scope(perm text, p_candidate uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM candidates c WHERE c.id = p_candidate
      AND (gb.has_scope(perm, c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')
           OR gb.agency_scope(perm, c.agency_id)))
$$;

-- An agency account's candidates always belong to its agency; it cannot move one elsewhere.
CREATE FUNCTION gb.candidates_agency_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_agency uuid;
BEGIN
  SELECT agency_id INTO v_agency FROM agency_users WHERE user_id = gb.actor_id();
  IF v_agency IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.agency_id := v_agency;
  ELSIF NEW.agency_id IS DISTINCT FROM OLD.agency_id THEN
    RAISE EXCEPTION 'agency accounts cannot move candidates' USING ERRCODE = 'P0001', HINT = 'rule.agency_account_move';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_agency_account BEFORE INSERT OR UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_agency_account();

-- ── owner: accounts ─────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.create_account(p_email text, p_name text, p_agency uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; p text;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF p_agency IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agencies WHERE id = p_agency) THEN RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002'; END IF;
  BEGIN
    INSERT INTO users (email, display_name, is_owner) VALUES (lower(btrim(p_email)), btrim(p_name), false) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'email taken' USING ERRCODE = 'P0001', HINT = 'rule.account_email_taken';
  END;
  IF p_agency IS NOT NULL THEN
    INSERT INTO agency_users (user_id, agency_id, created_by) VALUES (v_id, p_agency, gb.actor_id());
    -- Default agency portal rights: its own agency's candidates (and sub-agencies'), plus files it creates.
    FOREACH p IN ARRAY ARRAY['candidate:view', 'candidate:update'] LOOP
      INSERT INTO scope_grants (user_id, permission, scope_kind, scope_ref, reason, granted_by) VALUES (v_id, p, 'agency', p_agency, 'agency portal', gb.actor_id());
    END LOOP;
    FOREACH p IN ARRAY ARRAY['candidate:view', 'candidate:create', 'candidate:update'] LOOP
      INSERT INTO scope_grants (user_id, permission, scope_kind, reason, granted_by) VALUES (v_id, p, 'created', 'agency portal', gb.actor_id());
    END LOOP;
  END IF;
  RETURN v_id;
END $$;

-- A new one-time setup link; any earlier unused link of the same person stops working.
CREATE FUNCTION gb.issue_setup_code(p_user uuid, p_hash text) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_exp timestamptz := now() + interval '7 days';
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND NOT is_owner AND status = 'active') THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE user_setup_codes SET expires_at = least(expires_at, now()) WHERE user_id = p_user AND used_at IS NULL;
  INSERT INTO user_setup_codes (user_id, code_hash, expires_at, created_by) VALUES (p_user, p_hash, v_exp, gb.actor_id());
  RETURN v_exp;
END $$;

-- Called by the auth service (gb_auth) when the person opens the link and chooses a password.
CREATE FUNCTION public.consume_setup_code(p_hash text, p_password_hash text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c user_setup_codes;
BEGIN
  SELECT * INTO c FROM user_setup_codes WHERE code_hash = p_hash FOR UPDATE;
  IF NOT FOUND OR c.used_at IS NOT NULL OR c.expires_at <= now()
     OR NOT EXISTS (SELECT 1 FROM users WHERE id = c.user_id AND status = 'active') THEN RETURN NULL; END IF;
  UPDATE user_setup_codes SET used_at = now() WHERE id = c.id;
  INSERT INTO user_credentials (user_id, password_hash, password_changed_at) VALUES (c.user_id, p_password_hash, now())
  ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, password_changed_at = now(), failed_attempts = 0, locked_until = NULL;
  UPDATE users SET token_version = token_version + 1 WHERE id = c.user_id;   -- sign out anywhere else
  RETURN c.user_id;
END $$;

CREATE FUNCTION gb.set_account_status(p_user uuid, p_active boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  UPDATE users SET status = CASE WHEN p_active THEN 'active' ELSE 'disabled' END, token_version = token_version + 1, version = version + 1
   WHERE id = p_user AND NOT is_owner;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
END $$;

-- ── owner: access per department ────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.grant_access(p_user uuid, p_perm text, p_kind text, p_ref uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND NOT is_owner) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF p_perm !~ '^[a-z_]+:[a-z_]+$' OR gb.is_owner_only(p_perm) THEN RAISE EXCEPTION 'not grantable' USING ERRCODE = 'P0001', HINT = 'rule.access_not_grantable'; END IF;
  IF p_kind NOT IN ('all', 'department', 'created', 'assigned', 'agency') OR ((p_kind IN ('department', 'agency')) <> (p_ref IS NOT NULL)) THEN
    RAISE EXCEPTION 'bad scope' USING ERRCODE = 'P0001', HINT = 'rule.access_scope';
  END IF;
  IF p_kind = 'department' AND NOT EXISTS (SELECT 1 FROM departments WHERE id = p_ref) THEN RAISE EXCEPTION 'department not found' USING ERRCODE = 'P0002'; END IF;
  IF p_kind = 'agency' AND NOT EXISTS (SELECT 1 FROM agencies WHERE id = p_ref) THEN RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0002'; END IF;
  SELECT id INTO v_id FROM scope_grants
   WHERE user_id = p_user AND permission = p_perm AND scope_kind = p_kind AND scope_ref IS NOT DISTINCT FROM p_ref
     AND revoked_at IS NULL AND delegated_from IS NULL AND (expires_at IS NULL OR expires_at > now());
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;     -- already held: nothing to add
  INSERT INTO scope_grants (user_id, permission, scope_kind, scope_ref, reason, granted_by)
  VALUES (p_user, p_perm, p_kind, p_ref, 'owner access settings', gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE FUNCTION gb.revoke_access(p_grant uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  UPDATE scope_grants g SET revoked_at = now(), revoked_by = gb.actor_id()
   WHERE g.id = p_grant AND g.revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = g.user_id AND u.is_owner);
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
END $$;

CREATE FUNCTION gb.team_overview() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  RETURN jsonb_build_object(
    'departments', coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name) ORDER BY d.name) FROM departments d), '[]'::jsonb),
    'agencies', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name) ORDER BY a.name) FROM agencies a WHERE a.status = 'active'), '[]'::jsonb),
    'accounts', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', u.id, 'email', u.email, 'displayName', u.display_name, 'isOwner', u.is_owner, 'status', u.status, 'createdAt', u.created_at,
        'hasPassword', EXISTS (SELECT 1 FROM user_credentials c WHERE c.user_id = u.id),
        'setupLinkUntil', (SELECT max(s.expires_at) FROM user_setup_codes s WHERE s.user_id = u.id AND s.used_at IS NULL AND s.expires_at > now()),
        'agency', (SELECT jsonb_build_object('id', a.id, 'name', a.name) FROM agency_users au JOIN agencies a ON a.id = au.agency_id WHERE au.user_id = u.id),
        'grants', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'id', g.id, 'permission', g.permission, 'scopeKind', g.scope_kind, 'scopeRef', g.scope_ref,
            'scopeName', CASE g.scope_kind WHEN 'department' THEN (SELECT d.name FROM departments d WHERE d.id = g.scope_ref)
                                           WHEN 'agency' THEN (SELECT a.name FROM agencies a WHERE a.id = g.scope_ref) END,
            'createdAt', g.created_at) ORDER BY g.permission, g.scope_kind)
          FROM scope_grants g WHERE g.user_id = u.id AND g.revoked_at IS NULL AND g.delegated_from IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > now())), '[]'::jsonb)
      ) ORDER BY u.is_owner DESC, u.status, u.display_name) FROM users u), '[]'::jsonb));
END $$;

-- The signed-in person's agency, when the account belongs to an agency (for the portal banner).
CREATE FUNCTION gb.my_agency() RETURNS TABLE (agency_id uuid, agency_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT a.id, a.name FROM agency_users au JOIN agencies a ON a.id = au.agency_id WHERE au.user_id = gb.actor_id()
$$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.create_account(text,text,uuid)', 'gb.issue_setup_code(uuid,text)', 'gb.set_account_status(uuid,boolean)',
                           'gb.grant_access(uuid,text,text,uuid)', 'gb.revoke_access(uuid)', 'gb.team_overview()', 'gb.my_agency()'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.consume_setup_code(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_setup_code(text, text) TO gb_auth;
REVOKE ALL ON FUNCTION gb.candidates_agency_account() FROM PUBLIC;
