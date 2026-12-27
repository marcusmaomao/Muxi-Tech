CREATE TABLE IF NOT EXISTS pcx.data_classification (
  classification_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  field_pattern text NOT NULL,
  match_mode text NOT NULL DEFAULT 'exact' CHECK (match_mode IN ('exact','prefix','regex')),
  data_level text NOT NULL CHECK (data_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  redaction_strategy text NOT NULL DEFAULT 'mask' CHECK (redaction_strategy IN ('allow','mask','remove','placeholder')),
  replacement_text text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,classification_id),
  UNIQUE (tenant_id,field_pattern,match_mode)
);

CREATE TABLE IF NOT EXISTS pcx.outbound_boundary_event (
  event_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  room_id text,
  connector_id text,
  channel_type text NOT NULL DEFAULT 'internal',
  detected_level text NOT NULL CHECK (detected_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  max_allowed_level text NOT NULL CHECK (max_allowed_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED')),
  action_taken text NOT NULL CHECK (action_taken IN ('redacted','blocked','passed')),
  redacted_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  preview_excerpt text NOT NULL DEFAULT '' CHECK (char_length(preview_excerpt) <= 240),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,event_id)
);
CREATE INDEX IF NOT EXISTS outbound_boundary_event_history ON pcx.outbound_boundary_event(tenant_id,created_at DESC);
CREATE INDEX IF NOT EXISTS outbound_boundary_event_room ON pcx.outbound_boundary_event(tenant_id,room_id);
CREATE INDEX IF NOT EXISTS outbound_boundary_event_channel ON pcx.outbound_boundary_event(tenant_id,channel_type);
CREATE INDEX IF NOT EXISTS outbound_boundary_event_action ON pcx.outbound_boundary_event(tenant_id,action_taken);

CREATE TABLE IF NOT EXISTS pcx.checkpoint_rule (
  rule_id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  action_type text NOT NULL,
  channel_scope text NOT NULL DEFAULT '*',
  risk_tier text NOT NULL CHECK (risk_tier IN ('G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD')),
  require_oa_approval boolean NOT NULL DEFAULT false,
  description text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,rule_id),
  UNIQUE (tenant_id,action_type,channel_scope)
);

ALTER TABLE pcx.human_checkpoint
  ADD COLUMN IF NOT EXISTS require_oa_approval boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS oa_ref jsonb;
-- Keep the original declaration and OA linkage across workflow pauses.
ALTER TABLE pcx.workflow_run
  ADD COLUMN IF NOT EXISTS oa_ref jsonb,
  ADD COLUMN IF NOT EXISTS explicit_level text CHECK (explicit_level IN ('L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED'));

REVOKE ALL ON pcx.data_classification,pcx.outbound_boundary_event,pcx.checkpoint_rule FROM PUBLIC;
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['data_classification','outbound_boundary_event','checkpoint_rule'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r10(p_tenant text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF p_tenant IS NULL OR p_tenant !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.data_classification,pcx.outbound_boundary_event,pcx.checkpoint_rule FROM %I,%I,%I,%I',
    'pcx_dir_'||p_tenant,'pcx_app_'||p_tenant,'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON pcx.data_classification,pcx.outbound_boundary_event,pcx.checkpoint_rule TO %I',
    'pcx_app_'||p_tenant);
  EXECUTE format('GRANT SELECT ON pcx.data_classification,pcx.outbound_boundary_event,pcx.checkpoint_rule TO %I,%I',
    'pcx_job_'||p_tenant,'pcx_audit_'||p_tenant);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r10(text) FROM PUBLIC;
