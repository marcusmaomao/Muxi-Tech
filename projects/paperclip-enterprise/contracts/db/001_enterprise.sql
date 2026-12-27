-- PostgreSQL 16。仅在空白扩展库运行一次。与 Paperclip 无外键、无跨库读写。
-- 不在此文件创建登录角色。示例授权见末尾及 smoke.sql。
BEGIN;
CREATE SCHEMA pcx;
REVOKE ALL ON SCHEMA pcx FROM PUBLIC;
SET LOCAL search_path = pcx, pg_catalog;

CREATE TABLE tenant (
  tenant_id text PRIMARY KEY CHECK (tenant_id ~ '^[a-z][a-z0-9_]{0,31}$'),
  company_ref text NOT NULL UNIQUE, -- 外部 Paperclip 公司标识，本例一对一
  display_name text NOT NULL
);
CREATE TABLE org_unit (
  tenant_id text REFERENCES tenant, unit_id text, parent_id text, name text NOT NULL,
  PRIMARY KEY (tenant_id,unit_id),
  FOREIGN KEY (tenant_id,parent_id) REFERENCES org_unit,
  CHECK (unit_id <> parent_id)
);
CREATE TABLE person (
  tenant_id text REFERENCES tenant, person_id text,
  issuer text NOT NULL, subject text NOT NULL, pc_user_ref text,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,person_id),
  UNIQUE (tenant_id,issuer,subject), UNIQUE (tenant_id,pc_user_ref)
);
CREATE TABLE assignment (
  tenant_id text, person_id text, unit_id text, role_code text,
  valid_from timestamptz NOT NULL DEFAULT now(), valid_to timestamptz,
  PRIMARY KEY (tenant_id,person_id,unit_id,role_code,valid_from),
  FOREIGN KEY (tenant_id,person_id) REFERENCES person,
  FOREIGN KEY (tenant_id,unit_id) REFERENCES org_unit,
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE TABLE agent_binding (
  tenant_id text, agent_id text, owner_id text NOT NULL, pc_agent_ref text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id,agent_id), UNIQUE (tenant_id,pc_agent_ref),
  UNIQUE (tenant_id,agent_id,owner_id),
  FOREIGN KEY (tenant_id,owner_id) REFERENCES person
);
CREATE TABLE room (
  tenant_id text, room_id text, owner_id text NOT NULL, channel_ref text NOT NULL,
  closed_at timestamptz,
  PRIMARY KEY (tenant_id,room_id), UNIQUE (tenant_id,channel_ref),
  FOREIGN KEY (tenant_id,owner_id) REFERENCES person
);
CREATE TABLE room_member (
  tenant_id text, room_id text, seat_id text,
  person_id text, agent_id text, owner_id text NOT NULL,
  consent text NOT NULL DEFAULT 'pending' CHECK (consent IN ('pending','accepted','declined','revoked')),
  decided_by text, decided_at timestamptz,
  PRIMARY KEY (tenant_id,room_id,seat_id),
  UNIQUE (tenant_id,room_id,person_id), UNIQUE (tenant_id,room_id,agent_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES room,
  FOREIGN KEY (tenant_id,person_id) REFERENCES person,
  FOREIGN KEY (tenant_id,owner_id) REFERENCES person,
  FOREIGN KEY (tenant_id,agent_id,owner_id) REFERENCES agent_binding(tenant_id,agent_id,owner_id),
  CHECK (num_nonnulls(person_id,agent_id)=1 AND (person_id IS NULL OR person_id=owner_id)),
  CHECK ((consent='pending' AND decided_by IS NULL AND decided_at IS NULL) OR
         (consent<>'pending' AND decided_by IS NOT NULL AND decided_by=owner_id AND decided_at IS NOT NULL))
);
CREATE TABLE delegation (
  tenant_id text, delegation_id text, room_id text NOT NULL, task_ref text NOT NULL,
  from_agent text NOT NULL, to_agent text NOT NULL,
  claim_epoch bigint NOT NULL CHECK (claim_epoch > 0), lease_until timestamptz NOT NULL,
  claim_digest text NOT NULL, handoff_at timestamptz,
  PRIMARY KEY (tenant_id,delegation_id), UNIQUE (tenant_id,task_ref,claim_epoch),
  FOREIGN KEY (tenant_id,room_id,from_agent) REFERENCES room_member(tenant_id,room_id,agent_id),
  FOREIGN KEY (tenant_id,room_id,to_agent) REFERENCES room_member(tenant_id,room_id,agent_id),
  CHECK (from_agent <> to_agent), CHECK (handoff_at IS NULL OR handoff_at < lease_until)
);

-- 金额单位为人民币分。只存冻结摘要和受控引用，正文、实际收件人由外部保管。
CREATE TABLE case_version (
  tenant_id text, business_no text, version_no integer CHECK (version_no>0),
  action text CHECK (action='register_quote'),
  room_id text NOT NULL, applicant text NOT NULL, sales_id text NOT NULL, finance_id text,
  price_fen bigint NOT NULL CHECK (price_fen>0), cost_fen bigint NOT NULL CHECK (cost_fen>=0),
  packet_hash text NOT NULL CHECK (packet_hash ~ '^[0-9a-f]{64}$'),
  object_ref text NOT NULL, policy_version text NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  UNIQUE (tenant_id,business_no,version_no,action,packet_hash),
  FOREIGN KEY (tenant_id,room_id) REFERENCES room,
  FOREIGN KEY (tenant_id,room_id,applicant) REFERENCES room_member(tenant_id,room_id,person_id),
  FOREIGN KEY (tenant_id,room_id,sales_id) REFERENCES room_member(tenant_id,room_id,person_id),
  FOREIGN KEY (tenant_id,room_id,finance_id) REFERENCES room_member(tenant_id,room_id,person_id),
  CHECK (applicant<>sales_id AND (finance_id IS NULL OR finance_id NOT IN (applicant,sales_id))),
  CHECK ((price_fen::numeric-cost_fen)*100 >= price_fen::numeric*18 OR finance_id IS NOT NULL),
  CHECK (frozen_at < expires_at)
);
CREATE TABLE approval (
  tenant_id text, business_no text, version_no integer, action text,
  packet_hash text NOT NULL, oa_ref text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(),
  invalidated_at timestamptz,
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  UNIQUE (tenant_id,oa_ref),
  FOREIGN KEY (tenant_id,business_no,version_no,action,packet_hash)
    REFERENCES case_version(tenant_id,business_no,version_no,action,packet_hash)
);
CREATE TABLE inbox (
  tenant_id text REFERENCES tenant, source text, event_id text,
  payload_hash text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,source,event_id)
);
CREATE TABLE vote (
  tenant_id text, business_no text, version_no integer, action text,
  role_code text CHECK (role_code IN ('sales_lead','finance')),
  person_id text NOT NULL, verdict text NOT NULL CHECK (verdict IN ('approve','reject','conditional')),
  source text NOT NULL DEFAULT 'oa' CHECK(source='oa'), event_id text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,business_no,version_no,action,role_code),
  UNIQUE (tenant_id,business_no,version_no,action,person_id), UNIQUE (tenant_id,source,event_id),
  FOREIGN KEY (tenant_id,person_id) REFERENCES person,
  FOREIGN KEY (tenant_id,business_no,version_no,action) REFERENCES approval,
  FOREIGN KEY (tenant_id,source,event_id) REFERENCES inbox
);
CREATE TABLE effect (
  tenant_id text, business_no text, version_no integer, action text,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','unknown','registered','manual')),
  receipt_ref text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,business_no,version_no,action),
  FOREIGN KEY (tenant_id,business_no,version_no,action) REFERENCES approval,
  UNIQUE (tenant_id,receipt_ref),
  CHECK ((state='registered') = (receipt_ref IS NOT NULL))
);
CREATE TABLE outbox (
  tenant_id text, business_no text, version_no integer, action text,
  command text CHECK (command IN ('create_approval','register_quote')),
  enqueued_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (tenant_id,business_no,version_no,action,command),
  FOREIGN KEY (tenant_id,business_no,version_no,action) REFERENCES case_version
);
CREATE INDEX outbox_pending ON outbox(tenant_id,enqueued_at) WHERE sent_at IS NULL;
CREATE TABLE audit_log (
  tenant_id text REFERENCES tenant, event_id text, occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_ref text NOT NULL, operation text NOT NULL, object_ref text NOT NULL,
  outcome text NOT NULL, evidence_ref text NOT NULL,
  PRIMARY KEY (tenant_id,event_id)
);

-- 对登记意图进行本地复查，不以数据库触发器代替外部 OA 的授权与查单。
CREATE FUNCTION pcx.verify_intent() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog,pcx AS $$
DECLARE c pcx.case_version%ROWTYPE;
BEGIN
  SELECT cv.* INTO STRICT c FROM pcx.case_version cv
    WHERE (cv.tenant_id,cv.business_no,cv.version_no,cv.action)
          =(NEW.tenant_id,NEW.business_no,NEW.version_no,NEW.action);
  IF NEW.state<>'pending' OR c.expires_at<=clock_timestamp()
     OR EXISTS (SELECT 1 FROM pcx.case_version x WHERE x.tenant_id=c.tenant_id
         AND x.business_no=c.business_no AND x.action=c.action AND x.version_no>c.version_no)
     OR NOT EXISTS (SELECT 1 FROM pcx.approval a WHERE
          (a.tenant_id,a.business_no,a.version_no,a.action)=(c.tenant_id,c.business_no,c.version_no,c.action)
          AND a.invalidated_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM pcx.room r WHERE r.tenant_id=c.tenant_id
          AND r.room_id=c.room_id AND r.closed_at IS NULL)
  THEN RAISE EXCEPTION '报价过期、改版、已撤回或房间已关闭' USING ERRCODE='23514'; END IF;

  IF EXISTS (SELECT 1 FROM pcx.room_member m
      JOIN pcx.person p ON p.tenant_id=m.tenant_id AND p.person_id=m.owner_id
      LEFT JOIN pcx.agent_binding b ON b.tenant_id=m.tenant_id AND b.agent_id=m.agent_id
      WHERE m.tenant_id=c.tenant_id AND m.room_id=c.room_id AND
        (m.consent<>'accepted' OR NOT p.active OR (m.agent_id IS NOT NULL AND b.active IS NOT TRUE)))
  THEN RAISE EXCEPTION '成员未同意或已停用' USING ERRCODE='23514'; END IF;

  IF EXISTS (
    SELECT 1 FROM (VALUES ('sales_lead',c.sales_id),('finance',c.finance_id)) AS required(role_code,person_id)
    WHERE required.person_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM pcx.vote v JOIN pcx.assignment a
        ON (v.tenant_id,v.person_id,v.role_code)=(a.tenant_id,a.person_id,a.role_code)
      WHERE (v.tenant_id,v.business_no,v.version_no,v.action)=(c.tenant_id,c.business_no,c.version_no,c.action)
        AND v.verdict='approve' AND v.role_code=required.role_code AND v.person_id=required.person_id
        AND v.decided_at>=c.frozen_at AND v.decided_at<=clock_timestamp()
        AND a.valid_from<=v.decided_at AND (a.valid_to IS NULL OR a.valid_to>clock_timestamp())))
  THEN RAISE EXCEPTION '独立签批不完整或授权过期' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_intent BEFORE INSERT ON pcx.effect
FOR EACH ROW EXECUTE FUNCTION pcx.verify_intent();

-- 插入意图的同一事务自动建立待发命令。应用没有直接插入 register_quote 命令的权利。
CREATE FUNCTION pcx.enqueue_intent() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog,pcx AS $$
BEGIN
  INSERT INTO pcx.outbox(tenant_id,business_no,version_no,action,command)
  VALUES(NEW.tenant_id,NEW.business_no,NEW.version_no,NEW.action,'register_quote');
  RETURN NEW;
END $$;
CREATE TRIGGER enqueue_intent AFTER INSERT ON pcx.effect
FOR EACH ROW EXECUTE FUNCTION pcx.enqueue_intent();

-- 日常执行身份由数据库当前角色确定。每个角色绑定一个租户，不信任调用方设置的租户变量。
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['tenant','org_unit','person','assignment','agent_binding','room',
      'room_member','delegation','case_version','approval','vote','effect','outbox','inbox','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE pcx.%I ENABLE ROW LEVEL SECURITY',tbl);
    EXECUTE format('ALTER TABLE pcx.%I FORCE ROW LEVEL SECURITY',tbl);
    EXECUTE format($q$CREATE POLICY tenant_boundary ON pcx.%I USING
      (current_user::text IN ('pcx_dir_'||tenant_id,'pcx_app_'||tenant_id,
                              'pcx_job_'||tenant_id,'pcx_audit_'||tenant_id))$q$,tbl);
    -- PostgreSQL 对 ALL 策略省略 WITH CHECK 时将 USING 也用于新增及更新。
  END LOOP;
END $$;

-- 使用额外的限制性策略约束 outbox 写入。命令行不携带客户明文或授权凭证。
CREATE POLICY route_command ON pcx.outbox AS RESTRICTIVE FOR INSERT WITH CHECK (
   (command='create_approval' AND current_user::text='pcx_app_'||tenant_id) OR
   (command='register_quote' AND current_user::text='pcx_job_'||tenant_id AND EXISTS (
      SELECT 1 FROM pcx.effect e WHERE (e.tenant_id,e.business_no,e.version_no,e.action)
      =(outbox.tenant_id,outbox.business_no,outbox.version_no,outbox.action)
      AND e.state='pending'))
);

-- 由迁移所有者调用。预先创建无超级权限、无 BYPASSRLS 的四个独立角色。
CREATE PROCEDURE pcx.grant_tenant(t text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pcx AS $$
DECLARE d text:='pcx_dir_'||t; a text:='pcx_app_'||t; j text:='pcx_job_'||t; r text:='pcx_audit_'||t;
BEGIN
  IF t IS NULL OR t !~ '^[a-z][a-z0-9_]{0,31}$' THEN RAISE EXCEPTION '租户标识错误'; END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA pcx TO %I,%I,%I,%I',d,a,j,r);
  EXECUTE format('GRANT INSERT ON pcx.audit_log TO %I,%I,%I',d,a,j);
  EXECUTE format('GRANT SELECT ON pcx.audit_log TO %I',r);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.tenant TO %I',d);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON pcx.org_unit,pcx.person,pcx.assignment,pcx.agent_binding TO %I',d);
  EXECUTE format('GRANT SELECT ON pcx.tenant,pcx.org_unit,pcx.person,pcx.assignment,pcx.agent_binding,
                  pcx.room,pcx.room_member,pcx.delegation,pcx.case_version,pcx.approval,pcx.vote,pcx.effect,pcx.outbox TO %I,%I',a,j);
  EXECUTE format('GRANT INSERT, UPDATE ON pcx.room,pcx.room_member,pcx.delegation TO %I',a);
  EXECUTE format('GRANT INSERT ON pcx.case_version,pcx.outbox TO %I',a);
  EXECUTE format('GRANT INSERT ON pcx.approval,pcx.vote,pcx.effect,pcx.outbox TO %I',j);
  EXECUTE format('GRANT SELECT, INSERT ON pcx.inbox TO %I',j);
  EXECUTE format('GRANT UPDATE(invalidated_at) ON pcx.approval TO %I',j);
  EXECUTE format('GRANT UPDATE(state,receipt_ref) ON pcx.effect TO %I',j);
  EXECUTE format('GRANT UPDATE(attempts,sent_at) ON pcx.outbox TO %I',j);
END $$;
REVOKE ALL ON PROCEDURE pcx.grant_tenant(text) FROM PUBLIC;
COMMIT;
