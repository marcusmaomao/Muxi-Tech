-- S2 plans need a creation time for the consent inbox.
ALTER TABLE pcx.room_plan ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT clock_timestamp();

CREATE OR REPLACE FUNCTION pcx.tenant_ok(t text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT t = pcx.current_tenant()
$$;

CREATE TABLE IF NOT EXISTS pcx.room_message (
  tenant_id text NOT NULL, message_id text NOT NULL, room_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discussion','dispatch','approval','receipt')),
  sender_type text NOT NULL CHECK (sender_type IN ('human','agent','system')),
  sender_ref text NOT NULL, thread_root_id text,
  mentions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(mentions) = 'array'),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  client_msg_id text, external_event_id text,
  source_channel text NOT NULL DEFAULT 'internal'
    CHECK (source_channel IN ('internal','feishu_internal','feishu_external_guest')),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(meta) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,message_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS room_message_client ON pcx.room_message(tenant_id,room_id,client_msg_id)
  WHERE client_msg_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS room_message_event ON pcx.room_message(tenant_id,external_event_id)
  WHERE external_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS room_message_timeline ON pcx.room_message(tenant_id,room_id,created_at ASC,message_id ASC);

CREATE TABLE IF NOT EXISTS pcx.human_question (
  tenant_id text NOT NULL, question_id text NOT NULL, room_id text NOT NULL, task_id text,
  asked_by_type text NOT NULL CHECK (asked_by_type IN ('human','agent')),
  asked_by_ref text NOT NULL, target_person_id text NOT NULL,
  prompt text NOT NULL CHECK (length(btrim(prompt)) > 0),
  options jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(options) = 'array'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','expired')),
  answer_text text, answered_by_person_id text, answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,question_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room(tenant_id,room_id),
  FOREIGN KEY (tenant_id,target_person_id) REFERENCES pcx.person(tenant_id,person_id)
);
CREATE INDEX IF NOT EXISTS human_question_inbox
  ON pcx.human_question(tenant_id,target_person_id,status,created_at ASC,question_id ASC);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['room_message','human_question'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (pcx.tenant_ok(tenant_id))
      WITH CHECK (pcx.tenant_ok(tenant_id))',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_r2(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE a text:='pcx_app_'||t; j text:='pcx_job_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT, INSERT ON pcx.room_message TO %I,%I',a,j);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.human_question TO %I',a);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.human_question TO %I',j);
  EXECUTE format('GRANT SELECT ON pcx.room_message,pcx.human_question TO %I',r);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_r2(text) FROM PUBLIC;
