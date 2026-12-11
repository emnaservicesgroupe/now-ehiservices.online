-- 0029_spending_salaries: spending, staff salaries and daily / weekly / monthly reports (Mohamed's 2026-12-11 list, item 6).
--   * Spending: staff record money that left a cash box (rent, transport, embassy fees...). Someone else confirms it
--     (the owner may confirm his own), and only then does it count: confirming posts a ledger entry
--     (debit the category's expense account, credit the cash box) with its own EXP number. A mistake is reversed with
--     a reason, never edited or deleted.
--   * Categories are the owner's: each points at one expense account of the chart of accounts.
--   * Salaries: the owner sets each staff member's monthly salary (dated versions, never overwritten). A salary payment
--     is a spending line in a salary category, for one person and one month, recorded by the owner. Staff never see
--     colleagues' salaries; the ledger shows the category total, never the person.
--   * Reports: money in and out for any period from confirmed figures only, with waiting (unconfirmed) money apart.
--     Owner, or whoever holds report:view.

ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_source_type_check;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_type_check
  CHECK (source_type IS NULL OR source_type IN ('manual', 'price_agreement', 'reversal', 'document', 'payment', 'expense'));

CREATE TABLE expense_categories (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  name            text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 80),
  account_id      uuid NOT NULL REFERENCES ledger_accounts(id),
  is_salary       boolean NOT NULL DEFAULT false,
  active          boolean NOT NULL DEFAULT true,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX expense_categories_name ON expense_categories (legal_entity_id, lower(btrim(name)));
ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY expense_categories_select ON expense_categories FOR SELECT TO gb_app
  USING (gb.ledger_can('ledger:view', legal_entity_id) OR gb.ledger_can('ledger:create', legal_entity_id));
GRANT SELECT ON expense_categories TO gb_app;

CREATE TABLE expenses (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  number           text,
  status           text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'confirmed', 'reversed', 'discarded')),
  spend_date       date NOT NULL,
  category_id      uuid NOT NULL REFERENCES expense_categories(id),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  cash_account_id  uuid NOT NULL REFERENCES ledger_accounts(id),
  paid_to          text CHECK (paid_to IS NULL OR char_length(paid_to) <= 160),
  description      text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 2 AND 500),
  reference        text CHECK (reference IS NULL OR char_length(reference) <= 120),
  staff_user_id    uuid REFERENCES users(id),
  salary_month     date CHECK (salary_month IS NULL OR salary_month = date_trunc('month', salary_month)::date),
  journal_entry_id uuid REFERENCES journal_entries(id),
  reverse_entry_id uuid REFERENCES journal_entries(id),
  reason           text,
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  confirmed_by     uuid REFERENCES users(id),
  confirmed_at     timestamptz,
  version          integer NOT NULL DEFAULT 1,
  CHECK ((staff_user_id IS NULL) = (salary_month IS NULL)),
  CHECK ((status IN ('confirmed', 'reversed')) = (number IS NOT NULL AND journal_entry_id IS NOT NULL)),
  CHECK ((status = 'reversed') = (reverse_entry_id IS NOT NULL))
);
CREATE UNIQUE INDEX expenses_no ON expenses (legal_entity_id, number) WHERE number IS NOT NULL;
CREATE INDEX expenses_date_idx ON expenses (legal_entity_id, spend_date);
CREATE INDEX expenses_salary_idx ON expenses (staff_user_id, salary_month) WHERE staff_user_id IS NOT NULL;

-- Who may see salary figures: the owner, whoever holds salary:view, and each person for their own pay.
CREATE FUNCTION gb.salary_visible(p_entity uuid, p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.actor_is_owner() OR p_user = gb.actor_id() OR gb.has_scope('salary:view', p_entity, NULL, NULL, NULL, NULL, NULL, 'salary')
$$;
REVOKE ALL ON FUNCTION gb.salary_visible(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.salary_visible(uuid, uuid) TO gb_app;

ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses FORCE ROW LEVEL SECURITY;
CREATE POLICY expenses_select ON expenses FOR SELECT TO gb_app
  USING ((gb.ledger_can('ledger:view', legal_entity_id) OR created_by = gb.actor_id())
         AND (staff_user_id IS NULL OR gb.salary_visible(legal_entity_id, staff_user_id)));
GRANT SELECT ON expenses TO gb_app;

-- Every change goes through the functions below; confirmed money never changes.
CREATE FUNCTION gb.expenses_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'spending is never deleted' USING ERRCODE = '42501'; END IF;
  IF OLD.status IN ('reversed', 'discarded') THEN RAISE EXCEPTION 'closed spending never changes' USING ERRCODE = '42501'; END IF;
  IF (NEW.amount, NEW.currency, NEW.spend_date, NEW.category_id, NEW.cash_account_id, NEW.staff_user_id, NEW.salary_month, NEW.created_by, NEW.legal_entity_id)
     IS DISTINCT FROM (OLD.amount, OLD.currency, OLD.spend_date, OLD.category_id, OLD.cash_account_id, OLD.staff_user_id, OLD.salary_month, OLD.created_by, OLD.legal_entity_id) THEN
    RAISE EXCEPTION 'recorded money never changes: discard or reverse it' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER expenses_guard BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION gb.expenses_guard();

CREATE TABLE staff_salaries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  monthly_amount  numeric(14,2) NOT NULL CHECK (monthly_amount >= 0),
  currency        text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  valid_from      date NOT NULL CHECK (valid_from = date_trunc('month', valid_from)::date),
  note            text CHECK (note IS NULL OR char_length(note) <= 300),
  set_by          uuid NOT NULL REFERENCES users(id),
  set_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_salaries_idx ON staff_salaries (legal_entity_id, user_id, valid_from DESC, set_at DESC);
CREATE TRIGGER staff_salaries_no_update BEFORE UPDATE OR DELETE ON staff_salaries FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER staff_salaries_no_truncate BEFORE TRUNCATE ON staff_salaries FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE staff_salaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_salaries FORCE ROW LEVEL SECURITY;
CREATE POLICY staff_salaries_select ON staff_salaries FOR SELECT TO gb_app USING (gb.salary_visible(legal_entity_id, user_id));
GRANT SELECT ON staff_salaries TO gb_app;

-- ───────────── categories (owner) ─────────────
CREATE FUNCTION gb.set_expense_category(p_entity uuid, p_id uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid := p_id; v_acc uuid := (p->>'accountId')::uuid;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE id = v_acc AND legal_entity_id = p_entity AND kind = 'expense' AND active) THEN
    RAISE EXCEPTION 'expense account' USING ERRCODE = 'P0001', HINT = 'rule.spend_account';
  END IF;
  BEGIN
    IF v_id IS NULL THEN
      INSERT INTO expense_categories (legal_entity_id, name, account_id, is_salary, created_by)
      VALUES (p_entity, btrim(p->>'name'), v_acc, coalesce((p->>'isSalary')::boolean, false), gb.actor_id()) RETURNING id INTO v_id;
    ELSE
      UPDATE expense_categories SET name = btrim(p->>'name'), account_id = v_acc, active = coalesce((p->>'active')::boolean, active)
       WHERE id = v_id AND legal_entity_id = p_entity;
      IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'name taken' USING ERRCODE = 'P0001', HINT = 'rule.spend_category_name';
  END;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_expense_category(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_expense_category(uuid, uuid, jsonb) TO gb_app;

-- ───────────── spending ─────────────
CREATE FUNCTION gb.record_expense(p_entity uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c expense_categories; v_id uuid; v_cash uuid := (p->>'cashAccountId')::uuid; v_staff uuid := nullif(p->>'staffUserId', '')::uuid;
        v_month date := nullif(p->>'salaryMonth', '')::date;
BEGIN
  IF NOT gb.ledger_can('ledger:create', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  SELECT * INTO c FROM expense_categories WHERE id = (p->>'categoryId')::uuid AND legal_entity_id = p_entity;
  IF NOT FOUND OR NOT c.active THEN RAISE EXCEPTION 'category' USING ERRCODE = 'P0001', HINT = 'rule.spend_category'; END IF;
  IF c.is_salary THEN
    IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'salaries are paid by the owner' USING ERRCODE = '42501'; END IF;
    IF v_staff IS NULL OR v_month IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = v_staff) THEN
      RAISE EXCEPTION 'salary needs a person and a month' USING ERRCODE = 'P0001', HINT = 'rule.spend_salary_fields';
    END IF;
    v_month := date_trunc('month', v_month)::date;
  ELSIF v_staff IS NOT NULL OR v_month IS NOT NULL THEN
    RAISE EXCEPTION 'person only for salaries' USING ERRCODE = 'P0001', HINT = 'rule.spend_salary_fields';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE id = v_cash AND legal_entity_id = p_entity AND kind = 'asset' AND active)
     OR v_cash IN (SELECT receivable_account_id FROM ledger_settings WHERE legal_entity_id = p_entity) THEN
    RAISE EXCEPTION 'cash account' USING ERRCODE = 'P0001', HINT = 'rule.finance_cash_account';
  END IF;
  INSERT INTO expenses (legal_entity_id, spend_date, category_id, currency, amount, cash_account_id, paid_to, description, reference,
                        staff_user_id, salary_month, created_by)
  VALUES (p_entity, coalesce((p->>'spendDate')::date, current_date), c.id, upper(p->>'currency'), (p->>'amount')::numeric, v_cash,
          nullif(btrim(p->>'paidTo'), ''), btrim(p->>'description'), nullif(btrim(p->>'reference'), ''), v_staff, v_month, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.record_expense(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.record_expense(uuid, jsonb) TO gb_app;

-- confirm | discard | reverse
CREATE FUNCTION gb.expense_action(p_id uuid, p_version integer, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE x expenses; c expense_categories; v_no text; v_je uuid; v_rev uuid;
BEGIN
  SELECT * INTO x FROM expenses WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT (gb.ledger_can('ledger:view', x.legal_entity_id) OR x.created_by = gb.actor_id())
     OR (x.staff_user_id IS NOT NULL AND NOT gb.salary_visible(x.legal_entity_id, x.staff_user_id)) THEN
    RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002';
  END IF;
  IF x.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = x.version::text; END IF;
  SELECT * INTO c FROM expense_categories WHERE id = x.category_id;
  CASE p_action
    WHEN 'confirm' THEN
      IF NOT gb.ledger_can('ledger:post', x.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF x.status <> 'recorded' THEN RAISE EXCEPTION 'not recorded' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF x.created_by = gb.actor_id() AND NOT gb.actor_is_owner() THEN
        RAISE EXCEPTION 'someone else confirms' USING ERRCODE = 'P0001', HINT = 'rule.ledger_self_approve';
      END IF;
      v_no := gb.finance_next_number(x.legal_entity_id, 'EXP', x.spend_date);
      -- The person is never named in the ledger: a salary line reads as its category only.
      v_je := gb.finance_post_entry(x.legal_entity_id, x.spend_date, v_no || ' · ' || c.name, 'expense', x.id, x.created_by, gb.actor_id(),
        jsonb_build_array(
          jsonb_build_object('accountId', c.account_id, 'debit', x.amount::text, 'currency', x.currency, 'description', v_no || ' · ' || c.name),
          jsonb_build_object('accountId', x.cash_account_id, 'credit', x.amount::text, 'currency', x.currency, 'description', v_no)));
      UPDATE expenses SET status = 'confirmed', number = v_no, journal_entry_id = v_je, confirmed_by = gb.actor_id(), confirmed_at = now(),
             version = version + 1 WHERE id = p_id;
    WHEN 'discard' THEN
      IF NOT (x.created_by = gb.actor_id() OR gb.actor_is_owner() OR gb.ledger_can('ledger:post', x.legal_entity_id)) THEN
        RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
      END IF;
      IF x.status <> 'recorded' THEN RAISE EXCEPTION 'only recorded' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      UPDATE expenses SET status = 'discarded', reason = nullif(btrim(p_reason), ''), version = version + 1 WHERE id = p_id;
    WHEN 'reverse' THEN
      IF NOT gb.ledger_can('ledger:reverse', x.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF x.status <> 'confirmed' THEN RAISE EXCEPTION 'only confirmed' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
      v_rev := gb.journal_reverse_now(x.journal_entry_id, 'Reverse ' || x.number || ': ' || btrim(p_reason), NULL);
      UPDATE expenses SET status = 'reversed', reverse_entry_id = v_rev, reason = btrim(p_reason), version = version + 1 WHERE id = p_id;
    ELSE RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.expense_action(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.expense_action(uuid, integer, text, text) TO gb_app;

-- Spending entries are reversed through the spending line, never through the manual journal screen.
CREATE OR REPLACE FUNCTION gb.reverse_journal_entry(p_id uuid, p_version integer, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', e.legal_entity_id) THEN RAISE EXCEPTION 'entry not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:reverse', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF e.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = e.version::text; END IF;
  IF e.source_type IN ('document', 'payment', 'expense') THEN
    RAISE EXCEPTION 'reverse through the document' USING ERRCODE = 'P0001', HINT = 'rule.finance_from_document';
  END IF;
  IF e.status <> 'posted' THEN RAISE EXCEPTION 'only a posted entry' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  RETURN gb.journal_reverse_now(p_id, p_reason, p_date);
END $$;
CREATE OR REPLACE FUNCTION gb.journal_entries_source_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.source_type IN ('document', 'payment', 'expense') AND NEW.status IN ('draft', 'submitted', 'discarded') AND OLD.status <> NEW.status THEN
    RAISE EXCEPTION 'document entries change only through the document' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

-- ───────────── salaries ─────────────
CREATE FUNCTION gb.set_staff_salary(p_entity uuid, p_user uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO staff_salaries (legal_entity_id, user_id, monthly_amount, currency, valid_from, note, set_by)
  VALUES (p_entity, p_user, (p->>'monthlyAmount')::numeric, upper(p->>'currency'),
          date_trunc('month', coalesce((p->>'validFrom')::date, current_date))::date, nullif(btrim(p->>'note'), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_staff_salary(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_staff_salary(uuid, uuid, jsonb) TO gb_app;

-- One month's salary sheet: everyone active with a salary in force that month, what was paid (confirmed) and what
-- is recorded but still waiting for confirmation. Owner or salary:view only.
CREATE FUNCTION gb.salary_sheet(p_entity uuid, p_month date)
RETURNS TABLE (user_id uuid, name text, monthly_amount numeric, currency text, paid numeric, pending numeric, remaining numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m date := date_trunc('month', p_month)::date;
BEGIN
  IF NOT (gb.actor_is_owner() OR gb.has_scope('salary:view', p_entity, NULL, NULL, NULL, NULL, NULL, 'salary')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH cur AS (
    SELECT DISTINCT ON (s.user_id) s.user_id, s.monthly_amount, s.currency
      FROM staff_salaries s WHERE s.legal_entity_id = p_entity AND s.valid_from <= m
     ORDER BY s.user_id, s.valid_from DESC, s.set_at DESC
  )
  SELECT u.id, u.display_name, cur.monthly_amount, cur.currency,
         coalesce(sum(x.amount) FILTER (WHERE x.status = 'confirmed' AND x.currency = cur.currency), 0)::numeric(14,2),
         coalesce(sum(x.amount) FILTER (WHERE x.status = 'recorded' AND x.currency = cur.currency), 0)::numeric(14,2),
         greatest(cur.monthly_amount - coalesce(sum(x.amount) FILTER (WHERE x.status = 'confirmed' AND x.currency = cur.currency), 0), 0)::numeric(14,2)
    FROM cur JOIN users u ON u.id = cur.user_id AND u.status = 'active'
    LEFT JOIN expenses x ON x.legal_entity_id = p_entity AND x.staff_user_id = cur.user_id AND x.salary_month = m
   WHERE cur.monthly_amount > 0
   GROUP BY u.id, u.display_name, cur.monthly_amount, cur.currency
   ORDER BY u.display_name;
END $$;
REVOKE ALL ON FUNCTION gb.salary_sheet(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.salary_sheet(uuid, date) TO gb_app;

-- ───────────── reports ─────────────
-- Money in / out for [p_from, p_to] (Tirana calendar days), from confirmed records only; waiting money is shown apart.
-- Money in = confirmed payments received. Money out = confirmed payments made + confirmed spending.
CREATE FUNCTION gb.report_summary(p_entity uuid, p_from date, p_to date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r jsonb;
BEGIN
  IF NOT (gb.actor_is_owner() OR gb.has_scope('report:view', p_entity, NULL, NULL, NULL, NULL, NULL, 'report')) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'period' USING ERRCODE = 'P0001', HINT = 'rule.report_period';
  END IF;
  WITH moves AS (
    SELECT 'in'::text AS dir, p.status, p.currency, p.amount, p.cash_account_id, NULL::text AS category, p.created_by
      FROM payments p WHERE p.legal_entity_id = p_entity AND p.direction = 'received' AND p.pay_date BETWEEN p_from AND p_to
    UNION ALL
    SELECT 'out', p.status, p.currency, p.amount, p.cash_account_id, 'Payments to partners', p.created_by
      FROM payments p WHERE p.legal_entity_id = p_entity AND p.direction = 'paid' AND p.pay_date BETWEEN p_from AND p_to
    UNION ALL
    SELECT 'out', x.status, x.currency, x.amount, x.cash_account_id, c.name, x.created_by
      FROM expenses x JOIN expense_categories c ON c.id = x.category_id
     WHERE x.legal_entity_id = p_entity AND x.spend_date BETWEEN p_from AND p_to
  ),
  totals AS (
    SELECT currency,
           sum(amount) FILTER (WHERE dir = 'in' AND status = 'confirmed') AS money_in,
           sum(amount) FILTER (WHERE dir = 'out' AND status = 'confirmed') AS money_out,
           sum(amount) FILTER (WHERE dir = 'in' AND status = 'recorded') AS pending_in,
           sum(amount) FILTER (WHERE dir = 'out' AND status = 'recorded') AS pending_out
      FROM moves GROUP BY currency
  )
  SELECT jsonb_build_object(
    'from', p_from, 'to', p_to,
    'totals', coalesce((SELECT jsonb_agg(jsonb_build_object('currency', currency,
        'moneyIn', coalesce(money_in, 0)::numeric(14,2)::text, 'moneyOut', coalesce(money_out, 0)::numeric(14,2)::text,
        'net', (coalesce(money_in, 0) - coalesce(money_out, 0))::numeric(14,2)::text,
        'pendingIn', coalesce(pending_in, 0)::numeric(14,2)::text, 'pendingOut', coalesce(pending_out, 0)::numeric(14,2)::text) ORDER BY currency)
      FROM totals), '[]'::jsonb),
    'byCategory', coalesce((SELECT jsonb_agg(jsonb_build_object('category', category, 'currency', currency, 'amount', s::numeric(14,2)::text) ORDER BY s DESC)
      FROM (SELECT category, currency, sum(amount) AS s FROM moves WHERE dir = 'out' AND status = 'confirmed' GROUP BY category, currency) q), '[]'::jsonb),
    'byCashBox', coalesce((SELECT jsonb_agg(jsonb_build_object('cashBox', a.code || ' ' || a.name, 'currency', q.currency,
        'moneyIn', q.i::numeric(14,2)::text, 'moneyOut', q.o::numeric(14,2)::text) ORDER BY a.code, q.currency)
      FROM (SELECT cash_account_id, currency, coalesce(sum(amount) FILTER (WHERE dir = 'in'), 0) AS i, coalesce(sum(amount) FILTER (WHERE dir = 'out'), 0) AS o
              FROM moves WHERE status = 'confirmed' GROUP BY cash_account_id, currency) q JOIN ledger_accounts a ON a.id = q.cash_account_id), '[]'::jsonb),
    'activity', jsonb_build_object(
      'newCandidates', (SELECT count(*) FROM candidates c WHERE c.legal_entity_id = p_entity
                          AND (c.created_at AT TIME ZONE 'Europe/Tirane')::date BETWEEN p_from AND p_to),
      'serviceRequests', (SELECT count(*) FROM service_orders o WHERE o.legal_entity_id = p_entity AND o.status <> 'cancelled'
                          AND (o.created_at AT TIME ZONE 'Europe/Tirane')::date BETWEEN p_from AND p_to),
      'travelled', (SELECT count(DISTINCT h.candidate_id) FROM application_status_history h JOIN candidates c ON c.id = h.candidate_id
                     WHERE c.legal_entity_id = p_entity AND h.to_status = 'travelled'
                       AND (h.at AT TIME ZONE 'Europe/Tirane')::date BETWEEN p_from AND p_to)),
    'byStaff', coalesce((SELECT jsonb_agg(jsonb_build_object('name', u.display_name, 'candidates', q.cands, 'moneyRecorded', q.recs) ORDER BY u.display_name)
      FROM (SELECT uid, sum(cands)::int AS cands, sum(recs)::int AS recs FROM (
              SELECT c.creator_user_id AS uid, 1 AS cands, 0 AS recs FROM candidates c WHERE c.legal_entity_id = p_entity
                 AND (c.created_at AT TIME ZONE 'Europe/Tirane')::date BETWEEN p_from AND p_to
              UNION ALL SELECT created_by, 0, 1 FROM moves) z GROUP BY uid) q JOIN users u ON u.id = q.uid), '[]'::jsonb)
  ) INTO r;
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION gb.report_summary(uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.report_summary(uuid, date, date) TO gb_app;
