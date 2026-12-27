CREATE TABLE pcx.directory_import_batch (
  tenant_id text REFERENCES pcx.tenant, batch_id text,
  source text NOT NULL, source_version text NOT NULL, mode text NOT NULL,
  manifest_ref text NOT NULL, manifest_payload jsonb NOT NULL,
  initiator_person_id text NOT NULL, status text NOT NULL, etag text NOT NULL,
  publishable boolean NOT NULL, summary jsonb NOT NULL, diff jsonb NOT NULL,
  issues jsonb NOT NULL, requires_independent_approval boolean NOT NULL,
  published_by text, published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,batch_id)
);
CREATE TABLE pcx.operation (
  tenant_id text REFERENCES pcx.tenant, operation_id text, trace_id text NOT NULL,
  status text NOT NULL, resource_ref text NOT NULL, actor_ref text NOT NULL,
  visibility_scope text NOT NULL DEFAULT 'actor' CHECK (visibility_scope IN ('actor','tenant')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,operation_id)
);
CREATE TABLE pcx.idempotency_record (
  tenant_id text REFERENCES pcx.tenant, actor_ref text, route_key text, resource_key text,
  idempotency_key text, request_hash text NOT NULL, status_code integer NOT NULL,
  response_headers jsonb NOT NULL, response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,actor_ref,route_key,resource_key,idempotency_key)
);
CREATE TABLE pcx.suspension_version (
  tenant_id text, person_id text, source_version text NOT NULL,
  occurred_at timestamptz NOT NULL, event_order bigint NOT NULL, reason text NOT NULL,
  status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,person_id),
  FOREIGN KEY (tenant_id,person_id) REFERENCES pcx.person
);
CREATE TABLE pcx.registered_manifest (
  tenant_id text REFERENCES pcx.tenant, manifest_ref text, content jsonb NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,manifest_ref)
);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['directory_import_batch','operation','idempotency_record',
                              'suspension_version','registered_manifest']
  LOOP
    EXECUTE format('REVOKE ALL ON pcx.%I FROM PUBLIC',tbl);
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    -- ALL policies also use USING for WITH CHECK when that clause is omitted.
    EXECUTE format($policy$CREATE POLICY tenant_boundary ON pcx.%I FOR ALL USING (
      current_user::text IN ('pcx_dir_'||tenant_id,'pcx_app_'||tenant_id,
                             'pcx_job_'||tenant_id,'pcx_audit_'||tenant_id)
      AND current_setting('app.tenant_id',true)=tenant_id
    )$policy$,tbl);
  END LOOP;
END $$;

CREATE PROCEDURE pcx.grant_tenant_s1(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE d text:='pcx_dir_'||t; a text:='pcx_app_'||t; j text:='pcx_job_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.directory_import_batch TO %I',d);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.registered_manifest TO %I',d);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.operation, pcx.idempotency_record TO %I,%I',d,j);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.suspension_version TO %I',j);
  EXECUTE format('GRANT UPDATE(active) ON pcx.person TO %I',j);
  EXECUTE format('GRANT SELECT ON pcx.suspension_version TO %I',d);
  EXECUTE format('GRANT SELECT ON pcx.operation,pcx.directory_import_batch TO %I,%I',a,r);
  EXECUTE format('GRANT SELECT ON pcx.suspension_version,pcx.idempotency_record,pcx.registered_manifest TO %I',r);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_s1(text) FROM PUBLIC;
