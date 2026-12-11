-- 0022_document_scan_and_storage: records the antivirus result of a stored document, and lets the file itself live in a
-- private S3-compatible bucket (owner decision D-43) instead of inside PostgreSQL.
-- Existing rows are untouched: no scan result (= "not scanned") and the bytes stay where they are.

ALTER TABLE candidate_documents
  -- Only a CLEAN file is ever stored (an infected upload is refused and audited), so 'clean' is the only value there is.
  ADD COLUMN scan_result text CHECK (scan_result IS NULL OR scan_result = 'clean'),
  ADD COLUMN scan_engine text CHECK (scan_engine IS NULL OR char_length(scan_engine) BETWEEN 1 AND 40),
  ADD COLUMN scanned_at  timestamptz,
  -- Where the bytes live when they are not in `data`: an object key inside the private bucket.
  ADD COLUMN storage_key text CHECK (storage_key IS NULL OR char_length(storage_key) BETWEEN 1 AND 300),
  ALTER COLUMN data DROP NOT NULL;

-- The old "data is as long as byte_size" rule now applies only to bytes held in the database.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'candidate_documents'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%octet_length%'
  LOOP
    EXECUTE format('ALTER TABLE candidate_documents DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE candidate_documents
  ADD CONSTRAINT candidate_documents_body_check CHECK (
    (data IS NOT NULL AND storage_key IS NULL AND octet_length(data) = byte_size)
    OR (data IS NULL AND storage_key IS NOT NULL)),
  ADD CONSTRAINT candidate_documents_scan_check CHECK (
    (scan_result IS NULL) = (scanned_at IS NULL) AND (scan_result IS NULL OR scan_engine IS NOT NULL));

-- A stored object belongs to exactly one document row.
CREATE UNIQUE INDEX candidate_documents_storage_key_idx ON candidate_documents (storage_key) WHERE storage_key IS NOT NULL;
