CREATE OR REPLACE FUNCTION pcx.current_tenant() RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT t FROM (SELECT current_setting('app.tenant_id',true) AS t) x
    WHERE current_user::text IN ('pcx_app_'||t,'pcx_job_'||t,'pcx_audit_'||t)
$$;

-- Only the trusted source loads or edits drafts. The HTTP role can seal them.
CREATE TABLE IF NOT EXISTS pcx.quote_draft (
  tenant_id text NOT NULL REFERENCES pcx.tenant, business_no text, version_no integer CHECK (version_no>0),
  action text DEFAULT 'register_quote' CHECK (action='register_quote'),
  room_id text NOT NULL, applicant text NOT NULL, sales_id text NOT NULL, finance_id text,
  customer_ref text NOT NULL, recipient_ref text NOT NULL,
  price_fen bigint NOT NULL CHECK (price_fen BETWEEN 1 AND 9007199254740991),
  cost_fen bigint NOT NULL CHECK (cost_fen BETWEEN 0 AND 9007199254740991),
  currency text NOT NULL DEFAULT 'CNY' CHECK (currency='CNY'),
  tax_basis text NOT NULL CHECK (tax_basis IN ('inclusive','exclusive')),
  attachment_versions text[] NOT NULL CHECK (cardinality(attachment_versions) BETWEEN 1 AND 100),
  policy_version text NOT NULL, valid_until timestamptz NOT NULL CHECK (isfinite(valid_until)),
  frozen_at timestamptz,
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  FOREIGN KEY (tenant_id,room_id) REFERENCES pcx.room
);

CREATE OR REPLACE FUNCTION pcx.guard_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.frozen_at IS NOT NULL THEN
    RAISE EXCEPTION 'Frozen quote' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_quote ON pcx.quote_draft;
CREATE TRIGGER guard_quote BEFORE UPDATE OR DELETE ON pcx.quote_draft
  FOR EACH ROW EXECUTE FUNCTION pcx.guard_quote();
DROP TRIGGER IF EXISTS guard_quote ON pcx.case_version;
CREATE TRIGGER guard_quote BEFORE UPDATE OR DELETE ON pcx.case_version
  FOR EACH ROW EXECUTE FUNCTION pcx.guard_quote();

-- The request number is durable before the first OA call. Only a verified
-- instance becomes an approval in 001.
CREATE TABLE IF NOT EXISTS pcx.approval_state (
  tenant_id text NOT NULL REFERENCES pcx.tenant, business_no text, version_no integer,
  action text DEFAULT 'register_quote', state text NOT NULL DEFAULT 'FROZEN'
    CHECK (state IN ('FROZEN','SUBMITTED','APPROVED','RETURNED','CANCELLED','EXPIRED','MANUAL')),
  oa_request_no text, oa_instance_ref text, return_reason text,
  cancel_pending boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  FOREIGN KEY (tenant_id,business_no,version_no,action) REFERENCES pcx.case_version,
  UNIQUE (tenant_id,oa_request_no), UNIQUE (tenant_id,oa_instance_ref)
);

-- Column grants alone cannot distinguish submitting a request from signing it.
CREATE OR REPLACE FUNCTION pcx.guard_approval_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.oa_request_no IS NOT NULL AND NEW.oa_request_no IS DISTINCT FROM OLD.oa_request_no)
    OR (OLD.oa_instance_ref IS NOT NULL AND NEW.oa_instance_ref IS DISTINCT FROM OLD.oa_instance_ref)
    OR (NEW.state <> OLD.state AND NOT (
      (current_user::text='pcx_app_'||OLD.tenant_id AND (
        (OLD.state='FROZEN' AND NEW.state='SUBMITTED' AND NEW.oa_request_no IS NOT NULL)
        OR (OLD.state IN ('SUBMITTED','APPROVED') AND NEW.state='CANCELLED' AND NEW.cancel_pending)))
      OR (current_user::text='pcx_job_'||OLD.tenant_id AND (
        (OLD.state='SUBMITTED' AND NEW.state IN ('RETURNED','APPROVED') AND NEW.oa_instance_ref IS NOT NULL)
        OR (OLD.state IN ('FROZEN','SUBMITTED','APPROVED') AND NEW.state='EXPIRED')))))
  THEN RAISE EXCEPTION 'Invalid approval transition' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_approval_state ON pcx.approval_state;
CREATE TRIGGER guard_approval_state BEFORE UPDATE ON pcx.approval_state
  FOR EACH ROW EXECUTE FUNCTION pcx.guard_approval_state();

CREATE OR REPLACE FUNCTION pcx.guard_invalidation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.invalidated_at IS NOT NULL OR NEW.invalidated_at IS NULL THEN
    RAISE EXCEPTION 'Invalidation is final' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_invalidation ON pcx.approval;
CREATE TRIGGER guard_invalidation BEFORE UPDATE OF invalidated_at ON pcx.approval
  FOR EACH ROW EXECUTE FUNCTION pcx.guard_invalidation();

CREATE TABLE IF NOT EXISTS pcx.oa_event_buffer (
  tenant_id text NOT NULL REFERENCES pcx.tenant, event_id text,
  source text NOT NULL DEFAULT 'oa' CHECK (source='oa'),
  instance_ref text NOT NULL, evidence_ref text NOT NULL,
  arrival bigint GENERATED ALWAYS AS IDENTITY, processed_at timestamptz,
  PRIMARY KEY (tenant_id,event_id),
  FOREIGN KEY (tenant_id,source,event_id) REFERENCES pcx.inbox
);
CREATE INDEX IF NOT EXISTS oa_buffer_pending ON pcx.oa_event_buffer(tenant_id,instance_ref,arrival)
  WHERE processed_at IS NULL;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['quote_draft','approval_state','oa_event_buffer'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (tenant_id = pcx.current_tenant())
      WITH CHECK (tenant_id = pcx.current_tenant())',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_s4(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE a text:='pcx_app_'||t; j text:='pcx_job_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT ON pcx.quote_draft TO %I,%I',a,r);
  EXECUTE format('GRANT UPDATE(frozen_at) ON pcx.quote_draft TO %I',a);
  EXECUTE format('GRANT SELECT ON pcx.approval_state TO %I,%I,%I',a,j,r);
  EXECUTE format('GRANT INSERT(tenant_id,business_no,version_no,action),
    UPDATE(state,oa_request_no,cancel_pending) ON pcx.approval_state TO %I',a);
  EXECUTE format('GRANT UPDATE(invalidated_at) ON pcx.approval TO %I',a);
  EXECUTE format('GRANT UPDATE(state,oa_instance_ref,return_reason,cancel_pending) ON pcx.approval_state TO %I',j);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE(processed_at) ON pcx.oa_event_buffer TO %I',j);
  EXECUTE format('GRANT SELECT ON pcx.oa_event_buffer TO %I',r);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_s4(text) FROM PUBLIC;
