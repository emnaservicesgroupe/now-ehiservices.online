-- Candidate tracking portal (owner list 2026-12-11 item 12, blueprint §9-14 "tracking number").
-- Staff send the candidate a private link. Without logging in, the candidate sees where their file stands: the employer
-- procedure (applied ... visa received, travelled), each service request with what was paid and what is left, and the
-- documents still missing. Only the SHA-256 of the link is stored; one live link per candidate (a new one replaces the
-- old); links expire and can be revoked; every opening is logged. Money is shown only for requests the candidate pays
-- (an agency's price is the agency's business).

CREATE TABLE candidate_tracking_links (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  uuid NOT NULL REFERENCES candidates(id),
  token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES users(id),
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '366 days')
);
CREATE UNIQUE INDEX candidate_tracking_links_one_live ON candidate_tracking_links (candidate_id) WHERE revoked_at IS NULL;
CREATE TRIGGER candidate_tracking_links_no_delete BEFORE DELETE ON candidate_tracking_links FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_tracking_links_no_truncate BEFORE TRUNCATE ON candidate_tracking_links FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_tracking_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_tracking_links FORCE ROW LEVEL SECURITY;

CREATE TABLE candidate_tracking_views (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id   uuid NOT NULL REFERENCES candidate_tracking_links(id),
  viewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX candidate_tracking_views_link_idx ON candidate_tracking_views (link_id, viewed_at DESC);
CREATE TRIGGER candidate_tracking_views_append_only BEFORE UPDATE OR DELETE ON candidate_tracking_views FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER candidate_tracking_views_no_truncate BEFORE TRUNCATE ON candidate_tracking_views FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE candidate_tracking_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_tracking_views FORCE ROW LEVEL SECURITY;

-- ── staff side ────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION gb.issue_tracking_link(p_candidate uuid, p_token_hash text, p_days integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c candidates; v_until timestamptz;
BEGIN
  SELECT * INTO c FROM candidates WHERE id = p_candidate;
  IF NOT FOUND OR c.merged_into IS NOT NULL OR NOT gb.candidate_scope('candidate:update', p_candidate) THEN
    RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002';
  END IF;
  IF c.archived_at IS NOT NULL THEN RAISE EXCEPTION 'archived' USING ERRCODE = 'P0001', HINT = 'rule.candidate_archived'; END IF;
  IF p_days IS NULL OR p_days < 1 OR p_days > 365 THEN RAISE EXCEPTION 'days' USING ERRCODE = 'P0001', HINT = 'rule.tracking_days'; END IF;
  UPDATE candidate_tracking_links SET revoked_at = now(), revoked_by = gb.actor_id() WHERE candidate_id = p_candidate AND revoked_at IS NULL;
  v_until := now() + make_interval(days => p_days);
  INSERT INTO candidate_tracking_links (candidate_id, token_hash, created_by, expires_at) VALUES (p_candidate, p_token_hash, gb.actor_id(), v_until);
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'candidate.tracking_link_issued', 'candidate', p_candidate, jsonb_build_object('days', p_days));
  RETURN v_until;
END $$;

CREATE FUNCTION gb.revoke_tracking_link(p_candidate uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.candidate_scope('candidate:update', p_candidate) THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE candidate_tracking_links SET revoked_at = now(), revoked_by = gb.actor_id() WHERE candidate_id = p_candidate AND revoked_at IS NULL;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'candidate.tracking_link_revoked', 'candidate', p_candidate, '{}'::jsonb);
END $$;

-- The current link of a candidate, for the staff card (never the link itself).
CREATE FUNCTION gb.tracking_link_info(p_candidate uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN NOT gb.candidate_scope('candidate:view', p_candidate) THEN NULL ELSE (
    SELECT jsonb_build_object('createdAt', l.created_at, 'expiresAt', l.expires_at, 'expired', l.expires_at <= now(),
             'createdByName', (SELECT u.display_name FROM users u WHERE u.id = l.created_by),
             'views', (SELECT count(*) FROM candidate_tracking_views v WHERE v.link_id = l.id),
             'lastViewedAt', (SELECT max(v.viewed_at) FROM candidate_tracking_views v WHERE v.link_id = l.id))
      FROM candidate_tracking_links l WHERE l.candidate_id = p_candidate AND l.revoked_at IS NULL) END
$$;

-- ── the candidate's page (no login: the secret link is the key) ───────────────────────────────────────────────────────
-- NULL for an unknown, expired or revoked link (all look the same); each successful opening is logged.
CREATE FUNCTION gb.open_tracking(p_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE l candidate_tracking_links; c candidates; v_out jsonb;
BEGIN
  SELECT * INTO l FROM candidate_tracking_links WHERE token_hash = p_token_hash AND revoked_at IS NULL AND expires_at > now();
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO c FROM candidates WHERE id = l.candidate_id;
  IF c.archived_at IS NOT NULL OR c.merged_into IS NOT NULL THEN RETURN NULL; END IF;
  INSERT INTO candidate_tracking_views (link_id) VALUES (l.id);
  SELECT jsonb_build_object(
    'company', (SELECT le.name FROM legal_entities le WHERE le.id = c.legal_entity_id),
    'fileNo', c.file_no, 'givenNames', c.given_names, 'destinationCountry', c.destination_country, 'expiresAt', l.expires_at,
    'applications', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'employer', e.name, 'position', a.position, 'status', a.status, 'since', a.status_changed_at) ORDER BY a.is_primary DESC, a.status_changed_at DESC)
      FROM employer_applications a JOIN employers e ON e.id = a.employer_id
     WHERE a.candidate_id = c.id AND a.status NOT IN ('withdrawn', 'cancelled')), '[]'::jsonb),
    'services', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'number', o.number, 'name', s.name, 'country', s.country, 'paidBy', o.payer_kind,
        'money', CASE WHEN o.payer_kind <> 'candidate' THEN NULL ELSE (
          SELECT jsonb_build_object('price', o.agreed_price, 'currency', o.currency, 'paid', m.confirmed, 'waiting', m.pending,
                                    'remaining', greatest(o.agreed_price - m.confirmed, 0.00), 'paidInFull', m.confirmed >= o.agreed_price)
            FROM (SELECT coalesce(sum(CASE WHEN p.status = 'confirmed' THEN (CASE p.direction WHEN 'received' THEN p.amount ELSE -p.amount END) END), 0.00) AS confirmed,
                         coalesce(sum(CASE WHEN p.status = 'recorded' AND p.direction = 'received' THEN p.amount END), 0.00) AS pending
                    FROM payments p WHERE p.service_order_id = o.id) m) END,
        'documents', coalesce((SELECT jsonb_agg(jsonb_build_object('label', r.label, 'optional', r.optional, 'status',
            CASE
              WHEN r.doc_kind = 'photo' THEN CASE WHEN EXISTS (SELECT 1 FROM candidate_photos ph WHERE ph.candidate_id = c.id) THEN 'received' ELSE 'missing' END
              WHEN r.doc_kind IS NOT NULL THEN coalesce((
                SELECT CASE WHEN rv.status = 'rejected' THEN 'rejected' WHEN d.expires_on < current_date THEN 'expired' ELSE 'received' END
                  FROM candidate_documents d
                  LEFT JOIN LATERAL (SELECT x.status FROM candidate_document_reviews x WHERE x.document_id = d.id ORDER BY x.reviewed_at DESC, x.id DESC LIMIT 1) rv ON true
                 WHERE d.candidate_id = c.id AND d.kind = r.doc_kind ORDER BY d.version_no DESC LIMIT 1), 'missing')
              ELSE CASE WHEN (SELECT k.received FROM required_document_checks k WHERE k.service_order_id = o.id AND k.item_id = r.id
                               ORDER BY k.checked_at DESC, k.id DESC LIMIT 1) THEN 'received' ELSE 'missing' END
            END) ORDER BY r.position, r.label)
          FROM service_required_documents r WHERE r.service_id = o.service_id AND r.active), '[]'::jsonb)
      ) ORDER BY o.created_at)
      FROM service_orders o JOIN services s ON s.id = o.service_id
     WHERE o.candidate_id = c.id AND o.status = 'submitted'), '[]'::jsonb)
  ) INTO v_out;
  RETURN v_out;
END $$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.issue_tracking_link(uuid,text,integer)', 'gb.revoke_tracking_link(uuid)',
                           'gb.tracking_link_info(uuid)', 'gb.open_tracking(text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
