-- 0030_required_documents: the documents each service needs (owner list per service, e.g. Work Inside Albania), what is still
-- missing on each service request, and the reminders staff sent to candidates (item 8 of the owner's 2026-12-11 list).
-- A required item is either a document kind (found in candidate_documents), the candidate photo, or a thing checked by hand
-- (videos, which are not uploaded here). Nothing is ever edited in place: checks and reminders are history.

CREATE TABLE service_required_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id  uuid NOT NULL REFERENCES services(id),
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 2 AND 120),
  doc_kind    text CHECK (doc_kind IS NULL OR doc_kind IN ('photo','passport_scan','visa','residence_permit','national_id','driving_licence','cv',
                 'birth_certificate','diploma','experience_certificate','professional_certificate','employment_contract','insurance','other')),
  optional    boolean NOT NULL DEFAULT false,      -- "if any": shown, never counted as missing
  position    integer NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  version     integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX service_required_documents_label_uq ON service_required_documents (service_id, lower(btrim(label))) WHERE active;
ALTER TABLE service_required_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_required_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY service_required_documents_select ON service_required_documents FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM services s WHERE s.id = service_id));   -- the services policy applies inside
GRANT SELECT ON service_required_documents TO gb_app;

-- Items checked by hand (e.g. "work video received"): the latest row per request and item is its state.
CREATE TABLE required_document_checks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_order_id uuid NOT NULL REFERENCES service_orders(id),
  item_id          uuid NOT NULL REFERENCES service_required_documents(id),
  received         boolean NOT NULL,
  note             text CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 300),
  checked_by       uuid NOT NULL REFERENCES users(id),
  checked_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX required_document_checks_idx ON required_document_checks (service_order_id, item_id, checked_at DESC, id DESC);
CREATE TRIGGER required_document_checks_no_update BEFORE UPDATE OR DELETE ON required_document_checks FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER required_document_checks_no_truncate BEFORE TRUNCATE ON required_document_checks FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE required_document_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE required_document_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY required_document_checks_select ON required_document_checks FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM service_orders o WHERE o.id = service_order_id));
GRANT SELECT ON required_document_checks TO gb_app;

-- Reminders staff sent from their own WhatsApp or e-mail (the CRM prepares the message; no provider is connected yet).
CREATE TABLE document_reminders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_order_id uuid NOT NULL REFERENCES service_orders(id),
  channel          text NOT NULL CHECK (channel IN ('whatsapp', 'email')),
  items            jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 30),
  sent_by          uuid NOT NULL REFERENCES users(id),
  sent_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_reminders_idx ON document_reminders (service_order_id, sent_at DESC);
CREATE TRIGGER document_reminders_no_update BEFORE UPDATE OR DELETE ON document_reminders FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER document_reminders_no_truncate BEFORE TRUNCATE ON document_reminders FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE document_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY document_reminders_select ON document_reminders FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM service_orders o WHERE o.id = service_order_id));
GRANT SELECT ON document_reminders TO gb_app;

-- ── owner: the list per service ─────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.set_required_document(p_service uuid, p_id uuid, p jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_id uuid := p_id; v_kind text := nullif(p->>'docKind', '');
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM services WHERE id = p_service) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  BEGIN
    IF v_id IS NULL THEN
      INSERT INTO service_required_documents (service_id, label, doc_kind, optional, position, created_by)
      VALUES (p_service, btrim(p->>'label'), v_kind, coalesce((p->>'optional')::boolean, false),
              coalesce((p->>'position')::int, (SELECT coalesce(max(position), 0) + 1 FROM service_required_documents WHERE service_id = p_service)),
              gb.actor_id())
      RETURNING id INTO v_id;
    ELSE
      UPDATE service_required_documents
         SET label = btrim(p->>'label'), doc_kind = v_kind, optional = coalesce((p->>'optional')::boolean, optional),
             position = coalesce((p->>'position')::int, position), active = coalesce((p->>'active')::boolean, active), version = version + 1
       WHERE id = v_id AND service_id = p_service;
      IF NOT FOUND THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'duplicate' USING ERRCODE = 'P0001', HINT = 'rule.required_doc_duplicate';
  END;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.set_required_document(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_required_document(uuid, uuid, jsonb) TO gb_app;

-- ── status of each required item on one service request ─────────────────────────────────────────────────────────────
-- Only the status is computed here (SECURITY DEFINER), never a document's content: someone without document:view still
-- learns "CV: received" for a candidate they may see, which is what chasing missing papers needs.
CREATE FUNCTION gb.order_document_status(p_order uuid)
RETURNS TABLE (item_id uuid, label text, doc_kind text, optional boolean, "position" integer, status text, checked_at timestamptz, checked_by text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  WITH o AS (SELECT * FROM service_orders WHERE id = p_order AND gb.candidate_scope('candidate:view', candidate_id))
  SELECT r.id, r.label, r.doc_kind, r.optional, r.position,
    CASE
      WHEN r.doc_kind = 'photo' THEN CASE WHEN EXISTS (SELECT 1 FROM candidate_photos ph WHERE ph.candidate_id = o.candidate_id) THEN 'received' ELSE 'missing' END
      WHEN r.doc_kind IS NOT NULL THEN coalesce((
        SELECT CASE WHEN rv.status = 'rejected' THEN 'rejected' WHEN d.expires_on < current_date THEN 'expired' ELSE 'received' END
          FROM candidate_documents d
          LEFT JOIN LATERAL (SELECT status FROM candidate_document_reviews x WHERE x.document_id = d.id ORDER BY x.reviewed_at DESC, x.id DESC LIMIT 1) rv ON true
         WHERE d.candidate_id = o.candidate_id AND d.kind = r.doc_kind ORDER BY d.version_no DESC LIMIT 1), 'missing')
      ELSE CASE WHEN c.received THEN 'received' ELSE 'missing' END
    END,
    c.checked_at, u.display_name
  FROM o JOIN service_required_documents r ON r.service_id = o.service_id AND r.active
  LEFT JOIN LATERAL (SELECT k.received, k.checked_at, k.checked_by FROM required_document_checks k
                      WHERE k.service_order_id = o.id AND k.item_id = r.id ORDER BY k.checked_at DESC, k.id DESC LIMIT 1) c ON r.doc_kind IS NULL
  LEFT JOIN users u ON u.id = c.checked_by
  ORDER BY r.position, r.label
$$;
REVOKE ALL ON FUNCTION gb.order_document_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.order_document_status(uuid) TO gb_app;

CREATE FUNCTION gb.check_required_document(p_order uuid, p_item uuid, p_received boolean, p_note text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; v_id uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', o.candidate_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', o.candidate_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM service_required_documents WHERE id = p_item AND service_id = o.service_id AND active AND doc_kind IS NULL) THEN
    RAISE EXCEPTION 'not a hand-checked item' USING ERRCODE = 'P0001', HINT = 'rule.required_doc_not_manual';
  END IF;
  INSERT INTO required_document_checks (service_order_id, item_id, received, note, checked_by)
  VALUES (p_order, p_item, p_received, nullif(btrim(p_note), ''), gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.check_required_document(uuid, uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.check_required_document(uuid, uuid, boolean, text) TO gb_app;

CREATE FUNCTION gb.log_document_reminder(p_order uuid, p_channel text, p_items jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o service_orders; v_id uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order;
  IF NOT FOUND OR NOT gb.candidate_scope('candidate:view', o.candidate_id) THEN RAISE EXCEPTION 'not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT gb.candidate_scope('candidate:update', o.candidate_id) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501'; END IF;
  INSERT INTO document_reminders (service_order_id, channel, items, sent_by) VALUES (p_order, p_channel, p_items, gb.actor_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.log_document_reminder(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.log_document_reminder(uuid, text, jsonb) TO gb_app;

-- ── every open request that still misses something (the "missing documents" page) ───────────────────────────────────
CREATE FUNCTION gb.missing_documents_overview(p_entity uuid, p_service uuid)
RETURNS TABLE (order_id uuid, order_number text, candidate_id uuid, file_no text, candidate_name text, service_id uuid, service_name text,
               missing text[], last_reminder_at timestamptz, whatsapp text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT o.id, o.number, c.id, c.file_no, c.given_names || ' ' || c.family_name, s.id, s.name,
         m.labels,
         (SELECT max(r.sent_at) FROM document_reminders r WHERE r.service_order_id = o.id),
         (SELECT k.value_raw FROM candidate_contacts k WHERE k.candidate_id = c.id AND k.archived_at IS NULL AND k.kind IN ('whatsapp','phone')
           ORDER BY (k.kind = 'whatsapp') DESC, k.is_primary DESC, k.created_at LIMIT 1),
         (SELECT k.value_raw FROM candidate_contacts k WHERE k.candidate_id = c.id AND k.archived_at IS NULL AND k.kind = 'email'
           ORDER BY k.is_primary DESC, k.created_at LIMIT 1)
    FROM service_orders o
    JOIN candidates c ON c.id = o.candidate_id
    JOIN services s ON s.id = o.service_id
    CROSS JOIN LATERAL (SELECT array_agg(x.label ORDER BY x.position, x.label) AS labels
                          FROM gb.order_document_status(o.id) x WHERE NOT x.optional AND x.status <> 'received') m
   WHERE o.legal_entity_id = p_entity AND o.status <> 'cancelled' AND c.archived_at IS NULL
     AND (p_service IS NULL OR o.service_id = p_service)
     AND gb.candidate_scope('candidate:view', o.candidate_id)
     AND m.labels IS NOT NULL
   ORDER BY o.created_at
   LIMIT 500
$$;
REVOKE ALL ON FUNCTION gb.missing_documents_overview(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.missing_documents_overview(uuid, uuid) TO gb_app;
