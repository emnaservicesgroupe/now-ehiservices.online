-- 0038_world_clocks: the cities whose local time the dashboard shows. One shared list, managed by the owner, stored as IANA
-- time-zone names (so summer time follows the zone's own rules, never a fixed offset). Nothing is assumed beyond a starting list.

CREATE FUNCTION gb.world_clocks() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT coalesce(
    (SELECT s.value FROM system_settings s WHERE s.key = 'world_clocks' AND gb.actor_id() IS NOT NULL),
    jsonb_build_array(
      jsonb_build_object('zone', 'Europe/Tirane', 'label', 'Tirana'),
      jsonb_build_object('zone', 'Africa/Tunis', 'label', 'Tunis'),
      jsonb_build_object('zone', 'America/Toronto', 'label', 'Toronto'),
      jsonb_build_object('zone', 'America/New_York', 'label', 'New York')))
$$;

CREATE FUNCTION gb.set_world_clocks(p_clocks jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c jsonb; seen text[] := ARRAY[]::text[]; z text; l text;
BEGIN
  IF NOT gb.actor_is_owner() THEN RAISE EXCEPTION 'owner only' USING ERRCODE = '42501'; END IF;
  IF jsonb_typeof(p_clocks) <> 'array' OR jsonb_array_length(p_clocks) > 12 THEN
    RAISE EXCEPTION 'at most 12 clocks' USING ERRCODE = 'P0001', HINT = 'rule.clocks_count';
  END IF;
  FOR c IN SELECT * FROM jsonb_array_elements(p_clocks) LOOP
    z := c->>'zone'; l := btrim(coalesce(c->>'label', ''));
    IF z IS NULL OR NOT EXISTS (SELECT 1 FROM pg_timezone_names n WHERE n.name = z) THEN
      RAISE EXCEPTION 'unknown time zone' USING ERRCODE = 'P0001', HINT = 'rule.clocks_zone';
    END IF;
    IF char_length(l) NOT BETWEEN 1 AND 40 THEN RAISE EXCEPTION 'label must be 1 to 40 characters' USING ERRCODE = 'P0001', HINT = 'rule.clocks_label'; END IF;
    IF z = ANY (seen) THEN RAISE EXCEPTION 'a zone can be listed once' USING ERRCODE = 'P0001', HINT = 'rule.clocks_duplicate'; END IF;
    seen := seen || z;
  END LOOP;
  INSERT INTO system_settings (key, value, updated_by, updated_at)
  VALUES ('world_clocks', (SELECT coalesce(jsonb_agg(jsonb_build_object('zone', e->>'zone', 'label', btrim(e->>'label'))), '[]'::jsonb) FROM jsonb_array_elements(p_clocks) e), gb.actor_id(), now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now();
  INSERT INTO audit_events (actor_id, action, subject_type, subject_id, detail)
  VALUES (gb.actor_id(), 'settings.world_clocks_changed', 'setting', NULL, jsonb_build_object('zones', to_jsonb(seen)));
END $$;

REVOKE ALL ON FUNCTION gb.world_clocks() FROM PUBLIC;
REVOKE ALL ON FUNCTION gb.set_world_clocks(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gb.world_clocks() TO gb_app;
GRANT EXECUTE ON FUNCTION gb.set_world_clocks(jsonb) TO gb_app;
