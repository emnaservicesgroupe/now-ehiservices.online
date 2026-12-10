-- 0006_candidate_details: personal details needed by the Albania I-Form, a destination country, and private candidate photos.
-- Photos are append-only versions: a new upload never overwrites or deletes an earlier one.

ALTER TABLE candidates
  ADD COLUMN date_of_birth       date  CHECK (date_of_birth IS NULL OR date_of_birth >= DATE '1900-01-01'),
  ADD COLUMN father_given_names  text  CHECK (father_given_names IS NULL OR char_length(btrim(father_given_names)) BETWEEN 1 AND 120),
  ADD COLUMN father_family_name  text  CHECK (father_family_name IS NULL OR char_length(btrim(father_family_name)) BETWEEN 1 AND 120),
  ADD COLUMN mother_given_names  text  CHECK (mother_given_names IS NULL OR char_length(btrim(mother_given_names)) BETWEEN 1 AND 120),
  ADD COLUMN mother_family_name  text  CHECK (mother_family_name IS NULL OR char_length(btrim(mother_family_name)) BETWEEN 1 AND 120),
  -- ISO 3166-1 alpha-2 (e.g. AL). Which forms apply to a candidate depends on this, not on where they live today.
  ADD COLUMN destination_country text  CHECK (destination_country IS NULL OR destination_country ~ '^[A-Z]{2}$');

CREATE INDEX candidates_destination_idx ON candidates (destination_country) WHERE destination_country IS NOT NULL;

CREATE TABLE candidate_photos (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id uuid NOT NULL REFERENCES candidates(id),
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
  width        integer NOT NULL CHECK (width BETWEEN 1 AND 20000),
  height       integer NOT NULL CHECK (height BETWEEN 1 AND 20000),
  byte_size    integer NOT NULL CHECK (byte_size BETWEEN 1 AND 3145728),
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data         bytea NOT NULL,
  uploaded_by  uuid NOT NULL REFERENCES users(id),
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = byte_size)
);
CREATE INDEX candidate_photos_latest_idx ON candidate_photos (candidate_id, uploaded_at DESC, id DESC);

-- History is never rewritten: no UPDATE, no DELETE, no TRUNCATE (same guard as the audit trail).
CREATE TRIGGER candidate_photos_no_update BEFORE UPDATE OR DELETE ON candidate_photos FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_photos_no_truncate BEFORE TRUNCATE ON candidate_photos FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

ALTER TABLE candidate_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_photos FORCE ROW LEVEL SECURITY;
-- Seeing a photo = being allowed to see its candidate (the candidates' own policy applies inside the sub-select).
CREATE POLICY candidate_photos_select ON candidate_photos FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id));
-- Adding a photo = being allowed to UPDATE that candidate, and the uploader is always the signed-in user.
CREATE POLICY candidate_photos_insert ON candidate_photos FOR INSERT TO gb_app
  WITH CHECK (
    uploaded_by = gb.actor_id()
    AND EXISTS (
      SELECT 1 FROM candidates c
      WHERE c.id = candidate_id
        AND gb.has_scope('candidate:update', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')
    )
  );
GRANT SELECT, INSERT ON candidate_photos TO gb_app;
