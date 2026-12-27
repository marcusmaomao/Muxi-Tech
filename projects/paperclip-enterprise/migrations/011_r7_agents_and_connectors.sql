CREATE TABLE IF NOT EXISTS pcx.enterprise_agent (
  agent_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  agent_key text NOT NULL,
  display_name text NOT NULL,
  role_title text NOT NULL,
  reports_to_agent_id text,
  adapter_type text NOT NULL CHECK (adapter_type IN ('codex','claude_code','openclaw','paperclip_http','mock_cli')),
  system_prompt text NOT NULL DEFAULT '',
  monthly_budget_fen bigint NOT NULL DEFAULT 0 CHECK (monthly_budget_fen >= 0),
  permission_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','terminated')),
  last_heartbeat_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,agent_id),
  UNIQUE (tenant_id,agent_key),
  FOREIGN KEY (tenant_id,reports_to_agent_id) REFERENCES pcx.enterprise_agent(tenant_id,agent_id),
  CHECK (reports_to_agent_id IS NULL OR reports_to_agent_id <> agent_id)
);

CREATE TABLE IF NOT EXISTS pcx.channel_connector (
  connector_id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  connector_key text NOT NULL,
  connector_type text NOT NULL CHECK (connector_type IN ('dingtalk','feishu','wecom','paperclip','oa','ledger','cli_bridge')),
  display_name text NOT NULL,
  mode text NOT NULL DEFAULT 'mock' CHECK (mode IN ('mock','live')),
  config_safe jsonb NOT NULL DEFAULT '{}'::jsonb,
  redaction_policy jsonb NOT NULL DEFAULT '{"strip_fields":["cost_fen","internal_cost","margin_rate","oa_instance"]}'::jsonb,
  health_status text NOT NULL DEFAULT 'mock_ready' CHECK (health_status IN ('connected','degraded','disconnected','mock_ready')),
  last_checked_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,connector_id),
  UNIQUE (tenant_id,connector_key)
);

REVOKE ALL ON pcx.enterprise_agent,pcx.channel_connector FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['enterprise_agent','channel_connector'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r7(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.enterprise_agent,pcx.channel_connector FROM %I,%I,%I,%I',
    'pcx_dir_'||t,'pcx_app_'||t,'pcx_job_'||t,'pcx_audit_'||t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.enterprise_agent,pcx.channel_connector TO %I','pcx_app_'||t);
  EXECUTE format('GRANT SELECT ON pcx.enterprise_agent,pcx.channel_connector TO %I,%I','pcx_job_'||t,'pcx_audit_'||t);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r7(text) FROM PUBLIC;
