-- 0019_price_rules: partner price rules and the price agreement saved on each application (blueprint §12, T05, T33, T34, T35).
-- Directions follow the source document:
--   * an agency rule is a SALE price: what the agency pays Mohamed for a candidate;
--   * an employer rule is a COST: Free means the cost to Mohamed is zero, Paid means Mohamed pays the agreed amount.
-- Rules kept in the database:
--   * a missing price is never zero: no rule gives "unset", and only an employer rule may be Free;
--   * the rule chosen is the most specific one that is active on the date: an offer (job) price first, then the rule that matches
--     the most of destination country / department / profession, then the partner's default. Two rules at the same level stop
--     the choice with a conflict; the newest one is never picked to get past it;
--   * saving an application's price copies the rule, amount, currency and Free/Paid into an append-only agreement. Changing a
--     rule later changes new agreements only. Re-pricing an application that already has one is the owner's settlement action,
--     needs a reason, and keeps the old agreement in the history;
--   * sale, cost and margin are separate permissions. Staff without them can still price an application: the server applies the
--     rules and never returns the hidden amounts. Managing rules and settlements is the owner's.
-- Not here yet: external recruiter costs (no recruiter partners exist yet), invoices, payments and the ledger.

CREATE OR REPLACE FUNCTION gb.is_owner_only(perm text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT perm IN ('reservation:approve', 'disclosure:approve', 'permission:manage', 'candidate:reassign', 'inquiry:assign',
                  'price:manage', 'price:apply_settlement')
$$;

-- Can the actor see amounts of this direction? Owner-level permissions are checked per legal entity.
CREATE FUNCTION gb.price_can_see(p_direction text, p_entity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.has_scope(CASE p_direction WHEN 'sale' THEN 'price:view_sale' WHEN 'cost' THEN 'price:view_cost' ELSE 'price:view_margin' END,
                      p_entity, NULL, NULL, NULL, NULL, NULL, 'price')
$$;
REVOKE ALL ON FUNCTION gb.price_can_see(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.price_can_see(text, uuid) TO gb_app;

CREATE TABLE price_rules (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id     uuid NOT NULL REFERENCES legal_entities(id),
  partner_kind        text NOT NULL CHECK (partner_kind IN ('agency', 'employer')),
  agency_id           uuid REFERENCES agencies(id),
  employer_id         uuid REFERENCES employers(id),
  direction           text GENERATED ALWAYS AS (CASE partner_kind WHEN 'agency' THEN 'sale' ELSE 'cost' END) STORED,
  mode                text NOT NULL CHECK (mode IN ('priced', 'free')),
  amount              numeric(14,2) CHECK (amount IS NULL OR amount >= 0),
  currency            text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  job_id              uuid REFERENCES jobs(id),                 -- an offer price
  destination_country text CHECK (destination_country IS NULL OR destination_country ~ '^[A-Z]{2}$'),
  department_id       uuid REFERENCES departments(id),
  profession          text CHECK (profession IS NULL OR char_length(btrim(profession)) BETWEEN 2 AND 120),
  valid_from          date NOT NULL,
  valid_to            date,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  agreement_ref       text CHECK (agreement_ref IS NULL OR char_length(agreement_ref) <= 120),
  notes               text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  version             integer NOT NULL DEFAULT 1,
  CHECK ((partner_kind = 'agency') = (agency_id IS NOT NULL)),
  CHECK ((partner_kind = 'employer') = (employer_id IS NOT NULL)),
  CHECK ((mode = 'priced' AND amount IS NOT NULL) OR (mode = 'free' AND amount IS NULL AND partner_kind = 'employer')),
  CHECK (job_id IS NULL OR (destination_country IS NULL AND department_id IS NULL AND profession IS NULL)),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX price_rules_agency_idx ON price_rules (agency_id) WHERE agency_id IS NOT NULL;
CREATE INDEX price_rules_employer_idx ON price_rules (employer_id) WHERE employer_id IS NOT NULL;
CREATE TRIGGER price_rules_touch BEFORE UPDATE ON price_rules FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE price_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY price_rules_select ON price_rules FOR SELECT TO gb_app USING (gb.price_can_see(direction, legal_entity_id));
GRANT SELECT ON price_rules TO gb_app;

-- How specific a rule is: an offer price beats any criteria; otherwise the number of criteria it sets (0 = partner default).
CREATE FUNCTION gb.price_rule_rank(r price_rules) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN r.job_id IS NOT NULL THEN 100
              ELSE (r.destination_country IS NOT NULL)::int + (r.department_id IS NOT NULL)::int + (r.profession IS NOT NULL)::int END
$$;

CREATE TABLE price_rule_events (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id   uuid NOT NULL REFERENCES price_rules(id),
  kind      text NOT NULL CHECK (kind IN ('created', 'changed')),
  detail    jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason    text,
  actor_id  uuid NOT NULL REFERENCES users(id),
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX price_rule_events_idx ON price_rule_events (rule_id, at);
ALTER TABLE price_rule_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_rule_events FORCE ROW LEVEL SECURITY;
CREATE POLICY price_rule_events_select ON price_rule_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM price_rules r WHERE r.id = rule_id));
GRANT SELECT ON price_rule_events TO gb_app;

-- Field-level guard shared by create and update.
CREATE FUNCTION gb.price_rule_check(n price_rules) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF n.mode = 'free' AND n.partner_kind <> 'employer' THEN
    RAISE EXCEPTION 'only an employer can be free' USING ERRCODE = 'P0001', HINT = 'rule.price_free_agency';
  END IF;
  IF n.mode = 'priced' AND n.amount IS NULL THEN
    RAISE EXCEPTION 'amount required' USING ERRCODE = 'P0001', HINT = 'rule.price_amount';
  END IF;
  IF n.valid_to IS NOT NULL AND n.valid_to < n.valid_from THEN
    RAISE EXCEPTION 'end before start' USING ERRCODE = 'P0001', HINT = 'rule.price_dates';
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.price_rule_check(price_rules) FROM PUBLIC;

CREATE FUNCTION gb.create_price_rule(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n price_rules; v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('price:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  n.legal_entity_id := p_entity;
  n.partner_kind := p->>'partnerKind';
  n.mode := coalesce(p->>'mode', 'priced');
  n.amount := CASE WHEN n.mode = 'free' THEN NULL ELSE (p->>'amount')::numeric END;
  n.currency := upper(p->>'currency');
  n.job_id := nullif(p->>'jobId', '')::uuid;
  n.destination_country := upper(nullif(btrim(p->>'destinationCountry'), ''));
  n.department_id := nullif(p->>'departmentId', '')::uuid;
  n.profession := nullif(btrim(p->>'profession'), '');
  n.valid_from := coalesce((p->>'validFrom')::date, current_date);
  n.valid_to := nullif(p->>'validTo', '')::date;
  n.agreement_ref := nullif(btrim(p->>'agreementRef'), '');
  n.notes := nullif(btrim(p->>'notes'), '');
  IF n.partner_kind = 'agency' THEN
    n.agency_id := (p->>'partnerId')::uuid;
    IF NOT EXISTS (SELECT 1 FROM agencies a WHERE a.id = n.agency_id AND a.legal_entity_id = p_entity) THEN
      RAISE EXCEPTION 'agency not found' USING ERRCODE = 'P0001', HINT = 'rule.price_partner';
    END IF;
  ELSIF n.partner_kind = 'employer' THEN
    n.employer_id := (p->>'partnerId')::uuid;
    IF NOT EXISTS (SELECT 1 FROM employers e WHERE e.id = n.employer_id AND e.legal_entity_id = p_entity) THEN
      RAISE EXCEPTION 'employer not found' USING ERRCODE = 'P0001', HINT = 'rule.price_partner';
    END IF;
  END IF;
  IF n.job_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM jobs j WHERE j.id = n.job_id AND j.legal_entity_id = p_entity
          AND (n.partner_kind <> 'employer' OR j.employer_id = n.employer_id)) THEN
    RAISE EXCEPTION 'offer does not fit this partner' USING ERRCODE = 'P0001', HINT = 'rule.price_job';
  END IF;
  IF n.department_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM departments d WHERE d.id = n.department_id AND d.legal_entity_id = p_entity) THEN
    RAISE EXCEPTION 'department not found' USING ERRCODE = 'P0001', HINT = 'rule.price_department';
  END IF;
  PERFORM gb.price_rule_check(n);
  INSERT INTO price_rules (legal_entity_id, partner_kind, agency_id, employer_id, mode, amount, currency, job_id, destination_country,
                           department_id, profession, valid_from, valid_to, agreement_ref, notes, created_by)
  VALUES (n.legal_entity_id, n.partner_kind, n.agency_id, n.employer_id, n.mode, n.amount, n.currency, n.job_id, n.destination_country,
          n.department_id, n.profession, n.valid_from, n.valid_to, n.agreement_ref, n.notes, gb.actor_id())
  RETURNING id INTO v_id;
  INSERT INTO price_rule_events (rule_id, kind, detail, actor_id)
  VALUES (v_id, 'created', jsonb_build_object('mode', n.mode, 'amount', n.amount, 'currency', n.currency), gb.actor_id());
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_price_rule(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_price_rule(uuid, jsonb) TO gb_app;

-- What the rule applies to (partner, offer, criteria) is fixed: a different scope is a new rule. Amount, Free/Paid, currency,
-- dates and status may change; each change is recorded with the old and new values. Saved agreements are not touched.
CREATE FUNCTION gb.update_price_rule(p_id uuid, p_version integer, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a price_rules; n price_rules;
BEGIN
  IF NOT gb.has_perm_any('price:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO a FROM price_rules WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rule not found' USING ERRCODE = 'P0002'; END IF;
  IF a.version <> p_version THEN
    RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = a.version::text;
  END IF;
  n := a;
  IF p ? 'mode' THEN n.mode := p->>'mode'; END IF;
  IF p ? 'amount' THEN n.amount := (p->>'amount')::numeric; END IF;
  IF n.mode = 'free' THEN n.amount := NULL; END IF;
  IF p ? 'currency' THEN n.currency := upper(p->>'currency'); END IF;
  IF p ? 'validFrom' THEN n.valid_from := (p->>'validFrom')::date; END IF;
  IF p ? 'validTo' THEN n.valid_to := nullif(p->>'validTo', '')::date; END IF;
  IF p ? 'status' THEN n.status := p->>'status'; END IF;
  IF p ? 'agreementRef' THEN n.agreement_ref := nullif(btrim(p->>'agreementRef'), ''); END IF;
  IF p ? 'notes' THEN n.notes := nullif(btrim(p->>'notes'), ''); END IF;
  PERFORM gb.price_rule_check(n);
  UPDATE price_rules SET mode = n.mode, amount = n.amount, currency = n.currency, valid_from = n.valid_from, valid_to = n.valid_to,
         status = n.status, agreement_ref = n.agreement_ref, notes = n.notes, version = version + 1
   WHERE id = p_id;
  IF (n.mode, n.amount, n.currency, n.valid_from, n.valid_to, n.status, n.agreement_ref, n.notes)
     IS DISTINCT FROM (a.mode, a.amount, a.currency, a.valid_from, a.valid_to, a.status, a.agreement_ref, a.notes) THEN
    INSERT INTO price_rule_events (rule_id, kind, detail, reason, actor_id)
    VALUES (p_id, 'changed', jsonb_build_object(
      'from', jsonb_build_object('mode', a.mode, 'amount', a.amount, 'currency', a.currency, 'validFrom', a.valid_from, 'validTo', a.valid_to, 'status', a.status),
      'to',   jsonb_build_object('mode', n.mode, 'amount', n.amount, 'currency', n.currency, 'validFrom', n.valid_from, 'validTo', n.valid_to, 'status', n.status)),
      nullif(btrim(p->>'reason'), ''), gb.actor_id());
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.update_price_rule(uuid, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_price_rule(uuid, integer, jsonb) TO gb_app;

-- The pure choice, without permission checks: callers decide what the actor may see.
-- Returns state 'found' (one rule), 'none' (no rule: the price is unset, never zero) or 'conflict' (two rules tie at the top).
CREATE FUNCTION gb.price_choose(p_kind text, p_partner uuid, p_job uuid, p_country text, p_dept uuid, p_profession text, p_on date)
RETURNS TABLE (state text, rule_id uuid, mode text, amount numeric, currency text, conflict_ids uuid[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE top integer; ids uuid[]; r price_rules;
BEGIN
  WITH m AS (
    SELECT x.id, gb.price_rule_rank(x) AS rank FROM price_rules x
     WHERE x.status = 'active' AND x.partner_kind = p_kind
       AND (CASE p_kind WHEN 'agency' THEN x.agency_id ELSE x.employer_id END) = p_partner
       AND x.valid_from <= p_on AND (x.valid_to IS NULL OR x.valid_to >= p_on)
       AND (x.job_id IS NULL OR x.job_id = p_job)
       AND (x.destination_country IS NULL OR x.destination_country = p_country)
       AND (x.department_id IS NULL OR x.department_id = p_dept)
       AND (x.profession IS NULL OR lower(x.profession) = lower(btrim(p_profession)))
  )
  SELECT max(m.rank) INTO top FROM m;
  IF top IS NULL THEN
    RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::text, NULL::numeric, NULL::text, NULL::uuid[]; RETURN;
  END IF;
  SELECT array_agg(x.id ORDER BY x.created_at) INTO ids FROM price_rules x
   WHERE x.status = 'active' AND x.partner_kind = p_kind
     AND (CASE p_kind WHEN 'agency' THEN x.agency_id ELSE x.employer_id END) = p_partner
     AND x.valid_from <= p_on AND (x.valid_to IS NULL OR x.valid_to >= p_on)
     AND (x.job_id IS NULL OR x.job_id = p_job)
     AND (x.destination_country IS NULL OR x.destination_country = p_country)
     AND (x.department_id IS NULL OR x.department_id = p_dept)
     AND (x.profession IS NULL OR lower(x.profession) = lower(btrim(p_profession)))
     AND gb.price_rule_rank(x) = top;
  IF cardinality(ids) > 1 THEN
    RETURN QUERY SELECT 'conflict'::text, NULL::uuid, NULL::text, NULL::numeric, NULL::text, ids; RETURN;
  END IF;
  SELECT * INTO r FROM price_rules WHERE id = ids[1];
  RETURN QUERY SELECT 'found'::text, r.id, r.mode, r.amount, r.currency, NULL::uuid[];
END $$;
REVOKE ALL ON FUNCTION gb.price_choose(text, uuid, uuid, text, uuid, text, date) FROM PUBLIC;

-- ───────────── price agreements: an append-only snapshot per application ─────────────
CREATE TABLE price_agreements (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id     uuid NOT NULL REFERENCES legal_entities(id),
  application_id      uuid NOT NULL REFERENCES employer_applications(id),
  -- what the price was chosen for
  agency_id           uuid REFERENCES agencies(id),
  employer_id         uuid NOT NULL REFERENCES employers(id),
  job_id              uuid REFERENCES jobs(id),
  destination_country text,
  department_id       uuid REFERENCES departments(id),
  profession          text,
  priced_on           date NOT NULL,
  -- sale (agency)
  sale_state          text NOT NULL CHECK (sale_state IN ('none', 'unset', 'priced')),  -- none = no agency on the file
  sale_rule_id        uuid REFERENCES price_rules(id),
  sale_amount         numeric(14,2),
  sale_currency       text,
  sale_overridden     boolean NOT NULL DEFAULT false,
  -- employer cost
  cost_state          text NOT NULL CHECK (cost_state IN ('unset', 'free', 'paid')),
  cost_rule_id        uuid REFERENCES price_rules(id),
  cost_amount         numeric(14,2),
  cost_currency       text,
  cost_overridden     boolean NOT NULL DEFAULT false,
  reason              text,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  superseded_at       timestamptz,
  superseded_by       uuid REFERENCES price_agreements(id),
  CHECK ((sale_state = 'priced') = (sale_amount IS NOT NULL AND sale_currency IS NOT NULL)),
  CHECK ((sale_state = 'none') = (agency_id IS NULL)),
  CHECK (cost_state <> 'unset' OR (cost_amount IS NULL AND cost_currency IS NULL)),
  CHECK (cost_state <> 'free' OR (cost_amount IS NULL AND cost_currency IS NOT NULL)),
  CHECK (cost_state <> 'paid' OR (cost_amount IS NOT NULL AND cost_currency IS NOT NULL))
);
CREATE UNIQUE INDEX price_agreements_one_current ON price_agreements (application_id) WHERE superseded_at IS NULL;
CREATE INDEX price_agreements_application_idx ON price_agreements (application_id, created_at);
ALTER TABLE price_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_agreements FORCE ROW LEVEL SECURITY;
-- No direct reads: amounts leave the database only through gb.price_agreements_for, which hides what the actor may not see.

-- The application, if the actor may work on it (application permission AND the candidate is visible to them).
CREATE FUNCTION gb.price_application(p_application uuid, p_perm text)
RETURNS TABLE (application_id uuid, legal_entity_id uuid, employer_id uuid, app_position text, agency_id uuid, department_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  RETURN QUERY
  SELECT ea.id, ea.legal_entity_id, ea.employer_id, ea.position, c.agency_id, c.department_id
    FROM employer_applications ea JOIN candidates c ON c.id = ea.candidate_id
   WHERE ea.id = p_application AND gb.has_perm_any(p_perm)
     AND gb.has_scope('candidate:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate');
END $$;
REVOKE ALL ON FUNCTION gb.price_application(uuid, text) FROM PUBLIC;

-- What the rules would give for an application, hiding amounts the actor may not see (T05).
CREATE FUNCTION gb.price_suggest(p_application uuid, p_job uuid, p_country text, p_profession text, p_on date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a record; s record; c record; v_country text; v_prof text; out jsonb;
BEGIN
  SELECT * INTO a FROM gb.price_application(p_application, 'application:view');
  IF NOT FOUND THEN RAISE EXCEPTION 'application not found' USING ERRCODE = 'P0002'; END IF;
  IF p_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = p_job AND j.employer_id = a.employer_id) THEN
    RAISE EXCEPTION 'offer belongs to another employer' USING ERRCODE = 'P0001', HINT = 'rule.price_job';
  END IF;
  v_country := upper(coalesce(nullif(btrim(p_country), ''), (SELECT j.country FROM jobs j WHERE j.id = p_job)));
  v_prof := coalesce(nullif(btrim(p_profession), ''), a.app_position);
  out := jsonb_build_object('context', jsonb_build_object('jobId', p_job, 'country', v_country, 'departmentId', a.department_id,
                                                          'profession', v_prof, 'on', p_on, 'hasAgency', a.agency_id IS NOT NULL));
  IF a.agency_id IS NULL THEN
    out := out || jsonb_build_object('sale', jsonb_build_object('state', 'none'));
  ELSE
    SELECT * INTO s FROM gb.price_choose('agency', a.agency_id, p_job, v_country, a.department_id, v_prof, p_on);
    out := out || jsonb_build_object('sale', CASE WHEN gb.price_can_see('sale', a.legal_entity_id)
      THEN jsonb_build_object('state', s.state, 'ruleId', s.rule_id, 'amount', s.amount, 'currency', s.currency, 'conflictRuleIds', s.conflict_ids, 'visible', true)
      ELSE jsonb_build_object('state', s.state, 'visible', false) END);
  END IF;
  SELECT * INTO c FROM gb.price_choose('employer', a.employer_id, p_job, v_country, a.department_id, v_prof, p_on);
  out := out || jsonb_build_object('cost', CASE WHEN gb.price_can_see('cost', a.legal_entity_id)
    THEN jsonb_build_object('state', CASE c.state WHEN 'found' THEN CASE c.mode WHEN 'free' THEN 'free' ELSE 'paid' END ELSE c.state END,
                            'ruleId', c.rule_id, 'amount', c.amount, 'currency', c.currency, 'conflictRuleIds', c.conflict_ids, 'visible', true)
    ELSE jsonb_build_object('state', CASE WHEN c.state = 'found' THEN 'found' ELSE c.state END, 'visible', false) END);
  RETURN out;
END $$;
REVOKE ALL ON FUNCTION gb.price_suggest(uuid, uuid, text, text, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.price_suggest(uuid, uuid, text, text, date) TO gb_app;

-- Save the application's price. The first agreement may be saved by anyone working on the application; replacing a saved one is
-- the owner's settlement (price:apply_settlement) and needs a reason. An override replaces the rule's amount for one side and
-- needs price:override and a reason. A conflict without an override refuses to save.
CREATE FUNCTION gb.save_price_agreement(p_application uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a record; s record; c record; cur price_agreements; v_job uuid; v_country text; v_prof text; v_on date; v_reason text;
        n price_agreements; v_id uuid;
BEGIN
  SELECT * INTO a FROM gb.price_application(p_application, 'application:update');
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM gb.price_application(p_application, 'application:view')) THEN
      RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'application not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('price_agreement:' || p_application::text));
  v_job := nullif(p->>'jobId', '')::uuid;
  IF v_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = v_job AND j.employer_id = a.employer_id) THEN
    RAISE EXCEPTION 'offer belongs to another employer' USING ERRCODE = 'P0001', HINT = 'rule.price_job';
  END IF;
  v_country := upper(coalesce(nullif(btrim(p->>'country'), ''), (SELECT j.country FROM jobs j WHERE j.id = v_job)));
  v_prof := coalesce(nullif(btrim(p->>'profession'), ''), a.app_position);
  v_on := coalesce((p->>'on')::date, current_date);
  v_reason := nullif(btrim(p->>'reason'), '');

  SELECT * INTO cur FROM price_agreements x WHERE x.application_id = p_application AND x.superseded_at IS NULL;
  IF FOUND THEN
    IF NOT gb.has_perm_any('price:apply_settlement') THEN
      RAISE EXCEPTION 'already priced' USING ERRCODE = 'P0001', HINT = 'rule.price_already_saved';
    END IF;
    IF v_reason IS NULL THEN RAISE EXCEPTION 'reason required' USING ERRCODE = 'P0001', HINT = 'rule.price_reason'; END IF;
  END IF;
  IF (p ? 'saleOverride' OR p ? 'costOverride') THEN
    IF NOT gb.has_perm_any('price:override') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
    IF v_reason IS NULL THEN RAISE EXCEPTION 'reason required' USING ERRCODE = 'P0001', HINT = 'rule.price_reason'; END IF;
  END IF;

  n.legal_entity_id := a.legal_entity_id; n.application_id := p_application; n.agency_id := a.agency_id;
  n.employer_id := a.employer_id; n.job_id := v_job; n.destination_country := v_country; n.department_id := a.department_id;
  n.profession := v_prof; n.priced_on := v_on; n.reason := v_reason;

  -- sale
  IF a.agency_id IS NULL THEN
    IF p ? 'saleOverride' THEN RAISE EXCEPTION 'no agency on this file' USING ERRCODE = 'P0001', HINT = 'rule.price_no_agency'; END IF;
    n.sale_state := 'none';
  ELSIF p ? 'saleOverride' THEN
    n.sale_state := 'priced'; n.sale_overridden := true;
    n.sale_amount := (p->'saleOverride'->>'amount')::numeric; n.sale_currency := upper(p->'saleOverride'->>'currency');
    IF n.sale_amount IS NULL OR n.sale_amount < 0 OR n.sale_currency IS NULL OR n.sale_currency !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'amount required' USING ERRCODE = 'P0001', HINT = 'rule.price_amount';
    END IF;
  ELSE
    SELECT * INTO s FROM gb.price_choose('agency', a.agency_id, v_job, v_country, a.department_id, v_prof, v_on);
    IF s.state = 'conflict' THEN RAISE EXCEPTION 'two sale rules tie' USING ERRCODE = 'P0001', HINT = 'rule.price_conflict'; END IF;
    n.sale_state := CASE s.state WHEN 'found' THEN 'priced' ELSE 'unset' END;
    n.sale_rule_id := s.rule_id; n.sale_amount := s.amount; n.sale_currency := s.currency;
  END IF;

  -- employer cost
  IF p ? 'costOverride' THEN
    n.cost_overridden := true;
    n.cost_state := CASE WHEN p->'costOverride'->>'mode' = 'free' THEN 'free' ELSE 'paid' END;
    n.cost_currency := upper(p->'costOverride'->>'currency');
    n.cost_amount := CASE WHEN n.cost_state = 'free' THEN NULL ELSE (p->'costOverride'->>'amount')::numeric END;
    IF n.cost_currency IS NULL OR n.cost_currency !~ '^[A-Z]{3}$' OR (n.cost_state = 'paid' AND (n.cost_amount IS NULL OR n.cost_amount < 0)) THEN
      RAISE EXCEPTION 'amount required' USING ERRCODE = 'P0001', HINT = 'rule.price_amount';
    END IF;
  ELSE
    SELECT * INTO c FROM gb.price_choose('employer', a.employer_id, v_job, v_country, a.department_id, v_prof, v_on);
    IF c.state = 'conflict' THEN RAISE EXCEPTION 'two cost rules tie' USING ERRCODE = 'P0001', HINT = 'rule.price_conflict'; END IF;
    n.cost_state := CASE WHEN c.state = 'none' THEN 'unset' WHEN c.mode = 'free' THEN 'free' ELSE 'paid' END;
    n.cost_rule_id := c.rule_id; n.cost_amount := c.amount; n.cost_currency := c.currency;
  END IF;

  -- only one agreement is current: close the old one first, then link it to its replacement
  IF cur.id IS NOT NULL THEN
    UPDATE price_agreements SET superseded_at = now() WHERE id = cur.id;
  END IF;
  INSERT INTO price_agreements (legal_entity_id, application_id, agency_id, employer_id, job_id, destination_country, department_id,
                                profession, priced_on, sale_state, sale_rule_id, sale_amount, sale_currency, sale_overridden,
                                cost_state, cost_rule_id, cost_amount, cost_currency, cost_overridden, reason, created_by)
  VALUES (n.legal_entity_id, n.application_id, n.agency_id, n.employer_id, n.job_id, n.destination_country, n.department_id,
          n.profession, n.priced_on, n.sale_state, n.sale_rule_id, n.sale_amount, n.sale_currency, coalesce(n.sale_overridden, false),
          n.cost_state, n.cost_rule_id, n.cost_amount, n.cost_currency, coalesce(n.cost_overridden, false), n.reason, gb.actor_id())
  RETURNING id INTO v_id;
  IF cur.id IS NOT NULL THEN
    UPDATE price_agreements SET superseded_by = v_id WHERE id = cur.id;
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.save_price_agreement(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.save_price_agreement(uuid, jsonb) TO gb_app;

-- An application's agreements, newest first, with amounts the actor may not see left out. The margin is an expectation
-- (sale − employer cost, external recruiter costs not modelled yet), shown only with price:view_margin, only when both sides
-- are set and in the same currency: no exchange rate is assumed.
CREATE FUNCTION gb.price_agreements_for(p_application uuid)
RETURNS TABLE (id uuid, current boolean, priced_on date, job_id uuid, destination_country text, profession text,
               sale_state text, sale_amount numeric, sale_currency text, sale_overridden boolean, sale_visible boolean,
               cost_state text, cost_amount numeric, cost_currency text, cost_overridden boolean, cost_visible boolean,
               margin_state text, margin_amount numeric, margin_currency text,
               reason text, created_by_name text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a record; vs boolean; vc boolean; vm boolean;
BEGIN
  SELECT * INTO a FROM gb.price_application(p_application, 'application:view');
  IF NOT FOUND THEN RAISE EXCEPTION 'application not found' USING ERRCODE = 'P0002'; END IF;
  vs := gb.price_can_see('sale', a.legal_entity_id);
  vc := gb.price_can_see('cost', a.legal_entity_id);
  vm := gb.price_can_see('margin', a.legal_entity_id);
  RETURN QUERY
  SELECT x.id, x.superseded_at IS NULL, x.priced_on, x.job_id, x.destination_country, x.profession,
         x.sale_state, CASE WHEN vs THEN x.sale_amount END, CASE WHEN vs THEN x.sale_currency END, x.sale_overridden, vs,
         CASE WHEN vc THEN x.cost_state WHEN x.cost_state = 'unset' THEN 'unset' ELSE 'set' END,
         CASE WHEN vc THEN x.cost_amount END, CASE WHEN vc THEN x.cost_currency END, x.cost_overridden, vc,
         CASE WHEN NOT vm THEN 'hidden'
              WHEN x.sale_state <> 'priced' OR x.cost_state = 'unset' THEN 'incomplete'
              WHEN x.sale_currency <> x.cost_currency THEN 'currency_mismatch'
              ELSE 'ok' END,
         CASE WHEN vm AND x.sale_state = 'priced' AND x.cost_state <> 'unset' AND x.sale_currency = x.cost_currency
              THEN x.sale_amount - coalesce(x.cost_amount, 0) END,
         CASE WHEN vm AND x.sale_state = 'priced' AND x.cost_state <> 'unset' AND x.sale_currency = x.cost_currency
              THEN x.sale_currency END,
         x.reason, u.display_name, x.created_at
    FROM price_agreements x JOIN users u ON u.id = x.created_by
   WHERE x.application_id = p_application
   ORDER BY x.created_at DESC;
END $$;
REVOKE ALL ON FUNCTION gb.price_agreements_for(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.price_agreements_for(uuid) TO gb_app;
