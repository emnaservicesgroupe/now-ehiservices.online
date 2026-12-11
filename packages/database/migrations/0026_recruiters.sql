-- 0026_recruiters: recruitment companies, their deals, and where each candidate came from (Mohamed's 2026-12-11 list,
-- item 3). A candidate comes directly, through an agency (0018), through a recruitment company, or straight from an
-- employer. Rules kept in the database:
--   * a recruitment company is a partner we PAY per candidate (cost); an agency is a partner that PAYS us (sale);
--   * a candidate from a direct employer has zero recruitment cost; a direct candidate has none;
--   * a candidate has at most one source; changing a source that is set is the owner's, with a reason;
--   * the recruiter's deal in force when the candidate is linked is copied (cost, advance, currency) and never changes
--     with later deals; the owner alone corrects it, with a reason, in an append-only history;
--   * deals (amounts) are the owner's; staff see amounts only with price:view_cost.
SET LOCAL check_function_bodies = off;

CREATE TABLE recruiters (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 160),
  country          text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  city             text CHECK (city IS NULL OR char_length(city) <= 120),
  contact_person   text CHECK (contact_person IS NULL OR char_length(contact_person) <= 120),
  phone            text,
  email            text,
  notes            text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX recruiters_name ON recruiters (legal_entity_id, country, lower(btrim(name)));
CREATE TRIGGER recruiters_touch BEFORE UPDATE ON recruiters FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE recruiters ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruiters FORCE ROW LEVEL SECURITY;
CREATE POLICY recruiters_select ON recruiters FOR SELECT TO gb_app
  USING (gb.has_scope('recruiter:view', legal_entity_id, NULL, NULL, NULL, NULL, id, 'recruiter'));
GRANT SELECT ON recruiters TO gb_app;

CREATE TABLE recruiter_deals (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id     uuid NOT NULL REFERENCES legal_entities(id),
  recruiter_id        uuid NOT NULL REFERENCES recruiters(id),
  cost_per_candidate  numeric(14,2) NOT NULL CHECK (cost_per_candidate >= 0),
  currency            text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  advance             numeric(14,2) NOT NULL DEFAULT 0 CHECK (advance >= 0),
  balance_due         text NOT NULL DEFAULT 'travelled' CHECK (balance_due IN ('contract_signed', 'visa_received', 'travelled', 'other')),
  valid_from          date NOT NULL,
  valid_to            date,
  notes               text CHECK (notes IS NULL OR char_length(notes) <= 500),
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (advance <= cost_per_candidate),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX recruiter_deals_idx ON recruiter_deals (recruiter_id, valid_from DESC);
ALTER TABLE recruiter_deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruiter_deals FORCE ROW LEVEL SECURITY;
CREATE TRIGGER recruiter_deals_no_delete BEFORE DELETE OR TRUNCATE ON recruiter_deals FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
-- No direct reads: amounts go out through gb.recruiter_deal_list, which checks price:view_cost.

ALTER TABLE candidates ADD COLUMN recruiter_id uuid REFERENCES recruiters(id);
ALTER TABLE candidates ADD COLUMN source_employer_id uuid REFERENCES employers(id);
ALTER TABLE candidates ADD CONSTRAINT candidates_one_source
  CHECK (num_nonnulls(agency_id, recruiter_id, source_employer_id) <= 1);
CREATE INDEX candidates_recruiter_idx ON candidates (recruiter_id) WHERE recruiter_id IS NOT NULL;
CREATE INDEX candidates_source_employer_idx ON candidates (source_employer_id) WHERE source_employer_id IS NOT NULL;

-- Each link to a recruitment company keeps the deal that applied on that day. Append-only.
CREATE TABLE candidate_recruitment_costs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  candidate_id   uuid NOT NULL REFERENCES candidates(id),
  recruiter_id   uuid NOT NULL REFERENCES recruiters(id),
  deal_id        uuid REFERENCES recruiter_deals(id),
  cost           numeric(14,2) CHECK (cost IS NULL OR cost >= 0),
  advance        numeric(14,2) CHECK (advance IS NULL OR advance >= 0),
  currency       text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  balance_due    text,
  reason         text,
  set_by         uuid NOT NULL REFERENCES users(id),
  at             timestamptz NOT NULL DEFAULT now(),
  CHECK ((cost IS NULL) = (currency IS NULL))
);
CREATE INDEX candidate_recruitment_costs_idx ON candidate_recruitment_costs (candidate_id, id DESC);
CREATE TRIGGER candidate_recruitment_costs_no_change BEFORE UPDATE OR DELETE ON candidate_recruitment_costs FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_recruitment_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_recruitment_costs FORCE ROW LEVEL SECURITY;

-- The app role changes a candidate's source only through gb.set_candidate_source.
CREATE FUNCTION gb.candidates_source_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user = 'gb_app' AND (NEW.recruiter_id IS DISTINCT FROM OLD.recruiter_id OR NEW.source_employer_id IS DISTINCT FROM OLD.source_employer_id) THEN
    RAISE EXCEPTION 'use gb.set_candidate_source' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_source_guard BEFORE UPDATE ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_source_guard();

-- ───────────── recruitment companies ─────────────
CREATE FUNCTION gb.recruiter_writer(p_entity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.has_scope('recruiter:manage', p_entity, NULL, NULL, NULL, NULL, NULL, 'recruiter')
$$;
REVOKE ALL ON FUNCTION gb.recruiter_writer(uuid) FROM PUBLIC;

CREATE FUNCTION gb.create_recruiter(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.recruiter_writer(p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO recruiters (legal_entity_id, name, country, city, contact_person, phone, email, notes, created_by)
  VALUES (p_entity, btrim(p->>'name'), upper(p->>'country'), nullif(btrim(p->>'city'), ''), nullif(btrim(p->>'contactPerson'), ''),
          gb.normalize_phone(p->>'phone'), gb.normalize_email(p->>'email'), nullif(btrim(p->>'notes'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate' USING ERRCODE = 'P0001', HINT = 'rule.recruiter_duplicate';
END $$;
REVOKE ALL ON FUNCTION gb.create_recruiter(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_recruiter(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.update_recruiter(p_id uuid, p_version integer, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r recruiters;
BEGIN
  SELECT * INTO r FROM recruiters WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.recruiter_writer(r.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF r.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = r.version::text; END IF;
  UPDATE recruiters SET
    name = CASE WHEN p ? 'name' THEN btrim(p->>'name') ELSE name END,
    country = CASE WHEN p ? 'country' THEN upper(p->>'country') ELSE country END,
    city = CASE WHEN p ? 'city' THEN nullif(btrim(p->>'city'), '') ELSE city END,
    contact_person = CASE WHEN p ? 'contactPerson' THEN nullif(btrim(p->>'contactPerson'), '') ELSE contact_person END,
    phone = CASE WHEN p ? 'phone' THEN gb.normalize_phone(p->>'phone') ELSE phone END,
    email = CASE WHEN p ? 'email' THEN gb.normalize_email(p->>'email') ELSE email END,
    notes = CASE WHEN p ? 'notes' THEN nullif(btrim(p->>'notes'), '') ELSE notes END,
    status = coalesce(p->>'status', status),
    version = version + 1
  WHERE id = p_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate' USING ERRCODE = 'P0001', HINT = 'rule.recruiter_duplicate';
END $$;
REVOKE ALL ON FUNCTION gb.update_recruiter(uuid, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_recruiter(uuid, integer, jsonb) TO gb_app;

-- ───────────── deals (owner) ─────────────
CREATE FUNCTION gb.set_recruiter_deal(p_recruiter uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r recruiters; v_from date := coalesce((p->>'validFrom')::date, current_date); v_id uuid;
BEGIN
  SELECT * INTO r FROM recruiters WHERE id = p_recruiter FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(r.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM recruiter_deals d WHERE d.recruiter_id = p_recruiter AND d.valid_from >= v_from) THEN
    RAISE EXCEPTION 'a later deal exists' USING ERRCODE = 'P0001', HINT = 'rule.recruiter_deal_overlap';
  END IF;
  UPDATE recruiter_deals SET valid_to = v_from - 1 WHERE recruiter_id = p_recruiter AND (valid_to IS NULL OR valid_to >= v_from);
  INSERT INTO recruiter_deals (legal_entity_id, recruiter_id, cost_per_candidate, currency, advance, balance_due, valid_from, notes, created_by)
  VALUES (r.legal_entity_id, p_recruiter, (p->>'costPerCandidate')::numeric, upper(p->>'currency'), coalesce((p->>'advance')::numeric, 0),
          coalesce(p->>'balanceDue', 'travelled'), v_from, nullif(btrim(p->>'notes'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_recruiter_deal(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_recruiter_deal(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.recruiter_deal_on(p_recruiter uuid, p_day date) RETURNS recruiter_deals
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT * FROM recruiter_deals WHERE recruiter_id = p_recruiter AND valid_from <= p_day AND (valid_to IS NULL OR valid_to >= p_day)
   ORDER BY valid_from DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION gb.recruiter_deal_on(uuid, date) FROM PUBLIC;

-- Deals of one recruiter: only for the owner or people who may see costs.
CREATE FUNCTION gb.recruiter_deal_list(p_recruiter uuid)
RETURNS TABLE (id uuid, cost_per_candidate numeric, currency text, advance numeric, balance_due text, valid_from date, valid_to date,
               notes text, created_by_name text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r recruiters;
BEGIN
  SELECT * INTO r FROM recruiters WHERE recruiters.id = p_recruiter;
  IF NOT FOUND OR NOT gb.has_scope('recruiter:view', r.legal_entity_id, NULL, NULL, NULL, NULL, r.id, 'recruiter') THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT (gb.service_owner(r.legal_entity_id) OR gb.price_can_see('cost', r.legal_entity_id)) THEN RAISE EXCEPTION 'hidden' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
  SELECT d.id, d.cost_per_candidate, d.currency, d.advance, d.balance_due, d.valid_from, d.valid_to, d.notes,
         (SELECT u.display_name FROM users u WHERE u.id = d.created_by), d.created_at
    FROM recruiter_deals d WHERE d.recruiter_id = p_recruiter ORDER BY d.valid_from DESC;
END $$;
REVOKE ALL ON FUNCTION gb.recruiter_deal_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.recruiter_deal_list(uuid) TO gb_app;

-- Recruiters with their deal in force today (amounts only for cost viewers) and how many candidates came through them.
CREATE FUNCTION gb.recruiter_list(p_entity uuid, p_all boolean)
RETURNS TABLE (id uuid, name text, country text, city text, contact_person text, phone text, email text, notes text, status text,
               version integer, candidates bigint, deal_id uuid, cost_per_candidate numeric, currency text, advance numeric,
               balance_due text, valid_from date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT r.id, r.name, r.country, r.city, r.contact_person, r.phone, r.email, r.notes, r.status, r.version,
         (SELECT count(*) FROM candidates c WHERE c.recruiter_id = r.id AND c.archived_at IS NULL),
         d.id,
         CASE WHEN see THEN d.cost_per_candidate END, CASE WHEN see THEN d.currency END, CASE WHEN see THEN d.advance END,
         d.balance_due, d.valid_from
    FROM recruiters r
    CROSS JOIN LATERAL (SELECT gb.service_owner(r.legal_entity_id) OR gb.price_can_see('cost', r.legal_entity_id) AS see) v
    LEFT JOIN LATERAL (SELECT * FROM gb.recruiter_deal_on(r.id, current_date)) d ON d.id IS NOT NULL
   WHERE r.legal_entity_id = p_entity AND (p_all OR r.status = 'active')
     AND gb.has_scope('recruiter:view', r.legal_entity_id, NULL, NULL, NULL, NULL, r.id, 'recruiter')
   ORDER BY r.country, lower(r.name)
$$;
REVOKE ALL ON FUNCTION gb.recruiter_list(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.recruiter_list(uuid, boolean) TO gb_app;

-- ───────────── candidate source ─────────────
-- p_kind: direct | recruiter | employer. (Agency links go through gb.set_candidate_agency, which already has its rules.)
-- Setting a source on a direct candidate is everyday work; changing or clearing a source that is set is the owner's.
CREATE FUNCTION gb.set_candidate_source(p_candidate uuid, p_kind text, p_partner uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; r recruiters; d recruiter_deals; v_from text; v_had boolean;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate FOR UPDATE;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF p_kind NOT IN ('direct', 'recruiter', 'employer') THEN RAISE EXCEPTION 'kind' USING ERRCODE = '22023'; END IF;
  IF c.agency_id IS NOT NULL THEN RAISE EXCEPTION 'agency candidate' USING ERRCODE = 'P0001', HINT = 'rule.source_agency'; END IF;
  v_had := c.recruiter_id IS NOT NULL OR c.source_employer_id IS NOT NULL;
  IF (p_kind = 'direct' AND NOT v_had) OR (p_kind = 'recruiter' AND p_partner IS NOT DISTINCT FROM c.recruiter_id)
     OR (p_kind = 'employer' AND p_partner IS NOT DISTINCT FROM c.source_employer_id) THEN
    RAISE EXCEPTION 'no change' USING ERRCODE = 'P0001', HINT = 'rule.source_no_change';
  END IF;
  IF v_had THEN
    IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner changes a set source' USING ERRCODE = '42501'; END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.source_reason'; END IF;
  END IF;
  IF p_kind = 'recruiter' THEN
    SELECT * INTO r FROM recruiters WHERE id = p_partner;
    IF NOT FOUND OR r.legal_entity_id <> c.legal_entity_id OR r.status <> 'active' THEN
      RAISE EXCEPTION 'recruiter' USING ERRCODE = 'P0001', HINT = 'rule.source_partner';
    END IF;
  ELSIF p_kind = 'employer' THEN
    IF NOT EXISTS (SELECT 1 FROM employers e WHERE e.id = p_partner AND e.legal_entity_id = c.legal_entity_id) THEN
      RAISE EXCEPTION 'employer' USING ERRCODE = 'P0001', HINT = 'rule.source_partner';
    END IF;
  END IF;
  UPDATE candidates SET recruiter_id = CASE WHEN p_kind = 'recruiter' THEN p_partner END,
                        source_employer_id = CASE WHEN p_kind = 'employer' THEN p_partner END
   WHERE id = p_candidate;
  IF p_kind = 'recruiter' THEN
    d := gb.recruiter_deal_on(p_partner, current_date);
    INSERT INTO candidate_recruitment_costs (candidate_id, recruiter_id, deal_id, cost, advance, currency, balance_due, set_by)
    VALUES (p_candidate, p_partner, d.id, d.cost_per_candidate, d.advance, d.currency, d.balance_due, gb.actor_id());
  END IF;
  v_from := CASE WHEN c.recruiter_id IS NOT NULL THEN 'recruiter' WHEN c.source_employer_id IS NOT NULL THEN 'employer' ELSE 'direct' END;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'candidate.source_set', 'candidate', p_candidate,
          jsonb_build_object('from', v_from, 'fromId', coalesce(c.recruiter_id, c.source_employer_id), 'to', p_kind, 'toId', p_partner,
                             'reason', nullif(btrim(p_reason), '')));
END $$;
REVOKE ALL ON FUNCTION gb.set_candidate_source(uuid, text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_candidate_source(uuid, text, uuid, text) TO gb_app;

-- The owner corrects the recruitment cost kept for a candidate (a new row; the old one stays).
CREATE FUNCTION gb.correct_recruitment_cost(p_candidate uuid, p_cost numeric, p_advance numeric, p_currency text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; last candidate_recruitment_costs;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(c.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF c.recruiter_id IS NULL THEN RAISE EXCEPTION 'no recruiter' USING ERRCODE = 'P0001', HINT = 'rule.source_no_recruiter'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.source_reason'; END IF;
  IF p_cost < 0 OR coalesce(p_advance, 0) < 0 OR coalesce(p_advance, 0) > p_cost THEN RAISE EXCEPTION 'amounts' USING ERRCODE = '23514'; END IF;
  SELECT * INTO last FROM candidate_recruitment_costs WHERE candidate_id = p_candidate AND recruiter_id = c.recruiter_id ORDER BY id DESC LIMIT 1;
  INSERT INTO candidate_recruitment_costs (candidate_id, recruiter_id, deal_id, cost, advance, currency, balance_due, reason, set_by)
  VALUES (p_candidate, c.recruiter_id, last.deal_id, p_cost, coalesce(p_advance, 0), upper(p_currency), coalesce(last.balance_due, 'travelled'),
          btrim(p_reason), gb.actor_id());
END $$;
REVOKE ALL ON FUNCTION gb.correct_recruitment_cost(uuid, numeric, numeric, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.correct_recruitment_cost(uuid, numeric, numeric, text, text) TO gb_app;

-- Where a candidate came from and what bringing them cost. Names for anyone who sees the candidate; amounts only for
-- the owner or cost viewers. A direct-employer candidate costs 0 to recruit, which everyone may see.
CREATE FUNCTION gb.candidate_source(p_candidate uuid)
RETURNS TABLE (kind text, partner_id uuid, partner_name text, partner_country text, cost_state text, cost numeric, advance numeric,
               balance numeric, currency text, balance_due text, cost_reason text, cost_set_at timestamptz, cost_set_by text, can_see_cost boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; see boolean; k candidate_recruitment_costs;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  see := gb.service_owner(c.legal_entity_id) OR gb.price_can_see('cost', c.legal_entity_id);
  IF c.agency_id IS NOT NULL THEN
    RETURN QUERY SELECT 'agency'::text, a.id, a.name, a.country, 'none'::text, NULL::numeric, NULL::numeric, NULL::numeric, NULL::text,
                        NULL::text, NULL::text, NULL::timestamptz, NULL::text, see FROM agencies a WHERE a.id = c.agency_id;
  ELSIF c.source_employer_id IS NOT NULL THEN
    RETURN QUERY SELECT 'employer'::text, e.id, e.name, NULL::text, 'free'::text, 0.00::numeric, 0.00::numeric, 0.00::numeric, NULL::text,
                        NULL::text, NULL::text, NULL::timestamptz, NULL::text, see FROM employers e WHERE e.id = c.source_employer_id;
  ELSIF c.recruiter_id IS NOT NULL THEN
    SELECT * INTO k FROM candidate_recruitment_costs WHERE candidate_id = p_candidate AND recruiter_id = c.recruiter_id ORDER BY id DESC LIMIT 1;
    RETURN QUERY SELECT 'recruiter'::text, r.id, r.name, r.country,
                        CASE WHEN k.cost IS NULL THEN 'unset' WHEN NOT see THEN 'hidden' ELSE 'set' END,
                        CASE WHEN see THEN k.cost END, CASE WHEN see THEN k.advance END, CASE WHEN see THEN k.cost - k.advance END,
                        CASE WHEN see THEN k.currency END, k.balance_due, CASE WHEN see THEN k.reason END, k.at,
                        (SELECT u.display_name FROM users u WHERE u.id = k.set_by), see
                   FROM recruiters r WHERE r.id = c.recruiter_id;
  ELSE
    RETURN QUERY SELECT 'direct'::text, NULL::uuid, NULL::text, NULL::text, 'none'::text, NULL::numeric, NULL::numeric, NULL::numeric,
                        NULL::text, NULL::text, NULL::text, NULL::timestamptz, NULL::text, see;
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.candidate_source(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_source(uuid) TO gb_app;

-- Recruiters a person may pick when setting a source (names only; everyone who edits candidates may pick one).
CREATE FUNCTION gb.recruiter_options(p_entity uuid) RETURNS TABLE (id uuid, name text, country text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT r.id, r.name, r.country FROM recruiters r
   WHERE r.legal_entity_id = p_entity AND r.status = 'active' AND gb.has_perm_any('candidate:update')
   ORDER BY r.country, lower(r.name)
$$;
REVOKE ALL ON FUNCTION gb.recruiter_options(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.recruiter_options(uuid) TO gb_app;
