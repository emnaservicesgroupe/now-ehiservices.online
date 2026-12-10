-- 0014 · One owner, owner-only reassignment, assignment history (blueprint C02, C03; tests T01, T08).
--
-- * Exactly one account can be the owner: a second is refused by the database itself.
-- * The application roles cannot make anyone owner, remove the owner flag or disable the owner.
-- * Who owns, created, is assigned a candidate file, its department and legal entity can no longer be changed by
--   a plain edit: only gb.reassign_candidate(), which only the owner may call, with a reason. Every change is kept
--   in candidate_assignments (append-only). The creator never changes.
-- * Previous assignees lose sight of the file at once, because visibility is computed from these columns (RLS).

-- ───────────── one owner ─────────────
CREATE UNIQUE INDEX users_single_owner ON users ((true)) WHERE is_owner;

-- gb_auth only ever bumps token_version (revoke all sessions). Narrow its UPDATE right to that column.
REVOKE UPDATE ON users FROM gb_auth;
GRANT UPDATE (token_version) ON users TO gb_auth;

CREATE FUNCTION gb.users_owner_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user IN ('gb_app', 'gb_auth')
     AND (NEW.is_owner IS DISTINCT FROM OLD.is_owner OR (OLD.is_owner AND NEW.status <> OLD.status)) THEN
    RAISE EXCEPTION 'the owner account can only be changed by the owner recovery procedure' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER users_owner_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION gb.users_owner_guard();

-- ───────────── owner-only permission ─────────────
-- Mirrors OWNER_ONLY in packages/permissions (BR-21/22): never grantable, never delegable.
CREATE OR REPLACE FUNCTION gb.is_owner_only(perm text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT perm IN ('reservation:approve', 'disclosure:approve', 'permission:manage', 'candidate:reassign')
$$;

-- ───────────── attribution columns are fixed for plain edits ─────────────
CREATE FUNCTION gb.candidates_assignment_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.creator_user_id IS DISTINCT FROM OLD.creator_user_id OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id THEN
    RAISE EXCEPTION 'the creator and legal entity of a file never change' USING ERRCODE = '42501';
  END IF;
  IF current_user = 'gb_app'
     AND (NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
       OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id
       OR NEW.department_id IS DISTINCT FROM OLD.department_id) THEN
    RAISE EXCEPTION 'use gb.reassign_candidate' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_assignment_guard BEFORE UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_assignment_guard();

-- ───────────── history ─────────────
CREATE TABLE candidate_assignments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id         uuid NOT NULL REFERENCES candidates(id),
  changed_by           uuid NOT NULL REFERENCES users(id),
  changed_at           timestamptz NOT NULL DEFAULT now(),
  reason               text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  old_assignee_user_id uuid REFERENCES users(id),
  new_assignee_user_id uuid REFERENCES users(id),
  old_owner_user_id    uuid REFERENCES users(id),
  new_owner_user_id    uuid REFERENCES users(id),
  old_department_id    uuid REFERENCES departments(id),
  new_department_id    uuid REFERENCES departments(id)
);
CREATE INDEX candidate_assignments_candidate_idx ON candidate_assignments (candidate_id, changed_at);
CREATE TRIGGER candidate_assignments_no_update BEFORE UPDATE OR DELETE ON candidate_assignments FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_assignments_no_truncate BEFORE TRUNCATE ON candidate_assignments FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

ALTER TABLE candidate_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_assignments FORCE ROW LEVEL SECURITY;
-- History follows the file: whoever can see the candidate sees how it was assigned (the subquery is itself under RLS).
CREATE POLICY candidate_assignments_select ON candidate_assignments FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id));
GRANT SELECT ON candidate_assignments TO gb_app;

-- ───────────── the one way to reassign ─────────────
CREATE FUNCTION gb.reassign_candidate(
  p_candidate uuid, p_version integer, p_assignee uuid, p_owner uuid, p_department uuid, p_reason text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; v_id uuid;
BEGIN
  IF NOT gb.actor_is_owner() THEN
    RAISE EXCEPTION 'only the owner reassigns files' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM candidates WHERE id = p_candidate FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002'; END IF;
  IF c.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'archived files are not reassigned' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived';
  END IF;
  IF c.version <> p_version THEN
    RAISE EXCEPTION 'the file changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = c.version::text;
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'P0001', HINT = 'rule.reassign_reason';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY[p_assignee, p_owner]) u(id)
              WHERE u.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users x WHERE x.id = u.id AND x.status = 'active')) THEN
    RAISE EXCEPTION 'staff member is not active' USING ERRCODE = 'P0001', HINT = 'rule.reassign_user_inactive';
  END IF;
  IF p_department IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM departments d WHERE d.id = p_department AND d.legal_entity_id = c.legal_entity_id) THEN
    RAISE EXCEPTION 'department belongs to another company' USING ERRCODE = 'P0001', HINT = 'rule.reassign_department';
  END IF;
  IF p_assignee IS NOT DISTINCT FROM c.assignee_user_id AND p_owner IS NOT DISTINCT FROM c.owner_user_id
     AND p_department IS NOT DISTINCT FROM c.department_id THEN
    RAISE EXCEPTION 'nothing changes' USING ERRCODE = 'P0001', HINT = 'rule.reassign_no_change';
  END IF;
  UPDATE candidates SET assignee_user_id = p_assignee, owner_user_id = p_owner, department_id = p_department WHERE id = p_candidate;
  INSERT INTO candidate_assignments (candidate_id, changed_by, reason, old_assignee_user_id, new_assignee_user_id,
                                     old_owner_user_id, new_owner_user_id, old_department_id, new_department_id)
  VALUES (p_candidate, gb.actor_id(), btrim(p_reason), c.assignee_user_id, p_assignee,
          c.owner_user_id, p_owner, c.department_id, p_department)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.reassign_candidate(uuid, integer, uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reassign_candidate(uuid, integer, uuid, uuid, uuid, text) TO gb_app;

-- Names for the file's assignment card. Departments are not readable by gb_app; this returns only names of the ones
-- a visible file points at, or (for the owner) the pickers.
CREATE FUNCTION gb.department_names(p_ids uuid[]) RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT d.id, d.name FROM departments d
   WHERE d.id = ANY(p_ids)
     AND (gb.actor_is_owner()
       OR EXISTS (SELECT 1 FROM candidates c WHERE c.department_id = d.id
                     AND gb.has_scope('candidate:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate'))
       OR EXISTS (SELECT 1 FROM candidate_assignments a JOIN candidates c ON c.id = a.candidate_id
                   WHERE d.id IN (a.old_department_id, a.new_department_id)
                     AND gb.has_scope('candidate:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')))
$$;
REVOKE ALL ON FUNCTION gb.department_names(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.department_names(uuid[]) TO gb_app;

-- The owner's pickers: active staff and the departments of the file's company. Empty for anyone else.
CREATE FUNCTION gb.reassign_options(p_candidate uuid) RETURNS TABLE (kind text, id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT 'user', u.id, u.display_name FROM users u WHERE gb.actor_is_owner() AND u.status = 'active'
  UNION ALL
  SELECT 'department', d.id, d.name FROM departments d JOIN candidates c ON c.legal_entity_id = d.legal_entity_id
   WHERE gb.actor_is_owner() AND c.id = p_candidate
  ORDER BY 1, 3
$$;
REVOKE ALL ON FUNCTION gb.reassign_options(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reassign_options(uuid) TO gb_app;
