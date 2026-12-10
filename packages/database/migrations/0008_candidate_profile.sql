-- 0008_candidate_profile: profession, nationality and passport expiry date for filtering and alerts.
-- The passport NUMBER is deliberately not here yet: it needs field-level protection (docs/04) first.
ALTER TABLE candidates
  ADD COLUMN profession     text CHECK (profession IS NULL OR char_length(btrim(profession)) BETWEEN 1 AND 120),
  -- ISO 3166-1 alpha-2, the nationality printed on the passport.
  ADD COLUMN nationality    text CHECK (nationality IS NULL OR nationality ~ '^[A-Z]{2}$'),
  -- The printed expiry date. Never derived from an assumed validity period (spec §9).
  ADD COLUMN passport_expiry date CHECK (passport_expiry IS NULL OR passport_expiry >= DATE '1950-01-01');

CREATE INDEX candidates_nationality_idx ON candidates (nationality) WHERE nationality IS NOT NULL;
CREATE INDEX candidates_passport_expiry_idx ON candidates (passport_expiry) WHERE passport_expiry IS NOT NULL;
