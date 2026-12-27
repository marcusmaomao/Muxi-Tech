CREATE TABLE IF NOT EXISTS pcx.feishu_user_mapping (
  tenant_id text NOT NULL, user_id text NOT NULL,
  feishu_open_id text NOT NULL CHECK (feishu_open_id ~ '^ou_[A-Za-z0-9_-]+$'),
  display_name text, updated_by text, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,user_id), UNIQUE (tenant_id,feishu_open_id)
);

CREATE TABLE IF NOT EXISTS pcx.room_whiteboard (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, room_id text NOT NULL,
  item_key text NOT NULL CHECK (length(btrim(item_key)) > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  status text NOT NULL CHECK (status IN ('in_progress','blocked','ready','milestone')),
  owner_user_id text, evidence_ref text, unblocks text,
  archived boolean NOT NULL DEFAULT false, updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,room_id,item_key),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

REVOKE ALL ON pcx.feishu_user_mapping, pcx.room_whiteboard FROM PUBLIC;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['feishu_user_mapping','room_whiteboard'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r5(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('REVOKE ALL ON pcx.feishu_user_mapping,pcx.room_whiteboard FROM %I,%I,%I,%I',
    'pcx_dir_'||t,'pcx_app_'||t,'pcx_job_'||t,'pcx_audit_'||t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.feishu_user_mapping,pcx.room_whiteboard TO %I',
    'pcx_app_'||t);
  EXECUTE format('GRANT SELECT ON pcx.feishu_user_mapping,pcx.room_whiteboard TO %I,%I',
    'pcx_job_'||t,'pcx_audit_'||t);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r5(text) FROM PUBLIC;
