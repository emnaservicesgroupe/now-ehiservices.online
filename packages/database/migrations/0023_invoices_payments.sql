-- 0023_invoices_payments: invoices, credit notes, supplier bills, payments and allocations on top of the ledger (blueprint §13).
-- Rules kept in the database:
--   * every document and payment belongs to one legal entity, one party (agency, employer, candidate or supplier) and one
--     currency. Nothing adds amounts across currencies;
--   * a document moves draft → submitted → approved → posted, approved by someone other than the preparer (the owner may do
--     both). Posting writes ONE balanced ledger entry and gives the document a gap-free number per entity, series and year;
--   * a posted document never changes. It is voided with a reason, which posts a reversal entry, and only while nothing is
--     allocated to it and no credit note points at it;
--   * a payment is recorded, then confirmed by someone other than the recorder (the owner may do both). Only a confirmed
--     payment has a receipt number and counts. Money not yet allocated stays as the party's balance: it is not income;
--   * an allocation links a confirmed payment to a posted document of the same entity, party, currency and side, never above
--     what is still open on either. It is reversed with a reason, never edited or deleted;
--   * open amounts and party balances are computed from posted rows: there is no stored balance to edit;
--   * a ledger entry written by a document or payment is corrected only through that document or payment.
-- When a price becomes due, when an invoice is issued and when income is recognised stay Mohamed's and his accountant's
-- decision ([قرار] §13): nothing here posts automatically. A saved price only prefills a draft.

-- Parties and ledger sides.
-- Some SQL-language helpers refer to tables created further down; check their bodies at call time.
SET LOCAL check_function_bodies = off;

ALTER TABLE journal_lines DROP CONSTRAINT journal_lines_party_kind_check;
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_party_kind_check
  CHECK (party_kind IS NULL OR party_kind IN ('agency', 'employer', 'candidate', 'supplier'));
ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_source_type_check;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_type_check
  CHECK (source_type IS NULL OR source_type IN ('manual', 'price_agreement', 'reversal', 'document', 'payment'));

-- ───────────── suppliers (landlords, airlines, utilities…) ─────────────
CREATE TABLE suppliers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  name             text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 160),
  country          text CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  notes            text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX suppliers_name ON suppliers (legal_entity_id, lower(btrim(name)));
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY suppliers_select ON suppliers FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON suppliers TO gb_app;

CREATE FUNCTION gb.create_supplier(p_entity uuid, p_name text, p_country text, p_notes text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.ledger_can('ledger:create', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM suppliers WHERE legal_entity_id = p_entity AND lower(btrim(name)) = lower(btrim(p_name))) THEN
    RAISE EXCEPTION 'name in use' USING ERRCODE = 'P0001', HINT = 'rule.finance_supplier_name';
  END IF;
  INSERT INTO suppliers (legal_entity_id, name, country, notes, created_by)
  VALUES (p_entity, btrim(p_name), nullif(upper(btrim(p_country)), ''), nullif(btrim(p_notes), ''), gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_supplier(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_supplier(uuid, text, text, text) TO gb_app;

-- Does this party exist in this entity? (Definer: the caller may not see the agency or employer itself.)
CREATE FUNCTION gb.finance_party_ok(p_entity uuid, p_kind text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE p_kind
    WHEN 'agency'    THEN EXISTS (SELECT 1 FROM agencies x WHERE x.id = p_id AND x.legal_entity_id = p_entity)
    WHEN 'employer'  THEN EXISTS (SELECT 1 FROM employers x WHERE x.id = p_id AND x.legal_entity_id = p_entity)
    WHEN 'candidate' THEN EXISTS (SELECT 1 FROM candidates x WHERE x.id = p_id AND x.legal_entity_id = p_entity)
    WHEN 'supplier'  THEN EXISTS (SELECT 1 FROM suppliers x WHERE x.id = p_id AND x.legal_entity_id = p_entity AND x.active)
    ELSE false END
$$;
REVOKE ALL ON FUNCTION gb.finance_party_ok(uuid, text, uuid) FROM PUBLIC;

-- A party's display name for people who may read the ledger.
CREATE FUNCTION gb.finance_party_name(p_kind text, p_id uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE p_kind
    WHEN 'agency'    THEN (SELECT name FROM agencies WHERE id = p_id)
    WHEN 'employer'  THEN (SELECT name FROM employers WHERE id = p_id)
    WHEN 'candidate' THEN (SELECT given_names || ' ' || family_name FROM candidates WHERE id = p_id)
    WHEN 'supplier'  THEN (SELECT name FROM suppliers WHERE id = p_id) END
$$;
REVOKE ALL ON FUNCTION gb.finance_party_name(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.finance_party_name(text, uuid) TO gb_app;

-- ───────────── control accounts per entity (owner) ─────────────
CREATE TABLE ledger_settings (
  legal_entity_id        uuid PRIMARY KEY REFERENCES legal_entities(id),
  receivable_account_id  uuid NOT NULL REFERENCES ledger_accounts(id),
  payable_account_id     uuid NOT NULL REFERENCES ledger_accounts(id),
  updated_by             uuid NOT NULL REFERENCES users(id),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ledger_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY ledger_settings_select ON ledger_settings FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON ledger_settings TO gb_app;

CREATE FUNCTION gb.set_ledger_settings(p_entity uuid, p_receivable uuid, p_payable uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.has_perm_any('ledger:manage') THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE id = p_receivable AND legal_entity_id = p_entity AND kind = 'asset' AND active)
     OR NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE id = p_payable AND legal_entity_id = p_entity AND kind = 'liability' AND active) THEN
    RAISE EXCEPTION 'wrong account' USING ERRCODE = 'P0001', HINT = 'rule.finance_control_account';
  END IF;
  INSERT INTO ledger_settings (legal_entity_id, receivable_account_id, payable_account_id, updated_by)
  VALUES (p_entity, p_receivable, p_payable, gb.actor_id())
  ON CONFLICT (legal_entity_id) DO UPDATE SET receivable_account_id = EXCLUDED.receivable_account_id,
    payable_account_id = EXCLUDED.payable_account_id, updated_by = EXCLUDED.updated_by, updated_at = now();
END $$;
REVOKE ALL ON FUNCTION gb.set_ledger_settings(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_ledger_settings(uuid, uuid, uuid) TO gb_app;

CREATE FUNCTION gb.finance_control(p_entity uuid, p_side text) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v uuid;
BEGIN
  SELECT CASE p_side WHEN 'receivable' THEN receivable_account_id ELSE payable_account_id END INTO v
    FROM ledger_settings WHERE legal_entity_id = p_entity;
  IF v IS NULL THEN RAISE EXCEPTION 'no control accounts' USING ERRCODE = 'P0001', HINT = 'rule.finance_settings'; END IF;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION gb.finance_control(uuid, text) FROM PUBLIC;

-- Gap-free numbers per entity, series and year. Called inside the posting transaction, so a failure leaves no gap.
CREATE TABLE finance_counters (
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  series          text NOT NULL,
  year            integer NOT NULL,
  last_value      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (legal_entity_id, series, year)
);
ALTER TABLE finance_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_counters FORCE ROW LEVEL SECURITY;

CREATE FUNCTION gb.finance_next_number(p_entity uuid, p_series text, p_date date) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE n integer; y integer := extract(year FROM p_date)::integer;
BEGIN
  INSERT INTO finance_counters (legal_entity_id, series, year, last_value) VALUES (p_entity, p_series, y, 1)
  ON CONFLICT (legal_entity_id, series, year) DO UPDATE SET last_value = finance_counters.last_value + 1
  RETURNING last_value INTO n;
  RETURN p_series || '-' || y || '-' || lpad(n::text, 6, '0');
END $$;
REVOKE ALL ON FUNCTION gb.finance_next_number(uuid, text, date) FROM PUBLIC;

-- Post a ledger entry built by a document or payment (lines already validated by the caller).
CREATE FUNCTION gb.finance_post_entry(p_entity uuid, p_date date, p_memo text, p_source text, p_source_id uuid,
                                      p_prepared_by uuid, p_approved_by uuid, p_lines jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO journal_entries (legal_entity_id, entry_date, memo, source_type, source_id, created_by, submitted_by, approved_by, approved_at)
  VALUES (p_entity, p_date, left(p_memo, 500), p_source, p_source_id, p_prepared_by, p_prepared_by, p_approved_by, now()) RETURNING id INTO v_id;
  PERFORM gb.journal_write_lines(v_id, p_entity, p_lines);
  UPDATE journal_entries SET status = 'approved' WHERE id = v_id;
  PERFORM gb.journal_post_now(v_id);
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.finance_post_entry(uuid, date, text, text, uuid, uuid, uuid, jsonb) FROM PUBLIC;

-- Reversal without the permission and source checks (callers did them).
CREATE FUNCTION gb.journal_reverse_now(p_id uuid, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries; v_id uuid;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF e.status <> 'posted' THEN RAISE EXCEPTION 'only a posted entry' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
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
REVOKE ALL ON FUNCTION gb.journal_reverse_now(uuid, text, date) FROM PUBLIC;

-- The public reversal now refuses entries owned by a document or payment: void or reverse those instead.
CREATE OR REPLACE FUNCTION gb.reverse_journal_entry(p_id uuid, p_version integer, p_reason text, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE e journal_entries;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', e.legal_entity_id) THEN RAISE EXCEPTION 'entry not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:reverse', e.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF e.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = e.version::text; END IF;
  IF e.source_type IN ('document', 'payment') THEN
    RAISE EXCEPTION 'reverse through the document' USING ERRCODE = 'P0001', HINT = 'rule.finance_from_document';
  END IF;
  IF e.status <> 'posted' THEN RAISE EXCEPTION 'only a posted entry' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  RETURN gb.journal_reverse_now(p_id, p_reason, p_date);
END $$;

-- Document entries are never returned to draft or discarded through the manual journal actions either.
CREATE FUNCTION gb.journal_entries_source_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.source_type IN ('document', 'payment') AND NEW.status IN ('draft', 'submitted', 'discarded') AND OLD.status <> NEW.status THEN
    RAISE EXCEPTION 'document entries change only through the document' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_source_guard BEFORE UPDATE ON journal_entries FOR EACH ROW EXECUTE FUNCTION gb.journal_entries_source_guard();

-- ───────────── documents: invoices, credit notes, supplier bills, supplier credits ─────────────
CREATE TABLE finance_documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id    uuid NOT NULL REFERENCES legal_entities(id),
  kind               text NOT NULL CHECK (kind IN ('sales_invoice', 'credit_note', 'supplier_bill', 'supplier_credit')),
  side               text NOT NULL GENERATED ALWAYS AS (CASE WHEN kind IN ('sales_invoice', 'credit_note') THEN 'receivable' ELSE 'payable' END) STORED,
  number             text,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'posted', 'voided', 'discarded')),
  doc_date           date NOT NULL,
  due_date           date,
  party_kind         text NOT NULL CHECK (party_kind IN ('agency', 'employer', 'candidate', 'supplier')),
  party_id           uuid NOT NULL,
  currency           text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  memo               text NOT NULL CHECK (char_length(btrim(memo)) BETWEEN 3 AND 500),
  external_ref       text CHECK (external_ref IS NULL OR char_length(external_ref) <= 120),  -- the supplier's own bill number
  credit_for         uuid REFERENCES finance_documents(id),
  application_id     uuid REFERENCES employer_applications(id),
  price_agreement_id uuid REFERENCES price_agreements(id),
  total              numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  journal_entry_id   uuid REFERENCES journal_entries(id),
  void_entry_id      uuid REFERENCES journal_entries(id),
  reason             text,
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  submitted_by       uuid REFERENCES users(id),
  approved_by        uuid REFERENCES users(id),
  posted_by          uuid REFERENCES users(id),
  posted_at          timestamptz,
  version            integer NOT NULL DEFAULT 1,
  CHECK (due_date IS NULL OR due_date >= doc_date),
  -- Sales documents never go to a supplier; payable documents never go to a candidate.
  CHECK (CASE WHEN kind IN ('sales_invoice', 'credit_note') THEN party_kind <> 'supplier' ELSE party_kind <> 'candidate' END),
  CHECK (credit_for IS NULL OR kind IN ('credit_note', 'supplier_credit')),
  CHECK ((status IN ('posted', 'voided')) = (number IS NOT NULL AND journal_entry_id IS NOT NULL)),
  CHECK ((status = 'voided') = (void_entry_id IS NOT NULL))
);
CREATE UNIQUE INDEX finance_documents_no ON finance_documents (legal_entity_id, number) WHERE number IS NOT NULL;
CREATE INDEX finance_documents_party_idx ON finance_documents (legal_entity_id, party_kind, party_id);
CREATE INDEX finance_documents_list_idx ON finance_documents (legal_entity_id, status, doc_date DESC);
-- One live document per saved price and kind: the same price is never invoiced twice.
CREATE UNIQUE INDEX finance_documents_price_once ON finance_documents (price_agreement_id, kind)
  WHERE price_agreement_id IS NOT NULL AND status NOT IN ('voided', 'discarded');
ALTER TABLE finance_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_documents_select ON finance_documents FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON finance_documents TO gb_app;

CREATE TABLE finance_document_lines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid NOT NULL REFERENCES finance_documents(id),
  line_no      smallint NOT NULL,
  account_id   uuid NOT NULL REFERENCES ledger_accounts(id),
  description  text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 2 AND 300),
  amount       numeric(14,2) NOT NULL CHECK (amount > 0),
  UNIQUE (document_id, line_no)
);
ALTER TABLE finance_document_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_document_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_document_lines_select ON finance_document_lines FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM finance_documents d WHERE d.id = document_id));
GRANT SELECT ON finance_document_lines TO gb_app;

-- Posted and voided documents never change except for being voided; their lines never change once past draft.
CREATE FUNCTION gb.finance_documents_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('posted', 'voided') THEN RAISE EXCEPTION 'posted documents are never deleted' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'voided' THEN RAISE EXCEPTION 'posted documents never change' USING ERRCODE = '42501'; END IF;
  IF OLD.status = 'posted' AND NOT (NEW.status = 'voided'
       AND (NEW.number, NEW.doc_date, NEW.total, NEW.party_kind, NEW.party_id, NEW.currency, NEW.journal_entry_id, NEW.memo)
           IS NOT DISTINCT FROM (OLD.number, OLD.doc_date, OLD.total, OLD.party_kind, OLD.party_id, OLD.currency, OLD.journal_entry_id, OLD.memo)) THEN
    RAISE EXCEPTION 'posted documents never change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER finance_documents_guard BEFORE UPDATE OR DELETE ON finance_documents FOR EACH ROW EXECUTE FUNCTION gb.finance_documents_guard();

CREATE FUNCTION gb.finance_document_lines_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE s text;
BEGIN
  SELECT status INTO s FROM finance_documents WHERE id = coalesce(NEW.document_id, OLD.document_id);
  IF s IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'lines change only on a draft' USING ERRCODE = '42501'; END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER finance_document_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON finance_document_lines
  FOR EACH ROW EXECUTE FUNCTION gb.finance_document_lines_guard();

CREATE FUNCTION gb.finance_write_doc_lines(p_doc uuid, p_entity uuid, p_kind text, p_lines jsonb) RETURNS numeric
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE l jsonb; n integer := 0; t numeric := 0; k text;
BEGIN
  IF jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) < 1 OR jsonb_array_length(p_lines) > 100 THEN
    RAISE EXCEPTION 'at least one line' USING ERRCODE = 'P0001', HINT = 'rule.finance_lines';
  END IF;
  DELETE FROM finance_document_lines WHERE document_id = p_doc;
  FOR l IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    n := n + 1;
    SELECT kind INTO k FROM ledger_accounts a WHERE a.id = (l->>'accountId')::uuid AND a.legal_entity_id = p_entity AND a.active;
    -- Sales documents use income accounts; supplier documents use expense or asset accounts (e.g. a prepaid deposit).
    IF k IS NULL OR (p_kind IN ('sales_invoice', 'credit_note') AND k <> 'income')
       OR (p_kind IN ('supplier_bill', 'supplier_credit') AND k NOT IN ('expense', 'asset')) THEN
      RAISE EXCEPTION 'account not available' USING ERRCODE = 'P0001', HINT = 'rule.finance_line_account';
    END IF;
    IF coalesce((l->>'amount')::numeric, 0) <= 0 THEN RAISE EXCEPTION 'amount' USING ERRCODE = 'P0001', HINT = 'rule.ledger_line_amount'; END IF;
    INSERT INTO finance_document_lines (document_id, line_no, account_id, description, amount)
    VALUES (p_doc, n, (l->>'accountId')::uuid, btrim(l->>'description'), (l->>'amount')::numeric);
    t := t + (l->>'amount')::numeric;
  END LOOP;
  RETURN t;
END $$;
REVOKE ALL ON FUNCTION gb.finance_write_doc_lines(uuid, uuid, text, jsonb) FROM PUBLIC;

-- What is still open on a posted document: its total, less posted credit notes against it, less active allocations.
CREATE FUNCTION gb.finance_doc_open(p_doc uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN d.status <> 'posted' OR d.credit_for IS NOT NULL THEN 0.00 ELSE
    d.total
    - coalesce((SELECT sum(c.total) FROM finance_documents c WHERE c.credit_for = d.id AND c.status = 'posted'), 0)
    - coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.document_id = d.id AND a.status = 'active'), 0) END
  FROM finance_documents d WHERE d.id = p_doc
$$;

CREATE FUNCTION gb.create_finance_document(p_entity uuid, p_kind text, p_party_kind text, p_party uuid, p_currency text,
  p_date date, p_due date, p_memo text, p_external_ref text, p_credit_for uuid, p_lines jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid; c finance_documents; t numeric;
BEGIN
  IF NOT gb.ledger_can('ledger:create', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF (p_kind IN ('sales_invoice', 'credit_note') AND p_party_kind = 'supplier')
     OR (p_kind IN ('supplier_bill', 'supplier_credit') AND p_party_kind = 'candidate')
     OR NOT gb.finance_party_ok(p_entity, p_party_kind, p_party) THEN
    RAISE EXCEPTION 'party' USING ERRCODE = 'P0001', HINT = 'rule.finance_party';
  END IF;
  IF p_credit_for IS NOT NULL THEN
    SELECT * INTO c FROM finance_documents WHERE id = p_credit_for;
    IF NOT FOUND OR c.legal_entity_id <> p_entity OR c.status <> 'posted' OR c.party_kind <> p_party_kind OR c.party_id <> p_party
       OR c.currency <> upper(p_currency)
       OR NOT ((p_kind = 'credit_note' AND c.kind = 'sales_invoice') OR (p_kind = 'supplier_credit' AND c.kind = 'supplier_bill')) THEN
      RAISE EXCEPTION 'credit target' USING ERRCODE = 'P0001', HINT = 'rule.finance_credit_target';
    END IF;
  END IF;
  INSERT INTO finance_documents (legal_entity_id, kind, doc_date, due_date, party_kind, party_id, currency, memo, external_ref, credit_for, created_by)
  VALUES (p_entity, p_kind, p_date, p_due, p_party_kind, p_party, upper(p_currency), btrim(p_memo), nullif(btrim(p_external_ref), ''), p_credit_for, gb.actor_id())
  RETURNING id INTO v_id;
  t := gb.finance_write_doc_lines(v_id, p_entity, p_kind, p_lines);
  UPDATE finance_documents SET total = t WHERE id = v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.create_finance_document(uuid, text, text, uuid, text, date, date, text, text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.create_finance_document(uuid, text, text, uuid, text, date, date, text, text, uuid, jsonb) TO gb_app;

CREATE FUNCTION gb.update_finance_document(p_id uuid, p_version integer, p_date date, p_due date, p_memo text, p_external_ref text, p_lines jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d finance_documents; t numeric;
BEGIN
  SELECT * INTO d FROM finance_documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', d.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:create', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF d.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = d.version::text; END IF;
  IF d.status <> 'draft' THEN RAISE EXCEPTION 'only a draft' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  UPDATE finance_documents SET doc_date = coalesce(p_date, doc_date), due_date = CASE WHEN p_due IS NULL THEN due_date ELSE p_due END,
         memo = coalesce(btrim(p_memo), memo), external_ref = coalesce(nullif(btrim(p_external_ref), ''), external_ref), version = version + 1
   WHERE id = p_id;
  IF p_lines IS NOT NULL THEN
    t := gb.finance_write_doc_lines(p_id, d.legal_entity_id, d.kind, p_lines);
    UPDATE finance_documents SET total = t WHERE id = p_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION gb.update_finance_document(uuid, integer, date, date, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.update_finance_document(uuid, integer, date, date, text, text, jsonb) TO gb_app;

-- submit | return | approve | post | discard | void
CREATE FUNCTION gb.finance_document_action(p_id uuid, p_version integer, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE d finance_documents; ctrl uuid; lines jsonb; v_no text; v_je uuid; v_void uuid; dr boolean; series text;
BEGIN
  SELECT * INTO d FROM finance_documents WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', d.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF d.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = d.version::text; END IF;
  CASE p_action
    WHEN 'submit' THEN
      IF NOT gb.ledger_can('ledger:create', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status <> 'draft' THEN RAISE EXCEPTION 'not a draft' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF d.total <= 0 THEN RAISE EXCEPTION 'empty' USING ERRCODE = 'P0001', HINT = 'rule.finance_lines'; END IF;
      UPDATE finance_documents SET status = 'submitted', submitted_by = gb.actor_id(), version = version + 1 WHERE id = p_id;
    WHEN 'return' THEN
      IF NOT gb.ledger_can('ledger:approve', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status NOT IN ('submitted', 'approved') THEN RAISE EXCEPTION 'cannot return' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
      UPDATE finance_documents SET status = 'draft', approved_by = NULL, reason = btrim(p_reason), version = version + 1 WHERE id = p_id;
    WHEN 'approve' THEN
      IF NOT gb.ledger_can('ledger:approve', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status <> 'submitted' THEN RAISE EXCEPTION 'not submitted' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF d.created_by = gb.actor_id() AND NOT gb.actor_is_owner() THEN
        RAISE EXCEPTION 'someone else approves' USING ERRCODE = 'P0001', HINT = 'rule.ledger_self_approve';
      END IF;
      UPDATE finance_documents SET status = 'approved', approved_by = gb.actor_id(), version = version + 1 WHERE id = p_id;
    WHEN 'post' THEN
      IF NOT gb.ledger_can('ledger:post', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status <> 'approved' THEN RAISE EXCEPTION 'not approved' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      -- A credit note never takes more than is still open on the document it corrects.
      IF d.credit_for IS NOT NULL THEN
        PERFORM 1 FROM finance_documents WHERE id = d.credit_for FOR UPDATE;
        IF d.total > gb.finance_doc_open(d.credit_for) THEN
          RAISE EXCEPTION 'more than open' USING ERRCODE = 'P0001', HINT = 'rule.finance_over_open';
        END IF;
      END IF;
      ctrl := gb.finance_control(d.legal_entity_id, d.side);
      series := CASE d.kind WHEN 'sales_invoice' THEN 'INV' WHEN 'credit_note' THEN 'CN' WHEN 'supplier_bill' THEN 'BILL' ELSE 'SCN' END;
      v_no := gb.finance_next_number(d.legal_entity_id, series, d.doc_date);
      -- Invoice and supplier credit debit the control account; credit note and supplier bill credit it.
      dr := d.kind IN ('sales_invoice', 'supplier_credit');
      SELECT jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('accountId', ctrl, CASE WHEN dr THEN 'debit' ELSE 'credit' END, d.total::text,
               'currency', d.currency, 'partyKind', d.party_kind, 'partyId', d.party_id, 'description', v_no)))
             || coalesce(jsonb_agg(jsonb_build_object('accountId', l.account_id, CASE WHEN dr THEN 'credit' ELSE 'debit' END, l.amount::text,
               'currency', d.currency, 'description', l.description) ORDER BY l.line_no), '[]'::jsonb)
        INTO lines FROM finance_document_lines l WHERE l.document_id = d.id;
      v_je := gb.finance_post_entry(d.legal_entity_id, d.doc_date, v_no || ' · ' || d.memo, 'document', d.id, d.created_by, d.approved_by, lines);
      UPDATE finance_documents SET status = 'posted', number = v_no, journal_entry_id = v_je, posted_by = gb.actor_id(), posted_at = now(),
             version = version + 1 WHERE id = p_id;
    WHEN 'discard' THEN
      IF NOT gb.ledger_can('ledger:create', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status <> 'draft' THEN RAISE EXCEPTION 'only a draft' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      UPDATE finance_documents SET status = 'discarded', reason = nullif(btrim(p_reason), ''), version = version + 1 WHERE id = p_id;
    WHEN 'void' THEN
      IF NOT gb.ledger_can('ledger:reverse', d.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF d.status <> 'posted' THEN RAISE EXCEPTION 'only posted' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
      IF EXISTS (SELECT 1 FROM payment_allocations WHERE document_id = d.id AND status = 'active')
         OR EXISTS (SELECT 1 FROM finance_documents WHERE credit_for = d.id AND status IN ('submitted', 'approved', 'posted')) THEN
        RAISE EXCEPTION 'settled' USING ERRCODE = 'P0001', HINT = 'rule.finance_has_settlements';
      END IF;
      v_void := gb.journal_reverse_now(d.journal_entry_id, 'Void ' || d.number || ': ' || btrim(p_reason), NULL);
      UPDATE finance_documents SET status = 'voided', void_entry_id = v_void, reason = btrim(p_reason), version = version + 1 WHERE id = p_id;
    ELSE RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.finance_document_action(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.finance_document_action(uuid, integer, text, text) TO gb_app;

-- A draft invoice (agency sale price) or supplier bill (employer cost, when Paid) prefilled from an application's saved
-- price. The caller must be allowed to see that price. The same saved price is never invoiced twice.
CREATE FUNCTION gb.draft_from_price(p_application uuid, p_side text, p_account uuid, p_date date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE pa price_agreements; v_kind text; v_party_kind text; v_party uuid; v_amount numeric; v_cur text; v_id uuid; v_title text;
BEGIN
  SELECT * INTO pa FROM price_agreements WHERE application_id = p_application AND superseded_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'no saved price' USING ERRCODE = 'P0001', HINT = 'rule.finance_no_price'; END IF;
  IF NOT gb.ledger_can('ledger:create', pa.legal_entity_id) OR NOT gb.price_can_see(p_side, pa.legal_entity_id) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_side = 'sale' THEN
    IF pa.sale_state <> 'priced' THEN RAISE EXCEPTION 'no sale price' USING ERRCODE = 'P0001', HINT = 'rule.finance_no_price'; END IF;
    v_kind := 'sales_invoice'; v_party_kind := 'agency'; v_party := pa.agency_id; v_amount := pa.sale_amount; v_cur := pa.sale_currency;
  ELSIF p_side = 'cost' THEN
    IF pa.cost_state <> 'paid' THEN RAISE EXCEPTION 'no cost to pay' USING ERRCODE = 'P0001', HINT = 'rule.finance_no_price'; END IF;
    -- Employer costs are payable documents: they use the payable side, with the employer as the party.
    v_kind := 'supplier_bill'; v_party_kind := 'employer'; v_party := pa.employer_id; v_amount := pa.cost_amount; v_cur := pa.cost_currency;
  ELSE RAISE EXCEPTION 'side' USING ERRCODE = '22023';
  END IF;
  -- With no account chosen, use the first active income (sale) or expense (cost) account by code.
  IF p_account IS NULL THEN
    SELECT id INTO p_account FROM ledger_accounts
     WHERE legal_entity_id = pa.legal_entity_id AND active AND kind = CASE WHEN p_side = 'sale' THEN 'income' ELSE 'expense' END
     ORDER BY code LIMIT 1;
  END IF;
  IF EXISTS (SELECT 1 FROM finance_documents WHERE price_agreement_id = pa.id AND kind = v_kind AND status NOT IN ('voided', 'discarded')) THEN
    RAISE EXCEPTION 'already' USING ERRCODE = 'P0001', HINT = 'rule.finance_already_invoiced';
  END IF;
  SELECT coalesce(c.given_names || ' ' || c.family_name, '') || ' · ' || a.position INTO v_title
    FROM employer_applications a JOIN candidates c ON c.id = a.candidate_id WHERE a.id = p_application;
  INSERT INTO finance_documents (legal_entity_id, kind, doc_date, party_kind, party_id, currency, memo, application_id, price_agreement_id, created_by)
  VALUES (pa.legal_entity_id, v_kind, coalesce(p_date, current_date), v_party_kind, v_party, v_cur,
          left(CASE WHEN p_side = 'sale' THEN 'Placement fee: ' ELSE 'Employer cost: ' END || coalesce(v_title, ''), 500),
          p_application, pa.id, gb.actor_id())
  RETURNING id INTO v_id;
  PERFORM gb.finance_write_doc_lines(v_id, pa.legal_entity_id, v_kind,
    jsonb_build_array(jsonb_build_object('accountId', p_account, 'description', left(coalesce(v_title, 'Placement'), 300), 'amount', v_amount::text)));
  UPDATE finance_documents SET total = v_amount WHERE id = v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.draft_from_price(uuid, text, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.draft_from_price(uuid, text, uuid, date) TO gb_app;

-- ───────────── payments and allocations ─────────────
CREATE TABLE payments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id   uuid NOT NULL REFERENCES legal_entities(id),
  direction         text NOT NULL CHECK (direction IN ('received', 'paid')),
  side              text NOT NULL CHECK (side IN ('receivable', 'payable')),   -- a refund to an agency is 'paid' on the receivable side
  number            text,
  status            text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'confirmed', 'reversed', 'discarded')),
  pay_date          date NOT NULL,
  party_kind        text NOT NULL CHECK (party_kind IN ('agency', 'employer', 'candidate', 'supplier')),
  party_id          uuid NOT NULL,
  currency          text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount            numeric(14,2) NOT NULL CHECK (amount > 0),
  cash_account_id   uuid NOT NULL REFERENCES ledger_accounts(id),
  reference         text CHECK (reference IS NULL OR char_length(reference) <= 120),
  memo              text CHECK (memo IS NULL OR char_length(memo) <= 500),
  journal_entry_id  uuid REFERENCES journal_entries(id),
  reverse_entry_id  uuid REFERENCES journal_entries(id),
  reason            text,
  created_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  confirmed_by      uuid REFERENCES users(id),
  confirmed_at      timestamptz,
  version           integer NOT NULL DEFAULT 1,
  CHECK ((side = 'payable') <= (party_kind <> 'candidate')),
  CHECK ((party_kind = 'supplier') <= (side = 'payable')),
  CHECK ((status IN ('confirmed', 'reversed')) = (number IS NOT NULL AND journal_entry_id IS NOT NULL)),
  CHECK ((status = 'reversed') = (reverse_entry_id IS NOT NULL))
);
CREATE UNIQUE INDEX payments_no ON payments (legal_entity_id, number) WHERE number IS NOT NULL;
CREATE INDEX payments_party_idx ON payments (legal_entity_id, party_kind, party_id);
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments FORCE ROW LEVEL SECURITY;
CREATE POLICY payments_select ON payments FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON payments TO gb_app;

CREATE FUNCTION gb.payments_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('confirmed', 'reversed') THEN RAISE EXCEPTION 'confirmed payments are never deleted' USING ERRCODE = '42501'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status = 'reversed' THEN RAISE EXCEPTION 'confirmed payments never change' USING ERRCODE = '42501'; END IF;
  IF OLD.status = 'confirmed' AND NOT (NEW.status = 'reversed'
       AND (NEW.number, NEW.amount, NEW.currency, NEW.party_kind, NEW.party_id, NEW.pay_date, NEW.journal_entry_id)
           IS NOT DISTINCT FROM (OLD.number, OLD.amount, OLD.currency, OLD.party_kind, OLD.party_id, OLD.pay_date, OLD.journal_entry_id)) THEN
    RAISE EXCEPTION 'confirmed payments never change' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION gb.payments_guard();

CREATE TABLE payment_allocations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id  uuid NOT NULL REFERENCES legal_entities(id),
  payment_id       uuid NOT NULL REFERENCES payments(id),
  document_id      uuid NOT NULL REFERENCES finance_documents(id),
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  reversed_by      uuid REFERENCES users(id),
  reversed_at      timestamptz,
  reason           text,
  CHECK ((status = 'reversed') = (reversed_at IS NOT NULL AND reason IS NOT NULL))
);
CREATE INDEX payment_allocations_payment_idx ON payment_allocations (payment_id) WHERE status = 'active';
CREATE INDEX payment_allocations_document_idx ON payment_allocations (document_id) WHERE status = 'active';
ALTER TABLE payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_allocations_select ON payment_allocations FOR SELECT TO gb_app USING (gb.ledger_can('ledger:view', legal_entity_id));
GRANT SELECT ON payment_allocations TO gb_app;

CREATE FUNCTION gb.payment_allocations_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status = 'reversed'
     OR (NEW.payment_id, NEW.document_id, NEW.amount, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.payment_id, OLD.document_id, OLD.amount, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'allocations are only reversed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_allocations_guard BEFORE UPDATE OR DELETE ON payment_allocations FOR EACH ROW EXECUTE FUNCTION gb.payment_allocations_guard();

CREATE FUNCTION gb.payment_unallocated(p_payment uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN p.status <> 'confirmed' THEN 0.00 ELSE
    p.amount - coalesce((SELECT sum(a.amount) FROM payment_allocations a WHERE a.payment_id = p.id AND a.status = 'active'), 0) END
  FROM payments p WHERE p.id = p_payment
$$;
REVOKE ALL ON FUNCTION gb.payment_unallocated(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.payment_unallocated(uuid) TO gb_app;
REVOKE ALL ON FUNCTION gb.finance_doc_open(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.finance_doc_open(uuid) TO gb_app;

CREATE FUNCTION gb.record_payment(p_entity uuid, p_direction text, p_side text, p_party_kind text, p_party uuid, p_currency text,
  p_amount numeric, p_date date, p_cash_account uuid, p_reference text, p_memo text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT gb.ledger_can('ledger:create', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF NOT gb.finance_party_ok(p_entity, p_party_kind, p_party) OR (p_party_kind = 'supplier' AND p_side <> 'payable')
     OR (p_party_kind = 'candidate' AND p_side <> 'receivable') THEN
    RAISE EXCEPTION 'party' USING ERRCODE = 'P0001', HINT = 'rule.finance_party';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_accounts WHERE id = p_cash_account AND legal_entity_id = p_entity AND kind = 'asset' AND active)
     OR p_cash_account IN (SELECT receivable_account_id FROM ledger_settings WHERE legal_entity_id = p_entity) THEN
    RAISE EXCEPTION 'cash account' USING ERRCODE = 'P0001', HINT = 'rule.finance_cash_account';
  END IF;
  INSERT INTO payments (legal_entity_id, direction, side, pay_date, party_kind, party_id, currency, amount, cash_account_id, reference, memo, created_by)
  VALUES (p_entity, p_direction, p_side, p_date, p_party_kind, p_party, upper(p_currency), p_amount, p_cash_account,
          nullif(btrim(p_reference), ''), nullif(btrim(p_memo), ''), gb.actor_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.record_payment(uuid, text, text, text, uuid, text, numeric, date, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.record_payment(uuid, text, text, text, uuid, text, numeric, date, uuid, text, text) TO gb_app;

-- confirm | discard | reverse
CREATE FUNCTION gb.payment_action(p_id uuid, p_version integer, p_action text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE p payments; ctrl uuid; v_no text; v_je uuid; v_rev uuid; lines jsonb; cash_dr boolean;
BEGIN
  SELECT * INTO p FROM payments WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', p.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF p.version <> p_version THEN RAISE EXCEPTION 'changed' USING ERRCODE = 'P0001', HINT = 'conflict.version', DETAIL = p.version::text; END IF;
  CASE p_action
    WHEN 'confirm' THEN
      IF NOT gb.ledger_can('ledger:post', p.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF p.status <> 'recorded' THEN RAISE EXCEPTION 'not recorded' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p.created_by = gb.actor_id() AND NOT gb.actor_is_owner() THEN
        RAISE EXCEPTION 'someone else confirms' USING ERRCODE = 'P0001', HINT = 'rule.ledger_self_approve';
      END IF;
      ctrl := gb.finance_control(p.legal_entity_id, p.side);
      v_no := gb.finance_next_number(p.legal_entity_id, CASE p.direction WHEN 'received' THEN 'RCPT' ELSE 'PAY' END, p.pay_date);
      cash_dr := p.direction = 'received';
      lines := jsonb_build_array(
        jsonb_build_object('accountId', p.cash_account_id, CASE WHEN cash_dr THEN 'debit' ELSE 'credit' END, p.amount::text, 'currency', p.currency, 'description', v_no),
        jsonb_build_object('accountId', ctrl, CASE WHEN cash_dr THEN 'credit' ELSE 'debit' END, p.amount::text, 'currency', p.currency,
                           'partyKind', p.party_kind, 'partyId', p.party_id, 'description', v_no));
      v_je := gb.finance_post_entry(p.legal_entity_id, p.pay_date, v_no || coalesce(' · ' || p.memo, ''), 'payment', p.id, p.created_by, gb.actor_id(), lines);
      UPDATE payments SET status = 'confirmed', number = v_no, journal_entry_id = v_je, confirmed_by = gb.actor_id(), confirmed_at = now(),
             version = version + 1 WHERE id = p_id;
    WHEN 'discard' THEN
      IF NOT gb.ledger_can('ledger:create', p.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF p.status <> 'recorded' THEN RAISE EXCEPTION 'only recorded' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      UPDATE payments SET status = 'discarded', reason = nullif(btrim(p_reason), ''), version = version + 1 WHERE id = p_id;
    WHEN 'reverse' THEN
      IF NOT gb.ledger_can('ledger:reverse', p.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
      IF p.status <> 'confirmed' THEN RAISE EXCEPTION 'only confirmed' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
      IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
      IF EXISTS (SELECT 1 FROM payment_allocations WHERE payment_id = p.id AND status = 'active') THEN
        RAISE EXCEPTION 'allocated' USING ERRCODE = 'P0001', HINT = 'rule.finance_has_settlements';
      END IF;
      v_rev := gb.journal_reverse_now(p.journal_entry_id, 'Reverse ' || p.number || ': ' || btrim(p_reason), NULL);
      UPDATE payments SET status = 'reversed', reverse_entry_id = v_rev, reason = btrim(p_reason), version = version + 1 WHERE id = p_id;
    ELSE RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023';
  END CASE;
END $$;
REVOKE ALL ON FUNCTION gb.payment_action(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.payment_action(uuid, integer, text, text) TO gb_app;

-- Which documents a payment may settle: money in settles invoices (receivable) and supplier credits (payable);
-- money out settles credit notes (a refund, receivable) and supplier bills (payable).
CREATE FUNCTION gb.allocate_payment(p_payment uuid, p_document uuid, p_amount numeric) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE p payments; d finance_documents; v_id uuid;
BEGIN
  SELECT * INTO p FROM payments WHERE id = p_payment FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', p.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO d FROM finance_documents WHERE id = p_document FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', d.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:post', p.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF p.status <> 'confirmed' OR d.status <> 'posted' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF d.legal_entity_id <> p.legal_entity_id OR d.party_kind <> p.party_kind OR d.party_id <> p.party_id OR d.currency <> p.currency
     OR d.side <> p.side OR d.credit_for IS NOT NULL
     OR NOT ((p.direction = 'received' AND d.kind IN ('sales_invoice', 'supplier_credit')) OR (p.direction = 'paid' AND d.kind IN ('credit_note', 'supplier_bill'))) THEN
    RAISE EXCEPTION 'does not match' USING ERRCODE = 'P0001', HINT = 'rule.finance_allocation_match';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount > gb.finance_doc_open(d.id) OR p_amount > gb.payment_unallocated(p.id) THEN
    RAISE EXCEPTION 'too much' USING ERRCODE = 'P0001', HINT = 'rule.finance_over_open';
  END IF;
  INSERT INTO payment_allocations (legal_entity_id, payment_id, document_id, amount, created_by)
  VALUES (p.legal_entity_id, p.id, d.id, p_amount, gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.allocate_payment(uuid, uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.allocate_payment(uuid, uuid, numeric) TO gb_app;

CREATE FUNCTION gb.reverse_allocation(p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE a payment_allocations;
BEGIN
  SELECT * INTO a FROM payment_allocations WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR NOT gb.ledger_can('ledger:view', a.legal_entity_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.ledger_can('ledger:reverse', a.legal_entity_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF a.status <> 'active' THEN RAISE EXCEPTION 'state' USING ERRCODE = 'P0001', HINT = 'rule.ledger_state'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 3 THEN RAISE EXCEPTION 'reason' USING ERRCODE = 'P0001', HINT = 'rule.ledger_reason'; END IF;
  UPDATE payment_allocations SET status = 'reversed', reversed_by = gb.actor_id(), reversed_at = now(), reason = btrim(p_reason) WHERE id = p_id;
END $$;
REVOKE ALL ON FUNCTION gb.reverse_allocation(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.reverse_allocation(uuid, text) TO gb_app;

-- A party's statement per currency and side: posted documents (by their sign) and confirmed payments, with what is still
-- open and what is unallocated. Computed, never stored.
CREATE FUNCTION gb.finance_party_summary(p_entity uuid, p_kind text, p_party uuid)
RETURNS TABLE (side text, currency text, documents numeric, credits numeric, received numeric, paid numeric, open_documents numeric,
               unallocated numeric, balance numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.ledger_can('ledger:view', p_entity) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
  WITH docs AS (
    SELECT d.side, d.currency,
           sum(CASE WHEN d.kind IN ('sales_invoice', 'supplier_bill') THEN d.total ELSE 0 END) AS documents,
           sum(CASE WHEN d.kind IN ('credit_note', 'supplier_credit') THEN d.total ELSE 0 END) AS credits,
           sum(gb.finance_doc_open(d.id)) AS open_docs
      FROM finance_documents d
     WHERE d.legal_entity_id = p_entity AND d.party_kind = p_kind AND d.party_id = p_party AND d.status = 'posted'
     GROUP BY d.side, d.currency),
  pays AS (
    SELECT p.side, p.currency,
           sum(CASE WHEN p.direction = 'received' THEN p.amount ELSE 0 END) AS received,
           sum(CASE WHEN p.direction = 'paid' THEN p.amount ELSE 0 END) AS paid,
           sum(gb.payment_unallocated(p.id)) AS unalloc
      FROM payments p
     WHERE p.legal_entity_id = p_entity AND p.party_kind = p_kind AND p.party_id = p_party AND p.status = 'confirmed'
     GROUP BY p.side, p.currency),
  keys AS (SELECT docs.side, docs.currency FROM docs UNION SELECT pays.side, pays.currency FROM pays)
  SELECT k.side, k.currency, coalesce(d.documents, 0), coalesce(d.credits, 0), coalesce(p.received, 0), coalesce(p.paid, 0),
         coalesce(d.open_docs, 0), coalesce(p.unalloc, 0),
         -- receivable: positive = the party owes the company; payable: positive = the company owes the party
         CASE WHEN k.side = 'receivable'
              THEN coalesce(d.documents, 0) - coalesce(d.credits, 0) - coalesce(p.received, 0) + coalesce(p.paid, 0)
              ELSE coalesce(d.documents, 0) - coalesce(d.credits, 0) - coalesce(p.paid, 0) + coalesce(p.received, 0) END
    FROM keys k LEFT JOIN docs d ON d.side = k.side AND d.currency = k.currency
                LEFT JOIN pays p ON p.side = k.side AND p.currency = k.currency
   ORDER BY k.side, k.currency;
END $$;
REVOKE ALL ON FUNCTION gb.finance_party_summary(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.finance_party_summary(uuid, text, uuid) TO gb_app;
