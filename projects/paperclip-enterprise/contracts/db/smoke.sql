-- 只在全新临时集群执行。所有样例角色和数据随本事务回滚。
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path=pcx,pg_catalog;
CREATE ROLE pcx_dir_t1 NOLOGIN;
CREATE ROLE pcx_app_t1 NOLOGIN;
CREATE ROLE pcx_job_t1 NOLOGIN;
CREATE ROLE pcx_audit_t1 NOLOGIN;
CREATE ROLE pcx_dir_t2 NOLOGIN;
CREATE ROLE pcx_app_t2 NOLOGIN;
CREATE ROLE pcx_job_t2 NOLOGIN;
CREATE ROLE pcx_audit_t2 NOLOGIN;
CALL pcx.grant_tenant('t1');
CALL pcx.grant_tenant('t2');

CREATE FUNCTION pcx.test_reject(label text, expected text, stmt text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE<>expected THEN RAISE; END IF;
    RAISE NOTICE 'PASS % [%]',label,SQLSTATE;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL % 未拒绝',label;
END $$;
CREATE FUNCTION pcx.test_true(label text, value boolean)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF value IS NOT TRUE THEN RAISE EXCEPTION 'FAIL %',label; END IF;
  RAISE NOTICE 'PASS %',label;
END $$;

SET LOCAL ROLE pcx_dir_t1;
INSERT INTO tenant VALUES('t1','company-01','示例甲');
INSERT INTO org_unit VALUES ('t1','root',NULL,'总部'),('t1','sales','root','销售'),('t1','fin','root','财务');
INSERT INTO person(tenant_id,person_id,issuer,subject) VALUES
 ('t1','owner','idp-1','s1'),('t1','lead','idp-1','s2'),('t1','fin','idp-1','s3'),('t1','tech','idp-1','s4');
INSERT INTO assignment(tenant_id,person_id,unit_id,role_code) VALUES
 ('t1','lead','sales','sales_lead'),('t1','fin','fin','finance');
INSERT INTO agent_binding(tenant_id,agent_id,owner_id,pc_agent_ref) VALUES
 ('t1','A','owner','pc-agent-A'),('t1','B','tech','pc-agent-B');
SELECT test_reject('01 跨租户写入','42501',
  $$INSERT INTO tenant VALUES ('t2','company-02','示例乙')$$);
SET LOCAL ROLE pcx_dir_t2;
INSERT INTO tenant VALUES ('t2','company-02','示例乙');
SELECT test_true('02 另一租户目录不可见',(SELECT count(*)=0 FROM person));
SELECT test_reject('03 跨租户外键','23503',
  $$INSERT INTO agent_binding(tenant_id,agent_id,owner_id,pc_agent_ref) VALUES ('t2','Z','owner','zzz')$$);

SET LOCAL ROLE pcx_app_t1;
INSERT INTO room VALUES ('t1','R1','owner','sales/q017',NULL);
INSERT INTO room_member(tenant_id,room_id,seat_id,person_id,owner_id,consent,decided_by,decided_at)
  SELECT 't1','R1',person_id,person_id,person_id,'accepted',person_id,now() FROM person;
SELECT test_reject('04 Agent 不能由其他人代为同意','23514',
  $$INSERT INTO room_member VALUES ('t1','R1','A',NULL,'A','owner','accepted','tech',now())$$);
INSERT INTO room_member VALUES
 ('t1','R1','A',NULL,'A','owner','accepted','owner',now()),
 ('t1','R1','B',NULL,'B','tech','accepted','tech',now());
INSERT INTO delegation VALUES ('t1','D','R1','task1','A','B',1,now()+interval '1 minute','fake-digest',now());
SELECT test_reject('05 租约过期转派','23514',
  $$INSERT INTO delegation VALUES ('t1','D2','R1','task1','A','B',2,now(),'fake-digest',now())$$);
SELECT test_reject('06 低毛利未指定财务','23514',
  $$INSERT INTO case_version VALUES('t1','Q-017',3,'register_quote','R1','owner','lead',NULL,
    12600000,10710000,repeat('a',64),'vault/Q-017/v3','m18',now(),now()+interval '30 minutes')$$);
SELECT test_reject('07 不允许申请人自批','23514',
  $$INSERT INTO case_version VALUES('t1','Q-017',3,'register_quote','R1','owner','owner','fin',
    12600000,10710000,repeat('a',64),'vault/Q-017/v3','m18',now(),now()+interval '30 minutes')$$);
INSERT INTO case_version VALUES('t1','Q-017',3,'register_quote','R1','owner','lead','fin',
    12600000,10710000,repeat('a',64),'vault/Q-017/v3','m18',now(),now()+interval '30 minutes');
INSERT INTO outbox(tenant_id,business_no,version_no,action,command)
    VALUES ('t1','Q-017',3,'register_quote','create_approval');
SELECT test_reject('08 应用不得修改冻结版','42501', $$UPDATE case_version SET price_fen=1$$);
SELECT test_reject('09 应用不得直接发登记命令','42501',
  $$INSERT INTO outbox(tenant_id,business_no,version_no,action,command)
    VALUES ('t1','Q-017',3,'register_quote','register_quote')$$);

SET LOCAL ROLE pcx_job_t1;
SELECT test_reject('10 审批绑定错误摘要','23503',
  $$INSERT INTO approval VALUES ('t1','Q-017',3,'register_quote',repeat('b',64),'OA-0001')$$);
INSERT INTO approval VALUES ('t1','Q-017',3,'register_quote',repeat('a',64),'OA-0001');
INSERT INTO inbox VALUES ('t1','oa','ev1','h1'),('t1','oa','ev2','h2');
SELECT test_reject('11 重复回调','23505', $$INSERT INTO inbox VALUES ('t1','oa','ev1','h1')$$);
INSERT INTO vote VALUES ('t1','Q-017',3,'register_quote','sales_lead','lead','approve','oa','ev1');
SELECT test_reject('12 缺财务签批','23514', $$INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote')$$);
SELECT test_reject('13 同一人不能计两票','23505',
  $$INSERT INTO vote VALUES ('t1','Q-017',3,'register_quote','finance','lead','approve','oa','ev2')$$);
SAVEPOINT conditional;
INSERT INTO vote VALUES ('t1','Q-017',3,'register_quote','finance','fin','conditional','oa','ev2');
SELECT test_reject('14 有条件通过不放行','23514', $$INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote')$$);
ROLLBACK TO conditional;
INSERT INTO vote VALUES ('t1','Q-017',3,'register_quote','finance','fin','approve','oa','ev2');
SAVEPOINT revoked;
SET LOCAL ROLE pcx_dir_t1;
UPDATE person SET active=false WHERE person_id='fin';
SET LOCAL ROLE pcx_job_t1;
SELECT test_reject('15 表决后撤权','23514', $$INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote')$$);
ROLLBACK TO revoked;
SAVEPOINT version_changed;
SET LOCAL ROLE pcx_app_t1;
INSERT INTO case_version VALUES('t1','Q-017',4,'register_quote','R1','owner','lead','fin',
  12600000,10710000,repeat('b',64),'vault/Q-017/v4','m18',now(),now()+interval '30 minutes');
SET LOCAL ROLE pcx_job_t1;
SELECT test_reject('16 改版后旧签批无效','23514', $$INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote')$$);
ROLLBACK TO version_changed;

INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote');
SELECT test_true('17 双签后意图与命令同事务入库',
 (SELECT count(*)=1 FROM effect) AND (SELECT count(*)=1 FROM outbox WHERE command='register_quote'));
SELECT test_reject('18 同版本登记去重','23505', $$INSERT INTO effect VALUES ('t1','Q-017',3,'register_quote')$$);
UPDATE effect SET state='registered',receipt_ref='REG-0001' WHERE business_no='Q-017';
SELECT test_true('19 内部回执可查',(SELECT receipt_ref='REG-0001' FROM effect));
INSERT INTO audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
  VALUES('t1','evt-audit-1','job','register_quote','Q-017/v3','ok','REG-0001');
SELECT test_reject('20 运行角色不得改审计记录','42501', $$UPDATE audit_log SET outcome='changed'$$);
SET LOCAL ROLE pcx_audit_t1;
SELECT test_true('21 同租户审计员可检索',(SELECT count(*)=1 FROM audit_log));
SET LOCAL ROLE pcx_audit_t2;
SELECT test_true('22 跨租户审计不可见',(SELECT count(*)=0 FROM audit_log));
RESET ROLE;
ROLLBACK;
\echo '22 项检查完成，模拟数据和角色均已回滚。'
