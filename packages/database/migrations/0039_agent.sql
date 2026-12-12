-- 0039_agent: what the monitoring agent needs to store. The alerts themselves are not stored: they are worked out on request from
-- the current records, under the signed-in person's own row security, so nobody is ever shown an alert about a record they cannot
-- open. Only "I have seen this" (snooze) is kept, per person, and every action taken through an agent tool is logged.

CREATE TABLE agent_alert_dismissals (
  user_id    uuid NOT NULL REFERENCES users(id),
  alert_key  text NOT NULL CHECK (char_length(alert_key) BETWEEN 5 AND 200),
  until      timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, alert_key)
);
ALTER TABLE agent_alert_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_alert_dismissals FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_alert_dismissals_own ON agent_alert_dismissals FOR ALL TO gb_app
  USING (user_id = gb.actor_id()) WITH CHECK (user_id = gb.actor_id());
GRANT SELECT, INSERT, UPDATE ON agent_alert_dismissals TO gb_app;

-- Two-step actions: an agent tool that would change something only records a PREVIEW here. It never runs the change. A person signed in
-- to the CRM (with their own session) approves or rejects it on the Alerts screen, and only then is the change made, once, in their name.
-- The agent has no tool that approves, so a prompt hidden in a CV or an email cannot make it write.
CREATE TABLE agent_pending_actions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id),
  tool       text NOT NULL CHECK (tool IN ('create_follow_up_task')),
  payload    jsonb NOT NULL,
  summary    text NOT NULL CHECK (char_length(summary) BETWEEN 3 AND 400),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX agent_pending_actions_user_idx ON agent_pending_actions (user_id, status, created_at DESC);
ALTER TABLE agent_pending_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_pending_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_pending_actions_own ON agent_pending_actions FOR ALL TO gb_app
  USING (user_id = gb.actor_id()) WITH CHECK (user_id = gb.actor_id());
GRANT SELECT, INSERT, UPDATE ON agent_pending_actions TO gb_app;

-- A daily call budget per person, so a runaway or looping agent cannot hammer the database or a paid model later. The cap itself is
-- configuration (AGENT_DAILY_CALL_CAP); this only counts.
CREATE TABLE agent_usage (
  user_id uuid NOT NULL REFERENCES users(id),
  day     date NOT NULL,
  calls   integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  PRIMARY KEY (user_id, day)
);
ALTER TABLE agent_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_usage_own ON agent_usage FOR ALL TO gb_app USING (user_id = gb.actor_id()) WITH CHECK (user_id = gb.actor_id());
GRANT SELECT, INSERT, UPDATE ON agent_usage TO gb_app;
