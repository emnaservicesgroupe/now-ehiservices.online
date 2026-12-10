-- 0002_auth: credentials, MFA, refresh-token sessions, file numbering.
-- Design (docs/05 §2): secrets live in tables that the business role gb_app CANNOT read.
-- Only the narrow gb_auth role (used by the auth module's own pool) touches them.

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gb_auth') THEN
    CREATE ROLE gb_auth NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO gb_auth;

ALTER TABLE users
  ADD COLUMN mfa_required boolean NOT NULL DEFAULT false;  -- owner/admin accounts: enforced at login (docs/05 §2)

CREATE TABLE user_credentials (
  user_id             uuid PRIMARY KEY REFERENCES users(id),
  password_hash       text NOT NULL,                       -- Argon2id PHC string; never logged, never returned
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  failed_attempts     integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until        timestamptz
);

CREATE TABLE mfa_factors (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id),
  kind            text NOT NULL CHECK (kind IN ('totp')),
  secret_enc      text NOT NULL,                           -- AES-256-GCM envelope, key from the secret store
  confirmed_at    timestamptz,
  last_used_step  bigint,                                  -- replay protection: a TOTP step is single-use
  created_at      timestamptz NOT NULL DEFAULT now()
);
-- at most one confirmed TOTP factor per user
CREATE UNIQUE INDEX mfa_one_confirmed_totp ON mfa_factors (user_id) WHERE kind = 'totp' AND confirmed_at IS NOT NULL;

-- One row per refresh token. Rotation: using a token marks it used and inserts the next one in the same
-- family. Presenting an already-used token = theft signal -> the whole family is revoked (docs/05 §2).
CREATE TABLE sessions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id           uuid NOT NULL,
  user_id             uuid NOT NULL REFERENCES users(id),
  refresh_hash        text NOT NULL UNIQUE,                -- SHA-256 of the opaque token; the token itself is never stored
  mfa_passed          boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,                -- sliding idle expiry
  absolute_expires_at timestamptz NOT NULL,                -- hard cap regardless of activity
  used_at             timestamptz,
  revoked_at          timestamptz,
  revoke_reason       text,
  ip                  text,
  user_agent          text
);
CREATE INDEX sessions_user_idx   ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_family_idx ON sessions (family_id);

-- Human-readable, gap-tolerant, race-safe file numbers per legal entity and year: GB-2026-000001.
CREATE TABLE file_counters (
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  year            integer NOT NULL,
  last_value      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (legal_entity_id, year)
);

CREATE FUNCTION gb.next_file_no(p_entity uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE y integer := extract(year FROM (now() AT TIME ZONE 'Europe/Tirane'))::integer; n integer;
BEGIN
  INSERT INTO file_counters AS fc (legal_entity_id, year, last_value) VALUES (p_entity, y, 1)
  ON CONFLICT (legal_entity_id, year) DO UPDATE SET last_value = fc.last_value + 1
  RETURNING last_value INTO n;
  RETURN 'GB-' || y || '-' || lpad(n::text, 6, '0');
END $$;
REVOKE ALL ON FUNCTION gb.next_file_no(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.next_file_no(uuid) TO gb_app;

-- gb_auth: the only role that sees secrets. It cannot touch business data.
GRANT SELECT, UPDATE ON users TO gb_auth;
GRANT SELECT ON scope_grants TO gb_auth;                   -- to project the permission set for /me
GRANT SELECT ON legal_entities TO gb_auth;                 -- reference data for pickers (names only; not business records)
GRANT SELECT, INSERT, UPDATE ON user_credentials, mfa_factors, sessions TO gb_auth;
GRANT DELETE ON mfa_factors TO gb_auth;                    -- discarding an abandoned (unconfirmed) enrollment only
GRANT INSERT ON audit_events TO gb_auth;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO gb_auth;

-- gb_app needs to resolve the display names of staff it already may see; nothing more.
GRANT SELECT (id, display_name, status) ON users TO gb_app;
