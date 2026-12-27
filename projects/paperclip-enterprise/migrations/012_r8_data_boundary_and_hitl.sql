CREATE TABLE IF NOT EXISTS pcx.data_boundary_policy (
  policy_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  scope_type text NOT NULL CHECK (scope_type IN ('room','connector','agent','skill','mcp')),
  scope_ref text NOT NULL,
  max_inbound_level text NOT NULL CHECK (max_inbound_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  max_outbound_level text NOT NULL CHECK (max_outbound_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  redaction_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  block_on_violation boolean NOT NULL DEFAULT true,
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,policy_id),
  UNIQUE (tenant_id,scope_type,scope_ref)
);

CREATE TABLE IF NOT EXISTS pcx.human_checkpoint (
  checkpoint_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  room_id text,
  risk_tier text NOT NULL CHECK (risk_tier IN ('G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD')),
  action_type text NOT NULL,
  reason_summary text NOT NULL,
  evidence_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  irreversible_impact text NOT NULL DEFAULT '',
  rollback_hint text NOT NULL DEFAULT '',
  requested_by text NOT NULL,
  requested_by_type text NOT NULL DEFAULT 'human' CHECK (requested_by_type IN ('human','agent')),
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','auto_passed','expired')),
  decided_by text,
  decision_note text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,checkpoint_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);
CREATE INDEX IF NOT EXISTS human_checkpoint_pending ON pcx.human_checkpoint(tenant_id,created_at)
  WHERE status='pending';

ALTER TABLE pcx.channel_connector DROP CONSTRAINT IF EXISTS channel_connector_connector_type_check;
ALTER TABLE pcx.channel_connector ADD CONSTRAINT channel_connector_connector_type_check
  CHECK (connector_type IN ('dingtalk','feishu','wecom','paperclip','oa','ledger','cli_bridge','mcp'));

REVOKE ALL ON pcx.data_boundary_policy,pcx.human_checkpoint FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['data_boundary_policy','human_checkpoint'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r8(p_tenant_id text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF p_tenant_id IS NULL OR p_tenant_id !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.data_boundary_policy,pcx.human_checkpoint FROM %I,%I,%I,%I',
    'pcx_dir_'||p_tenant_id,'pcx_app_'||p_tenant_id,'pcx_job_'||p_tenant_id,'pcx_audit_'||p_tenant_id);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.data_boundary_policy,pcx.human_checkpoint TO %I','pcx_app_'||p_tenant_id);
  EXECUTE format('GRANT SELECT ON pcx.data_boundary_policy,pcx.human_checkpoint TO %I,%I',
    'pcx_job_'||p_tenant_id,'pcx_audit_'||p_tenant_id);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r8(text) FROM PUBLIC;
