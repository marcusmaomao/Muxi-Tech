-- Each batch shares a work order reference. Room membership binds the assignee.
CREATE TABLE IF NOT EXISTS pcx.task (
  tenant_id text, task_ref text, room_id text NOT NULL, order_ref text NOT NULL,
  task_key text NOT NULL, version_no bigint NOT NULL CHECK (version_no > 0),
  input_refs text[] NOT NULL, assignee_ref text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','draft','handed_off','manual')),
  claim_epoch bigint NOT NULL DEFAULT 1 CHECK (claim_epoch BETWEEN 1 AND 3),
  lease_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '5 minutes',
  revision integer NOT NULL DEFAULT 1,
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 4),
  PRIMARY KEY (tenant_id,task_ref),
  UNIQUE (tenant_id,order_ref,task_key),
  FOREIGN KEY (tenant_id,room_id,assignee_ref) REFERENCES pcx.room_member(tenant_id,room_id,agent_id)
);
CREATE INDEX IF NOT EXISTS task_room ON pcx.task(tenant_id,room_id,state);

CREATE TABLE IF NOT EXISTS pcx.task_need (
  tenant_id text, order_ref text, task_key text, needs_key text,
  PRIMARY KEY (tenant_id,order_ref,task_key,needs_key),
  CHECK (task_key <> needs_key),
  FOREIGN KEY (tenant_id,order_ref,task_key) REFERENCES pcx.task(tenant_id,order_ref,task_key),
  FOREIGN KEY (tenant_id,order_ref,needs_key) REFERENCES pcx.task(tenant_id,order_ref,task_key)
);

-- Keep the cited references and outstanding work with their exact lease generation.
ALTER TABLE pcx.delegation
  ADD COLUMN IF NOT EXISTS grant_ref text,
  ADD COLUMN IF NOT EXISTS pending text[],
  ADD COLUMN IF NOT EXISTS evidence_refs text[];

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['task','task_need'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format($policy$CREATE POLICY tenant_boundary ON pcx.%I USING (
      current_user::text IN ('pcx_app_'||tenant_id,'pcx_job_'||tenant_id)
      AND tenant_id=current_setting('app.tenant_id',true)
    )$policy$,tbl);
  END LOOP;
  -- Recheck live S2 consent and project membership from the worker transaction.
  FOREACH tbl IN ARRAY ARRAY['project_member','room_plan','plan_seat'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS job_read ON pcx.%I',tbl);
    EXECUTE format($policy$CREATE POLICY job_read ON pcx.%I FOR SELECT USING (
      current_user::text='pcx_job_'||tenant_id AND tenant_id=current_setting('app.tenant_id',true)
    )$policy$,tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_s3(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE a text:='pcx_app_'||t; j text:='pcx_job_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT, INSERT ON pcx.task TO %I',a);
  EXECUTE format('GRANT INSERT ON pcx.task_need TO %I',a);
  EXECUTE format('GRANT SELECT ON pcx.task,pcx.task_need,pcx.project_member TO %I',j);
  EXECUTE format('GRANT SELECT(tenant_id,plan_id,project_ref,state) ON pcx.room_plan TO %I',j);
  EXECUTE format('GRANT SELECT(tenant_id,plan_id,seat_id,decision,expires_at,scopes,selected) ON pcx.plan_seat TO %I',j);
  EXECUTE format('GRANT UPDATE(assignee_ref,state,claim_epoch,lease_until,revision,failures) ON pcx.task TO %I',j);
  EXECUTE format('GRANT INSERT ON pcx.delegation TO %I',j);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_s3(text) FROM PUBLIC;
