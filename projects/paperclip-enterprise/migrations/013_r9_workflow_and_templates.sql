CREATE TABLE IF NOT EXISTS pcx.business_workflow (
  workflow_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  workflow_key text NOT NULL,
  display_name text NOT NULL,
  industry_tag text NOT NULL DEFAULT 'general',
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','archived')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,workflow_id),
  UNIQUE (tenant_id,workflow_key)
);

CREATE TABLE IF NOT EXISTS pcx.workflow_node (
  node_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  workflow_id text NOT NULL,
  step_order integer NOT NULL CHECK (step_order >= 1),
  node_key text NOT NULL,
  title text NOT NULL,
  assigned_agent_id text,
  assigned_role text NOT NULL DEFAULT '',
  skill_key text NOT NULL,
  connector_id text,
  max_data_level text NOT NULL CHECK (max_data_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  checkpoint_tier text NOT NULL CHECK (checkpoint_tier IN ('G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,node_id),
  UNIQUE (tenant_id,workflow_id,step_order),
  UNIQUE (tenant_id,workflow_id,node_key),
  FOREIGN KEY (tenant_id,workflow_id) REFERENCES pcx.business_workflow(tenant_id,workflow_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,assigned_agent_id) REFERENCES pcx.enterprise_agent(tenant_id,agent_id),
  FOREIGN KEY (tenant_id,connector_id) REFERENCES pcx.channel_connector(tenant_id,connector_id)
);

CREATE TABLE IF NOT EXISTS pcx.workflow_run (
  run_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  workflow_id text NOT NULL,
  room_id text,
  status text NOT NULL CHECK (status IN ('running','waiting_checkpoint','completed','rejected','blocked','failed')),
  current_step_order integer NOT NULL DEFAULT 1,
  input_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_by text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,run_id),
  FOREIGN KEY (tenant_id,workflow_id) REFERENCES pcx.business_workflow(tenant_id,workflow_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);
CREATE INDEX IF NOT EXISTS workflow_run_history ON pcx.workflow_run(tenant_id,workflow_id,started_at DESC);

CREATE TABLE IF NOT EXISTS pcx.workflow_node_run (
  node_run_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  run_id text NOT NULL,
  node_id text NOT NULL,
  step_order integer NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','running','waiting_checkpoint','succeeded','rejected','blocked')),
  checkpoint_id text,
  output_preview jsonb NOT NULL DEFAULT '{}'::jsonb,
  data_level_detected text NOT NULL DEFAULT 'L1_PUBLIC'
    CHECK (data_level_detected IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  boundary_decision text NOT NULL DEFAULT 'allow' CHECK (boundary_decision IN ('allow','redact','block')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id,node_run_id),
  UNIQUE (tenant_id,run_id,step_order),
  FOREIGN KEY (tenant_id,run_id) REFERENCES pcx.workflow_run(tenant_id,run_id),
  FOREIGN KEY (tenant_id,node_id) REFERENCES pcx.workflow_node(tenant_id,node_id),
  FOREIGN KEY (tenant_id,checkpoint_id) REFERENCES pcx.human_checkpoint(tenant_id,checkpoint_id)
);
CREATE INDEX IF NOT EXISTS workflow_node_run_node ON pcx.workflow_node_run(tenant_id,node_id);
CREATE UNIQUE INDEX IF NOT EXISTS workflow_node_run_checkpoint ON pcx.workflow_node_run(tenant_id,checkpoint_id)
  WHERE checkpoint_id IS NOT NULL;

REVOKE ALL ON pcx.business_workflow,pcx.workflow_node,pcx.workflow_run,pcx.workflow_node_run FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['business_workflow','workflow_node','workflow_run','workflow_node_run'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r9(p_tenant text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.business_workflow,pcx.workflow_node,pcx.workflow_run,pcx.workflow_node_run FROM %I,%I,%I,%I',
    'pcx_dir_'||p_tenant,'pcx_app_'||p_tenant,'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON pcx.business_workflow,pcx.workflow_node,pcx.workflow_run,pcx.workflow_node_run TO %I',
    'pcx_app_'||p_tenant);
  EXECUTE format('GRANT SELECT ON pcx.business_workflow,pcx.workflow_node,pcx.workflow_run,pcx.workflow_node_run TO %I,%I',
    'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r9(text) FROM PUBLIC;
