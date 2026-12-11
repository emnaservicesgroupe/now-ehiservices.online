-- 0027_agency_deals: sub-agencies and agency deals (Mohamed's 2026-12-11 list, item 4). This replaces the "flat agencies
-- only" decision of 2026-12-10.
--   * Any staff member who may add agencies can open a sub-agency under an agency they can see. They become the person
--     responsible for it (as for any agency they add). One level only: a sub-agency has no sub-agencies of its own.
--     Moving a sub-agency to another parent, or making it a main agency, is the owner's, with a reason.
--   * An agency deal (owner only) says, per candidate: what the agency pays us ("buy price"), what the agency charges the
--     candidate ("sell price", for information), the advance the agency pays first, and how many days the agency has to
--     pay in full.
--   * When a candidate is linked to an agency, the deal in force that day is copied onto the candidate (an append-only
--     history) with a full-payment date. The person handling the candidate may move the date; amounts are the owner's.
--   * Money is never stored twice: what the agency has paid for a candidate is read from the confirmed payments on the
--     candidate's agency-paid service requests (0025). Balance = buy price - confirmed agency payments.
SET LOCAL check_function_bodies = off;

ALTER TABLE agencies ADD COLUMN parent_agency_id uuid REFERENCES agencies(id);
ALTER TABLE agencies ADD CONSTRAINT agencies_parent_not_self CHECK (parent_agency_id IS NULL OR parent_agency_id <> id);
ALTER TABLE agency_events DROP CONSTRAINT agency_events_kind_check;
ALTER TABLE agency_events ADD CONSTRAINT agency_events_kind_check
  CHECK (kind IN ('created', 'details', 'contacts', 'status', 'owner', 'parent_changed', 'deal_set'));
CREATE INDEX agencies_parent_idx ON agencies (parent_agency_id) WHERE parent_agency_id IS NOT NULL;

CREATE FUNCTION gb.agencies_parent_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user = 'gb_app' AND NEW.parent_agency_id IS DISTINCT FROM OLD.parent_agency_id THEN
    RAISE EXCEPTION 'use gb.set_agency_parent' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agencies_parent_guard BEFORE UPDATE ON agencies FOR EACH ROW EXECUTE FUNCTION gb.agencies_parent_guard();

-- p_parent NULL makes it a main agency. Setting a parent on a main agency that has none is everyday work for whoever may
-- update both; changing or clearing a parent that is set is the owner's, with a reason.
CREATE FUNCTION gb.set_agency_parent(p_agency uuid, p_parent uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; par agencies;
BEGIN
  IF NOT gb.agency_visible('agency:view', p_agency) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.agency_visible('agency:update', p_agency) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO a FROM agencies WHERE id = p_agency FOR UPDATE;
  IF p_parent IS NOT DISTINCT FROM a.parent_agency_id THEN RAISE EXCEPTION 'no change' USING ERRCODE = 'P0001', HINT = 'rule.agency_no_change'; END IF;
  IF a.parent_agency_id IS NOT NULL THEN
    IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner moves a sub-agency' USING ERRCODE = '42501'; END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.agency_reason'; END IF;
  END IF;
  IF p_parent IS NOT NULL THEN
    IF NOT gb.agency_visible('agency:view', p_parent) THEN RAISE EXCEPTION 'parent not found' USING ERRCODE = 'P0002'; END IF;
    SELECT * INTO par FROM agencies WHERE id = p_parent;
    IF par.legal_entity_id <> a.legal_entity_id OR par.parent_agency_id IS NOT NULL OR par.status = 'archived' THEN
      RAISE EXCEPTION 'bad parent' USING ERRCODE = 'P0001', HINT = 'rule.agency_parent';
    END IF;
    IF EXISTS (SELECT 1 FROM agencies s WHERE s.parent_agency_id = p_agency) THEN
      RAISE EXCEPTION 'has sub-agencies' USING ERRCODE = 'P0001', HINT = 'rule.agency_parent';
    END IF;
  END IF;
  UPDATE agencies SET parent_agency_id = p_parent, version = version + 1 WHERE id = p_agency;
  PERFORM gb.agency_event(p_agency, 'parent_changed', jsonb_build_object('from', a.parent_agency_id, 'to', p_parent), nullif(btrim(p_reason), ''));
END $$;
REVOKE ALL ON FUNCTION gb.set_agency_parent(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_agency_parent(uuid, uuid, text) TO gb_app;

-- ───────────── deals (owner) ─────────────
CREATE TABLE agency_deals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id    uuid NOT NULL REFERENCES legal_entities(id),
  agency_id          uuid NOT NULL REFERENCES agencies(id),
  buy_price          numeric(14,2) NOT NULL CHECK (buy_price >= 0),
  sell_price         numeric(14,2) CHECK (sell_price IS NULL OR sell_price >= 0),
  currency           text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  advance            numeric(14,2) NOT NULL DEFAULT 0 CHECK (advance >= 0),
  full_payment_days  integer NOT NULL DEFAULT 30 CHECK (full_payment_days BETWEEN 0 AND 730),
  valid_from         date NOT NULL,
  valid_to           date,
  notes              text CHECK (notes IS NULL OR char_length(notes) <= 500),
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (advance <= buy_price),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX agency_deals_agency ON agency_deals (agency_id, valid_from DESC);
ALTER TABLE agency_deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE agency_deals FORCE ROW LEVEL SECURITY;
-- No grant to gb_app: read through the functions below, which hide amounts.

CREATE TABLE candidate_agency_terms (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  candidate_id       uuid NOT NULL REFERENCES candidates(id),
  agency_id          uuid NOT NULL REFERENCES agencies(id),
  deal_id            uuid REFERENCES agency_deals(id),
  buy_price          numeric(14,2) CHECK (buy_price IS NULL OR buy_price >= 0),
  sell_price         numeric(14,2) CHECK (sell_price IS NULL OR sell_price >= 0),
  advance            numeric(14,2),
  currency           text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  full_payment_due   date,
  reason             text,
  set_by             uuid NOT NULL REFERENCES users(id),
  at                 timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX candidate_agency_terms_cand ON candidate_agency_terms (candidate_id, id DESC);
ALTER TABLE candidate_agency_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_agency_terms FORCE ROW LEVEL SECURITY;
CREATE TRIGGER candidate_agency_terms_no_change BEFORE UPDATE OR DELETE ON candidate_agency_terms FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();

CREATE FUNCTION gb.agency_deal_on(p_agency uuid, p_day date) RETURNS agency_deals
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT * FROM agency_deals WHERE agency_id = p_agency AND valid_from <= p_day AND (valid_to IS NULL OR valid_to >= p_day)
   ORDER BY valid_from DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION gb.agency_deal_on(uuid, date) FROM PUBLIC;

CREATE FUNCTION gb.set_agency_deal(p_agency uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies; v_from date := coalesce((p->>'validFrom')::date, current_date); v_id uuid;
BEGIN
  SELECT * INTO a FROM agencies WHERE id = p_agency FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(a.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM agency_deals d WHERE d.agency_id = p_agency AND d.valid_from >= v_from) THEN
    RAISE EXCEPTION 'a later deal exists' USING ERRCODE = 'P0001', HINT = 'rule.agency_deal_overlap';
  END IF;
  UPDATE agency_deals SET valid_to = v_from - 1 WHERE agency_id = p_agency AND (valid_to IS NULL OR valid_to >= v_from);
  INSERT INTO agency_deals (legal_entity_id, agency_id, buy_price, sell_price, currency, advance, full_payment_days, valid_from, notes, created_by)
  VALUES (a.legal_entity_id, p_agency, (p->>'buyPrice')::numeric, (p->>'sellPrice')::numeric, upper(p->>'currency'),
          coalesce((p->>'advance')::numeric, 0), coalesce((p->>'fullPaymentDays')::integer, 30), v_from, nullif(btrim(p->>'notes'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  PERFORM gb.agency_event(p_agency, 'deal_set', jsonb_build_object('validFrom', v_from), NULL);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_agency_deal(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_agency_deal(uuid, jsonb) TO gb_app;

-- Deals of one agency. Amounts to the owner and sale-price viewers only.
CREATE FUNCTION gb.agency_deal_list(p_agency uuid)
RETURNS TABLE (id uuid, buy_price numeric, sell_price numeric, currency text, advance numeric, full_payment_days integer,
               valid_from date, valid_to date, notes text, created_by_name text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a agencies;
BEGIN
  IF NOT gb.agency_visible('agency:view', p_agency) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO a FROM agencies WHERE agencies.id = p_agency;
  IF NOT (gb.service_owner(a.legal_entity_id) OR gb.price_can_see('sale', a.legal_entity_id)) THEN RAISE EXCEPTION 'hidden' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
  SELECT d.id, d.buy_price, d.sell_price, d.currency, d.advance, d.full_payment_days, d.valid_from, d.valid_to, d.notes,
         (SELECT u.display_name FROM users u WHERE u.id = d.created_by), d.created_at
    FROM agency_deals d WHERE d.agency_id = p_agency ORDER BY d.valid_from DESC;
END $$;
REVOKE ALL ON FUNCTION gb.agency_deal_list(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.agency_deal_list(uuid) TO gb_app;

-- Snapshot the deal in force when a candidate is linked to an agency (any path: gb.set_candidate_agency or a merge).
CREATE FUNCTION gb.candidates_agency_terms() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d agency_deals;
BEGIN
  IF NEW.agency_id IS NOT NULL AND NEW.agency_id IS DISTINCT FROM OLD.agency_id THEN
    d := gb.agency_deal_on(NEW.agency_id, current_date);
    INSERT INTO candidate_agency_terms (candidate_id, agency_id, deal_id, buy_price, sell_price, advance, currency, full_payment_due, set_by)
    VALUES (NEW.id, NEW.agency_id, d.id, d.buy_price, d.sell_price, d.advance, d.currency,
            CASE WHEN d.id IS NOT NULL THEN current_date + d.full_payment_days END,
            coalesce(gb.actor_id(), NEW.owner_user_id));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER candidates_agency_terms AFTER UPDATE OF agency_id ON candidates FOR EACH ROW EXECUTE FUNCTION gb.candidates_agency_terms();

-- The owner sets or corrects the amounts (a new row; the old one stays).
CREATE FUNCTION gb.set_candidate_agency_terms(p_candidate uuid, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; last candidate_agency_terms; v_buy numeric := (p->>'buyPrice')::numeric; v_adv numeric := coalesce((p->>'advance')::numeric, 0);
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(c.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF c.agency_id IS NULL THEN RAISE EXCEPTION 'no agency' USING ERRCODE = 'P0001', HINT = 'rule.terms_no_agency'; END IF;
  IF p->>'reason' IS NULL OR length(btrim(p->>'reason')) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.source_reason'; END IF;
  IF v_buy IS NULL OR v_buy < 0 OR v_adv < 0 OR v_adv > v_buy THEN RAISE EXCEPTION 'amounts' USING ERRCODE = '23514'; END IF;
  SELECT * INTO last FROM candidate_agency_terms WHERE candidate_id = p_candidate AND agency_id = c.agency_id ORDER BY id DESC LIMIT 1;
  INSERT INTO candidate_agency_terms (candidate_id, agency_id, deal_id, buy_price, sell_price, advance, currency, full_payment_due, reason, set_by)
  VALUES (p_candidate, c.agency_id, last.deal_id, v_buy, (p->>'sellPrice')::numeric, v_adv, upper(p->>'currency'),
          coalesce((p->>'fullPaymentDue')::date, last.full_payment_due), btrim(p->>'reason'), gb.actor_id());
END $$;
REVOKE ALL ON FUNCTION gb.set_candidate_agency_terms(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_candidate_agency_terms(uuid, jsonb) TO gb_app;

-- Whoever handles the candidate may move the full-payment date (amounts unchanged), with a reason.
CREATE FUNCTION gb.set_agency_payment_due(p_candidate uuid, p_due date, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; last candidate_agency_terms;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF c.agency_id IS NULL THEN RAISE EXCEPTION 'no agency' USING ERRCODE = 'P0001', HINT = 'rule.terms_no_agency'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.source_reason'; END IF;
  SELECT * INTO last FROM candidate_agency_terms WHERE candidate_id = p_candidate AND agency_id = c.agency_id ORDER BY id DESC LIMIT 1;
  INSERT INTO candidate_agency_terms (candidate_id, agency_id, deal_id, buy_price, sell_price, advance, currency, full_payment_due, reason, set_by)
  VALUES (p_candidate, c.agency_id, last.deal_id, last.buy_price, last.sell_price, last.advance, last.currency, p_due, btrim(p_reason), gb.actor_id());
END $$;
REVOKE ALL ON FUNCTION gb.set_agency_payment_due(uuid, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_agency_payment_due(uuid, date, text) TO gb_app;

-- What the agency owes for one candidate. Paid = confirmed money on the candidate's agency-paid requests in the deal's currency.
CREATE FUNCTION gb.candidate_agency_terms(p_candidate uuid)
RETURNS TABLE (agency_id uuid, agency_name text, parent_name text, terms_state text, buy_price numeric, sell_price numeric, advance numeric,
               currency text, paid numeric, balance numeric, full_payment_due date, overdue boolean, paid_in_full boolean,
               reason text, set_by_name text, set_at timestamptz, can_see boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; k candidate_agency_terms; see boolean; v_paid numeric;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF c.agency_id IS NULL THEN RETURN; END IF;
  see := gb.service_owner(c.legal_entity_id) OR gb.price_can_see('sale', c.legal_entity_id);
  SELECT * INTO k FROM candidate_agency_terms t WHERE t.candidate_id = p_candidate AND t.agency_id = c.agency_id ORDER BY t.id DESC LIMIT 1;
  SELECT coalesce(sum(CASE p.direction WHEN 'received' THEN p.amount ELSE -p.amount END), 0) INTO v_paid
    FROM service_orders o JOIN payments p ON p.service_order_id = o.id
   WHERE o.candidate_id = p_candidate AND o.payer_kind = 'agency' AND o.agency_id = c.agency_id AND p.status = 'confirmed'
     AND p.currency IS NOT DISTINCT FROM k.currency;
  RETURN QUERY
  SELECT a.id, a.name, (SELECT pa.name FROM agencies pa WHERE pa.id = a.parent_agency_id),
         CASE WHEN k.buy_price IS NULL THEN 'unset' WHEN see THEN 'set' ELSE 'hidden' END,
         CASE WHEN see THEN k.buy_price END, CASE WHEN see THEN k.sell_price END, CASE WHEN see THEN k.advance END,
         CASE WHEN see THEN k.currency END, CASE WHEN see THEN v_paid END,
         CASE WHEN see AND k.buy_price IS NOT NULL THEN greatest(k.buy_price - v_paid, 0) END,
         k.full_payment_due,
         k.buy_price IS NOT NULL AND v_paid < k.buy_price AND k.full_payment_due < current_date,
         k.buy_price IS NOT NULL AND v_paid >= k.buy_price,
         k.reason, (SELECT u.display_name FROM users u WHERE u.id = k.set_by), k.at, see
    FROM agencies a WHERE a.id = c.agency_id;
END $$;
REVOKE ALL ON FUNCTION gb.candidate_agency_terms(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.candidate_agency_terms(uuid) TO gb_app;
