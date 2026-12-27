ALTER TABLE pcx.channel_connector DROP CONSTRAINT IF EXISTS channel_connector_connector_type_check;
ALTER TABLE pcx.channel_connector ADD CONSTRAINT channel_connector_connector_type_check
  CHECK (connector_type IN ('dingtalk','feishu','wecom','paperclip','oa','ledger','cli_bridge','mcp',
    'dingtalk_webhook','wecom_webhook','wechat_kf','wechat_service_account'));

CREATE TABLE IF NOT EXISTS pcx.solution_bundle_log (
  id text NOT NULL,
  tenant_id text NOT NULL REFERENCES pcx.tenant(tenant_id),
  action text NOT NULL CHECK (action IN ('export','import_dry_run','import_apply')),
  bundle_version text NOT NULL DEFAULT 'pcx-bundle/v1',
  bundle_sha256 text NOT NULL,
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id)
);
CREATE INDEX IF NOT EXISTS solution_bundle_log_history ON pcx.solution_bundle_log(tenant_id,created_at DESC);

REVOKE ALL ON pcx.solution_bundle_log FROM PUBLIC;
ALTER TABLE pcx.solution_bundle_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE pcx.solution_bundle_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_boundary ON pcx.solution_bundle_log;
CREATE POLICY tenant_boundary ON pcx.solution_bundle_log USING (pcx.tenant_ok(tenant_id))
  WITH CHECK (pcx.tenant_ok(tenant_id));

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r12(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.solution_bundle_log FROM %I,%I,%I,%I',
    'pcx_dir_'||t,'pcx_app_'||t,'pcx_job_'||t,'pcx_audit_'||t);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.solution_bundle_log TO %I','pcx_app_'||t);
  EXECUTE format('GRANT SELECT ON pcx.solution_bundle_log TO %I,%I','pcx_job_'||t,'pcx_audit_'||t);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r12(text) FROM PUBLIC;

-- Tenants provisioned before this migration already have their runtime roles.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT tenant_id FROM pcx.tenant LOOP
    IF to_regrole('pcx_app_'||t) IS NOT NULL THEN CALL pcx.grant_tenant_r12(t); END IF;
  END LOOP;
END $$;
