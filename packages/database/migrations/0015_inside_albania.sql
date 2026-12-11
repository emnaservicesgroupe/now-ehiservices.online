-- 0015_inside_albania: website requests from people living in Albania go to the configured Inside Albania handler (Amani),
-- by verified user id, never by display name (blueprint §07, C15, T06, T07).
--  * The route is decided on the server from the form choice; a residence that disagrees is flagged, never silently moved.
--  * No configured/active/permitted handler → the request is kept as "needs assignment" and raises an alert; it is never lost
--    and never given to a random person.
--  * The owner can move any request (Facebook, WhatsApp, staff entry) to Inside Albania; repeating it adds no history.
--  * Turning a request into a candidate happens once, by someone holding inquiry:convert who is not its own handler.

-- ───────────── trusted settings (owner-managed, read only through functions) ─────────────
CREATE TABLE system_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_settings FORCE ROW LEVEL SECURITY;
-- No grants to gb_app or gb_auth: the functions below are the only door.

CREATE OR REPLACE FUNCTION gb.is_owner_only(perm text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT perm IN ('reservation:approve', 'disclosure:approve', 'permission:manage', 'candidate:reassign', 'inquiry:assign')
$$;

-- The configured handler, if it can actually work: exists, active, and holds a valid grant that lets it see inquiries.
-- Returns (user id, department id, problem). problem is NULL when the handler is usable.
CREATE FUNCTION gb.inside_albania_handler() RETURNS TABLE (user_id uuid, department_id uuid, problem text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v jsonb; u uuid; d uuid;
BEGIN
  SELECT s.value INTO v FROM system_settings s WHERE s.key = 'inside_albania';
  u := nullif(v->>'handlerUserId', '')::uuid;
  d := nullif(v->>'departmentId', '')::uuid;
  IF u IS NULL THEN RETURN QUERY SELECT NULL::uuid, d, 'not_configured'; RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM users x WHERE x.id = u AND x.status = 'active') THEN
    RETURN QUERY SELECT u, d, 'user_inactive'; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users x WHERE x.id = u AND x.is_owner)
     AND NOT EXISTS (SELECT 1 FROM scope_grants g WHERE g.user_id = u AND gb.perm_covers(g.permission, 'inquiry:view')
                        AND g.scope_kind IN ('all', 'entity', 'assigned') AND gb.grant_valid(g.id)) THEN
    RETURN QUERY SELECT u, d, 'no_permission'; RETURN;
  END IF;
  RETURN QUERY SELECT u, d, NULL::text;
END $$;
REVOKE ALL ON FUNCTION gb.inside_albania_handler() FROM PUBLIC;

-- What the owner sees in the settings card. Empty for anyone else.
CREATE FUNCTION gb.inside_albania_settings() RETURNS TABLE (handler_user_id uuid, handler_name text, department_id uuid, problem text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT h.user_id, u.display_name, h.department_id, h.problem
    FROM gb.inside_albania_handler() h LEFT JOIN users u ON u.id = h.user_id
   WHERE gb.actor_is_owner()
$$;
REVOKE ALL ON FUNCTION gb.inside_albania_settings() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.inside_albania_settings() TO gb_app;

-- The handler's id, for the list filters of anyone who may read inquiries (an id, not a setting).
CREATE FUNCTION gb.inside_albania_handler_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT h.user_id FROM gb.inside_albania_handler() h WHERE gb.has_perm_any('inquiry:view')
$$;
REVOKE ALL ON FUNCTION gb.inside_albania_handler_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.inside_albania_handler_id() TO gb_app;

-- Department picker for the owner's settings card. Empty for anyone else.
CREATE FUNCTION gb.department_options() RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT d.id, d.name FROM departments d WHERE gb.actor_is_owner() ORDER BY d.name
$$;
REVOKE ALL ON FUNCTION gb.department_options() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.department_options() TO gb_app;

CREATE FUNCTION gb.set_inside_albania_handler(p_user uuid, p_department uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner changes this setting' USING ERRCODE = '42501'; END IF;
  IF p_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users x WHERE x.id = p_user AND x.status = 'active') THEN
    RAISE EXCEPTION 'staff member is not active' USING ERRCODE = 'P0001', HINT = 'rule.reassign_user_inactive';
  END IF;
  IF p_department IS NOT NULL AND NOT EXISTS (SELECT 1 FROM departments x WHERE x.id = p_department) THEN
    RAISE EXCEPTION 'unknown department' USING ERRCODE = 'P0001', HINT = 'rule.reassign_department';
  END IF;
  INSERT INTO system_settings (key, value, updated_by, updated_at)
  VALUES ('inside_albania', jsonb_build_object('handlerUserId', p_user, 'departmentId', p_department), gb.actor_id(), now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now();
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'settings.inside_albania_changed', 'setting', NULL,
          jsonb_build_object('handlerUserId', p_user, 'departmentId', p_department));
END $$;
REVOKE ALL ON FUNCTION gb.set_inside_albania_handler(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.set_inside_albania_handler(uuid, uuid) TO gb_app;

-- ───────────── inquiries: route, residence, assignment, conversion ─────────────
ALTER TABLE inquiries
  ADD COLUMN route             text NOT NULL DEFAULT 'general' CHECK (route IN ('inside_albania', 'abroad', 'general')),
  ADD COLUMN residence_country text CHECK (residence_country IS NULL OR char_length(residence_country) BETWEEN 2 AND 80),
  ADD COLUMN nationality       text CHECK (nationality IS NULL OR char_length(nationality) BETWEEN 2 AND 80),
  ADD COLUMN route_conflict    boolean NOT NULL DEFAULT false,
  ADD COLUMN assigned_user_id  uuid REFERENCES users(id),
  ADD COLUMN assignment_state  text NOT NULL DEFAULT 'not_applicable'
                               CHECK (assignment_state IN ('not_applicable', 'assigned', 'needs_assignment', 'failed')),
  ADD COLUMN approval_state    text NOT NULL DEFAULT 'pending' CHECK (approval_state IN ('pending', 'converted')),
  ADD COLUMN candidate_id      uuid UNIQUE REFERENCES candidates(id),
  ADD COLUMN converted_by      uuid REFERENCES users(id),
  ADD COLUMN converted_at      timestamptz,
  ADD CONSTRAINT inquiries_converted_has_candidate CHECK ((approval_state = 'converted') = (candidate_id IS NOT NULL));
ALTER TABLE inquiries DROP CONSTRAINT IF EXISTS inquiries_source_check;
ALTER TABLE inquiries ADD CONSTRAINT inquiries_source_check CHECK (source IN ('website', 'facebook', 'whatsapp', 'staff'));
UPDATE inquiries SET route = CASE interest WHEN 'albania_inside' THEN 'inside_albania'
                                           WHEN 'employer' THEN 'general' WHEN 'agency' THEN 'general' WHEN 'other' THEN 'general'
                                           ELSE 'abroad' END;
CREATE INDEX inquiries_route_idx ON inquiries (route, assignment_state, created_at DESC);

-- The handler sees and works the requests assigned to her through an 'assigned' grant; nobody else gains anything.
DROP POLICY inquiries_select ON inquiries;
DROP POLICY inquiries_update ON inquiries;
CREATE POLICY inquiries_select ON inquiries FOR SELECT TO gb_app
  USING (gb.has_scope('inquiry:view', legal_entity_id, NULL::uuid, assigned_user_id, NULL::uuid, NULL::uuid, id, 'inquiry'));
CREATE POLICY inquiries_update ON inquiries FOR UPDATE TO gb_app
  USING (gb.has_scope('inquiry:update', legal_entity_id, NULL::uuid, assigned_user_id, NULL::uuid, NULL::uuid, id, 'inquiry'))
  WITH CHECK (gb.has_scope('inquiry:update', legal_entity_id, NULL::uuid, assigned_user_id, NULL::uuid, NULL::uuid, id, 'inquiry'));
-- gb_app keeps UPDATE on the triage columns only (0003); route/assignment/conversion change only through the functions below.

-- Append-only history of every routing attempt, including failures.
CREATE TABLE inquiry_assignments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inquiry_id    uuid NOT NULL REFERENCES inquiries(id),
  outcome       text NOT NULL CHECK (outcome IN ('assigned', 'needs_assignment', 'failed')),
  problem       text,
  old_user_id   uuid REFERENCES users(id),
  new_user_id   uuid REFERENCES users(id),
  old_route     text NOT NULL,
  changed_by    uuid REFERENCES users(id),               -- NULL = the system, on submission
  changed_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inquiry_assignments_inquiry_idx ON inquiry_assignments (inquiry_id, changed_at DESC);
CREATE TRIGGER inquiry_assignments_no_update BEFORE UPDATE OR DELETE ON inquiry_assignments
  FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
ALTER TABLE inquiry_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE inquiry_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY inquiry_assignments_select ON inquiry_assignments FOR SELECT TO gb_app
  USING (EXISTS (SELECT 1 FROM inquiries i WHERE i.id = inquiry_id));
GRANT SELECT ON inquiry_assignments TO gb_app;

-- Route one request to the handler. Locks the row; returns the outcome. Never raises for a missing handler: the request is
-- kept with the failure recorded. A repeat that would change nothing returns 'assigned' and writes nothing.
CREATE FUNCTION gb.route_inside_albania(p_inquiry uuid, p_by uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries; h record; v_outcome text;
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'inquiry not found' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO h FROM gb.inside_albania_handler();
  IF h.problem IS NULL AND i.route = 'inside_albania' AND i.assignment_state = 'assigned' AND i.assigned_user_id = h.user_id THEN
    RETURN 'assigned';
  END IF;
  IF h.problem IS NULL THEN
    v_outcome := 'assigned';
    UPDATE inquiries SET route = 'inside_albania', assigned_user_id = h.user_id, assignment_state = 'assigned' WHERE id = p_inquiry;
  ELSE
    -- From the website the request waits for a person; an owner's move that cannot complete is a visible failure.
    v_outcome := CASE WHEN p_by IS NULL THEN 'needs_assignment' ELSE 'failed' END;
    IF i.assignment_state = v_outcome AND i.route = 'inside_albania' THEN RETURN v_outcome; END IF;
    UPDATE inquiries SET route = 'inside_albania', assignment_state = v_outcome WHERE id = p_inquiry;
  END IF;
  INSERT INTO inquiry_assignments (inquiry_id, outcome, problem, old_user_id, new_user_id, old_route, changed_by)
  VALUES (p_inquiry, v_outcome, h.problem, i.assigned_user_id,
          CASE WHEN v_outcome = 'assigned' THEN h.user_id ELSE i.assigned_user_id END, i.route, p_by);
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (p_by, 'inquiry.' || v_outcome, 'inquiry', p_inquiry,
          jsonb_build_object('problem', h.problem, 'from', i.assigned_user_id, 'to', h.user_id, 'oldRoute', i.route));
  RETURN v_outcome;
END $$;
REVOKE ALL ON FUNCTION gb.route_inside_albania(uuid, uuid) FROM PUBLIC;

-- The owner's "Assign to Inside Albania" button.
CREATE FUNCTION gb.assign_inside_albania(p_inquiry uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'only the owner assigns requests' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM inquiries WHERE id = p_inquiry AND approval_state = 'converted') THEN
    RAISE EXCEPTION 'already a candidate' USING ERRCODE = 'P0001', HINT = 'rule.inquiry_converted';
  END IF;
  RETURN gb.route_inside_albania(p_inquiry, gb.actor_id());
END $$;
REVOKE ALL ON FUNCTION gb.assign_inside_albania(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.assign_inside_albania(uuid) TO gb_app;

-- The website's single anonymous write path, now with residence and nationality kept apart and the route decided here.
DROP FUNCTION gb.submit_inquiry(text, text, text, text, text, text, text, text);
CREATE FUNCTION gb.submit_inquiry(
  p_interest text, p_full_name text, p_email text, p_phone text, p_country text, p_message text, p_locale text,
  p_consent_version text, p_residence_country text, p_nationality text
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_entity uuid; v_id uuid; v_route text; v_res text := nullif(btrim(p_residence_country), ''); v_conflict boolean;
BEGIN
  SELECT id INTO v_entity FROM legal_entities ORDER BY created_at, id LIMIT 1;
  IF v_entity IS NULL THEN RAISE EXCEPTION 'no legal entity configured' USING ERRCODE = 'P0002'; END IF;
  SELECT id INTO v_id FROM inquiries
   WHERE email = p_email AND interest = p_interest AND created_at > now() - interval '24 hours'
   ORDER BY created_at DESC LIMIT 1;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  v_route := CASE p_interest WHEN 'albania_inside' THEN 'inside_albania'
                             WHEN 'employer' THEN 'general' WHEN 'agency' THEN 'general' WHEN 'other' THEN 'general'
                             ELSE 'abroad' END;
  -- "Inside Albania" means where the person lives now, not nationality. Disagreement is flagged for review, nothing more.
  v_conflict := v_res IS NOT NULL AND v_route IN ('inside_albania', 'abroad')
                AND ((lower(v_res) IN ('albania', 'al', 'shqipëri', 'shqiperi', 'ألبانيا')) <> (v_route = 'inside_albania'));
  INSERT INTO inquiries (legal_entity_id, interest, full_name, email, phone, country, message, locale, consent_version, consent_at,
                         route, residence_country, nationality, route_conflict)
  VALUES (v_entity, p_interest, p_full_name, p_email, NULLIF(p_phone, ''), NULLIF(p_country, ''), NULLIF(p_message, ''), p_locale,
          p_consent_version, now(), v_route, v_res, nullif(btrim(p_nationality), ''), v_conflict)
  RETURNING id INTO v_id;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (NULL, 'inquiry.received', 'inquiry', v_id,
          jsonb_build_object('interest', p_interest, 'locale', p_locale, 'consent', p_consent_version, 'route', v_route));
  IF v_route = 'inside_albania' THEN PERFORM gb.route_inside_albania(v_id, NULL); END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION gb.submit_inquiry(text, text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.submit_inquiry(text, text, text, text, text, text, text, text, text, text) TO gb_app;

-- Approve a request into a candidate, exactly once (T07). Links an existing candidate the approver can see, or creates one.
-- The handler working the request does not approve it herself unless she is the owner.
CREATE FUNCTION gb.convert_inquiry(p_inquiry uuid, p_candidate uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE i inquiries; v_cand uuid; v_given text; v_family text; v_dept uuid; v_parts text[];
BEGIN
  SELECT * INTO i FROM inquiries WHERE id = p_inquiry FOR UPDATE;
  IF NOT FOUND OR NOT gb.has_scope('inquiry:view', i.legal_entity_id, NULL, i.assigned_user_id, NULL, NULL, i.id, 'inquiry') THEN
    RAISE EXCEPTION 'inquiry not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT gb.has_scope('inquiry:convert', i.legal_entity_id, NULL, NULL, NULL, NULL, i.id, 'inquiry')
     OR (i.assigned_user_id = gb.actor_id() AND NOT gb.actor_is_owner()) THEN
    RAISE EXCEPTION 'approval belongs to the office' USING ERRCODE = '42501';
  END IF;
  IF i.candidate_id IS NOT NULL THEN RETURN i.candidate_id; END IF;   -- a second or concurrent approval changes nothing
  IF p_candidate IS NOT NULL THEN
    SELECT c.id INTO v_cand FROM candidates c
     WHERE c.id = p_candidate AND c.merged_into IS NULL AND c.archived_at IS NULL
       AND gb.has_scope('candidate:view', c.legal_entity_id, c.department_id, c.assignee_user_id, c.owner_user_id, c.creator_user_id, c.id, 'candidate');
    IF v_cand IS NULL THEN RAISE EXCEPTION 'candidate not found' USING ERRCODE = 'P0001', HINT = 'rule.inquiry_candidate'; END IF;
    IF EXISTS (SELECT 1 FROM inquiries x WHERE x.candidate_id = v_cand) THEN
      RAISE EXCEPTION 'candidate already linked to another request' USING ERRCODE = 'P0001', HINT = 'rule.inquiry_candidate_linked';
    END IF;
  ELSE
    IF NOT gb.has_scope('candidate:create', i.legal_entity_id, NULL, NULL, NULL, gb.actor_id(), NULL, 'candidate') THEN
      RAISE EXCEPTION 'cannot create candidates' USING ERRCODE = '42501';
    END IF;
    v_parts := regexp_split_to_array(btrim(i.full_name), '\s+');
    IF array_length(v_parts, 1) > 1 THEN
      v_given := array_to_string(v_parts[1:array_length(v_parts, 1) - 1], ' ');
      v_family := v_parts[array_length(v_parts, 1)];
    ELSE
      v_given := v_parts[1]; v_family := v_parts[1];
    END IF;
    IF i.route = 'inside_albania' THEN SELECT h.department_id INTO v_dept FROM gb.inside_albania_handler() h; END IF;
    INSERT INTO candidates (legal_entity_id, file_no, given_names, family_name, department_id, creator_user_id, owner_user_id, assignee_user_id)
    VALUES (i.legal_entity_id, gb.next_file_no(i.legal_entity_id), v_given, v_family, v_dept, gb.actor_id(), gb.actor_id(),
            CASE WHEN i.assignment_state = 'assigned' THEN i.assigned_user_id END)
    RETURNING id INTO v_cand;
    INSERT INTO candidate_contacts (candidate_id, kind, value_raw, is_primary, creator_user_id)
    VALUES (v_cand, 'email', i.email::text, true, gb.actor_id());
    IF i.phone IS NOT NULL THEN
      BEGIN
        INSERT INTO candidate_contacts (candidate_id, kind, value_raw, is_primary, creator_user_id)
        VALUES (v_cand, 'phone', i.phone, true, gb.actor_id());
      EXCEPTION WHEN OTHERS THEN NULL;  -- an odd number stays on the request
      END;
    END IF;
  END IF;
  UPDATE inquiries SET approval_state = 'converted', candidate_id = v_cand, converted_by = gb.actor_id(), converted_at = now()
   WHERE id = p_inquiry;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'inquiry.converted', 'inquiry', p_inquiry,
          jsonb_build_object('candidateId', v_cand, 'linkedExisting', p_candidate IS NOT NULL));
  RETURN v_cand;
END $$;
REVOKE ALL ON FUNCTION gb.convert_inquiry(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.convert_inquiry(uuid, uuid) TO gb_app;
