-- 0025_service_prices: the owner's price list per country and service, and service requests with a locked price.
--
-- Mohamed's rule (§15 and "Work Inside Albania pricing rule"):
--   * The owner sets, per country and service: the candidate price, an agency price when it differs, the currency, the
--     advance asked for, and the date the price starts. Tourism and employment in the same country are separate
--     services, so their prices never mix.
--   * Staff pick country + service; the price appears read-only. Staff never send a price: the server copies it.
--   * Staff record only the money actually received (the "first advance" and later payments). A payment stays
--     "waiting for confirmation" until someone else confirms it (maker-checker of 0023); only confirmed money counts.
--   * remaining = agreed price - confirmed money. At 0 the request is "Paid in full".
--   * A later price change applies to new requests only. Correcting the price of an existing request is an explicit
--     owner action with a reason, kept in history. Payments are never deleted.
--   * No price set -> the request is saved as a draft marked "price not set"; it is never treated as free.
--   * The service price is our fee. It has nothing to do with the salary the employer pays.
SET LOCAL check_function_bodies = off;

-- ───────────── services ─────────────
CREATE TABLE services (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  country          text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  kind             text NOT NULL CHECK (kind IN ('employment', 'tourism', 'study', 'family', 'residence', 'other')),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  department_id    uuid REFERENCES departments(id),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX services_unique_name ON services (legal_entity_id, country, lower(btrim(name)));
CREATE INDEX services_country_idx ON services (legal_entity_id, country) WHERE status = 'active';
ALTER TABLE services ENABLE ROW LEVEL SECURITY;
ALTER TABLE services FORCE ROW LEVEL SECURITY;
-- The catalogue itself (names) is visible to every signed-in user of the entity; amounts are read through functions.
CREATE POLICY services_select ON services FOR SELECT TO gb_app
  USING (gb.has_perm_any('candidate:view') OR gb.actor_is_owner());
GRANT SELECT ON services TO gb_app;

CREATE TABLE service_prices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  service_id       uuid NOT NULL REFERENCES services(id),
  candidate_price  numeric(14,2) NOT NULL CHECK (candidate_price > 0),
  agency_price     numeric(14,2) CHECK (agency_price IS NULL OR agency_price > 0),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  required_advance numeric(14,2) CHECK (required_advance IS NULL OR required_advance >= 0),
  valid_from       date NOT NULL,
  valid_to         date,
  notes            text CHECK (notes IS NULL OR char_length(notes) <= 500),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (required_advance IS NULL OR required_advance <= candidate_price)
);
CREATE INDEX service_prices_service_idx ON service_prices (service_id, valid_from DESC);
ALTER TABLE service_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_prices FORCE ROW LEVEL SECURITY;
-- No direct reads: the price list goes through gb.service_list (which hides the agency price from those not allowed).
CREATE TRIGGER service_prices_no_change BEFORE DELETE OR TRUNCATE ON service_prices FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

-- ───────────── service requests ─────────────
CREATE TABLE service_orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id     uuid NOT NULL REFERENCES legal_entities(id),
  number              text NOT NULL,
  candidate_id        uuid NOT NULL REFERENCES candidates(id),
  service_id          uuid NOT NULL REFERENCES services(id),
  payer_kind          text NOT NULL CHECK (payer_kind IN ('candidate', 'agency')),
  agency_id           uuid REFERENCES agencies(id),
  price_id            uuid REFERENCES service_prices(id),
  agreed_price        numeric(14,2) CHECK (agreed_price IS NULL OR agreed_price > 0),
  currency            text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  required_advance    numeric(14,2) CHECK (required_advance IS NULL OR required_advance >= 0),
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'cancelled')),
  responsible_user_id uuid NOT NULL REFERENCES users(id),
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  version             integer NOT NULL DEFAULT 1,
  CHECK ((payer_kind = 'agency') = (agency_id IS NOT NULL)),
  CHECK ((agreed_price IS NULL) = (currency IS NULL)),
  -- "Price not set" can only be a draft.
  CHECK (agreed_price IS NOT NULL OR status <> 'submitted')
);
CREATE UNIQUE INDEX service_orders_number ON service_orders (legal_entity_id, number);
CREATE INDEX service_orders_candidate_idx ON service_orders (candidate_id);
CREATE TRIGGER service_orders_touch BEFORE UPDATE ON service_orders FOR EACH ROW EXECUTE FUNCTION gb.touch();
ALTER TABLE service_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY service_orders_select ON service_orders FOR SELECT TO gb_app USING (gb.candidate_scope('candidate:view', candidate_id));
GRANT SELECT ON service_orders TO gb_app;

CREATE TABLE service_order_price_changes (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      uuid NOT NULL REFERENCES service_orders(id),
  from_price    numeric(14,2),
  to_price      numeric(14,2) NOT NULL,
  currency      text NOT NULL,
  reason        text NOT NULL CHECK (char_length(btrim(reason)) >= 3),
  changed_by    uuid NOT NULL REFERENCES users(id),
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER service_order_price_changes_no_update BEFORE UPDATE OR DELETE ON service_order_price_changes FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE service_order_price_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_order_price_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_price_changes_select ON service_order_price_changes FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM service_orders o WHERE o.id = order_id));
GRANT SELECT ON service_order_price_changes TO gb_app;

-- Payments know which request they pay, how the money came, and who physically received it (separate from who typed it
-- in, created_by, and who is responsible for the file, service_orders.responsible_user_id).
ALTER TABLE payments
  ADD COLUMN service_order_id uuid REFERENCES service_orders(id),
  ADD COLUMN method           text CHECK (method IS NULL OR method IN ('cash', 'bank_transfer', 'card', 'mobile_money', 'other')),
  ADD COLUMN received_by      uuid REFERENCES users(id);
CREATE INDEX payments_service_order_idx ON payments (service_order_id) WHERE service_order_id IS NOT NULL;

-- ───────────── functions ─────────────
CREATE FUNCTION gb.service_owner(p_entity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.has_scope('price:manage', p_entity, NULL, NULL, NULL, NULL, NULL, 'price')
$$;
REVOKE ALL ON FUNCTION gb.service_owner(uuid) FROM PUBLIC;

CREATE FUNCTION gb.create_service(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.service_owner(p_entity) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  INSERT INTO services (legal_entity_id, country, kind, name, department_id, created_by)
  VALUES (p_entity, upper(p->>'country'), p->>'kind', btrim(p->>'name'), nullif(p->>'departmentId', '')::uuid, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate' USING ERRCODE = 'P0001', HINT = 'rule.service_duplicate';
END $$;
REVOKE ALL ON FUNCTION gb.create_service(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_service(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.update_service(p_id uuid, p_version integer, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s services;
BEGIN
  SELECT * INTO s FROM services WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(s.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF s.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = s.version::text; END IF;
  UPDATE services SET name = coalesce(btrim(p->>'name'), name), status = coalesce(p->>'status', status), version = version + 1 WHERE id = p_id;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'duplicate' USING ERRCODE = 'P0001', HINT = 'rule.service_duplicate';
END $$;
REVOKE ALL ON FUNCTION gb.update_service(uuid, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_service(uuid, integer, jsonb) TO gb_app;

-- A new price starts on valid_from; the price that was open on that day is closed the day before. Prices are never
-- edited or deleted: the history of what was charged when stays readable.
CREATE FUNCTION gb.set_service_price(p_service uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE s services; v_from date := coalesce((p->>'validFrom')::date, current_date); v_id uuid;
BEGIN
  SELECT * INTO s FROM services WHERE id = p_service FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(s.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM service_prices WHERE service_id = p_service AND valid_from >= v_from) THEN
    RAISE EXCEPTION 'a later price exists' USING ERRCODE = 'P0001', HINT = 'rule.service_price_overlap';
  END IF;
  UPDATE service_prices SET valid_to = v_from - 1
   WHERE service_id = p_service AND valid_from < v_from AND (valid_to IS NULL OR valid_to >= v_from);
  INSERT INTO service_prices (legal_entity_id, service_id, candidate_price, agency_price, currency, required_advance, valid_from, valid_to, notes, created_by)
  VALUES (s.legal_entity_id, p_service, (p->>'candidatePrice')::numeric, nullif(p->>'agencyPrice', '')::numeric, upper(p->>'currency'),
          nullif(p->>'requiredAdvance', '')::numeric, v_from, nullif(p->>'validTo', '')::date, nullif(btrim(p->>'notes'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_service_price(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_service_price(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.service_price_on(p_service uuid, p_on date) RETURNS service_prices
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT * FROM service_prices WHERE service_id = p_service AND valid_from <= p_on AND (valid_to IS NULL OR valid_to >= p_on)
  ORDER BY valid_from DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION gb.service_price_on(uuid, date) FROM PUBLIC;

-- The catalogue with today's price. The agency price is shown only to those who may see sale prices.
CREATE FUNCTION gb.service_list(p_entity uuid, p_country text, p_all boolean)
RETURNS TABLE (id uuid, country text, kind text, name text, department_id uuid, status text, version integer,
               price_id uuid, candidate_price numeric, agency_price numeric, currency text, required_advance numeric, valid_from date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT s.id, s.country, s.kind, s.name, s.department_id, s.status, s.version,
         p.id, p.candidate_price, CASE WHEN gb.price_can_see('sale', s.legal_entity_id) OR gb.service_owner(s.legal_entity_id) THEN p.agency_price END,
         p.currency, p.required_advance, p.valid_from
    FROM services s
    LEFT JOIN LATERAL (SELECT * FROM gb.service_price_on(s.id, current_date)) p ON p.id IS NOT NULL
   WHERE s.legal_entity_id = p_entity
     AND (p_country IS NULL OR s.country = upper(p_country))
     AND (s.status = 'active' OR (p_all AND gb.service_owner(p_entity)))
     AND (gb.has_perm_any('candidate:view') OR gb.service_owner(p_entity))
   ORDER BY s.country, s.kind, s.name
$$;
REVOKE ALL ON FUNCTION gb.service_list(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_list(uuid, text, boolean) TO gb_app;

CREATE FUNCTION gb.service_price_history(p_service uuid)
RETURNS TABLE (id uuid, candidate_price numeric, agency_price numeric, currency text, required_advance numeric,
               valid_from date, valid_to date, notes text, created_by_name text, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM services s WHERE s.id = p_service) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT EXISTS (SELECT 1 FROM services s WHERE s.id = p_service AND gb.service_owner(s.legal_entity_id)) THEN
    RAISE EXCEPTION 'owner only' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT p.id, p.candidate_price, p.agency_price, p.currency, p.required_advance, p.valid_from, p.valid_to, p.notes,
         (SELECT u.display_name FROM users u WHERE u.id = p.created_by), p.created_at
    FROM service_prices p WHERE p.service_id = p_service
   ORDER BY p.valid_from DESC, p.created_at DESC;
END $$;
REVOKE ALL ON FUNCTION gb.service_price_history(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_price_history(uuid) TO gb_app;

-- Money on a request. Confirmed received money minus confirmed refunds counts; recorded-but-unconfirmed money is shown
-- apart and never reduces what is owed. Every figure comes from the payments table: one transaction, one row.
CREATE FUNCTION gb.service_order_money(p_order uuid)
RETURNS TABLE (confirmed numeric, pending numeric, remaining numeric, paid_in_full boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH o AS (SELECT * FROM service_orders WHERE id = p_order AND gb.candidate_scope('candidate:view', candidate_id)),
       m AS (SELECT coalesce(sum(CASE WHEN p.status = 'confirmed' THEN (CASE p.direction WHEN 'received' THEN p.amount ELSE -p.amount END) END), 0.00) AS confirmed,
                    coalesce(sum(CASE WHEN p.status = 'recorded' AND p.direction = 'received' THEN p.amount END), 0.00) AS pending
               FROM payments p WHERE p.service_order_id = p_order)
  SELECT m.confirmed, m.pending,
         CASE WHEN o.agreed_price IS NULL THEN NULL ELSE greatest(o.agreed_price - m.confirmed, 0.00) END,
         o.agreed_price IS NOT NULL AND m.confirmed >= o.agreed_price
    FROM o, m
$$;
REVOKE ALL ON FUNCTION gb.service_order_money(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_order_money(uuid) TO gb_app;

-- Record money received for a request (first advance or a later payment). The amount, date, method, cash box and
-- receiver are the only inputs; party and currency come from the request, so the same money can never be booked on both
-- the candidate and the agency. More than what is still open (counting money waiting for confirmation) is refused.
CREATE FUNCTION gb.service_order_payment(p_order uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; v_pay uuid; v_amount numeric := (p->>'amount')::numeric; v_conf numeric; v_pend numeric;
        v_receiver uuid := coalesce(nullif(p->>'receivedBy', '')::uuid, gb.actor_id());
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', o.candidate_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', o.candidate_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF o.status = 'cancelled' THEN RAISE EXCEPTION 'cancelled' USING ERRCODE = 'P0001', HINT = 'rule.service_order_cancelled'; END IF;
  IF o.agreed_price IS NULL THEN RAISE EXCEPTION 'no price' USING ERRCODE = 'P0001', HINT = 'rule.service_price_not_set'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'amount' USING ERRCODE = '23514'; END IF;
  SELECT coalesce(sum(CASE WHEN status = 'confirmed' THEN (CASE direction WHEN 'received' THEN amount ELSE -amount END) END), 0),
         coalesce(sum(CASE WHEN status = 'recorded' AND direction = 'received' THEN amount END), 0)
    INTO v_conf, v_pend FROM payments WHERE service_order_id = p_order;
  IF v_amount > o.agreed_price - v_conf - v_pend THEN
    RAISE EXCEPTION 'more than open' USING ERRCODE = 'P0001', HINT = 'rule.service_overpayment';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = v_receiver) THEN RAISE EXCEPTION 'receiver' USING ERRCODE = '23503'; END IF;
  v_pay := gb.record_payment(o.legal_entity_id, 'received', 'receivable', o.payer_kind,
                             CASE o.payer_kind WHEN 'agency' THEN o.agency_id ELSE o.candidate_id END,
                             o.currency, v_amount, coalesce((p->>'payDate')::date, current_date), (p->>'cashAccountId')::uuid,
                             p->>'reference', coalesce(nullif(btrim(p->>'memo'), ''), o.number));
  UPDATE payments SET service_order_id = p_order, method = p->>'method', received_by = v_receiver WHERE id = v_pay;
  RETURN v_pay;
END $$;
REVOKE ALL ON FUNCTION gb.service_order_payment(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_order_payment(uuid, jsonb) TO gb_app;

-- Staff create a request: they choose the service and who pays; the price is copied from the owner's list on the
-- server. Sending a price is impossible (the API refuses unknown fields; this function takes none).
CREATE FUNCTION gb.create_service_order(p_candidate uuid, p_service uuid, p_payer text, p_submit boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; s services; pr service_prices; v_id uuid; v_price numeric;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate AND archived_at IS NULL;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', p_candidate) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO s FROM services WHERE id = p_service AND legal_entity_id = c.legal_entity_id AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'service' USING ERRCODE = 'P0001', HINT = 'rule.service_unavailable'; END IF;
  IF p_payer = 'agency' AND c.agency_id IS NULL THEN
    RAISE EXCEPTION 'no agency' USING ERRCODE = 'P0001', HINT = 'rule.service_payer_agency';
  END IF;
  pr := gb.service_price_on(p_service, current_date);
  v_price := CASE WHEN pr.id IS NULL THEN NULL WHEN p_payer = 'agency' THEN coalesce(pr.agency_price, pr.candidate_price) ELSE pr.candidate_price END;
  IF p_submit AND v_price IS NULL THEN RAISE EXCEPTION 'no price' USING ERRCODE = 'P0001', HINT = 'rule.service_price_not_set'; END IF;
  INSERT INTO service_orders (legal_entity_id, number, candidate_id, service_id, payer_kind, agency_id, price_id, agreed_price, currency,
                              required_advance, status, responsible_user_id, created_by)
  VALUES (c.legal_entity_id, gb.finance_next_number(c.legal_entity_id, 'REQ', current_date), p_candidate, p_service, p_payer,
          CASE WHEN p_payer = 'agency' THEN c.agency_id END, pr.id, v_price, CASE WHEN v_price IS NOT NULL THEN pr.currency END,
          CASE WHEN v_price IS NOT NULL THEN least(pr.required_advance, v_price) END,
          CASE WHEN p_submit THEN 'submitted' ELSE 'draft' END, gb.actor_id(), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_service_order(uuid, uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_service_order(uuid, uuid, text, boolean) TO gb_app;

-- submit | cancel | refresh_price (a draft without a price takes the owner's price once it exists)
CREATE FUNCTION gb.service_order_action(p_order uuid, p_version integer, p_action text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; pr service_prices; v_price numeric;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', o.candidate_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', o.candidate_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF o.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = o.version::text; END IF;
  CASE p_action
    WHEN 'refresh_price' THEN
      IF o.status <> 'draft' OR o.agreed_price IS NOT NULL THEN RAISE EXCEPTION 'locked' USING ERRCODE = 'P0001', HINT = 'rule.service_price_locked'; END IF;
      pr := gb.service_price_on(o.service_id, current_date);
      IF pr.id IS NULL THEN RAISE EXCEPTION 'no price' USING ERRCODE = 'P0001', HINT = 'rule.service_price_not_set'; END IF;
      v_price := CASE o.payer_kind WHEN 'agency' THEN coalesce(pr.agency_price, pr.candidate_price) ELSE pr.candidate_price END;
      UPDATE service_orders SET price_id = pr.id, agreed_price = v_price, currency = pr.currency,
             required_advance = least(pr.required_advance, v_price), version = version + 1 WHERE id = p_order;
    WHEN 'submit' THEN
      IF o.status <> 'draft' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.service_order_state'; END IF;
      IF o.agreed_price IS NULL THEN RAISE EXCEPTION 'no price' USING ERRCODE = 'P0001', HINT = 'rule.service_price_not_set'; END IF;
      UPDATE service_orders SET status = 'submitted', version = version + 1 WHERE id = p_order;
    WHEN 'cancel' THEN
      IF o.status = 'cancelled' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.service_order_state'; END IF;
      IF EXISTS (SELECT 1 FROM payments WHERE service_order_id = p_order AND status IN ('recorded', 'confirmed')) AND NOT gb.service_owner(o.legal_entity_id) THEN
        RAISE EXCEPTION 'has money' USING ERRCODE = 'P0001', HINT = 'rule.service_order_has_payments';
      END IF;
      UPDATE service_orders SET status = 'cancelled', version = version + 1 WHERE id = p_order;
    ELSE RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.service_order_action(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_order_action(uuid, integer, text) TO gb_app;

-- The owner's explicit correction of an agreed price, with the reason kept. Payments are untouched; the remaining amount
-- follows from the new price. A price below the money already confirmed is refused.
CREATE FUNCTION gb.service_order_set_price(p_order uuid, p_version integer, p_amount numeric, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; v_conf numeric;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.service_owner(o.legal_entity_id) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF o.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = o.version::text; END IF;
  IF o.agreed_price IS NULL THEN RAISE EXCEPTION 'no price' USING ERRCODE = 'P0001', HINT = 'rule.service_price_not_set'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  SELECT confirmed INTO v_conf FROM gb.service_order_money(p_order);
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount < v_conf THEN
    RAISE EXCEPTION 'below paid' USING ERRCODE = 'P0001', HINT = 'rule.service_price_below_paid';
  END IF;
  INSERT INTO service_order_price_changes (order_id, from_price, to_price, currency, reason, changed_by)
  VALUES (p_order, o.agreed_price, p_amount, o.currency, btrim(p_reason), gb.actor_id());
  UPDATE service_orders SET agreed_price = p_amount, version = version + 1 WHERE id = p_order;
END $$;
REVOKE ALL ON FUNCTION gb.service_order_set_price(uuid, integer, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_order_set_price(uuid, integer, numeric, text) TO gb_app;

-- Payments on requests the actor can see (staff often lack ledger:view, so this reads through the request instead).
CREATE FUNCTION gb.service_order_payments(p_order uuid)
RETURNS TABLE (id uuid, number text, status text, direction text, pay_date date, amount numeric, currency text, method text,
               reference text, received_by_name text, created_by_name text, confirmed_by_name text, created_at timestamptz, version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT p.id, p.number, p.status, p.direction, p.pay_date, p.amount, p.currency, p.method, p.reference,
         (SELECT display_name FROM users u WHERE u.id = p.received_by), (SELECT display_name FROM users u WHERE u.id = p.created_by),
         (SELECT display_name FROM users u WHERE u.id = p.confirmed_by), p.created_at, p.version
    FROM payments p JOIN service_orders o ON o.id = p.service_order_id
   WHERE p.service_order_id = p_order AND gb.candidate_scope('candidate:view', o.candidate_id)
   ORDER BY p.created_at
$$;
REVOKE ALL ON FUNCTION gb.service_order_payments(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.service_order_payments(uuid) TO gb_app;

-- Cash boxes and bank accounts staff may book received money to (asset accounts, never the receivable control account).
CREATE FUNCTION gb.cash_accounts(p_entity uuid) RETURNS TABLE (id uuid, code text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT a.id, a.code, a.name FROM ledger_accounts a
   WHERE a.legal_entity_id = p_entity AND a.kind = 'asset' AND a.active AND gb.ledger_can('ledger:create', p_entity)
     AND a.id NOT IN (SELECT receivable_account_id FROM ledger_settings WHERE legal_entity_id = p_entity AND receivable_account_id IS NOT NULL)
   ORDER BY a.code
$$;
REVOKE ALL ON FUNCTION gb.cash_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.cash_accounts(uuid) TO gb_app;
