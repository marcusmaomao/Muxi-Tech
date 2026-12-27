CREATE TABLE IF NOT EXISTS pcx.action_receipt_meta (
  tenant_id text NOT NULL REFERENCES pcx.tenant, business_no text NOT NULL, version_no integer NOT NULL,
  action text NOT NULL DEFAULT 'register_quote' CHECK (action='register_quote'),
  state text NOT NULL CHECK (state IN ('FROZEN','PENDING','APPROVED','DISPATCHING','UNKNOWN','VERIFIED',
    'REJECTED','RETURNED','REVOKED','EXPIRED','MANUAL','CORRECTION_REQUIRED')),
  write_locked boolean NOT NULL DEFAULT false,
  registration_id text, verified_at timestamptz, evidence_refs text[] NOT NULL DEFAULT '{}',
  reconcile_attempts integer NOT NULL DEFAULT 0 CHECK (reconcile_attempts >= 0),
  notification_count integer NOT NULL DEFAULT 0 CHECK (notification_count >= 0),
  correction_ref text, trace_id text NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1), etag text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  FOREIGN KEY (tenant_id,business_no,version_no,action) REFERENCES pcx.case_version,
  CHECK ((state='VERIFIED') = (registration_id IS NOT NULL AND verified_at IS NOT NULL AND cardinality(evidence_refs)>=1)),
  CHECK (state='VERIFIED' OR (registration_id IS NULL AND verified_at IS NULL)),
  CHECK (state<>'UNKNOWN' OR write_locked)
);

CREATE TABLE IF NOT EXISTS pcx.cost_ledger (
  tenant_id text NOT NULL REFERENCES pcx.tenant, entry_id text NOT NULL, trace_id text NOT NULL,
  business_no text, task_id text, agent_id text, org_unit_id text,
  category text NOT NULL CHECK (category IN ('reported','estimated','unpriced','subscription','actual_paid')),
  currency text NOT NULL DEFAULT 'CNY' CHECK (currency='CNY'),
  amount_fen bigint, rmb_fen bigint, is_retry boolean NOT NULL DEFAULT false,
  subscription_batch_id text, contract_version text NOT NULL DEFAULT 'v1',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,entry_id),
  CHECK ((category='unpriced' AND amount_fen IS NULL AND rmb_fen IS NULL) OR
    (category<>'unpriced' AND amount_fen IS NOT NULL AND amount_fen>=0 AND rmb_fen IS NOT NULL AND rmb_fen>=0))
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_ledger_sub_batch_uidx ON pcx.cost_ledger (tenant_id,subscription_batch_id)
  WHERE subscription_batch_id IS NOT NULL;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['action_receipt_meta','cost_ledger'] LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_boundary ON pcx.%I',tbl);
    EXECUTE format('CREATE POLICY tenant_boundary ON pcx.%I USING (tenant_id=pcx.current_tenant())
      WITH CHECK (tenant_id=pcx.current_tenant())',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE PROCEDURE pcx.grant_tenant_s5(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE a text:='pcx_app_'||t; j text:='pcx_job_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION 'Invalid tenant'; END IF;
  EXECUTE format('GRANT SELECT ON pcx.quote_draft TO %I',j);
  EXECUTE format('GRANT SELECT ON pcx.action_receipt_meta TO %I,%I,%I',a,j,r);
  EXECUTE format('GRANT INSERT, UPDATE ON pcx.action_receipt_meta TO %I',j);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.cost_ledger TO %I,%I',a,j);
  EXECUTE format('GRANT SELECT ON pcx.cost_ledger TO %I',r);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant_s5(text) FROM PUBLIC;
