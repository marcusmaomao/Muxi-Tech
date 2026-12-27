ALTER TABLE pcx.room_plan ADD COLUMN IF NOT EXISTS group_scope text NOT NULL DEFAULT 'internal'
  CHECK (group_scope IN ('internal','external_customer'));

CREATE TABLE IF NOT EXISTS pcx.feishu_group_bridge (
  bridge_id text PRIMARY KEY, tenant_id text NOT NULL, room_id text NOT NULL,
  group_scope text NOT NULL DEFAULT 'internal' CHECK (group_scope IN ('internal','external_customer')),
  chat_id text, owner_person_id text NOT NULL,
  sync_status text NOT NULL DEFAULT 'unsynced' CHECK (sync_status IN ('unsynced','synced','drifted_paused','failed')),
  expected_members jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(expected_members)='array'),
  observed_members jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(observed_members)='array'),
  push_paused boolean NOT NULL DEFAULT false, last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,room_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

CREATE TABLE IF NOT EXISTS pcx.external_guest (
  guest_id text PRIMARY KEY, tenant_id text NOT NULL, room_id text NOT NULL,
  feishu_open_id text NOT NULL, display_name text NOT NULL, company_label text NOT NULL DEFAULT '',
  approval_status text NOT NULL DEFAULT 'pending_first_post'
    CHECK (approval_status IN ('pending_first_post','approved','blocked')),
  approved_by_person_id text, post_count integer NOT NULL DEFAULT 0,
  pending_posts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(pending_posts)='array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,room_id,feishu_open_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

CREATE TABLE IF NOT EXISTS pcx.feishu_outbox (
  outbox_id text PRIMARY KEY, tenant_id text NOT NULL, room_id text NOT NULL,
  chat_id text, message_kind text NOT NULL,
  payload_redacted jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload_redacted)='object'),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','paused_drift','failed')),
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), sent_at timestamptz,
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);

REVOKE ALL ON pcx.feishu_group_bridge,pcx.external_guest,pcx.feishu_outbox FROM PUBLIC;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['feishu_group_bridge','external_guest','feishu_outbox'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r3(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.feishu_group_bridge,pcx.external_guest,pcx.feishu_outbox
    TO %I,%I','pcx_app_'||t,'pcx_job_'||t);
  EXECUTE format('GRANT SELECT ON pcx.feishu_group_bridge,pcx.external_guest,pcx.feishu_outbox
    TO %I','pcx_audit_'||t);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r3(text) FROM PUBLIC;
