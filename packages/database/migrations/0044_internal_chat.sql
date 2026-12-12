-- 0044_internal_chat: staff-to-staff chat (direct and group) with attachments, read receipts and search. Additive.
--
-- Rules, all enforced here (not by the screen):
--   * only members of a conversation can see it, its members, its messages or its attachments (row-level security through
--     gb.chat_is_member); not even the owner reads other people's conversations;
--   * nothing is written directly: every change goes through a checked function (membership, permission chat:use, group limits);
--   * two people have exactly one direct conversation; a group has a title and 2-50 active members, and only its admins add or remove members
--     (anyone may leave);
--   * a sender can delete their own message (the text and the file become unreachable); nobody can edit one;
--   * a person who left (or was removed) sees nothing from then on; history before they left stays with the others;
--   * read receipts: each member's last_read_at; a message is "seen" by those whose last_read_at is later than it.
-- Permissions: chat:use (any chat), chat:group (create groups). The owner has both through *:*.

CREATE FUNCTION gb.chat_user_ok(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND u.status = 'active'
    AND (u.is_owner OR EXISTS (SELECT 1 FROM scope_grants g WHERE g.user_id = u.id AND gb.perm_covers(g.permission, 'chat:use') AND gb.grant_valid(g.id))))
$$;

CREATE TABLE chat_conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  kind            text NOT NULL CHECK (kind IN ('direct', 'group')),
  title           text,
  direct_key      text,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  CHECK ((kind = 'group' AND title IS NOT NULL AND char_length(btrim(title)) BETWEEN 2 AND 80 AND direct_key IS NULL)
      OR (kind = 'direct' AND title IS NULL AND direct_key IS NOT NULL))
);
CREATE UNIQUE INDEX chat_direct_unique ON chat_conversations (direct_key) WHERE direct_key IS NOT NULL;

CREATE TABLE chat_members (
  conversation_id uuid NOT NULL REFERENCES chat_conversations(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  role            text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  joined_at       timestamptz NOT NULL DEFAULT now(),
  left_at         timestamptz,
  last_read_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX chat_members_user_idx ON chat_members (user_id) WHERE left_at IS NULL;

CREATE TABLE chat_attachments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES chat_conversations(id),
  uploaded_by     uuid NOT NULL REFERENCES users(id),
  content_type    text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  byte_size       integer NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  sha256          text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  original_name   text NOT NULL CHECK (char_length(original_name) BETWEEN 1 AND 200),
  data            bytea NOT NULL,
  scan_result     text CHECK (scan_result IS NULL OR scan_result = 'clean'),
  scan_engine     text,
  uploaded_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = byte_size)
);
CREATE INDEX chat_attachments_conv_idx ON chat_attachments (conversation_id);

CREATE TABLE chat_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  conversation_id uuid NOT NULL REFERENCES chat_conversations(id),
  sender_id       uuid NOT NULL REFERENCES users(id),
  body            text NOT NULL DEFAULT '' CHECK (char_length(body) <= 4000),
  attachment_id   uuid REFERENCES chat_attachments(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (deleted_at IS NOT NULL OR btrim(body) <> '' OR attachment_id IS NOT NULL)
);
CREATE INDEX chat_messages_conv_idx ON chat_messages (conversation_id, seq DESC);

-- No editing, no deleting, no truncating, except the one allowed change below (the sender withdraws their own message).
CREATE FUNCTION gb.chat_messages_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'chat messages are never deleted' USING ERRCODE = '42501'; END IF;
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.body = '' AND NEW.attachment_id IS NULL
     AND NEW.id = OLD.id AND NEW.seq = OLD.seq AND NEW.conversation_id = OLD.conversation_id AND NEW.sender_id = OLD.sender_id AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'chat messages cannot be edited' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER chat_messages_guard BEFORE UPDATE OR DELETE ON chat_messages FOR EACH ROW EXECUTE FUNCTION gb.chat_messages_guard();
CREATE TRIGGER chat_messages_no_truncate BEFORE TRUNCATE ON chat_messages FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER chat_attachments_no_update BEFORE UPDATE OR DELETE ON chat_attachments FOR EACH ROW EXECUTE FUNCTION gb.deny_mutation();
CREATE TRIGGER chat_attachments_no_truncate BEFORE TRUNCATE ON chat_attachments FOR EACH STATEMENT EXECUTE FUNCTION gb.deny_mutation();

-- Membership test as a SECURITY DEFINER function: policies on chat_members cannot refer to chat_members directly (recursion).
CREATE FUNCTION gb.chat_is_member(p_conversation uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT gb.actor_active() AND EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = p_conversation AND m.user_id = gb.actor_id() AND m.left_at IS NULL)
$$;

ALTER TABLE chat_conversations ENABLE ROW LEVEL SECURITY; ALTER TABLE chat_conversations FORCE ROW LEVEL SECURITY;
ALTER TABLE chat_members       ENABLE ROW LEVEL SECURITY; ALTER TABLE chat_members       FORCE ROW LEVEL SECURITY;
ALTER TABLE chat_messages      ENABLE ROW LEVEL SECURITY; ALTER TABLE chat_messages      FORCE ROW LEVEL SECURITY;
ALTER TABLE chat_attachments   ENABLE ROW LEVEL SECURITY; ALTER TABLE chat_attachments   FORCE ROW LEVEL SECURITY;
CREATE POLICY chat_conversations_select ON chat_conversations FOR SELECT TO gb_app USING (gb.chat_is_member(id));
CREATE POLICY chat_members_select       ON chat_members       FOR SELECT TO gb_app USING (gb.chat_is_member(conversation_id));
CREATE POLICY chat_messages_select      ON chat_messages      FOR SELECT TO gb_app USING (gb.chat_is_member(conversation_id));
-- A file is reachable only while a message of the conversation still carries it.
CREATE POLICY chat_attachments_select   ON chat_attachments   FOR SELECT TO gb_app
  USING (gb.chat_is_member(conversation_id) AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.attachment_id = chat_attachments.id AND m.deleted_at IS NULL));
GRANT SELECT ON chat_conversations, chat_members, chat_messages, chat_attachments TO gb_app;   -- writes: functions only

-- ───────────────────────── functions ─────────────────────────
CREATE FUNCTION gb.chat_people() RETURNS TABLE (id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT u.id, u.display_name FROM users u
   WHERE gb.chat_user_ok(gb.actor_id()) AND gb.chat_user_ok(u.id) AND u.id <> gb.actor_id() ORDER BY lower(u.display_name), u.id
$$;

CREATE FUNCTION gb.chat_open_direct(p_other uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE me uuid := gb.actor_id(); v_key text; v_id uuid; v_entity uuid;
BEGIN
  IF me IS NULL OR NOT gb.chat_user_ok(me) THEN RAISE EXCEPTION 'chat not allowed' USING ERRCODE = '42501'; END IF;
  IF p_other IS NULL OR p_other = me OR NOT gb.chat_user_ok(p_other) THEN RAISE EXCEPTION 'person not available' USING ERRCODE = 'P0001', HINT = 'rule.chat_person'; END IF;
  v_key := least(me::text, p_other::text) || ':' || greatest(me::text, p_other::text);
  SELECT id INTO v_id FROM chat_conversations WHERE direct_key = v_key;
  IF v_id IS NOT NULL THEN
    UPDATE chat_members SET left_at = NULL WHERE conversation_id = v_id AND user_id = me AND left_at IS NOT NULL;   -- rejoining your own direct chat
    RETURN v_id;
  END IF;
  SELECT id INTO v_entity FROM legal_entities ORDER BY created_at, id LIMIT 1;
  INSERT INTO chat_conversations (legal_entity_id, kind, direct_key, created_by) VALUES (v_entity, 'direct', v_key, me) RETURNING id INTO v_id;
  INSERT INTO chat_members (conversation_id, user_id, role) VALUES (v_id, me, 'member'), (v_id, p_other, 'member');
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail) VALUES (me, 'chat.direct_opened', 'chat', v_id, '{}'::jsonb);
  RETURN v_id;
END $$;

CREATE FUNCTION gb.chat_create_group(p_title text, p_members uuid[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE me uuid := gb.actor_id(); v_id uuid; v_entity uuid; v_all uuid[]; m uuid;
BEGIN
  IF me IS NULL OR NOT gb.chat_user_ok(me) OR NOT gb.has_perm_any('chat:group') THEN RAISE EXCEPTION 'groups not allowed' USING ERRCODE = '42501'; END IF;
  IF p_title IS NULL OR char_length(btrim(p_title)) NOT BETWEEN 2 AND 80 THEN RAISE EXCEPTION 'title' USING ERRCODE = 'P0001', HINT = 'rule.chat_title'; END IF;
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_all FROM unnest(coalesce(p_members, '{}') || me) AS x;
  IF cardinality(v_all) < 2 OR cardinality(v_all) > 50 THEN RAISE EXCEPTION 'members' USING ERRCODE = 'P0001', HINT = 'rule.chat_members'; END IF;
  FOREACH m IN ARRAY v_all LOOP
    IF NOT gb.chat_user_ok(m) THEN RAISE EXCEPTION 'person not available' USING ERRCODE = 'P0001', HINT = 'rule.chat_person'; END IF;
  END LOOP;
  SELECT id INTO v_entity FROM legal_entities ORDER BY created_at, id LIMIT 1;
  INSERT INTO chat_conversations (legal_entity_id, kind, title, created_by) VALUES (v_entity, 'group', btrim(p_title), me) RETURNING id INTO v_id;
  FOREACH m IN ARRAY v_all LOOP
    INSERT INTO chat_members (conversation_id, user_id, role) VALUES (v_id, m, CASE WHEN m = me THEN 'admin' ELSE 'member' END);
  END LOOP;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (me, 'chat.group_created', 'chat', v_id, jsonb_build_object('members', cardinality(v_all)));
  RETURN v_id;
END $$;

-- Group administration: admins add members; admins remove others; anyone may leave. Direct chats cannot be changed.
CREATE FUNCTION gb.chat_set_member(p_conversation uuid, p_user uuid, p_present boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE me uuid := gb.actor_id(); c chat_conversations; my chat_members; v_n integer;
BEGIN
  SELECT * INTO c FROM chat_conversations WHERE id = p_conversation;
  SELECT * INTO my FROM chat_members WHERE conversation_id = p_conversation AND user_id = me AND left_at IS NULL;
  IF NOT FOUND OR c.id IS NULL THEN RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'P0002'; END IF;
  IF c.kind <> 'group' THEN RAISE EXCEPTION 'direct' USING ERRCODE = 'P0001', HINT = 'rule.chat_direct_fixed'; END IF;
  IF p_present THEN
    IF my.role <> 'admin' THEN RAISE EXCEPTION 'admins only' USING ERRCODE = '42501'; END IF;
    IF NOT gb.chat_user_ok(p_user) THEN RAISE EXCEPTION 'person not available' USING ERRCODE = 'P0001', HINT = 'rule.chat_person'; END IF;
    SELECT count(*) INTO v_n FROM chat_members WHERE conversation_id = p_conversation AND left_at IS NULL;
    IF v_n >= 50 THEN RAISE EXCEPTION 'members' USING ERRCODE = 'P0001', HINT = 'rule.chat_members'; END IF;
    INSERT INTO chat_members (conversation_id, user_id) VALUES (p_conversation, p_user)
    ON CONFLICT (conversation_id, user_id) DO UPDATE SET left_at = NULL, joined_at = now(), last_read_at = now() WHERE chat_members.left_at IS NOT NULL;
  ELSE
    IF p_user <> me AND my.role <> 'admin' THEN RAISE EXCEPTION 'admins only' USING ERRCODE = '42501'; END IF;
    UPDATE chat_members SET left_at = now() WHERE conversation_id = p_conversation AND user_id = p_user AND left_at IS NULL;
  END IF;
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (me, CASE WHEN p_present THEN 'chat.member_added' ELSE 'chat.member_removed' END, 'chat', p_conversation, jsonb_build_object('user', p_user));
END $$;

CREATE FUNCTION gb.chat_add_attachment(p_conversation uuid, p_type text, p_name text, p_sha text, p_data bytea, p_scan_engine text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE me uuid := gb.actor_id(); v_id uuid;
BEGIN
  IF me IS NULL OR NOT gb.chat_user_ok(me) OR NOT gb.chat_is_member(p_conversation) THEN RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'P0002'; END IF;
  INSERT INTO chat_attachments (conversation_id, uploaded_by, content_type, byte_size, sha256, original_name, data, scan_result, scan_engine)
  VALUES (p_conversation, me, p_type, octet_length(p_data), p_sha, p_name, p_data, CASE WHEN p_scan_engine IS NULL THEN NULL ELSE 'clean' END, p_scan_engine)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE FUNCTION gb.chat_post(p_conversation uuid, p_body text, p_attachment uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE me uuid := gb.actor_id(); v_id uuid; v_body text := coalesce(btrim(p_body), '');
BEGIN
  IF me IS NULL OR NOT gb.chat_user_ok(me) OR NOT gb.chat_is_member(p_conversation) THEN RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'P0002'; END IF;
  IF v_body = '' AND p_attachment IS NULL THEN RAISE EXCEPTION 'empty' USING ERRCODE = 'P0001', HINT = 'rule.chat_empty'; END IF;
  IF char_length(v_body) > 4000 THEN RAISE EXCEPTION 'too long' USING ERRCODE = 'P0001', HINT = 'rule.chat_too_long'; END IF;
  IF p_attachment IS NOT NULL AND NOT EXISTS (SELECT 1 FROM chat_attachments a WHERE a.id = p_attachment AND a.conversation_id = p_conversation AND a.uploaded_by = me) THEN
    RAISE EXCEPTION 'attachment' USING ERRCODE = 'P0001', HINT = 'rule.chat_attachment';
  END IF;
  INSERT INTO chat_messages (conversation_id, sender_id, body, attachment_id) VALUES (p_conversation, me, v_body, p_attachment) RETURNING id INTO v_id;
  UPDATE chat_conversations SET last_message_at = now() WHERE id = p_conversation;
  UPDATE chat_members SET last_read_at = now() WHERE conversation_id = p_conversation AND user_id = me;   -- what you wrote, you have read
  RETURN v_id;
END $$;

CREATE FUNCTION gb.chat_mark_read(p_conversation uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE chat_members SET last_read_at = now() WHERE conversation_id = p_conversation AND user_id = gb.actor_id() AND left_at IS NULL AND gb.actor_active()
$$;

CREATE FUNCTION gb.chat_delete_message(p_message uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m chat_messages;
BEGIN
  SELECT * INTO m FROM chat_messages WHERE id = p_message;
  IF NOT FOUND OR NOT gb.chat_is_member(m.conversation_id) OR m.sender_id <> gb.actor_id() THEN RAISE EXCEPTION 'message not found' USING ERRCODE = 'P0002'; END IF;
  UPDATE chat_messages SET body = '', attachment_id = NULL, deleted_at = now() WHERE id = p_message AND deleted_at IS NULL;
END $$;

-- Who is (or was) in a conversation I am in, with display names: users are not readable directly by the app role.
CREATE FUNCTION gb.chat_member_list(p_conversation uuid) RETURNS TABLE (user_id uuid, display_name text, role text, left_at timestamptz, last_read_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT m.user_id, u.display_name, m.role, m.left_at, m.last_read_at
    FROM chat_members m JOIN users u ON u.id = m.user_id
   WHERE m.conversation_id = p_conversation AND gb.chat_is_member(p_conversation)
   ORDER BY m.joined_at, m.user_id
$$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['gb.chat_user_ok(uuid)', 'gb.chat_is_member(uuid)', 'gb.chat_people()', 'gb.chat_open_direct(uuid)', 'gb.chat_create_group(text,uuid[])',
    'gb.chat_set_member(uuid,uuid,boolean)', 'gb.chat_add_attachment(uuid,text,text,text,bytea,text)', 'gb.chat_post(uuid,text,uuid)', 'gb.chat_mark_read(uuid)',
    'gb.chat_delete_message(uuid)', 'gb.chat_member_list(uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO gb_app', f);
  END LOOP;
END $$;
