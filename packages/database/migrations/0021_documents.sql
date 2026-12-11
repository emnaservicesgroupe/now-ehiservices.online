-- 0021_documents: a candidate's documents (passport scan, CV, diplomas, contracts…) kept as append-only VERSIONS.
-- Replacing a document adds a new version; the earlier one is never changed or deleted (docs/04, DOC-01).
-- Files live in PostgreSQL for now (size-capped); a private S3-compatible store replaces `data` later without changing the API.

CREATE TABLE candidate_documents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  uuid NOT NULL REFERENCES candidates(id),
  -- 'ican' is reserved on purpose: the business has not yet said which document it means (docs/10 D-16).
  kind          text NOT NULL CHECK (kind IN ('passport_scan','visa','residence_permit','national_id','driving_licence','cv','birth_certificate',
                                             'diploma','experience_certificate','professional_certificate','employment_contract','insurance','ican','other')),
  version_no    integer NOT NULL CHECK (version_no >= 1),
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
  byte_size     integer NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  original_name text NOT NULL CHECK (char_length(original_name) BETWEEN 1 AND 200),
  -- The expiry printed on the document itself, when it has one (never assumed from a standard validity).
  expires_on    date CHECK (expires_on IS NULL OR expires_on >= DATE '1950-01-01'),
  data          bytea NOT NULL,
  uploaded_by   uuid NOT NULL REFERENCES users(id),
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = byte_size),
  UNIQUE (candidate_id, kind, version_no)
);
CREATE INDEX candidate_documents_candidate_idx ON candidate_documents (candidate_id, kind, version_no DESC);
CREATE INDEX candidate_documents_expiry_idx ON candidate_documents (expires_on) WHERE expires_on IS NOT NULL;

CREATE TRIGGER candidate_documents_no_update BEFORE UPDATE OR DELETE ON candidate_documents FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_documents_no_truncate BEFORE TRUNCATE ON candidate_documents FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

ALTER TABLE candidate_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_documents FORCE ROW LEVEL SECURITY;
-- Seeing a document = seeing its candidate AND holding document:view for that candidate (an accountant need not see identity papers).
CREATE POLICY candidate_documents_select ON candidate_documents FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id
    AND gb.has_scope('document:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')));
CREATE POLICY candidate_documents_insert ON candidate_documents FOR INSERT TO gb_app
  WITH CHECK (uploaded_by = gb.actor_id() AND EXISTS (SELECT 1 FROM candidates c WHERE c.id = candidate_id
    AND gb.has_scope('document:upload', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')));
GRANT SELECT, INSERT ON candidate_documents TO gb_app;

-- Review decisions are history too: the latest one is the document's verification status.
CREATE TABLE candidate_document_reviews (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES candidate_documents(id),
  status      text NOT NULL CHECK (status IN ('verified','rejected','needs_review')),
  note        text CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 1000),
  reviewed_by uuid NOT NULL REFERENCES users(id),
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'rejected' OR note IS NOT NULL)   -- a rejection always says why
);
CREATE INDEX candidate_document_reviews_doc_idx ON candidate_document_reviews (document_id, reviewed_at DESC, id DESC);
CREATE TRIGGER candidate_document_reviews_no_update BEFORE UPDATE OR DELETE ON candidate_document_reviews FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_document_reviews_no_truncate BEFORE TRUNCATE ON candidate_document_reviews FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_document_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_document_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY candidate_document_reviews_select ON candidate_document_reviews FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM candidate_documents d WHERE d.id = document_id));   -- the documents' own policy applies inside
CREATE POLICY candidate_document_reviews_insert ON candidate_document_reviews FOR INSERT TO gb_app
  WITH CHECK (reviewed_by = gb.actor_id() AND EXISTS (SELECT 1 FROM candidate_documents d JOIN candidates c ON c.id = d.candidate_id
    WHERE d.id = document_id
      AND gb.has_scope('document:review', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate')));
GRANT SELECT, INSERT ON candidate_document_reviews TO gb_app;
