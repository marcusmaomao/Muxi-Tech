CREATE TABLE IF NOT EXISTS pcx.skill_registry (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  skill_code text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'general',
  description text NOT NULL DEFAULT '',
  allowed_connector_types jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  max_data_level text NOT NULL DEFAULT 'L2_INTERNAL'
    CHECK (max_data_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  default_checkpoint_level text NOT NULL DEFAULT 'G1_LIGHT_CONFIRM'
    CHECK (default_checkpoint_level IN ('G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD')),
  input_schema_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by text NOT NULL DEFAULT 'system',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,skill_code)
);
CREATE INDEX IF NOT EXISTS skill_registry_filter ON pcx.skill_registry(tenant_id,status,category);

CREATE TABLE IF NOT EXISTS pcx.workflow_version (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  workflow_id text NOT NULL,
  version_no integer NOT NULL CHECK (version_no >= 1),
  nodes_snapshot_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  published_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,workflow_id,version_no),
  FOREIGN KEY (tenant_id,workflow_id) REFERENCES pcx.business_workflow(tenant_id,workflow_id) ON DELETE CASCADE
);

ALTER TABLE pcx.enterprise_agent
  ADD COLUMN IF NOT EXISTS spent_month_fen bigint NOT NULL DEFAULT 0 CHECK (spent_month_fen >= 0);
ALTER TABLE pcx.business_workflow
  ADD COLUMN IF NOT EXISTS version_no integer NOT NULL DEFAULT 1 CHECK (version_no >= 1);
ALTER TABLE pcx.workflow_node
  ADD COLUMN IF NOT EXISTS tool_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS estimated_cost_fen bigint NOT NULL DEFAULT 100 CHECK (estimated_cost_fen >= 0);

ALTER TABLE pcx.workflow_run
  ADD COLUMN IF NOT EXISTS workflow_version_id text,
  ADD COLUMN IF NOT EXISTS workflow_version_no integer NOT NULL DEFAULT 1 CHECK (workflow_version_no >= 1),
  ADD COLUMN IF NOT EXISTS nodes_snapshot_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  DROP CONSTRAINT IF EXISTS workflow_run_status_check;
ALTER TABLE pcx.workflow_run ADD CONSTRAINT workflow_run_status_check
  CHECK (status IN ('running','waiting_checkpoint','paused_budget','completed','rejected','blocked','failed'));

ALTER TABLE pcx.workflow_node_run
  ADD COLUMN IF NOT EXISTS execution_mode text NOT NULL DEFAULT 'controlled_mock' CHECK (execution_mode='controlled_mock'),
  ADD COLUMN IF NOT EXISTS agent_id text,
  ADD COLUMN IF NOT EXISTS skill_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS connector_id text,
  ADD COLUMN IF NOT EXISTS tool_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS input_redacted_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS output_redacted_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS boundary_action text NOT NULL DEFAULT 'allow' CHECK (boundary_action IN ('allow','redact','block')),
  ADD COLUMN IF NOT EXISTS cost_fen_delta bigint NOT NULL DEFAULT 0 CHECK (cost_fen_delta >= 0),
  ADD COLUMN IF NOT EXISTS duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  ADD COLUMN IF NOT EXISTS error_code text,
  DROP CONSTRAINT IF EXISTS workflow_node_run_status_check;
ALTER TABLE pcx.workflow_node_run ADD CONSTRAINT workflow_node_run_status_check
  CHECK (status IN ('pending','running','waiting_checkpoint','paused_budget','waiting_human','succeeded','rejected','blocked'));

-- R9 prevented editing an in-flight definition. Pin that definition before the first R11 edit.
INSERT INTO pcx.workflow_version (tenant_id,id,workflow_id,version_no,nodes_snapshot_json,published_by)
SELECT w.tenant_id,gen_random_uuid()::text,w.workflow_id,w.version_no,coalesce((
  SELECT jsonb_agg(to_jsonb(n) || jsonb_build_object('skill_code',n.skill_key,
      'agent_key',a.agent_key,'agent_name',a.display_name,'connector_key',ch.connector_key,
      'connector_name',ch.display_name,'connector_type',ch.connector_type) ORDER BY n.step_order)
    FROM pcx.workflow_node n
    LEFT JOIN pcx.enterprise_agent a ON a.tenant_id=n.tenant_id AND a.agent_id=n.assigned_agent_id
    LEFT JOIN pcx.channel_connector ch ON ch.tenant_id=n.tenant_id AND ch.connector_id=n.connector_id
    WHERE n.tenant_id=w.tenant_id AND n.workflow_id=w.workflow_id AND NOT starts_with(n.node_key,'@history/')
),'[]'::jsonb),w.created_by
FROM pcx.business_workflow w
WHERE NOT EXISTS (SELECT 1 FROM pcx.workflow_version v WHERE v.tenant_id=w.tenant_id
  AND v.workflow_id=w.workflow_id AND v.version_no=w.version_no)
ON CONFLICT (tenant_id,workflow_id,version_no) DO NOTHING;

-- Completed runs of already retired revisions cannot be assigned today's definition.
UPDATE pcx.workflow_run r
SET workflow_version_id=v.id,workflow_version_no=v.version_no,nodes_snapshot_json=v.nodes_snapshot_json
FROM pcx.workflow_version v
WHERE r.tenant_id=v.tenant_id AND r.workflow_id=v.workflow_id AND r.workflow_version_no=v.version_no
  AND r.workflow_version_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM pcx.workflow_node_run s JOIN pcx.workflow_node n USING (tenant_id,node_id)
    WHERE s.tenant_id=r.tenant_id AND s.run_id=r.run_id AND starts_with(n.node_key,'@history/'));

-- The old preview was already sanitized. Never import unfiltered payloads or invent historical costs.
UPDATE pcx.workflow_node_run s
SET agent_id=n.assigned_agent_id,skill_code=n.skill_key,connector_id=n.connector_id,tool_name=n.tool_name,
    input_redacted_json=s.output_preview,boundary_action=s.boundary_decision,
    output_redacted_json=CASE WHEN s.status='succeeded' THEN s.output_preview ELSE '{}'::jsonb END
FROM pcx.workflow_node n
WHERE s.tenant_id=n.tenant_id AND s.node_id=n.node_id AND s.skill_code='';

REVOKE ALL ON pcx.skill_registry,pcx.workflow_version FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['skill_registry','workflow_version'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r11(p_tenant text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.skill_registry,pcx.workflow_version FROM %I,%I,%I,%I',
    'pcx_dir_'||p_tenant,'pcx_app_'||p_tenant,'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON pcx.skill_registry,pcx.workflow_version TO %I',
    'pcx_app_'||p_tenant);
  EXECUTE format('GRANT SELECT ON pcx.skill_registry,pcx.workflow_version TO %I,%I',
    'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r11(text) FROM PUBLIC;

-- Existing tenants already have runtime roles and may never be provisioned again.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tenant_id FROM pcx.tenant LOOP
    IF to_regrole('pcx_app_'||t) IS NOT NULL THEN CALL pcx.grant_tenant_r11(t); END IF;
  END LOOP;
END $$;
