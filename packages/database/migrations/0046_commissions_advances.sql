-- 0046_commissions_advances: Phase G (configurable commissions, staff advances, monthly payroll statement, profit per employee/department).
--
-- Nothing here assumes a rate, a salary or a price: every rule is entered by the owner (Super Admin) and every amount
-- is a snapshot taken at the moment it is accrued. Money stays in one accounting path: salary and commission payouts
-- are still recorded as the salary spending lines of 0029 (which post to the ledger on confirmation); this migration
-- only decides what is OWED (commissions), what has been LENT (advances) and what the net payable for a month is.
--
--   * commission_rules   owner-defined, append-only (a change = retire + new rule). Basis: sale price | money collected |
--                        margin (the owner types the supplier cost at accrual: orders carry no cost, nothing is invented).
--   * commissions        one live commission per (request, employee): a partial unique index makes double counting
--                        impossible. pending -> approved (owner picks the payroll month) -> paid. Pending/approved
--                        can be cancelled with a reason; a paid one cannot (it is corrected by the owner in payroll).
--   * staff_advances     what was lent; repayments are append-only; the balance can never go below zero.
--   * payroll statement  base salary + approved commissions - advance deductions = net payable; paid = confirmed salary
--                        spending lines; remaining = net - paid. One row per person and currency (currencies never mixed).
--   * people report      per employee / department / currency: sale value, money collected, commissions, collected less
--                        commissions. Supplier costs are NOT in it (orders hold none), and the report says so.
-- Everything that sets, approves, pays or cancels is owner-only and enforced here, not only in the UI.

-- Bumps only the version (these tables keep their own dated columns instead of updated_at).
CREATE FUNCTION gb.touch_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;

-- ───────────── rules ─────────────
CREATE TABLE commission_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  name            text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 80),
  user_id         uuid REFERENCES users(id),
  service_id      uuid REFERENCES services(id),
  method          text NOT NULL CHECK (method IN ('percent', 'fixed')),
  basis           text CHECK (basis IN ('sale_price', 'collected', 'margin')),
  percent         numeric(7,4) CHECK (percent > 0 AND percent <= 100),
  fixed_amount    numeric(14,2) CHECK (fixed_amount > 0),
  fixed_currency  text CHECK (fixed_currency ~ '^[A-Z]{3}$'),
  trigger_event   text NOT NULL CHECK (trigger_event IN ('manual', 'payment_confirmed', 'agreement_signed', 'visa_decision', 'arrival', 'work_start')),
  note            text CHECK (note IS NULL OR char_length(note) <= 300),
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  retired_at      timestamptz,
  retired_by      uuid REFERENCES users(id),
  CHECK ((method = 'percent') = (percent IS NOT NULL AND basis IS NOT NULL)),
  CHECK ((method = 'fixed') = (fixed_amount IS NOT NULL AND fixed_currency IS NOT NULL AND basis IS NULL)),
  CHECK ((retired_at IS NULL) = (retired_by IS NULL))
);
CREATE INDEX commission_rules_entity_idx ON commission_rules (legal_entity_id, retired_at);
ALTER TABLE commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_rules_select ON commission_rules FOR SELECT TO gb_app
  USING (gb.actor_is_owner() OR gb.has_scope('salary:view', legal_entity_id, NULL, NULL, NULL, NULL, NULL, 'salary'));
GRANT SELECT ON commission_rules TO gb_app;

-- ───────────── commissions ─────────────
CREATE TABLE commissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  service_order_id uuid NOT NULL REFERENCES service_orders(id),
  order_number     text NOT NULL,
  user_id          uuid NOT NULL REFERENCES users(id),
  rule_id          uuid NOT NULL REFERENCES commission_rules(id),
  rule_name        text NOT NULL,
  method           text NOT NULL CHECK (method IN ('percent', 'fixed')),
  basis            text CHECK (basis IN ('sale_price', 'collected', 'margin')),
  percent          numeric(7,4),
  basis_amount     numeric(14,2),
  cost_amount      numeric(14,2) CHECK (cost_amount IS NULL OR cost_amount >= 0),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'cancelled')),
  payroll_month    date CHECK (payroll_month IS NULL OR payroll_month = date_trunc('month', payroll_month)::date),
  note             text CHECK (note IS NULL OR char_length(note) <= 300),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  approved_by      uuid REFERENCES users(id),
  approved_at      timestamptz,
  paid_by          uuid REFERENCES users(id),
  paid_at          timestamptz,
  cancelled_by     uuid REFERENCES users(id),
  cancelled_at     timestamptz,
  cancel_reason    text CHECK (cancel_reason IS NULL OR char_length(cancel_reason) BETWEEN 3 AND 300),
  version          integer NOT NULL DEFAULT 1,
  CHECK (status NOT IN ('approved', 'paid') OR (payroll_month IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL))
);
-- A request pays one live commission per employee, whatever the rule: no double counting, ever.
CREATE UNIQUE INDEX commissions_one_live ON commissions (service_order_id, user_id) WHERE status <> 'cancelled';
CREATE INDEX commissions_user_idx ON commissions (legal_entity_id, user_id, status);
CREATE INDEX commissions_month_idx ON commissions (legal_entity_id, payroll_month) WHERE status IN ('approved', 'paid');
CREATE TRIGGER commissions_touch BEFORE UPDATE ON commissions FOR EACH ROW EXECUTE FUNCTION gb.touch_version();
ALTER TABLE commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE commissions FORCE ROW LEVEL SECURITY;
CREATE POLICY commissions_select ON commissions FOR SELECT TO gb_app USING (gb.salary_visible(legal_entity_id, user_id));
GRANT SELECT ON commissions TO gb_app;

-- ───────────── advances ─────────────
CREATE TABLE staff_advances (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  currency        text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  given_on        date NOT NULL,
  reason          text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 300),
  expense_id      uuid REFERENCES expenses(id),
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  cancelled_at    timestamptz,
  cancelled_by    uuid REFERENCES users(id),
  cancel_reason   text CHECK (cancel_reason IS NULL OR char_length(cancel_reason) BETWEEN 3 AND 300),
  version         integer NOT NULL DEFAULT 1,
  CHECK ((cancelled_at IS NULL) = (cancel_reason IS NULL AND cancelled_by IS NULL))
);
CREATE INDEX staff_advances_user_idx ON staff_advances (legal_entity_id, user_id);
CREATE TRIGGER staff_advances_touch BEFORE UPDATE ON staff_advances FOR EACH ROW EXECUTE FUNCTION gb.touch_version();
ALTER TABLE staff_advances ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_advances FORCE ROW LEVEL SECURITY;
CREATE POLICY staff_advances_select ON staff_advances FOR SELECT TO gb_app USING (gb.salary_visible(legal_entity_id, user_id));
GRANT SELECT ON staff_advances TO gb_app;

CREATE TABLE advance_repayments (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  advance_id      uuid NOT NULL REFERENCES staff_advances(id),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  currency        text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  repaid_on       date NOT NULL,
  method          text NOT NULL CHECK (method IN ('payroll', 'cash')),
  payroll_month   date CHECK (payroll_month IS NULL OR payroll_month = date_trunc('month', payroll_month)::date),
  note            text CHECK (note IS NULL OR char_length(note) <= 300),
  recorded_by     uuid NOT NULL REFERENCES users(id),
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((method = 'payroll') = (payroll_month IS NOT NULL))
);
CREATE INDEX advance_repayments_idx ON advance_repayments (advance_id);
CREATE INDEX advance_repayments_month_idx ON advance_repayments (legal_entity_id, payroll_month) WHERE method = 'payroll';
CREATE TRIGGER advance_repayments_no_update BEFORE UPDATE OR DELETE ON advance_repayments FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER advance_repayments_no_truncate BEFORE TRUNCATE ON advance_repayments FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE advance_repayments ENABLE ROW LEVEL SECURITY;
ALTER TABLE advance_repayments FORCE ROW LEVEL SECURITY;
CREATE POLICY advance_repayments_select ON advance_repayments FOR SELECT TO gb_app USING (gb.salary_visible(legal_entity_id, user_id));
GRANT SELECT ON advance_repayments TO gb_app;

-- ───────────── owner gate shared by every write below ─────────────
CREATE FUNCTION gb.payroll_owner() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (gb.actor_active() AND gb.actor_is_owner()) THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION gb.payroll_owner() FROM PUBLIC;

-- ───────────── rules ─────────────
CREATE FUNCTION gb.commission_rule_create(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; v_method text := p->>'method'; v_user uuid := nullif(p->>'userId', '')::uuid; v_service uuid := nullif(p->>'serviceId', '')::uuid;
BEGIN
  PERFORM gb.payroll_owner();
  IF v_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = v_user AND status = 'active') THEN
    RAISE EXCEPTION 'person' USING ERRCODE = '23503';
  END IF;
  IF v_service IS NOT NULL AND NOT EXISTS (SELECT 1 FROM services WHERE id = v_service AND legal_entity_id = p_entity) THEN
    RAISE EXCEPTION 'service' USING ERRCODE = '23503';
  END IF;
  INSERT INTO commission_rules (legal_entity_id, name, user_id, service_id, method, basis, percent, fixed_amount, fixed_currency, trigger_event, note, created_by)
  VALUES (p_entity, btrim(p->>'name'), v_user, v_service, v_method,
          CASE WHEN v_method = 'percent' THEN p->>'basis' END,
          CASE WHEN v_method = 'percent' THEN (p->>'percent')::numeric END,
          CASE WHEN v_method = 'fixed' THEN (p->>'fixedAmount')::numeric END,
          CASE WHEN v_method = 'fixed' THEN upper(p->>'fixedCurrency') END,
          coalesce(nullif(p->>'triggerEvent', ''), 'manual'), nullif(btrim(p->>'note'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.commission_rule_create(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.commission_rule_create(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.commission_rule_retire(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM gb.payroll_owner();
  UPDATE commission_rules SET retired_at = now(), retired_by = gb.actor_id() WHERE id = p_id AND retired_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
END $$;
REVOKE ALL ON FUNCTION gb.commission_rule_retire(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.commission_rule_retire(uuid) TO gb_app;

-- ───────────── accrue ─────────────
-- Snapshots the basis at this moment. Nothing is paid or approved by accruing.
CREATE FUNCTION gb.commission_accrue(p_order uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; r commission_rules; v_user uuid; v_basis numeric; v_cost numeric := nullif(p->>'costAmount', '')::numeric;
        v_amount numeric; v_id uuid; v_collected numeric;
BEGIN
  PERFORM gb.payroll_owner();
  SELECT * INTO o FROM service_orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF o.status = 'cancelled' OR o.agreed_price IS NULL THEN
    RAISE EXCEPTION 'request state' USING ERRCODE = 'P0001', HINT = 'rule.commission_order_state';
  END IF;
  SELECT * INTO r FROM commission_rules WHERE id = (p->>'ruleId')::uuid AND legal_entity_id = o.legal_entity_id AND retired_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'rule' USING ERRCODE = 'P0001', HINT = 'rule.commission_rule_mismatch'; END IF;
  v_user := coalesce(nullif(p->>'userId', '')::uuid, o.responsible_user_id);
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = v_user AND status = 'active') THEN RAISE EXCEPTION 'person' USING ERRCODE = '23503'; END IF;
  IF (r.user_id IS NOT NULL AND r.user_id <> v_user) OR (r.service_id IS NOT NULL AND r.service_id <> o.service_id) THEN
    RAISE EXCEPTION 'rule does not apply' USING ERRCODE = 'P0001', HINT = 'rule.commission_rule_mismatch';
  END IF;
  IF r.method = 'fixed' THEN
    IF r.fixed_currency <> o.currency THEN RAISE EXCEPTION 'currency' USING ERRCODE = 'P0001', HINT = 'rule.commission_currency'; END IF;
    v_amount := r.fixed_amount; v_basis := NULL; v_cost := NULL;
  ELSE
    IF r.basis = 'sale_price' THEN v_basis := o.agreed_price; v_cost := NULL;
    ELSIF r.basis = 'collected' THEN
      SELECT coalesce(sum(CASE WHEN status = 'confirmed' THEN (CASE direction WHEN 'received' THEN amount ELSE -amount END) END), 0)
        INTO v_collected FROM payments WHERE service_order_id = p_order;
      v_basis := greatest(v_collected, 0); v_cost := NULL;
    ELSE
      IF v_cost IS NULL OR v_cost < 0 OR v_cost >= o.agreed_price THEN
        RAISE EXCEPTION 'cost needed' USING ERRCODE = 'P0001', HINT = 'rule.commission_margin';
      END IF;
      v_basis := o.agreed_price - v_cost;
    END IF;
    v_amount := round(v_basis * r.percent / 100, 2);
  END IF;
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'nothing to accrue' USING ERRCODE = 'P0001', HINT = 'rule.commission_zero'; END IF;
  BEGIN
    INSERT INTO commissions (legal_entity_id, service_order_id, order_number, user_id, rule_id, rule_name, method, basis, percent,
                             basis_amount, cost_amount, currency, amount, note, created_by)
    VALUES (o.legal_entity_id, o.id, o.number, v_user, r.id, r.name, r.method, r.basis, r.percent, v_basis, v_cost, o.currency, v_amount,
            nullif(btrim(p->>'note'), ''), gb.actor_id())
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'already accrued' USING ERRCODE = 'P0001', HINT = 'rule.commission_exists';
  END;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.commission_accrue(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.commission_accrue(uuid, jsonb) TO gb_app;

-- approve | pay | cancel
CREATE FUNCTION gb.commission_action(p_id uuid, p_version integer, p_action text, p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c commissions; v_month date; v_order_status text; v_reason text := nullif(btrim(p->>'reason'), '');
BEGIN
  PERFORM gb.payroll_owner();
  SELECT * INTO c FROM commissions WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF c.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = c.version::text; END IF;
  SELECT status INTO v_order_status FROM service_orders WHERE id = c.service_order_id;
  CASE p_action
    WHEN 'approve' THEN
      IF c.status <> 'pending' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.commission_state'; END IF;
      IF v_order_status = 'cancelled' THEN RAISE EXCEPTION 'request cancelled' USING ERRCODE = 'P0001', HINT = 'rule.commission_order_state'; END IF;
      v_month := date_trunc('month', (p->>'payrollMonth')::date)::date;
      IF v_month IS NULL THEN RAISE EXCEPTION 'month' USING ERRCODE = '23502'; END IF;
      UPDATE commissions SET status = 'approved', payroll_month = v_month, approved_by = gb.actor_id(), approved_at = now() WHERE id = p_id;
    WHEN 'pay' THEN
      IF c.status <> 'approved' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.commission_state'; END IF;
      IF v_order_status = 'cancelled' THEN RAISE EXCEPTION 'request cancelled' USING ERRCODE = 'P0001', HINT = 'rule.commission_order_state'; END IF;
      UPDATE commissions SET status = 'paid', paid_by = gb.actor_id(), paid_at = now() WHERE id = p_id;
    WHEN 'cancel' THEN
      IF c.status = 'paid' THEN RAISE EXCEPTION 'paid' USING ERRCODE = 'P0001', HINT = 'rule.commission_paid'; END IF;
      IF c.status = 'cancelled' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.commission_state'; END IF;
      IF v_reason IS NULL OR char_length(v_reason) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.commission_reason'; END IF;
      UPDATE commissions SET status = 'cancelled', cancelled_by = gb.actor_id(), cancelled_at = now(), cancel_reason = v_reason WHERE id = p_id;
    ELSE RAISE EXCEPTION 'action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.commission_action(uuid, integer, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.commission_action(uuid, integer, text, jsonb) TO gb_app;

-- ───────────── advances ─────────────
CREATE FUNCTION gb.advance_give(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; v_user uuid := (p->>'userId')::uuid; v_exp uuid := nullif(p->>'expenseId', '')::uuid;
BEGIN
  PERFORM gb.payroll_owner();
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = v_user AND status = 'active') THEN RAISE EXCEPTION 'person' USING ERRCODE = '23503'; END IF;
  IF v_exp IS NOT NULL AND NOT EXISTS (SELECT 1 FROM expenses WHERE id = v_exp AND legal_entity_id = p_entity AND status IN ('recorded', 'confirmed')) THEN
    RAISE EXCEPTION 'spending line' USING ERRCODE = 'P0001', HINT = 'rule.advance_expense';
  END IF;
  INSERT INTO staff_advances (legal_entity_id, user_id, amount, currency, given_on, reason, expense_id, created_by)
  VALUES (p_entity, v_user, (p->>'amount')::numeric, upper(p->>'currency'), coalesce((p->>'givenOn')::date, current_date),
          btrim(p->>'reason'), v_exp, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.advance_give(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.advance_give(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.advance_balance(p_advance uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN a.cancelled_at IS NOT NULL THEN 0.00
              ELSE a.amount - coalesce((SELECT sum(r.amount) FROM advance_repayments r WHERE r.advance_id = a.id), 0) END
    FROM staff_advances a WHERE a.id = p_advance AND gb.salary_visible(a.legal_entity_id, a.user_id)
$$;
REVOKE ALL ON FUNCTION gb.advance_balance(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.advance_balance(uuid) TO gb_app;

CREATE FUNCTION gb.advance_repay(p_advance uuid, p jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a staff_advances; v_amount numeric := (p->>'amount')::numeric; v_paid numeric; v_method text := p->>'method'; v_month date; v_id bigint;
BEGIN
  PERFORM gb.payroll_owner();
  SELECT * INTO a FROM staff_advances WHERE id = p_advance FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF a.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'cancelled' USING ERRCODE = 'P0001', HINT = 'rule.advance_cancelled'; END IF;
  IF v_amount IS NULL OR v_amount <= 0 THEN RAISE EXCEPTION 'amount' USING ERRCODE = '23514'; END IF;
  SELECT coalesce(sum(amount), 0) INTO v_paid FROM advance_repayments WHERE advance_id = p_advance;
  IF v_amount > a.amount - v_paid THEN RAISE EXCEPTION 'more than owed' USING ERRCODE = 'P0001', HINT = 'rule.advance_over_repay'; END IF;
  IF v_method = 'payroll' THEN v_month := date_trunc('month', (p->>'payrollMonth')::date)::date;
    IF v_month IS NULL THEN RAISE EXCEPTION 'month' USING ERRCODE = '23502'; END IF;
  END IF;
  INSERT INTO advance_repayments (advance_id, legal_entity_id, user_id, amount, currency, repaid_on, method, payroll_month, note, recorded_by)
  VALUES (a.id, a.legal_entity_id, a.user_id, v_amount, a.currency, coalesce((p->>'repaidOn')::date, current_date), v_method, v_month,
          nullif(btrim(p->>'note'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.advance_repay(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.advance_repay(uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.advance_cancel(p_id uuid, p_version integer, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a staff_advances; v_reason text := nullif(btrim(p_reason), '');
BEGIN
  PERFORM gb.payroll_owner();
  SELECT * INTO a FROM staff_advances WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF a.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = a.version::text; END IF;
  IF a.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'cancelled' USING ERRCODE = 'P0001', HINT = 'rule.advance_cancelled'; END IF;
  IF EXISTS (SELECT 1 FROM advance_repayments WHERE advance_id = p_id) THEN
    RAISE EXCEPTION 'has repayments' USING ERRCODE = 'P0001', HINT = 'rule.advance_has_repayments';
  END IF;
  IF v_reason IS NULL OR char_length(v_reason) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.advance_reason'; END IF;
  UPDATE staff_advances SET cancelled_at = now(), cancelled_by = gb.actor_id(), cancel_reason = v_reason WHERE id = p_id;
END $$;
REVOKE ALL ON FUNCTION gb.advance_cancel(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.advance_cancel(uuid, integer, text) TO gb_app;

-- ───────────── monthly payroll statement ─────────────
-- One row per person and currency. base = salary in force that month; commissions = approved or paid ones assigned to it;
-- deductions = advance repayments taken through payroll that month; paid = confirmed salary spending lines for that month;
-- pending = recorded but unconfirmed ones. remaining may be negative (paid more than the net): shown, never hidden.
CREATE FUNCTION gb.payroll_statement(p_entity uuid, p_month date)
RETURNS TABLE (user_id uuid, name text, currency text, base numeric, commissions numeric, deductions numeric, net numeric,
               paid numeric, pending numeric, remaining numeric, commission_count integer, advance_balance numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m date := date_trunc('month', p_month)::date;
BEGIN
  IF NOT (gb.actor_is_owner() OR gb.has_scope('salary:view', p_entity, NULL, NULL, NULL, NULL, NULL, 'salary')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH sal AS (
    SELECT DISTINCT ON (s.user_id) s.user_id AS uid, s.currency AS cur, s.monthly_amount AS amt
      FROM staff_salaries s WHERE s.legal_entity_id = p_entity AND s.valid_from <= m
     ORDER BY s.user_id, s.valid_from DESC, s.set_at DESC),
  com AS (
    SELECT c.user_id AS uid, c.currency AS cur, sum(c.amount) AS amt, count(*)::integer AS n
      FROM commissions c WHERE c.legal_entity_id = p_entity AND c.status IN ('approved', 'paid') AND c.payroll_month = m
     GROUP BY c.user_id, c.currency),
  ded AS (
    SELECT r.user_id AS uid, r.currency AS cur, sum(r.amount) AS amt
      FROM advance_repayments r WHERE r.legal_entity_id = p_entity AND r.method = 'payroll' AND r.payroll_month = m
     GROUP BY r.user_id, r.currency),
  pd AS (
    SELECT x.staff_user_id AS uid, x.currency AS cur,
           sum(x.amount) FILTER (WHERE x.status = 'confirmed') AS paid, sum(x.amount) FILTER (WHERE x.status = 'recorded') AS pend
      FROM expenses x WHERE x.legal_entity_id = p_entity AND x.staff_user_id IS NOT NULL AND x.salary_month = m
     GROUP BY x.staff_user_id, x.currency),
  keys AS (
    SELECT uid, cur FROM sal UNION SELECT uid, cur FROM com UNION SELECT uid, cur FROM ded UNION SELECT uid, cur FROM pd),
  bal AS (
    SELECT a.user_id AS uid, a.currency AS cur,
           sum(a.amount - coalesce((SELECT sum(r.amount) FROM advance_repayments r WHERE r.advance_id = a.id), 0)) AS owed
      FROM staff_advances a WHERE a.legal_entity_id = p_entity AND a.cancelled_at IS NULL GROUP BY a.user_id, a.currency)
  SELECT k.uid, u.display_name, k.cur,
         coalesce(sal.amt, 0)::numeric(14,2), coalesce(com.amt, 0)::numeric(14,2), coalesce(ded.amt, 0)::numeric(14,2),
         (coalesce(sal.amt, 0) + coalesce(com.amt, 0) - coalesce(ded.amt, 0))::numeric(14,2),
         coalesce(pd.paid, 0)::numeric(14,2), coalesce(pd.pend, 0)::numeric(14,2),
         (coalesce(sal.amt, 0) + coalesce(com.amt, 0) - coalesce(ded.amt, 0) - coalesce(pd.paid, 0))::numeric(14,2),
         coalesce(com.n, 0), coalesce(bal.owed, 0)::numeric(14,2)
    FROM keys k
    JOIN users u ON u.id = k.uid
    LEFT JOIN sal ON sal.uid = k.uid AND sal.cur = k.cur
    LEFT JOIN com ON com.uid = k.uid AND com.cur = k.cur
    LEFT JOIN ded ON ded.uid = k.uid AND ded.cur = k.cur
    LEFT JOIN pd  ON pd.uid  = k.uid AND pd.cur  = k.cur
    LEFT JOIN bal ON bal.uid = k.uid AND bal.cur = k.cur
   WHERE coalesce(sal.amt, 0) + coalesce(com.amt, 0) + coalesce(ded.amt, 0) + coalesce(pd.paid, 0) + coalesce(pd.pend, 0) > 0
   ORDER BY u.display_name, k.cur;
END $$;
REVOKE ALL ON FUNCTION gb.payroll_statement(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.payroll_statement(uuid, date) TO gb_app;

-- ───────────── people report: per employee, department and currency ─────────────
-- Requests created in [p_from, p_to] (Tirana calendar days), cancelled ones excluded. collected_less_commissions is NOT a
-- profit: supplier costs are not held on requests, so it only subtracts the live commissions from the money collected.
CREATE FUNCTION gb.people_report(p_entity uuid, p_from date, p_to date)
RETURNS TABLE (department_id uuid, department_name text, user_id uuid, name text, currency text, orders integer, sale_total numeric,
               collected numeric, commissions numeric, collected_less_commissions numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT (gb.actor_is_owner() OR gb.has_scope('salary:view', p_entity, NULL, NULL, NULL, NULL, NULL, 'salary')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH o AS (
    SELECT so.id, so.responsible_user_id AS uid, so.currency AS cur, so.agreed_price, s.department_id AS dep
      FROM service_orders so JOIN services s ON s.id = so.service_id
     WHERE so.legal_entity_id = p_entity AND so.status <> 'cancelled' AND so.agreed_price IS NOT NULL
       AND (so.created_at AT TIME ZONE 'Europe/Tirane')::date BETWEEN p_from AND p_to),
  pay AS (
    SELECT p.service_order_id AS oid,
           sum(CASE WHEN p.status = 'confirmed' THEN (CASE p.direction WHEN 'received' THEN p.amount ELSE -p.amount END) END) AS got
      FROM payments p WHERE p.service_order_id IN (SELECT id FROM o) GROUP BY p.service_order_id),
  com AS (
    SELECT c.service_order_id AS oid, sum(c.amount) AS amt
      FROM commissions c WHERE c.service_order_id IN (SELECT id FROM o) AND c.status <> 'cancelled' GROUP BY c.service_order_id)
  SELECT o.dep, d.name, o.uid, u.display_name, o.cur, count(*)::integer,
         sum(o.agreed_price)::numeric(14,2), coalesce(sum(greatest(pay.got, 0)), 0)::numeric(14,2),
         coalesce(sum(com.amt), 0)::numeric(14,2),
         (coalesce(sum(greatest(pay.got, 0)), 0) - coalesce(sum(com.amt), 0))::numeric(14,2)
    FROM o LEFT JOIN pay ON pay.oid = o.id LEFT JOIN com ON com.oid = o.id
    LEFT JOIN departments d ON d.id = o.dep
    JOIN users u ON u.id = o.uid
   GROUP BY o.dep, d.name, o.uid, u.display_name, o.cur
   ORDER BY d.name NULLS LAST, u.display_name, o.cur;
END $$;
REVOKE ALL ON FUNCTION gb.people_report(uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.people_report(uuid, date, date) TO gb_app;
