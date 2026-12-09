-- 0001_foundation: extensions, app role, identity/scope tables, candidate stub with RLS,
-- append-only audit, idempotency keys, outbox.  Designed in docs/03 and docs/04.
-- Runs as the migrator (owner) role. The application connects as gb_app, which is
-- NOT a superuser, NOT BYPASSRLS and NOT the table owner, so RLS always applies to it.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gb_app') THEN
    CREATE ROLE gb_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS gb;
GRANT USAGE ON SCHEMA public, gb TO gb_app;

-- ───────────── shared helpers ─────────────
-- Optimistic locking (docs/03 §1): every update bumps version; the app also sends WHERE version = $n.
CREATE FUNCTION gb.touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;

-- ───────────── organisation & identity ─────────────
CREATE TABLE legal_entities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),  -- app supplies UUIDv7; v4 is the fallback
  name            text NOT NULL,
  registration_no text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE departments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  key             text NOT NULL,
  name            text NOT NULL,
  UNIQUE (legal_entity_id, key)
);

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  display_name  text NOT NULL,
  is_owner      boolean NOT NULL DEFAULT false,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  token_version integer NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       integer NOT NULL DEFAULT 1
);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION gb.touch();

CREATE TABLE scope_grants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  permission     text NOT NULL CHECK (permission ~ '^(\*|[a-z_]+):(\*|[a-z_]+)$'),
  scope_kind     text NOT NULL CHECK (scope_kind IN ('all','entity','department','assigned','created','shared','agency','record')),
  scope_ref      uuid,
  expires_at     timestamptz,
  revoked_at     timestamptz,
  delegated_from uuid REFERENCES users(id),
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope_kind IN ('all','assigned','created','shared')) = (scope_ref IS NULL)),
  -- delegated grants must be time-boxed (docs/04 §2)
  CHECK (delegated_from IS NULL OR expires_at IS NOT NULL)
);
CREATE INDEX scope_grants_user_idx ON scope_grants (user_id) WHERE revoked_at IS NULL;

-- "Shared workspace": explicit record shares, auditable and revocable (docs/04 §1)
CREATE TABLE record_shares (
  resource_type text NOT NULL,
  resource_id   uuid NOT NULL,
  user_id       uuid NOT NULL REFERENCES users(id),
  granted_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (resource_type, resource_id, user_id)
);

-- ───────────── policy functions (SECURITY DEFINER: read users/grants regardless of RLS) ─────────────
CREATE FUNCTION gb.actor_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.actor_id', true), '')::uuid
$$;

CREATE FUNCTION gb.actor_active() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = gb.actor_id() AND u.status = 'active')
$$;

-- Owner status is read from the database, never trusted from a session setting.
CREATE FUNCTION gb.actor_is_owner() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = gb.actor_id() AND u.status = 'active' AND u.is_owner)
$$;

-- Mirrors OWNER_ONLY in packages/permissions (BR-21/22): never grantable, never delegable.
CREATE FUNCTION gb.is_owner_only(perm text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT perm IN ('reservation:approve', 'disclosure:approve', 'permission:manage')
$$;

-- Mirrors permissionCovers(): exact, "*:*", or "resource:*".
CREATE FUNCTION gb.perm_covers(held text, wanted text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT held = wanted
      OR held = '*:*'
      OR (right(held, 2) = ':*' AND left(held, 1) <> '*' AND starts_with(wanted, left(held, length(held) - 1)))
$$;

-- Delegated grants are re-validated at use: they die when the grantor loses covering authority.
CREATE FUNCTION gb.grant_valid(p_grant uuid, p_depth integer DEFAULT 0) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE g scope_grants%ROWTYPE;
BEGIN
  SELECT * INTO g FROM scope_grants WHERE id = p_grant;
  IF NOT FOUND THEN RETURN false; END IF;
  IF g.revoked_at IS NOT NULL OR (g.expires_at IS NOT NULL AND g.expires_at <= now()) THEN RETURN false; END IF;
  IF g.delegated_from IS NULL THEN RETURN true; END IF;
  IF p_depth >= 3 THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = g.delegated_from AND u.status = 'active') THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1 FROM scope_grants pg
    WHERE pg.user_id = g.delegated_from
      AND gb.perm_covers(pg.permission, g.permission)
      AND (pg.scope_kind = 'all' OR (pg.scope_kind = g.scope_kind AND pg.scope_ref IS NOT DISTINCT FROM g.scope_ref))
      AND gb.grant_valid(pg.id, p_depth + 1)
  );
END $$;

-- The one scope decision in SQL. Deny by default; no actor → false (fail closed).
CREATE FUNCTION gb.has_scope(
  perm text, r_entity uuid, r_dept uuid, r_assignee uuid, r_owner uuid, r_creator uuid, r_id uuid, r_type text
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE
    WHEN gb.actor_id() IS NULL OR NOT gb.actor_active() THEN false
    WHEN gb.is_owner_only(perm) THEN gb.actor_is_owner()
    ELSE EXISTS (
      SELECT 1 FROM scope_grants g
      WHERE g.user_id = gb.actor_id()
        AND gb.perm_covers(g.permission, perm)
        AND gb.grant_valid(g.id)
        AND (
             g.scope_kind = 'all'
          OR (g.scope_kind = 'entity'     AND g.scope_ref = r_entity)
          OR (g.scope_kind = 'department' AND g.scope_ref = r_dept)
          OR (g.scope_kind = 'assigned'   AND (r_assignee = gb.actor_id() OR r_owner = gb.actor_id()))
          OR (g.scope_kind = 'created'    AND r_creator = gb.actor_id())
          OR (g.scope_kind = 'shared'     AND EXISTS (
                SELECT 1 FROM record_shares s
                WHERE s.resource_type = r_type AND s.resource_id = r_id AND s.user_id = gb.actor_id()))
          OR (g.scope_kind = 'record'     AND g.scope_ref = r_id)
        )
    )
  END
$$;

-- ───────────── candidates (stub: identity + scope columns; full model in later migrations) ─────────────
CREATE TABLE candidates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  file_no          text NOT NULL,
  given_names      text NOT NULL,
  family_name      text NOT NULL,
  sex              text NOT NULL DEFAULT 'unknown' CHECK (sex IN ('male', 'female', 'unknown')),
  department_id    uuid REFERENCES departments(id),
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  owner_user_id    uuid REFERENCES users(id),
  assignee_user_id uuid REFERENCES users(id),
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  UNIQUE (legal_entity_id, file_no)
);
CREATE TRIGGER candidates_touch BEFORE UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX candidates_scope_idx ON candidates (department_id, assignee_user_id) WHERE archived_at IS NULL;

ALTER TABLE candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidates FORCE ROW LEVEL SECURITY;

CREATE POLICY candidates_select ON candidates FOR SELECT TO gb_app
  USING (gb.has_scope('candidate:view', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate'));
CREATE POLICY candidates_insert ON candidates FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id()
    AND gb.has_scope('candidate:create', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate'));
CREATE POLICY candidates_update ON candidates FOR UPDATE TO gb_app
  USING (gb.has_scope('candidate:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate'))
  WITH CHECK (gb.has_scope('candidate:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'candidate'));
-- No DELETE policy: operational "delete" is archive (docs/03 §1).

-- ───────────── append-only audit (hash chain added with the audit module) ─────────────
CREATE TABLE audit_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  action       text NOT NULL,
  subject_type text,
  subject_id   uuid,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id   text
);
CREATE INDEX audit_events_subject_idx ON audit_events (subject_type, subject_id, at);

CREATE FUNCTION gb.deny_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: table is append-only', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

-- ───────────── idempotency & outbox (docs/02 §7, docs/03 §1) ─────────────
CREATE TABLE idempotency_keys (
  actor_id     uuid NOT NULL,
  route        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '48 hours',
  PRIMARY KEY (actor_id, route, key)
);

CREATE TABLE outbox_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL;

-- ───────────── least-privilege grants for the application role ─────────────
GRANT SELECT, INSERT, UPDATE ON candidates TO gb_app;      -- never DELETE
GRANT INSERT ON audit_events TO gb_app;                    -- write-only; reads go through an owner-scoped view later
GRANT SELECT, INSERT, UPDATE ON idempotency_keys TO gb_app;
GRANT INSERT ON outbox_events TO gb_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO gb_app;
-- users, scope_grants, record_shares, legal_entities, departments: no direct access for gb_app yet;
-- reads go through SECURITY DEFINER functions or later purpose-built views.
