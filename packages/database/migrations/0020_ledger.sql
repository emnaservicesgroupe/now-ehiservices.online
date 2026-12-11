-- 0020_ledger: the double-entry ledger core (blueprint §13, C13).
-- Rules kept in the database:
--   * one ledger per legal entity; a chart of accounts and accounting periods set by the owner (the accounts, numbering and
--     periods are Mohamed's and his accountant's decision: nothing here invents a tax rate, an exchange rate or a policy);
--   * an entry moves draft → submitted → approved → posted. Only posted entries count in balances. A draft changes nothing;
--   * a posted entry must balance in every currency (debits = credits), has a gap-free number per entity and year, is never
--     edited or deleted, and lives in an open period. A mistake is corrected by a reversal entry with a reason;
--   * the person who approves is not the person who prepared the entry (the owner may do both);
--   * a closed period refuses postings until the owner reopens it with a reason, which is recorded;
--   * balances are always computed from posted lines: there is no stored total to edit.
-- Not here yet: invoices, bills, payments and allocations (next step), bank import, FX revaluation.

CREATE OR REPLACE FUNCTION gb.is_owner_only(perm text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT perm IN ('reservation:approve', 'disclosure:approve', 'permission:manage', 'candidate:reassign', 'inquiry:assign',
                  'price:manage', 'price:apply_settlement', 'ledger:manage', 'ledger:reopen')
$$;

CREATE FUNCTION gb.ledger_can(perm text, p_entity uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.has_scope(perm, p_entity, NULL, NULL, NULL, NULL, NULL, 'ledger')
$$;
REVOKE ALL ON FUNCTION gb.ledger_can(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.ledger_can(text, uuid) TO gb_app;

-- ───────────── chart of accounts ─────────────
CREATE TABLE ledger_accounts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  code             text NOT NULL CHECK (code ~ '^[0-9A-Za-z.-]{1,20}$'),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  kind             text NOT NULL CHECK (kind IN ('asset', 'liability', 'equity', 'income', 'expense')),
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (legal_entity_id, code)
);
ALTER TABLE ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY ledger_accounts_select ON ledger_accounts FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON ledger_accounts TO gb_app;

-- ───────────── periods ─────────────
CREATE TABLE ledger_periods (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  starts_on        date NOT NULL,
  ends_on          date NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  version          integer NOT NULL DEFAULT 1,
  CHECK (ends_on >= starts_on)                       -- no overlap: checked under a lock in gb.create_ledger_period
);
ALTER TABLE ledger_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_periods FORCE ROW LEVEL SECURITY;
CREATE POLICY ledger_periods_select ON ledger_periods FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON ledger_periods TO gb_app;

CREATE TABLE ledger_period_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_id  uuid NOT NULL REFERENCES ledger_periods(id),
  kind       text NOT NULL CHECK (kind IN ('created', 'closed', 'reopened')),
  reason     text,
  actor_id   uuid NOT NULL REFERENCES users(id),
  at         timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ledger_period_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_period_events FORCE ROW LEVEL SECURITY;
CREATE POLICY ledger_period_events_select ON ledger_period_events FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM ledger_periods p WHERE p.id = period_id));
GRANT SELECT ON ledger_period_events TO gb_app;

-- ───────────── entries and lines ─────────────
CREATE TABLE ledger_counters (
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  year            integer NOT NULL,
  last_value      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (legal_entity_id, year)
);
ALTER TABLE ledger_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_counters FORCE ROW LEVEL SECURITY;

CREATE TABLE journal_entries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  entry_no         text,                                    -- given at posting, gap-free per entity and year
  entry_date       date NOT NULL,
  memo             text NOT NULL CHECK (char_length(btrim(memo)) BETWEEN 3 AND 500),
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'posted', 'reversed', 'discarded')),
  source_type      text CHECK (source_type IS NULL OR source_type IN ('manual', 'price_agreement', 'reversal')),
  source_id        uuid,
  reversal_of      uuid REFERENCES journal_entries(id),
  reversed_by      uuid REFERENCES journal_entries(id),
  reason           text,
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  submitted_by     uuid REFERENCES users(id),
  approved_by      uuid REFERENCES users(id),
  approved_at      timestamptz,
  posted_by        uuid REFERENCES users(id),
  posted_at        timestamptz,
  period_id        uuid REFERENCES ledger_periods(id),
  version          integer NOT NULL DEFAULT 1,
  CHECK ((status IN ('posted', 'reversed')) = (entry_no IS NOT NULL AND posted_at IS NOT NULL AND period_id IS NOT NULL))
);
CREATE UNIQUE INDEX journal_entries_no ON journal_entries (legal_entity_id, entry_no) WHERE entry_no IS NOT NULL;
CREATE INDEX journal_entries_list_idx ON journal_entries (legal_entity_id, status, entry_date DESC);
ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_entries_select ON journal_entries FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON journal_entries TO gb_app;

CREATE TABLE journal_lines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id     uuid NOT NULL REFERENCES journal_entries(id),
  line_no      smallint NOT NULL,
  account_id   uuid NOT NULL REFERENCES ledger_accounts(id),
  debit        numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit       numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  currency     text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  party_kind   text CHECK (party_kind IS NULL OR party_kind IN ('agency', 'employer', 'candidate')),
  party_id     uuid,
  description  text CHECK (description IS NULL OR char_length(description) <= 300),
  CHECK ((debit > 0) <> (credit > 0)),
  CHECK ((party_kind IS NULL) = (party_id IS NULL)),
  UNIQUE (entry_id, line_no)
);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id);
CREATE INDEX journal_lines_party_idx ON journal_lines (party_kind, party_id) WHERE party_id IS NOT NULL;
ALTER TABLE journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY journal_lines_select ON journal_lines FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = entry_id));
GRANT SELECT ON journal_lines TO gb_app;

-- Posted history never changes. Even the definer functions may only touch a posted entry to mark it reversed.
CREATE FUNCTION gb.journal_entries_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('posted', 'reversed') THEN RAISE EXCEPTION 'posted entries are never deleted' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'reversed' THEN RAISE EXCEPTION 'posted entries never change' USING ERRCODE = '42501'; END IF;
  IF OLD.status = 'posted' AND NOT (NEW.status = 'reversed' AND NEW.reversed_by IS NOT NULL
       AND (NEW.entry_no, NEW.entry_date, NEW.memo, NEW.period_id, NEW.posted_at) IS NOT DISTINCT FROM
           (OLD.entry_no, OLD.entry_date, OLD.memo, OLD.period_id, OLD.posted_at)) THEN
    RAISE EXCEPTION 'posted entries never change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_guard BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION gb.journal_entries_guard();

CREATE FUNCTION gb.journal_lines_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE s text;
BEGIN
  SELECT status INTO s FROM journal_entries WHERE id = coalesce(NEW.entry_id, OLD.entry_id);
  IF s IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'lines change only on a draft' USING ERRCODE = '42501'; END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER journal_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION gb.journal_lines_guard();

-- Per-currency totals of an entry; balanced when every currency's debits equal its credits.
CREATE FUNCTION gb.journal_unbalanced(p_entry uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(array_agg(currency ORDER BY currency), '{}')
    FROM (SELECT currency FROM journal_lines WHERE entry_id = p_entry GROUP BY currency HAVING sum(debit) <> sum(credit)) x
$$;
REVOKE ALL ON FUNCTION gb.journal_unbalanced(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.journal_unbalanced(uuid) TO gb_app;

-- Write the lines of a draft (replacing them). Accounts must belong to the entity and be active.
CREATE FUNCTION gb.journal_write_lines(p_entry uuid, p_entity uuid, p_lines jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE l jsonb; n integer := 0;
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'at least two lines' USING ERRCODE = 'P0001', HINT = 'rule.ledger_lines';
  END IF;
  DELETE FROM journal_lines WHERE entry_id = p_entry;
  FOR l IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    n := n + 1;
    IF NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.id = (l->>'accountId')::uuid AND a.legal_entity_id = p_entity AND a.active) THEN
      RAISE EXCEPTION 'account not available' USING ERRCODE = 'P0001', HINT = 'rule.ledger_account';
    END IF;
    IF coalesce((l->>'debit')::numeric, 0) < 0 OR coalesce((l->>'credit')::numeric, 0) < 0
       OR (coalesce((l->>'debit')::numeric, 0) > 0) = (coalesce((l->>'credit')::numeric, 0) > 0) THEN
      RAISE EXCEPTION 'each line is a debit or a credit' USING ERRCODE = 'P0001', HINT = 'rule.ledger_line_amount';
    END IF;
    INSERT INTO journal_lines (entry_id, line_no, account_id, debit, credit, currency, party_kind, party_id, description)
    VALUES (p_entry, n, (l->>'accountId')::uuid, coalesce((l->>'debit')::numeric, 0), coalesce((l->>'credit')::numeric, 0),
            upper(l->>'currency'), nullif(l->>'partyKind', ''), nullif(l->>'partyId', '')::uuid, nullif(btrim(l->>'description'), ''));
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION gb.journal_write_lines(uuid, uuid, jsonb) FROM PUBLIC;

CREATE FUNCTION gb.create_journal_entry(p_entity uuid, p_date date, p_memo text, p_lines jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.ledger_can('ledger:create', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO journal_entries (legal_entity_id, entry_date, memo, source_type, created_by)
  VALUES (p_entity, p_date, btrim(p_memo), 'manual', gb.actor_id()) RETURNING id INTO v_id;
  PERFORM gb.journal_write_lines(v_id, p_entity, p_lines);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_journal_entry(uuid, date, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_journal_entry(uuid, date, text, jsonb) TO gb_app;

-- Edit a draft (date, memo, lines). Anything past draft goes back to draft only by being returned (action 'return').
CREATE FUNCTION gb.update_journal_entry(p_id uuid, p_version integer, p_date date, p_memo text, p_lines jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', e.legal_entity_id) THEN RAISE EXCEPTION 'entry not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:create', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF e.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = e.version::text; END IF;
  IF e.status <> 'draft' THEN RAISE EXCEPTION 'only a draft can be edited' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  UPDATE journal_entries SET entry_date = coalesce(p_date, entry_date), memo = coalesce(btrim(p_memo), memo), version = version + 1 WHERE id = p_id;
  IF p_lines IS NOT NULL THEN PERFORM gb.journal_write_lines(p_id, e.legal_entity_id, p_lines); END IF;
END $$;
REVOKE ALL ON FUNCTION gb.update_journal_entry(uuid, integer, date, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_journal_entry(uuid, integer, date, text, jsonb) TO gb_app;

-- Give the entry its number and post it into its open period. Internal: callers have checked permissions.
CREATE FUNCTION gb.journal_post_now(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries; per ledger_periods; n integer; y integer;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF cardinality(gb.journal_unbalanced(p_id)) > 0 OR NOT EXISTS (SELECT 1 FROM journal_lines WHERE entry_id = p_id) THEN
    RAISE EXCEPTION 'entry does not balance' USING ERRCODE = 'P0001', HINT = 'rule.ledger_unbalanced';
  END IF;
  SELECT * INTO per FROM ledger_periods p WHERE p.legal_entity_id = e.legal_entity_id AND e.entry_date BETWEEN p.starts_on AND p.ends_on;
  IF NOT FOUND THEN RAISE EXCEPTION 'no period for this date' USING ERRCODE = 'P0001', HINT = 'rule.ledger_no_period'; END IF;
  IF per.status <> 'open' THEN RAISE EXCEPTION 'period closed' USING ERRCODE = 'P0001', HINT = 'rule.ledger_period_closed'; END IF;
  y := extract(year FROM e.entry_date)::integer;
  INSERT INTO ledger_counters (legal_entity_id, year, last_value) VALUES (e.legal_entity_id, y, 1)
  ON CONFLICT (legal_entity_id, year) DO UPDATE SET last_value = ledger_counters.last_value + 1
  RETURNING last_value INTO n;
  UPDATE journal_entries SET status = 'posted', entry_no = 'JE-' || y || '-' || lpad(n::text, 6, '0'), posted_by = gb.actor_id(),
         posted_at = now(), period_id = per.id, version = version + 1
   WHERE id = p_id;
END $$;
REVOKE ALL ON FUNCTION gb.journal_post_now(uuid) FROM PUBLIC;

-- submit | return (to draft) | approve | post | discard. Approving needs ledger:approve and a different person than the
-- preparer (the owner may approve his own); posting needs ledger:post, an approved entry, a balance, and an open period.
CREATE FUNCTION gb.journal_action(p_id uuid, p_version integer, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', e.legal_entity_id) THEN RAISE EXCEPTION 'entry not found' USING ERRCODE = 'P0002'; END IF;
  IF e.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = e.version::text; END IF;
  CASE p_action
    WHEN 'submit' THEN
      IF NOT gb.ledger_can('ledger:create', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF e.status <> 'draft' THEN RAISE EXCEPTION 'not a draft' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF cardinality(gb.journal_unbalanced(p_id)) > 0 THEN
        RAISE EXCEPTION 'entry does not balance' USING ERRCODE = 'P0001', HINT = 'rule.ledger_unbalanced';
      END IF;
      UPDATE journal_entries SET status = 'submitted', submitted_by = gb.actor_id(), version = version + 1 WHERE id = p_id;
    WHEN 'return' THEN
      IF NOT gb.ledger_can('ledger:approve', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF e.status NOT IN ('submitted', 'approved') THEN RAISE EXCEPTION 'cannot return' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
      UPDATE journal_entries SET status = 'draft', approved_by = NULL, approved_at = NULL, reason = btrim(p_reason), version = version + 1 WHERE id = p_id;
    WHEN 'approve' THEN
      IF NOT gb.ledger_can('ledger:approve', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF e.status <> 'submitted' THEN RAISE EXCEPTION 'not submitted' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF e.created_by = gb.actor_id() AND NOT gb.actor_is_owner() THEN
        RAISE EXCEPTION 'someone else approves' USING ERRCODE = 'P0001', HINT = 'rule.ledger_self_approve';
      END IF;
      UPDATE journal_entries SET status = 'approved', approved_by = gb.actor_id(), approved_at = now(), version = version + 1 WHERE id = p_id;
    WHEN 'post' THEN
      IF NOT gb.ledger_can('ledger:post', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF e.status <> 'approved' THEN RAISE EXCEPTION 'not approved' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      PERFORM gb.journal_post_now(p_id);
    WHEN 'discard' THEN
      IF NOT gb.ledger_can('ledger:create', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF e.status <> 'draft' THEN RAISE EXCEPTION 'only a draft' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      UPDATE journal_entries SET status = 'discarded', reason = nullif(btrim(p_reason), ''), version = version + 1 WHERE id = p_id;
    ELSE RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.journal_action(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.journal_action(uuid, integer, text, text) TO gb_app;

-- Correct a posted entry: a new posted entry with debits and credits swapped, dated p_date (default today) in an open period.
CREATE FUNCTION gb.reverse_journal_entry(p_id uuid, p_version integer, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries; v_id uuid;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', e.legal_entity_id) THEN RAISE EXCEPTION 'entry not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:reverse', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF e.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = e.version::text; END IF;
  IF e.status <> 'posted' THEN RAISE EXCEPTION 'only a posted entry' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  INSERT INTO journal_entries (legal_entity_id, entry_date, memo, source_type, source_id, reversal_of, reason, created_by, submitted_by, approved_by, approved_at, status)
  VALUES (e.legal_entity_id, coalesce(p_date, current_date), left('Reversal of ' || e.entry_no || ': ' || e.memo, 500), 'reversal', e.id, e.id,
          btrim(p_reason), gb.actor_id(), gb.actor_id(), gb.actor_id(), now(), 'draft')
  RETURNING id INTO v_id;
  INSERT INTO journal_lines (entry_id, line_no, account_id, debit, credit, currency, party_kind, party_id, description)
  SELECT v_id, l.line_no, l.account_id, l.credit, l.debit, l.currency, l.party_kind, l.party_id, l.description
    FROM journal_lines l WHERE l.entry_id = e.id;
  UPDATE journal_entries SET status = 'approved' WHERE id = v_id;
  PERFORM gb.journal_post_now(v_id);
  UPDATE journal_entries SET status = 'reversed', reversed_by = v_id WHERE id = e.id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.reverse_journal_entry(uuid, integer, text, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reverse_journal_entry(uuid, integer, text, date) TO gb_app;

-- ───────────── owner setup: accounts and periods ─────────────
CREATE FUNCTION gb.create_ledger_account(p_entity uuid, p_code text, p_name text, p_kind text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('ledger:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.legal_entity_id = p_entity AND a.code = btrim(p_code)) THEN
    RAISE EXCEPTION 'code in use' USING ERRCODE = 'P0001', HINT = 'rule.ledger_account_code';
  END IF;
  INSERT INTO ledger_accounts (legal_entity_id, code, name, kind, created_by) VALUES (p_entity, btrim(p_code), btrim(p_name), p_kind, gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_ledger_account(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_ledger_account(uuid, text, text, text) TO gb_app;

CREATE FUNCTION gb.set_ledger_account_active(p_id uuid, p_active boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.has_perm_any('ledger:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  UPDATE ledger_accounts SET active = p_active WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'account not found' USING ERRCODE = 'P0002'; END IF;
END $$;
REVOKE ALL ON FUNCTION gb.set_ledger_account_active(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_ledger_account_active(uuid, boolean) TO gb_app;

CREATE FUNCTION gb.create_ledger_period(p_entity uuid, p_start date, p_end date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.has_perm_any('ledger:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF p_end < p_start THEN RAISE EXCEPTION 'end before start' USING ERRCODE = 'P0001', HINT = 'rule.ledger_period_dates'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ledger_periods:' || p_entity::text));
  IF EXISTS (SELECT 1 FROM ledger_periods p WHERE p.legal_entity_id = p_entity AND daterange(p.starts_on, p.ends_on, '[]') && daterange(p_start, p_end, '[]')) THEN
    RAISE EXCEPTION 'periods overlap' USING ERRCODE = 'P0001', HINT = 'rule.ledger_period_overlap';
  END IF;
  INSERT INTO ledger_periods (legal_entity_id, starts_on, ends_on) VALUES (p_entity, p_start, p_end) RETURNING id INTO v_id;
  INSERT INTO ledger_period_events (period_id, kind, actor_id) VALUES (v_id, 'created', gb.actor_id());
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_ledger_period(uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_ledger_period(uuid, date, date) TO gb_app;

-- Closing needs ledger:manage (owner) and no entry of the period waiting between draft and posting; reopening is
-- ledger:reopen (owner-only) with a reason.
CREATE FUNCTION gb.set_ledger_period_status(p_id uuid, p_version integer, p_status text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE p ledger_periods;
BEGIN
  SELECT * INTO p FROM ledger_periods WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'period not found' USING ERRCODE = 'P0002'; END IF;
  IF p.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = p.version::text; END IF;
  IF p_status = p.status THEN RAISE EXCEPTION 'no change' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF p_status = 'closed' THEN
    IF NOT gb.has_perm_any('ledger:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
    IF EXISTS (SELECT 1 FROM journal_entries e WHERE e.legal_entity_id = p.legal_entity_id AND e.status IN ('submitted', 'approved')
                 AND e.entry_date BETWEEN p.starts_on AND p.ends_on) THEN
      RAISE EXCEPTION 'entries waiting' USING ERRCODE = 'P0001', HINT = 'rule.ledger_period_pending';
    END IF;
  ELSIF p_status = 'open' THEN
    IF NOT gb.has_perm_any('ledger:reopen') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  ELSE RAISE EXCEPTION 'unknown status' USING ERRCODE = '22023';
  END IF;
  UPDATE ledger_periods SET status = p_status, version = version + 1 WHERE id = p_id;
  INSERT INTO ledger_period_events (period_id, kind, reason, actor_id)
  VALUES (p_id, CASE p_status WHEN 'closed' THEN 'closed' ELSE 'reopened' END, nullif(btrim(p_reason), ''), gb.actor_id());
END $$;
REVOKE ALL ON FUNCTION gb.set_ledger_period_status(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_ledger_period_status(uuid, integer, text, text) TO gb_app;

-- ───────────── balances: always from posted lines ─────────────
-- Trial balance per account and currency up to a date. Debit-normal kinds (asset, expense) show debit − credit; the others
-- credit − debit. Reversed entries stay posted lines: the reversal entry cancels them.
CREATE FUNCTION gb.ledger_trial_balance(p_entity uuid, p_as_of date)
RETURNS TABLE (account_id uuid, code text, name text, kind text, currency text, debit numeric, credit numeric, balance numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.ledger_can('ledger:view', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
  SELECT a.id, a.code, a.name, a.kind, l.currency, sum(l.debit), sum(l.credit),
         CASE WHEN a.kind IN ('asset', 'expense') THEN sum(l.debit) - sum(l.credit) ELSE sum(l.credit) - sum(l.debit) END
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN ledger_accounts a ON a.id = l.account_id
   WHERE e.legal_entity_id = p_entity AND e.status IN ('posted', 'reversed') AND e.entry_date <= p_as_of
   GROUP BY a.id, a.code, a.name, a.kind, l.currency
   ORDER BY a.code, l.currency;
END $$;
REVOKE ALL ON FUNCTION gb.ledger_trial_balance(uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.ledger_trial_balance(uuid, date) TO gb_app;

-- A partner's balance per currency (debit − credit on lines tagged with that party): positive = they owe the company.
CREATE FUNCTION gb.ledger_party_balance(p_entity uuid, p_kind text, p_party uuid)
RETURNS TABLE (currency text, debit numeric, credit numeric, balance numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.ledger_can('ledger:view', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
  SELECT l.currency, sum(l.debit), sum(l.credit), sum(l.debit) - sum(l.credit)
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
   WHERE e.legal_entity_id = p_entity AND e.status IN ('posted', 'reversed') AND l.party_kind = p_kind AND l.party_id = p_party
   GROUP BY l.currency ORDER BY l.currency;
END $$;
REVOKE ALL ON FUNCTION gb.ledger_party_balance(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.ledger_party_balance(uuid, text, uuid) TO gb_app;
