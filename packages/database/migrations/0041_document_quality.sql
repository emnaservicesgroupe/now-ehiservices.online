-- 0041_document_quality: what the system could honestly say about a stored PDF when it arrived (page count, whether an image was seen,
-- flags such as scanner_source_unverified). A reviewer sees it next to the file; it never replaces the reviewer's decision.
-- Additive: a nullable column on an append-only table (existing rows stay untouched, old versions simply have no assessment).
ALTER TABLE candidate_documents ADD COLUMN quality jsonb;
