-- 0040_mfa_enrollment: two-factor sign-in for every account, and owner-issued enrolment (security audit S-01, S-02).
--
-- S-01: until now only the owner had mfa_required = true; every other account could use the CRM with a password alone.
--       New accounts now require MFA by default, and every existing account is switched on.
-- S-02: a session that had only passed the password step could enrol its OWN authenticator. Whoever learnt a password
--       before its owner enrolled could bind their own phone to that account. Enrolment now needs a one-time code that
--       the owner issues (stored here only as a SHA-256 hash, valid for a limited time). The single exception is the
--       owner's very first enrolment, while no owner factor exists yet (bootstrap, see provision-owner).

ALTER TABLE users ALTER COLUMN mfa_required SET DEFAULT true;
UPDATE users SET mfa_required = true WHERE mfa_required = false;

ALTER TABLE user_credentials
  ADD COLUMN mfa_enroll_hash       text,          -- SHA-256 of the owner-issued one-time enrolment code; never the code
  ADD COLUMN mfa_enroll_expires_at timestamptz,
  ADD CONSTRAINT mfa_enroll_pair CHECK ((mfa_enroll_hash IS NULL) = (mfa_enroll_expires_at IS NULL));
