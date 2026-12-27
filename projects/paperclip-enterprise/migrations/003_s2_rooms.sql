-- Legacy rooms have no business number. Closed rooms release their number.
ALTER TABLE pcx.room ADD COLUMN business_no text,
  ADD COLUMN scope_version text,
  ADD COLUMN verified_at timestamptz,
  ADD COLUMN suspended_at timestamptz;
ALTER TABLE pcx.room_member ADD COLUMN channel_member_ref text;
CREATE UNIQUE INDEX room_open_business ON pcx.room(tenant_id,business_no) WHERE closed_at IS NULL;

CREATE TABLE pcx.project_member (
  tenant_id text, project_ref text, person_id text, active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,project_ref,person_id),
  FOREIGN KEY (tenant_id,person_id) REFERENCES pcx.person
);
CREATE TABLE pcx.room_plan (
  tenant_id text, plan_id text, project_ref text NOT NULL, business_no text NOT NULL,
  owner_id text NOT NULL, scope_version text NOT NULL, revision integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','blocked','inviting','ready')),
  bridge text NOT NULL DEFAULT 'none', instruction text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id,plan_id),
  FOREIGN KEY (tenant_id,project_ref,owner_id) REFERENCES pcx.project_member
);
CREATE TABLE pcx.plan_seat (
  tenant_id text, plan_id text, seat_id text, owner_id text NOT NULL, agent_id text,
  role_code text NOT NULL, selected boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  decision text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','accepted','rejected','revoked')),
  decided_at timestamptz, scopes text[] NOT NULL DEFAULT '{}',
  spend_limit_fen bigint NOT NULL DEFAULT 0 CHECK (spend_limit_fen >= 0),
  PRIMARY KEY (tenant_id,plan_id,seat_id),
  FOREIGN KEY (tenant_id,plan_id) REFERENCES pcx.room_plan,
  FOREIGN KEY (tenant_id,owner_id) REFERENCES pcx.person,
  FOREIGN KEY (tenant_id,agent_id,owner_id) REFERENCES pcx.agent_binding(tenant_id,agent_id,owner_id)
);
CREATE UNIQUE INDEX one_selected_per_role ON pcx.plan_seat(tenant_id,plan_id,role_code)
  WHERE selected AND agent_id IS NULL;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['project_member','room_plan','plan_seat'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format($policy$CREATE POLICY tenant_boundary ON pcx.%I FOR ALL USING (
      current_user::text IN ('pcx_dir_'||tenant_id,'pcx_app_'||tenant_id,'pcx_audit_'||tenant_id)
      AND current_setting('app.tenant_id',true)=tenant_id
    )$policy$,tbl);
  END LOOP;
END $$;

CREATE PROCEDURE pcx.grant_tenant_s2(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE d text:='pcx_dir_'||t; a text:='pcx_app_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.project_member TO %I',d);
  EXECUTE format('GRANT SELECT ON pcx.project_member TO %I,%I',a,r);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.room_plan,pcx.plan_seat TO %I',a);
  EXECUTE format('GRANT SELECT ON pcx.room_plan,pcx.plan_seat TO %I',r);
  EXECUTE format('GRANT INSERT ON pcx.operation TO %I',a);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.idempotency_record TO %I',a);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_s2(text) FROM PUBLIC;
