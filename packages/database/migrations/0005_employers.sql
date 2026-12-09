-- 0005_employers: employer companies and their contact people (docs/03 §partners, docs/07 P2 step 1).
-- Same access model as candidates (docs/04): row-level security decides who sees and edits each employer;
-- contacts inherit their employer's visibility. Nothing is ever deleted: "remove" means archive.

CREATE TABLE employers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 200),
  country          text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),          -- ISO 3166-1 alpha-2
  city             text CHECK (city IS NULL OR length(city) <= 120),
  industry         text CHECK (industry IS NULL OR length(industry) <= 120),
  website          text CHECK (website IS NULL OR (length(website) <= 300 AND website ~ '^https?://')),
  registration_no  text CHECK (registration_no IS NULL OR length(registration_no) <= 80),
  notes            text CHECK (notes IS NULL OR length(notes) <= 2000),
  status           text NOT NULL DEFAULT 'prospect' CHECK (status IN ('prospect', 'active', 'inactive')),
  department_id    uuid REFERENCES departments(id),
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  owner_user_id    uuid REFERENCES users(id),
  assignee_user_id uuid REFERENCES users(id),
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE TRIGGER employers_touch BEFORE UPDATE ON employers FOR EACH ROW EXECUTE FUNCTION gb.touch();
-- One live record per company name and country inside a legal entity: a second "Acme / DE" is a duplicate (409).
CREATE UNIQUE INDEX employers_unique_name ON employers (legal_entity_id, lower(btrim(name)), country) WHERE archived_at IS NULL;
CREATE INDEX employers_list_idx ON employers (created_at DESC, id DESC) WHERE archived_at IS NULL;
CREATE INDEX employers_name_trgm ON employers USING gin (name gin_trgm_ops);

ALTER TABLE employers ENABLE ROW LEVEL SECURITY;
ALTER TABLE employers FORCE ROW LEVEL SECURITY;
CREATE POLICY employers_select ON employers FOR SELECT TO gb_app
  USING (gb.has_scope('employer:view', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'employer'));
CREATE POLICY employers_insert ON employers FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id()
    AND gb.has_scope('employer:create', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'employer'));
CREATE POLICY employers_update ON employers FOR UPDATE TO gb_app
  USING (gb.has_scope('employer:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'employer'))
  WITH CHECK (gb.has_scope('employer:update', legal_entity_id, department_id, assignee_user_id, owner_user_id, creator_user_id, id, 'employer'));

CREATE TABLE employer_contacts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employer_id      uuid NOT NULL REFERENCES employers(id),
  full_name        text NOT NULL CHECK (length(btrim(full_name)) BETWEEN 2 AND 120),
  role_title       text CHECK (role_title IS NULL OR length(role_title) <= 120),
  email            citext CHECK (email IS NULL OR length(email) <= 254),
  phone            text CHECK (phone IS NULL OR phone ~ '^\+?[0-9 ()-]{6,24}$'),
  is_primary       boolean NOT NULL DEFAULT false,
  verified_at      timestamptz,                                              -- set only by a verification flow (later)
  creator_user_id  uuid NOT NULL REFERENCES users(id),
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  CHECK (email IS NOT NULL OR phone IS NOT NULL)                            -- a contact must be reachable
);
CREATE TRIGGER employer_contacts_touch BEFORE UPDATE ON employer_contacts FOR EACH ROW EXECUTE FUNCTION gb.touch();
CREATE INDEX employer_contacts_employer_idx ON employer_contacts (employer_id) WHERE archived_at IS NULL;
CREATE UNIQUE INDEX employer_contacts_one_primary ON employer_contacts (employer_id) WHERE is_primary AND archived_at IS NULL;

-- Contacts follow their employer: you see a contact only if you see the employer (the subquery is itself
-- filtered by employers' RLS), and you change one only if you may update the employer.
CREATE FUNCTION gb.employer_scope(perm text, p_employer uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM employers e WHERE e.id = p_employer
      AND gb.has_scope(perm, e.legal_entity_id, e.department_id, e.assignee_user_id, e.owner_user_id, e.creator_user_id, e.id, 'employer'))
$$;
REVOKE ALL ON FUNCTION gb.employer_scope(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.employer_scope(text, uuid) TO gb_app;

ALTER TABLE employer_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE employer_contacts FORCE ROW LEVEL SECURITY;
CREATE POLICY employer_contacts_select ON employer_contacts FOR SELECT TO gb_app
  USING (gb.employer_scope('employer:view', employer_id));
CREATE POLICY employer_contacts_insert ON employer_contacts FOR INSERT TO gb_app
  WITH CHECK (creator_user_id = gb.actor_id() AND verified_at IS NULL AND gb.employer_scope('employer:update', employer_id));
CREATE POLICY employer_contacts_update ON employer_contacts FOR UPDATE TO gb_app
  USING (gb.employer_scope('employer:update', employer_id))
  WITH CHECK (gb.employer_scope('employer:update', employer_id));

GRANT SELECT, INSERT ON employers TO gb_app;                           -- never DELETE
-- Authorship and ownership are not rewritable through the app role (ownership transfer is its own audited flow).
GRANT UPDATE (name, country, city, industry, website, registration_no, notes, status, department_id, archived_at) ON employers TO gb_app;
GRANT SELECT, INSERT ON employer_contacts TO gb_app;
-- Verification and authorship are not editable by staff; the employer link is fixed once created.
GRANT UPDATE (full_name, role_title, email, phone, is_primary, archived_at) ON employer_contacts TO gb_app;
