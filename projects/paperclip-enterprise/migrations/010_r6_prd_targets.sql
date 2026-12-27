-- File grants describe virtual paths only.
CREATE TABLE IF NOT EXISTS pcx.room_file_grant (
  grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, room_id text NOT NULL,
  file_name text NOT NULL CHECK (length(btrim(file_name)) > 0),
  path_scope text NOT NULL CHECK (length(btrim(path_scope)) > 0),
  access_level text NOT NULL CHECK (access_level IN ('read','write')),
  granted_to_principal text NOT NULL CHECK (length(btrim(granted_to_principal)) > 0),
  granted_by text NOT NULL CHECK (length(btrim(granted_by)) > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  revoked_by text, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

CREATE TABLE IF NOT EXISTS pcx.tenant_budget_quota (
  quota_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, room_id text,
  monthly_budget_fen bigint NOT NULL CHECK (monthly_budget_fen >= 0),
  used_cost_fen bigint NOT NULL DEFAULT 0 CHECK (used_cost_fen >= 0),
  token_limit bigint NOT NULL CHECK (token_limit >= 0),
  used_tokens bigint NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
  warn_threshold_pct integer NOT NULL DEFAULT 80 CHECK (warn_threshold_pct BETWEEN 1 AND 100),
  hard_cap_enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'normal' CHECK (status IN ('normal','warning','exceeded')),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS budget_tenant ON pcx.tenant_budget_quota(tenant_id) WHERE room_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS budget_room ON pcx.tenant_budget_quota(tenant_id,room_id) WHERE room_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS pcx.agent_executor_device (
  device_id text NOT NULL, tenant_id text NOT NULL, owner_person_id text NOT NULL,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  cli_adapter text NOT NULL CHECK (cli_adapter IN ('codex','claude_code','openclaw','mock_cli')),
  status text NOT NULL DEFAULT 'online' CHECK (status IN ('online','offline','revoked')),
  simulated_only boolean NOT NULL DEFAULT true CHECK (simulated_only = true),
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by text, revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,device_id)
);

CREATE TABLE IF NOT EXISTS pcx.agent_execution_run (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, room_id text NOT NULL, device_id text NOT NULL,
  cli_adapter text NOT NULL CHECK (cli_adapter IN ('codex','claude_code','openclaw','mock_cli')),
  prompt_summary text NOT NULL CHECK (length(btrim(prompt_summary)) > 0),
  status text NOT NULL CHECK (status IN ('queued','running','succeeded','failed','stopped')),
  progress_pct integer NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  output_excerpt text NOT NULL DEFAULT '',
  estimated_cost_fen bigint NOT NULL DEFAULT 0 CHECK (estimated_cost_fen >= 0),
  estimated_tokens bigint NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
  retry_of_run_id uuid, requested_by text NOT NULL,
  simulated_only boolean NOT NULL DEFAULT true CHECK (simulated_only = true),
  started_at timestamptz, finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id),
  FOREIGN KEY (tenant_id,device_id) REFERENCES pcx.agent_executor_device(tenant_id,device_id)
);

CREATE TABLE IF NOT EXISTS pcx.room_tool_grant (
  tool_grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, room_id text NOT NULL,
  tool_name text NOT NULL CHECK (length(btrim(tool_name)) > 0),
  action_scope text NOT NULL CHECK (length(btrim(action_scope)) > 0),
  target_principal text NOT NULL CHECK (length(btrim(target_principal)) > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','consumed','rejected')),
  requested_by text NOT NULL, decided_by text, decided_at timestamptz, consumed_at timestamptz,
  deliverable_summary text,
  acceptance_status text CHECK (acceptance_status IS NULL OR acceptance_status IN ('pending','accepted','rejected')),
  accepted_by text, accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

REVOKE ALL ON pcx.room_file_grant,
    pcx.tenant_budget_quota,
    pcx.agent_executor_device,
    pcx.agent_execution_run,
    pcx.room_tool_grant FROM PUBLIC;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['room_file_grant','tenant_budget_quota','agent_executor_device','agent_execution_run','room_tool_grant'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r6(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.room_file_grant,
    pcx.tenant_budget_quota,
    pcx.agent_executor_device,
    pcx.agent_execution_run,
    pcx.room_tool_grant FROM %I,%I,%I,%I',
    'pcx_dir_'||t,'pcx_app_'||t,'pcx_job_'||t,'pcx_audit_'||t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.room_file_grant,
    pcx.tenant_budget_quota,
    pcx.agent_executor_device,
    pcx.agent_execution_run,
    pcx.room_tool_grant TO %I',
    'pcx_app_'||t);
  EXECUTE format('GRANT SELECT ON pcx.room_file_grant,
    pcx.tenant_budget_quota,
    pcx.agent_executor_device,
    pcx.agent_execution_run,
    pcx.room_tool_grant TO %I,%I',
    'pcx_job_'||t,'pcx_audit_'||t);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r6(text) FROM PUBLIC;
