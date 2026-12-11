-- 0028_logos: logos (Mohamed's 2026-12-11 list, item 5).
--   * The company logo (one per legal entity) is shown in the CRM and printed on agreements, invoices, receipts and
--     reports. Only the owner changes it. Everyone signed in sees it.
--   * Agencies, recruitment companies and employers can each carry their own logo. Whoever may edit that record may
--     change its logo; whoever may see the record sees the logo.
--   * Logos are append-only versions, like candidate photos: a new upload never overwrites an earlier one, and
--     "remove" is a new version with no picture. The latest version wins.

CREATE TABLE logos (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_kind text NOT NULL CHECK (subject_kind IN ('entity', 'agency', 'recruiter', 'employer')),
  subject_id   uuid NOT NULL,
  content_type text CHECK (content_type IN ('image/jpeg', 'image/png')),
  width        integer CHECK (width BETWEEN 1 AND 20000),
  height       integer CHECK (height BETWEEN 1 AND 20000),
  byte_size    integer CHECK (byte_size BETWEEN 1 AND 2097152),
  sha256       text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data         bytea,           -- the original file as uploaded
  small        bytea,           -- PNG that fits 480×160, transparency kept: what screens and prints use
  uploaded_by  uuid NOT NULL REFERENCES users(id),
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  -- Either a complete picture, or a removal (every picture column empty).
  CHECK ((data IS NULL AND small IS NULL AND content_type IS NULL AND width IS NULL AND height IS NULL AND byte_size IS NULL AND sha256 IS NULL)
      OR (data IS NOT NULL AND small IS NOT NULL AND content_type IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL
          AND byte_size IS NOT NULL AND sha256 IS NOT NULL AND octet_length(data) = byte_size))
);
CREATE INDEX logos_latest_idx ON logos (subject_kind, subject_id, uploaded_at DESC, id DESC);

CREATE TRIGGER logos_no_update BEFORE UPDATE OR DELETE ON logos FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER logos_no_truncate BEFORE TRUNCATE ON logos FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

-- Who may see (p_write = false) or change (p_write = true) the logo of a record. The record's own rules decide;
-- an unknown or hidden record answers false either way.
CREATE FUNCTION gb.logo_allowed(p_kind text, p_id uuid, p_write boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.actor_active() AND CASE p_kind
    WHEN 'entity' THEN EXISTS (SELECT 1 FROM legal_entities e WHERE e.id = p_id) AND (NOT p_write OR gb.actor_is_owner())
    WHEN 'agency' THEN gb.agency_visible(CASE WHEN p_write THEN 'agency:update' ELSE 'agency:view' END, p_id)
    WHEN 'recruiter' THEN EXISTS (SELECT 1 FROM recruiters r WHERE r.id = p_id
      AND CASE WHEN p_write THEN gb.recruiter_writer(r.legal_entity_id)
               ELSE gb.has_scope('recruiter:view', r.legal_entity_id, NULL, NULL, NULL, NULL, r.id, 'recruiter') END)
    WHEN 'employer' THEN EXISTS (SELECT 1 FROM employers m WHERE m.id = p_id
      AND gb.has_scope(CASE WHEN p_write THEN 'employer:update' ELSE 'employer:view' END,
                       m.legal_entity_id, NULL::uuid, NULL::uuid, NULL::uuid, m.creator_user_id, m.id, 'employer'))
    ELSE false END
$$;
REVOKE ALL ON FUNCTION gb.logo_allowed(text, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.logo_allowed(text, uuid, boolean) TO gb_app;

ALTER TABLE logos ENABLE ROW LEVEL SECURITY;
ALTER TABLE logos FORCE ROW LEVEL SECURITY;
CREATE POLICY logos_select ON logos FOR SELECT TO gb_app USING (gb.logo_allowed(subject_kind, subject_id, false));
CREATE POLICY logos_insert ON logos FOR INSERT TO gb_app
  WITH CHECK (uploaded_by = gb.actor_id() AND gb.logo_allowed(subject_kind, subject_id, true));
GRANT SELECT, INSERT ON logos TO gb_app;
