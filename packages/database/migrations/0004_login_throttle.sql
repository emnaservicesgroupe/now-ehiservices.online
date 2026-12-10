-- 0004_login_throttle: a lockout that cannot be aimed at someone else, and rate limits shared by every API replica.
--
-- 1. Failed logins are counted per (account, client IP). Five failures lock that pair only, so knowing a
--    colleague's e-mail no longer lets anyone lock them out everywhere. The account-wide counter (0002) stays as a
--    backstop against distributed guessing, with a much higher threshold (API configuration).
-- 2. Route rate limits (login, refresh, public form) are counted in PostgreSQL, so N replicas enforce ONE limit
--    instead of N separate in-memory ones. Keys are stored as SHA-256 hashes: no client IP is kept in that table.

CREATE TABLE login_throttle (
  user_id      uuid NOT NULL REFERENCES users(id),
  ip           text NOT NULL,                              -- '' when the client address is unknown
  failures     integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  locked_until timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, ip)
);
CREATE INDEX login_throttle_updated_idx ON login_throttle (updated_at);

CREATE TABLE rate_limit_hits (
  key          text PRIMARY KEY,                           -- sha256(route + client key), hex
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL CHECK (hits >= 0)
);
CREATE INDEX rate_limit_hits_window_idx ON rate_limit_hits (window_start);

GRANT SELECT, INSERT, UPDATE, DELETE ON login_throttle, rate_limit_hits TO gb_auth;
