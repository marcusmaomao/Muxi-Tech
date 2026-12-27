import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { migrate } from '../src/db/migrate.mjs'
import { database, tenants } from './database.mjs'

let db
before(async () => { db = await database() })
after(async () => { await db?.close() })

test('fresh, repeat, adopt existing schema, reject checksum drift', async () => {
  const { admin } = db
  const history = () => admin.query('SELECT * FROM public.pcx_schema_migrations ORDER BY version')
  const initial = (await history()).rows
  assert.deepEqual(initial.map(r => r.version), ['001_enterprise','002_s1_foundation','003_s2_rooms','004_s3_tasks','005_s4_quotes_approvals','006_s5_actions_audit_cost','007_r2_room_collab','008_r3_feishu_bridge','009_r5_open_id_and_whiteboard','010_r6_prd_targets','011_r7_agents_and_connectors','012_r8_data_boundary_and_hitl','013_r9_workflow_and_templates','014_r10_strict_boundary_and_rules','015_r11_skill_registry_and_workflow_exec','016_r12_cn_im_and_template_bundles'])
  await migrate(admin)
  assert.deepEqual((await history()).rows, initial)
  await admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='004_s3_tasks'")
  await migrate(admin)
  assert.equal((await history()).rows[3].sha256, initial[3].sha256)
  await admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='001_enterprise'")
  await migrate(admin)
  assert.equal((await history()).rows[0].sha256, initial[0].sha256)
  assert.equal((await admin.query('SELECT * FROM pcx.tenant')).rowCount, 2)
  await admin.query("UPDATE public.pcx_schema_migrations SET sha256='bad' WHERE version='001_enterprise'")
  await assert.rejects(migrate(admin), /Checksum mismatch/)
  await admin.query("UPDATE public.pcx_schema_migrations SET sha256=$1 WHERE version='001_enterprise'", [initial[0].sha256])
})

test('login and all tenant roles enforce RLS without inherited login privileges', async () => {
  const { rows } = await db.admin.query('SELECT * FROM pg_roles WHERE rolname=ANY($1::text[])', [db.roles])
  assert.equal(rows.length, 9)
  for (const role of rows) {
    assert.equal(role.rolsuper, false)
    assert.equal(role.rolbypassrls, false)
    assert.equal(role.rolcanlogin, role.rolname === 'pcx_runtime')
  }
  await assert.rejects(db.pool.query('SELECT * FROM pcx.person'), { code: '42501' })
  await assert.rejects(db.tx('t_alpha;reset role', () => {}), /Invalid tenant/)
})

test('role boundary on 001 and dual role / setting boundary on all 002 tables', async () => {
  for (const t of tenants) {
    await db.tx(t, async c => {
      await c.query("INSERT INTO pcx.person VALUES ($1,'p','issuer','sub')", [t])
      await c.query("INSERT INTO pcx.org_unit VALUES ($1,'u',null,'unit')", [t])
      await c.query("INSERT INTO pcx.assignment VALUES ($1,'p','u','review')", [t])
      await c.query(`INSERT INTO pcx.directory_import_batch VALUES
        ($1,'batch','hr','1','full','ref','{}','p','ready','tag',true,'{}','{}','[]',false)`, [t])
      await c.query("INSERT INTO pcx.operation VALUES ($1,'op','trace','succeeded','ref','actor')", [t])
      await c.query("INSERT INTO pcx.idempotency_record VALUES ($1,'actor','r','k','id','hash',202,'{}','{}')", [t])
      await c.query("INSERT INTO pcx.registered_manifest VALUES ($1,'ref','{}',repeat('a',64))", [t])
    })
    await db.tx(t, c => c.query("INSERT INTO pcx.suspension_version VALUES ($1,'p','1',now(),1,'hr','suspended')", [t]), 'job')
  }
  const core = ['person','org_unit','assignment']
  const added = ['directory_import_batch','operation','idempotency_record','suspension_version','registered_manifest']
  for (const table of [...core, ...added]) {
    await db.tx('t_alpha', async c => {
      assert.deepEqual((await c.query(`SELECT tenant_id FROM pcx.${table}`)).rows, [{ tenant_id: 't_alpha' }])
      await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
      const result = await c.query(`SELECT tenant_id FROM pcx.${table}`)
      assert.deepEqual(result.rows, core.includes(table) ? [{ tenant_id: 't_alpha' }] : [])
    })
    const update = () => db.tx('t_alpha', c => c.query(
      `UPDATE pcx.${table} SET tenant_id='t_alpha' WHERE tenant_id='t_beta'`),
      table === 'suspension_version' ? 'job' : 'dir')
    if (['operation','idempotency_record','registered_manifest'].includes(table))
      await assert.rejects(update(), { code: '42501' })
    else assert.equal((await update()).rowCount, 0)
    await assert.rejects(db.tx('t_alpha', c => c.query(
      `INSERT INTO pcx.${table} SELECT * FROM pcx.${table} WHERE false RETURNING *`),
      'audit'), { code: '42501' })
  }
  await assert.rejects(db.tx('t_alpha', c => c.query(
    "INSERT INTO pcx.operation VALUES ('t_beta','other','t','succeeded','r','a')")), { code: '42501' })
  await assert.rejects(db.pool.query('SELECT * FROM pcx.operation'), { code: '42501' })
})

test('S2 requires both tenant boundaries and reserves each open business number once', async () => {
  const tables = ['project_member','room_plan','plan_seat']
  const result = await db.admin.query(`SELECT relname FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`, [tables])
  assert.equal(result.rowCount, tables.length)
  for (const t of tenants) {
    await db.tx(t, c => c.query("INSERT INTO pcx.person VALUES ($1,'room-owner','idp','room-owner')", [t]))
    await db.tx(t, c => c.query("INSERT INTO pcx.project_member VALUES ($1,'project','room-owner')", [t]))
    await db.tx(t, async c => {
      await c.query(`INSERT INTO pcx.room_plan(tenant_id,plan_id,project_ref,business_no,owner_id,scope_version)
        VALUES ($1,'plan','project','Q','room-owner','v1')`, [t])
      await c.query(`INSERT INTO pcx.plan_seat(tenant_id,plan_id,seat_id,owner_id,role_code)
        VALUES ($1,'plan','seat','room-owner','review')`, [t])
      await c.query(`INSERT INTO pcx.room(tenant_id,room_id,owner_id,channel_ref,business_no)
        VALUES ($1,'room','room-owner','channel','Q')`, [t])
    }, 'app')
  }
  for (const table of tables) await db.tx('t_alpha', async c => {
    const read = async () => (await c.query(`SELECT tenant_id FROM pcx.${table}`)).rows
    assert.deepEqual(await read(), [{ tenant_id: 't_alpha' }])
    await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
    assert.deepEqual(await read(), [])
  }, 'app')
  await assert.rejects(db.tx('t_alpha', c => c.query(
    "INSERT INTO pcx.project_member VALUES ('t_beta','other','room-owner')")), { code: '42501' })
  const insert = () => db.tx('t_alpha', c => c.query(`INSERT INTO pcx.room
    (tenant_id,room_id,owner_id,channel_ref,business_no) VALUES ('t_alpha','next','room-owner','next','Q')`), 'app')
  await assert.rejects(insert(), { code: '23505' })
  await db.tx('t_alpha', c => c.query("UPDATE pcx.room SET closed_at=now() WHERE room_id='room'"), 'app')
  await insert()
})

test('S3 forces tenant role and setting on tasks and dependencies', async () => {
  const tables = ['task','task_need']
  const flags = await db.admin.query(`SELECT relname FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`, [tables])
  assert.equal(flags.rowCount, tables.length)
  for (const t of tenants) {
    await db.tx(t, async c => {
      await c.query("INSERT INTO pcx.person VALUES ($1,'dispatcher','local','dispatcher')", [t])
      await c.query("INSERT INTO pcx.agent_binding VALUES ($1,'A','dispatcher','agent-A')", [t])
    })
    await db.tx(t, async c => {
      await c.query("INSERT INTO pcx.room VALUES ($1,'tasks','dispatcher','task-channel')", [t])
      await c.query(`INSERT INTO pcx.room_member(tenant_id,room_id,seat_id,agent_id,owner_id)
        VALUES ($1,'tasks','seat','A','dispatcher')`, [t])
      await c.query(`INSERT INTO pcx.task(tenant_id,task_ref,room_id,order_ref,task_key,version_no,input_refs,assignee_ref)
        VALUES ($1,'one','tasks','order','one',1,'{doc}','A'),($1,'two','tasks','order','two',1,'{doc}','A')`, [t])
      await c.query("INSERT INTO pcx.task_need VALUES ($1,'order','two','one')", [t])
    }, 'app')
  }
  for (const table of tables) await db.tx('t_alpha', async c => {
    const read = async () => (await c.query(`SELECT DISTINCT tenant_id FROM pcx.${table}`)).rows
    assert.deepEqual(await read(), [{ tenant_id: 't_alpha' }])
    await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
    assert.deepEqual(await read(), [])
  }, 'job')
  for (const sql of [
    "INSERT INTO pcx.task VALUES ('t_beta','three','tasks','order','three',1,'{doc}','A')",
    "INSERT INTO pcx.task_need VALUES ('t_beta','order','one','two')"
  ]) await assert.rejects(db.tx('t_alpha', c => c.query(sql), 'app'), { code: '42501' })
  assert.equal((await db.tx('t_alpha', c => c.query(
    "UPDATE pcx.task SET state='manual' WHERE tenant_id='t_beta'"), 'job')).rowCount, 0)
  await assert.rejects(db.tx('t_alpha', c => c.query('SELECT * FROM pcx.task')), { code: '42501' })
})

test('S4 migration can be adopted again and enforces both tenant boundaries', async () => {
  const version = '005_s4_quotes_approvals'
  const checksum = async () => (await db.admin.query(
    'SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1', [version])).rows[0].sha256
  const original = await checksum()
  await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1', [version])
  await migrate(db.admin)
  assert.equal(await checksum(), original)
  const tables = ['quote_draft','approval_state','oa_event_buffer']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`, [tables])).rowCount, tables.length)
  for (const t of tenants) {
    await db.tx(t, c => c.query("INSERT INTO pcx.person VALUES ($1,'s4','local','s4'),($1,'s5','local','s5')", [t]))
    await db.tx(t, async c => {
      await c.query("INSERT INTO pcx.room VALUES ($1,'s4','s4','s4')", [t])
      await c.query(`INSERT INTO pcx.room_member(tenant_id,room_id,seat_id,person_id,owner_id)
        VALUES ($1,'s4','s4','s4','s4'),($1,'s4','s5','s5','s5')`, [t])
      await c.query(`INSERT INTO pcx.case_version VALUES
        ($1,'Q',1,'register_quote','s4','s4','s5',null,100,80,repeat('a',64),'ref','p',now(),now()+interval '1 day')`, [t])
      await c.query("INSERT INTO pcx.approval_state(tenant_id,business_no,version_no) VALUES ($1,'Q',1)", [t])
    }, 'app')
    await db.admin.query(`INSERT INTO pcx.quote_draft(tenant_id,business_no,version_no,room_id,applicant,sales_id,
      price_fen,cost_fen,customer_ref,recipient_ref,tax_basis,attachment_versions,policy_version,valid_until,frozen_at)
      VALUES ($1,'Q',1,'s4','s4','s5',100,80,'c','r','inclusive','{a}','p',now()+interval '1 day',now())`, [t])
    await db.tx(t, async c => {
      await c.query("INSERT INTO pcx.inbox VALUES ($1,'oa','e','hash')", [t])
      await c.query("INSERT INTO pcx.oa_event_buffer(tenant_id,event_id,instance_ref,evidence_ref) VALUES ($1,'e','i','r')", [t])
    }, 'job')
  }
  for (const table of tables) await db.tx('t_alpha', async c => {
    const read = async () => (await c.query(`SELECT tenant_id FROM pcx.${table}`)).rows
    assert.deepEqual(await read(), [{ tenant_id: 't_alpha' }])
    await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
    assert.deepEqual(await read(), [])
  }, 'audit')
  for (const kind of ['app','job']) for (const table of ['case_version','quote_draft'])
    for (const sql of [`UPDATE pcx.${table} SET price_fen=1`,`DELETE FROM pcx.${table}`])
      await assert.rejects(db.tx('t_alpha', c => c.query(sql), kind), { code: '42501' })
  for (const table of ['case_version','quote_draft']) {
    await assert.rejects(db.admin.query(`UPDATE pcx.${table} SET price_fen=1`), { code: '23514' })
    await assert.rejects(db.admin.query(`DELETE FROM pcx.${table}`), { code: '23514' })
  }
  await assert.rejects(db.tx('t_alpha', c => c.query(
    "UPDATE pcx.approval_state SET state='APPROVED'"), 'app'), { code: '23514' })
  await assert.rejects(db.tx('t_alpha', c => c.query(
    "INSERT INTO pcx.oa_event_buffer(tenant_id,event_id,instance_ref,evidence_ref) VALUES ('t_beta','x','i','r')"),
    'job'), { code: '42501' })
})

test('S5 repeat migration, tenant boundaries, receipt and cost constraints', async () => {
  const version = '006_s5_actions_audit_cost'
  const removed = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
  await migrate(db.admin)
  assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,
    removed.rows)
  const tables = ['action_receipt_meta','cost_ledger']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,2)
  const insert = `INSERT INTO pcx.cost_ledger(tenant_id,entry_id,trace_id,category,amount_fen,rmb_fen,subscription_batch_id)
    VALUES ($1,$2,'t',$3,$4,$5,$6)`
  for (const t of tenants) {
    await db.tx(t,c => c.query(insert,[t,'a','subscription',5,5,'batch']),'app')
    await db.tx(t,c => c.query(`INSERT INTO pcx.action_receipt_meta
      (tenant_id,business_no,version_no,state,write_locked,trace_id,etag)
      VALUES ($1,'Q',1,'UNKNOWN',true,'t','e')`,[t]),'job')
  }
  for (const table of tables) for (const role of ['app','job','audit']) await db.tx('t_alpha',async c => {
    const read = async () => (await c.query(`SELECT tenant_id FROM pcx.${table}`)).rows
    assert.deepEqual(await read(),[{ tenant_id: 't_alpha' }])
    await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
    assert.deepEqual(await read(),[])
  },role)
  const add = (...args) => db.tx('t_alpha',c => c.query(insert,args),'job')
  await assert.rejects(add('t_alpha','b','subscription',5,5,'batch'),{ code: '23505' })
  await assert.rejects(add('t_beta','b','reported',1,1,null),{ code: '42501' })
  for (const [amount,rmb] of [[0,null],[null,0],[0,0]])
    await assert.rejects(add('t_alpha','b','unpriced',amount,rmb,null),{ code: '23514' })
  await add('t_alpha','b','unpriced',null,null,null)
  for (const change of ["state='VERIFIED'",'write_locked=false'])
    await assert.rejects(db.tx('t_alpha',c => c.query('UPDATE pcx.action_receipt_meta SET ' + change),'job'),{ code: '23514' })
  await assert.rejects(db.tx('t_alpha',c => c.query('UPDATE pcx.action_receipt_meta SET revision=2'),'app'),{ code: '42501' })
})

test('R2 migration replays with forced tenant isolation and employee-only answer writes', async () => {
  await db.admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='007_r2_room_collab'")
  await migrate(db.admin)
  await migrate(db.admin)
  const tables = ['room_message','human_question']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`, [tables])).rowCount, 2)
  for (const t of tenants) {
    await db.tx(t, c => c.query("INSERT INTO pcx.person VALUES ($1,'r2','local','r2')", [t]))
    await db.tx(t, c => c.query("INSERT INTO pcx.room VALUES ($1,'r2','r2','r2')", [t]), 'app')
    await db.tx(t, async c => {
      await c.query(`INSERT INTO pcx.room_message(tenant_id,message_id,room_id,kind,sender_type,sender_ref,body)
        VALUES ($1,'m','r2','discussion','agent','a','hello')`, [t])
      await c.query(`INSERT INTO pcx.human_question
        (tenant_id,question_id,room_id,asked_by_type,asked_by_ref,target_person_id,prompt)
        VALUES ($1,'q','r2','agent','a','r2','ok?')`, [t])
    }, 'job')
  }
  for (const t of tenants) {
    for (const role of ['app','job','audit']) await db.tx(t, async c => {
      for (const table of tables)
        assert.deepEqual((await c.query('SELECT tenant_id FROM pcx.' + table)).rows, [{ tenant_id: t }])
      await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenants.find(other => other !== t)])
      for (const table of tables) assert.equal((await c.query('SELECT 1 FROM pcx.' + table)).rowCount, 0)
    }, role)
    await assert.rejects(db.tx(t, c => c.query("UPDATE pcx.human_question SET status='expired'"), 'job'),
      { code: '42501' })
  }
})

test('R3 bridge migration replays and forces tenant boundaries on every bridge table', async () => {
  await db.admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='008_r3_feishu_bridge'")
  await migrate(db.admin)
  await migrate(db.admin)
  const inserts = {
    feishu_group_bridge: "(tenant_id,room_id,bridge_id,owner_person_id) VALUES ($1,'r3',$2,'r3')",
    external_guest: "(tenant_id,room_id,guest_id,feishu_open_id,display_name) VALUES ($1,'r3',$2,'g','G')",
    feishu_outbox: "(tenant_id,room_id,outbox_id,message_kind) VALUES ($1,'r3',$2,'discussion')"
  }
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[Object.keys(inserts)])).rowCount,3)
  for (const t of tenants) {
    await db.tx(t,c => c.query("INSERT INTO pcx.person VALUES ($1,'r3','local','r3')",[t]))
    await db.tx(t,c => c.query("INSERT INTO pcx.room VALUES ($1,'r3','r3','r3')",[t]),'app')
    for (const [table,values] of Object.entries(inserts))
      await db.tx(t,c => c.query('INSERT INTO pcx.' + table + values,[t,t]),'job')
  }
  for (const [table,values] of Object.entries(inserts)) for (const role of ['app','job','audit']) {
    await db.tx('t_alpha',async c => {
      const { rows: [check] } = await c.query('SELECT row_security_active($1::regclass) AS active',['pcx.' + table])
      assert.equal(check.active,true)
      const read = async () => (await c.query('SELECT tenant_id FROM pcx.' + table)).rows
      assert.deepEqual(await read(),[{ tenant_id:'t_alpha' }])
      await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
      assert.deepEqual(await read(),[])
    },role)
    await assert.rejects(db.tx('t_alpha',c => c.query('INSERT INTO pcx.' + table + values,
      [role === 'audit' ? 't_alpha' : 't_beta','other']),role),{ code:'42501' })
  }
})

test('R5 replay, forced tenant boundaries and read-only jobs', async () => {
  await db.admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='009_r5_open_id_and_whiteboard'")
  await migrate(db.admin)
  await migrate(db.admin)
  const tables = ['feishu_user_mapping','room_whiteboard']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,2)
  for (const t of tenants) {
    await db.tx(t,c => c.query("INSERT INTO pcx.person VALUES ($1,'r5','local','r5')",[t]))
    await db.tx(t,async c => {
      await c.query("INSERT INTO pcx.room VALUES ($1,'r5','r5','r5')",[t])
      await c.query("INSERT INTO pcx.feishu_user_mapping VALUES ($1,'r5','ou_a')",[t])
      await c.query(`INSERT INTO pcx.room_whiteboard (tenant_id,room_id,item_key,title,status,updated_by)
        VALUES ($1,'r5','a','A','ready','r5')`,[t])
    },'app')
  }
  for (const table of tables) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    for (const role of ['app','job','audit']) await db.tx('t_alpha',async c => {
      assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
      await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
      assert.equal((await c.query(read)).rowCount,0)
    },role)
    const denied = (role,sql) => assert.rejects(db.tx('t_alpha',c => c.query(sql),role),{ code:'42501' })
    await denied('dir',read)
    await denied('app','DELETE FROM pcx.' + table)
    await denied('app',"UPDATE pcx." + table + " SET tenant_id='t_beta'")
    for (const role of ['job','audit']) {
      await denied(role,'INSERT INTO pcx.' + table + ' DEFAULT VALUES')
      await denied(role,'UPDATE pcx.' + table + ' SET updated_by=NULL')
      await denied(role,'DELETE FROM pcx.' + table)
    }
  }
})

test('R6 replay, forced tenant boundaries and read-only jobs', async () => {
  await db.admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='010_r6_prd_targets'")
  await migrate(db.admin)
  await migrate(db.admin)
  const tables = ['room_file_grant','tenant_budget_quota','agent_executor_device','agent_execution_run','room_tool_grant']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,tables.length)
  await db.tx('t_alpha',c => c.query("INSERT INTO pcx.person VALUES ('t_alpha','r6','local','r6')"))
  await db.tx('t_alpha',c => c.query(`
    INSERT INTO pcx.room VALUES ('t_alpha','r6','r6','r6');
    INSERT INTO pcx.room_file_grant(tenant_id,room_id,file_name,path_scope,access_level,granted_to_principal,granted_by)
      VALUES ('t_alpha','r6','f','docs','read','p','r6');
    INSERT INTO pcx.tenant_budget_quota(tenant_id,monthly_budget_fen,token_limit,updated_by)
      VALUES ('t_alpha',10,20,'r6');
    INSERT INTO pcx.agent_executor_device VALUES ('d','t_alpha','r6','demo','mock_cli');
    INSERT INTO pcx.agent_execution_run(tenant_id,room_id,device_id,cli_adapter,prompt_summary,status,requested_by)
      VALUES ('t_alpha','r6','d','mock_cli','demo','running','r6');
    INSERT INTO pcx.room_tool_grant(tenant_id,room_id,tool_name,action_scope,target_principal,requested_by)
      VALUES ('t_alpha','r6','demo','read','p','r6')`),'app')
  for (const table of tables) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    const update = 'UPDATE pcx.' + table + ' SET updated_at=now()'
    for (const sql of [read,update])
      assert.equal((await db.tx('t_beta',c => c.query(sql),'app')).rowCount,0)
    for (const role of ['job','audit']) {
      assert.deepEqual((await db.tx('t_alpha',c => c.query(read),role)).rows,[{ tenant_id:'t_alpha' }])
      for (const sql of [update,'DELETE FROM pcx.' + table,'INSERT INTO pcx.' + table + ' DEFAULT VALUES'])
        await assert.rejects(db.tx('t_alpha',c => c.query(sql),role),{ code:'42501' })
    }
    await assert.rejects(db.tx('t_alpha',c => c.query(read)),{ code:'42501' })
  }
})

test('R7 forced RLS, tenant-scoped agent hierarchy and read-only job and audit roles', async () => {
  await db.admin.query("DELETE FROM public.pcx_schema_migrations WHERE version='011_r7_agents_and_connectors'")
  await migrate(db.admin)
  const tables = ['enterprise_agent','channel_connector']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,2)
  const add = (tenant,id,parent) => db.tx(tenant,c => c.query(`INSERT INTO pcx.enterprise_agent
    (tenant_id,agent_id,agent_key,display_name,role_title,adapter_type,reports_to_agent_id,created_by)
    VALUES ($1,$2,$2,'demo','lead','mock_cli',$3,'demo')`,[tenant,id,parent]),'app')
  await add('t_alpha','lead',null)
  await add('t_alpha','sub','lead')
  await assert.rejects(add('t_beta','other','lead'),{ code:'23503' })
  await assert.rejects(add('t_alpha','self','self'),{ code:'23514' })
  await db.tx('t_alpha',c => c.query(`INSERT INTO pcx.channel_connector
    (tenant_id,connector_id,connector_key,connector_type,display_name,created_by)
    VALUES ('t_alpha','group','sales','dingtalk','demo','demo')`),'app')
  for (const table of tables) {
    const read = 'SELECT * FROM pcx.' + table
    for (const role of ['app','job','audit'])
      assert.equal((await db.tx('t_beta',c => c.query(read),role)).rowCount,0)
    for (const role of ['job','audit']) {
      assert.ok((await db.tx('t_alpha',c => c.query(read),role)).rowCount)
      for (const sql of ['UPDATE pcx.' + table + ' SET updated_at=now()','INSERT INTO pcx.' + table + ' DEFAULT VALUES'])
        await assert.rejects(db.tx('t_alpha',c => c.query(sql),role),{ code:'42501' })
    }
  }
})

test('R8 replay, forced RLS, tenant room references, MCP and least privilege', async () => {
  const version = '012_r8_data_boundary_and_hitl'
  const initial = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
  assert.equal(initial.rowCount,1)
  await migrate(db.admin)
  assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,
    initial.rows)
  const tables = ['data_boundary_policy','human_checkpoint']
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,2)
  const app = (sql,params) => db.tx('t_alpha',c => c.query(sql,params),'app')
  await app(`INSERT INTO pcx.channel_connector(tenant_id,connector_id,connector_key,connector_type,display_name,created_by)
    VALUES ('t_alpha','r8','docs','mcp','Docs','demo')`)
  await assert.rejects(app("UPDATE pcx.channel_connector SET connector_type='other' WHERE connector_id='r8'"),{ code:'23514' })
  await app(`INSERT INTO pcx.data_boundary_policy
    (tenant_id,policy_id,scope_type,scope_ref,max_inbound_level,max_outbound_level)
    VALUES ('t_alpha','p','mcp','r8','L2_INTERNAL','L1_PUBLIC')`)
  await app(`INSERT INTO pcx.human_checkpoint
    (tenant_id,checkpoint_id,risk_tier,action_type,reason_summary,requested_by,status)
    VALUES ('t_alpha','c','G1_LIGHT_CONFIRM','export','review','demo','pending')`)
  await db.tx('t_beta',c => c.query("INSERT INTO pcx.person VALUES ('t_beta','r8','local','r8')"))
  await db.tx('t_beta',c => c.query("INSERT INTO pcx.room VALUES ('t_beta','r8','r8','r8')"),'app')
  await assert.rejects(app("UPDATE pcx.human_checkpoint SET room_id='r8'"),{ code:'23503' })
  for (const table of tables) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    const update = 'UPDATE pcx.' + table + ' SET updated_at=now()'
    assert.equal((await app(update)).rowCount,1)
    await assert.rejects(app('DELETE FROM pcx.' + table),{ code:'42501' })
    await assert.rejects(app('UPDATE pcx.' + table + " SET tenant_id='t_beta'"),{ code:'42501' })
    for (const role of ['app','job','audit']) {
      assert.equal((await db.tx('t_beta',c => c.query(read),role)).rowCount,0)
      await db.tx('t_alpha',async c => {
        assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
        await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
        assert.equal((await c.query(read)).rowCount,0)
      },role)
      if (role !== 'app') for (const sql of [update,'DELETE FROM pcx.' + table,'INSERT INTO pcx.' + table + ' DEFAULT VALUES'])
        await assert.rejects(db.tx('t_alpha',c => c.query(sql),role),{ code:'42501' })
    }
  }
})

const workflowTables = ['business_workflow','workflow_node','workflow_run','workflow_node_run']
async function seedWorkflow() {
  await db.tx('t_alpha',c => c.query(`
    INSERT INTO pcx.business_workflow(tenant_id,workflow_id,workflow_key,display_name,created_by)
      VALUES ('t_alpha','wf','review','Review','demo');
    INSERT INTO pcx.workflow_node(tenant_id,node_id,workflow_id,step_order,node_key,title,skill_key,max_data_level,checkpoint_tier)
      VALUES ('t_alpha','node','wf',1,'draft','Draft','compose','L2_INTERNAL','G1_LIGHT_CONFIRM');
    INSERT INTO pcx.workflow_run(tenant_id,run_id,workflow_id,status,started_by)
      VALUES ('t_alpha','run','wf','running','demo');
    INSERT INTO pcx.workflow_node_run(tenant_id,node_run_id,run_id,node_id,step_order,status)
      VALUES ('t_alpha','step','run','node',1,'pending')`),'app')
}

test('R9 migration replay, forced RLS flags, app DML and read-only job and audit access', async () => {
  const version = '013_r9_workflow_and_templates'
  const app = sql => db.tx('t_alpha',c => c.query(sql),'app')
  const initial = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
  assert.equal(initial.rowCount,1)
  await seedWorkflow()
  await migrate(db.admin)
  assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,
    initial.rows)
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[workflowTables])).rowCount,workflowTables.length)
  for (const table of workflowTables) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    const update = 'UPDATE pcx.' + table + ' SET tenant_id=tenant_id'
    assert.equal((await app(update)).rowCount,1)
    await assert.rejects(db.tx('t_alpha',c => c.query(read),'dir'),{ code:'42501' })
    for (const role of ['job','audit']) {
      assert.deepEqual((await db.tx('t_alpha',c => c.query(read),role)).rows,[{ tenant_id:'t_alpha' }])
      for (const sql of [update,'DELETE FROM pcx.' + table,'INSERT INTO pcx.' + table + ' DEFAULT VALUES'])
        await assert.rejects(db.tx('t_alpha',c => c.query(sql),role),{ code:'42501' })
    }
  }
  for (const table of workflowTables.toReversed()) assert.equal((await app('DELETE FROM pcx.' + table)).rowCount,1)
})

test('R9 tenant role and setting both guard every workflow table', async () => {
  await seedWorkflow()
  for (const table of workflowTables) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    await assert.rejects(db.tx('t_alpha',c => c.query('UPDATE pcx.' + table + " SET tenant_id='t_beta'"),'app'),
      { code:'42501' })
    for (const role of ['app','job','audit']) {
      await db.tx('t_beta',async c => {
        assert.equal((await c.query(read)).rowCount,0)
        await c.query("SELECT set_config('app.tenant_id','t_alpha',true)")
        assert.equal((await c.query(read)).rowCount,0)
      },role)
      await db.tx('t_alpha',async c => {
        assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
        await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
        assert.equal((await c.query(read)).rowCount,0)
      },role)
    }
  }
})

test('R9 workflow references stay within the tenant and node order is unique within each workflow', async () => {
  const app = (t,sql,params) => db.tx(t,c => c.query(sql,params),'app')
  for (const t of tenants) await app(t,`INSERT INTO pcx.business_workflow
    (tenant_id,workflow_id,workflow_key,display_name,created_by) VALUES ($1,$1,'sales','Sales','demo')`,[t])
  const node = (id,workflow,step,key) => app('t_alpha',`INSERT INTO pcx.workflow_node
    (tenant_id,node_id,workflow_id,step_order,node_key,title,skill_key,max_data_level,checkpoint_tier)
    VALUES ('t_alpha',$1,$2,$3,$4,'Quote','price','L3_CONFIDENTIAL','G2_STRICT_SOD')`,[id,workflow,step,key])
  await assert.rejects(node('n','t_beta',1,'quote'),{ code:'23503' })
  await assert.rejects(node('n','t_alpha',0,'quote'),{ code:'23514' })
  await node('n','t_alpha',1,'quote')
  await assert.rejects(node('other','t_alpha',1,'review'),{ code:'23505' })
  await assert.rejects(node('other','t_alpha',2,'quote'),{ code:'23505' })
  await app('t_alpha',"DELETE FROM pcx.business_workflow WHERE workflow_id='t_alpha'")
  assert.equal((await app('t_alpha',"SELECT 1 FROM pcx.workflow_node WHERE node_id='n'")).rowCount,0)
})

test('R10 migration replays, forces tenant RLS and limits job and audit to SELECT', async () => {
  const version = '014_r10_strict_boundary_and_rules'
  const initial = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
  assert.equal(initial.rowCount,1)
  const inserts = {
    data_classification:`(tenant_id,classification_id,field_pattern,data_level,created_by)
      VALUES ($1,$2,'amount_x','L3_CONFIDENTIAL','demo')`,
    outbound_boundary_event:`(tenant_id,event_id,detected_level,max_allowed_level,action_taken,created_by)
      VALUES ($1,$2,'L3_CONFIDENTIAL','L1_PUBLIC','blocked','demo')`,
    checkpoint_rule:`(tenant_id,rule_id,action_type,risk_tier,created_by)
      VALUES ($1,$2,'send','G2_STRICT_SOD','demo')`
  }
  const query = (role,sql,params) => db.tx('t_alpha',c => c.query(sql,params),role)
  for (const t of tenants) for (const [table,values] of Object.entries(inserts))
    await db.tx(t,c => c.query('INSERT INTO pcx.' + table + values,[t,'r10']),'app')
  await migrate(db.admin)
  assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,
    initial.rows)
  const tables = Object.keys(inserts)
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,tables.length)
  for (const [table,values] of Object.entries(inserts)) {
    const read = 'SELECT tenant_id FROM pcx.' + table
    const insert = 'INSERT INTO pcx.' + table + values
    const update = 'UPDATE pcx.' + table + ' SET created_by=created_by'
    const remove = 'DELETE FROM pcx.' + table
    await assert.rejects(query('dir',read),{ code:'42501' })
    await assert.rejects(query('app',insert,['t_beta','other']),{ code:'42501' })
    for (const role of ['app','job','audit']) {
      await db.tx('t_alpha',async c => {
        assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
        await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
        assert.equal((await c.query(read)).rowCount,0)
      },role)
      if (role !== 'app') {
        await assert.rejects(query(role,insert,['t_alpha','other']),{ code:'42501' })
        for (const sql of [update,remove]) await assert.rejects(query(role,sql),{ code:'42501' })
      }
    }
    if (table !== 'outbound_boundary_event')
      await assert.rejects(query('app',insert,['t_alpha','other']),{ code:'23505' })
    assert.equal((await query('app',update)).rowCount,1)
    assert.equal((await query('app',remove)).rowCount,1)
    assert.deepEqual((await db.tx('t_beta',c => c.query(read),'app')).rows,[{ tenant_id:'t_beta' }])
  }
})

test('R11 replay pins legacy runs once and keeps retired nodes out of the published version', async () => {
  const version = '015_r11_skill_registry_and_workflow_exec'
  const app = sql => db.tx('t_alpha',c => c.query(sql),'app')
  await app(`INSERT INTO pcx.business_workflow(tenant_id,workflow_id,workflow_key,display_name,created_by)
      VALUES ('t_alpha','legacy','legacy','Legacy','demo');
    INSERT INTO pcx.workflow_node(tenant_id,node_id,workflow_id,step_order,node_key,title,skill_key,max_data_level,checkpoint_tier)
      VALUES ('t_alpha','old','legacy',3,'@history/old/archive','Old','archive','L2_INTERNAL','G0_AUTO'),
        ('t_alpha','last','legacy',2,'archive','Archive','archive','L2_INTERNAL','G0_AUTO'),
        ('t_alpha','first','legacy',1,'check','Check','review','L3_CONFIDENTIAL','G1_LIGHT_CONFIRM');
    INSERT INTO pcx.workflow_run(tenant_id,run_id,workflow_id,status,started_by)
      VALUES ('t_alpha','legacy','legacy','waiting_checkpoint','demo');
    INSERT INTO pcx.workflow_node_run(tenant_id,node_run_id,run_id,node_id,step_order,status,boundary_decision,output_preview)
      VALUES ('t_alpha','legacy','legacy','first',1,'waiting_checkpoint','redact','{"note":"[已脱敏:L3]"}')`)
  const replay = async () => {
    const before = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
    assert.equal(before.rowCount,1)
    await migrate(db.admin)
    assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,before.rows)
  }
  const read = async () => (await app(`SELECT v.id,v.version_no,v.nodes_snapshot_json,r.workflow_version_id,
      r.workflow_version_no,r.nodes_snapshot_json AS pinned,n.skill_code,n.boundary_action,n.input_redacted_json
    FROM pcx.workflow_version v JOIN pcx.workflow_run r USING (tenant_id,workflow_id)
    JOIN pcx.workflow_node_run n USING (tenant_id,run_id) WHERE r.run_id='legacy'`)).rows
  await replay()
  const rows = await read()
  assert.equal(rows.length,1)
  const [saved] = rows
  assert.equal(saved.version_no,1)
  assert.equal(saved.workflow_version_no,1)
  assert.equal(saved.workflow_version_id,saved.id)
  assert.deepEqual(saved.pinned,saved.nodes_snapshot_json)
  assert.deepEqual(saved.pinned.map(n => [n.node_id,n.skill_code,n.estimated_cost_fen]),[['first','review',100],['last','archive',100]])
  assert.equal(saved.skill_code,'review')
  assert.equal(saved.boundary_action,'redact')
  assert.deepEqual(saved.input_redacted_json,{ note:'[已脱敏:L3]' })
  await app(`UPDATE pcx.workflow_node SET title='Updated' WHERE node_id='last';
    UPDATE pcx.workflow_run SET status='paused_budget' WHERE run_id='legacy';
    UPDATE pcx.workflow_node_run SET status='paused_budget' WHERE node_run_id='legacy'`)
  await replay()
  assert.deepEqual(await read(),rows)
  for (const update of ['workflow_run SET status=\'waiting_human\'','workflow_node_run SET cost_fen_delta=-1',
    'workflow_node_run SET duration_ms=-1','workflow_node SET estimated_cost_fen=-1'])
    await assert.rejects(app('UPDATE pcx.' + update),{ code:'23514' })
})

test('R11 registry and versions require both tenant boundaries and grant job and audit read-only access', async () => {
  const inserts = {
    skill_registry:`(tenant_id,id,skill_code,name) VALUES ($1,$2,'skill.shared','Shared')`,
    workflow_version:`(tenant_id,id,workflow_id,version_no,published_by) VALUES ($1,$2,'shared',1,'demo')`
  }
  const tables = Object.keys(inserts)
  assert.equal((await db.admin.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
    AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity`,[tables])).rowCount,tables.length)
  const query = (role,sql,params) => db.tx('t_alpha',c => c.query(sql,params),role)
  for (const t of tenants) await db.tx(t,async c => {
    await c.query(`INSERT INTO pcx.business_workflow(tenant_id,workflow_id,workflow_key,display_name,created_by)
      VALUES ($1,'shared','shared','Shared','demo')`,[t])
    for (const [table,values] of Object.entries(inserts))
      await c.query('INSERT INTO pcx.' + table + values,[t,'r11'])
  },'app')
  for (const [table,values] of Object.entries(inserts)) {
    const read = 'SELECT tenant_id FROM pcx.' + table + " WHERE id='r11'"
    const insert = 'INSERT INTO pcx.' + table + values
    const update = 'UPDATE pcx.' + table + " SET id=id WHERE id='r11'"
    const remove = 'DELETE FROM pcx.' + table + " WHERE id='r11'"
    await assert.rejects(query('dir',read),{ code:'42501' })
    await assert.rejects(query('app',insert,['t_beta','other']),{ code:'42501' })
    await assert.rejects(query('app',insert,['t_alpha','other']),{ code:'23505' })
    for (const role of ['app','job','audit']) {
      await db.tx('t_alpha',async c => {
        assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
        await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
        assert.equal((await c.query(read)).rowCount,0)
      },role)
      if (role === 'app') continue
      await assert.rejects(query(role,insert,['t_alpha','other']),{ code:'42501' })
      for (const sql of [update,remove]) await assert.rejects(query(role,sql),{ code:'42501' })
    }
    assert.equal((await query('app',update)).rowCount,1)
    assert.equal((await query('app',remove)).rowCount,1)
    assert.deepEqual((await db.tx('t_beta',c => c.query(read),'app')).rows,[{ tenant_id:'t_beta' }])
  }
})

test('R12 permits only registered IM channels and upgrades existing tenant grants on replay', async () => {
  // The R8 replay above reinstalls its historical connector constraint. Reapply 016 as an upgrade.
  const version = '016_r12_cn_im_and_template_bundles'
  await db.admin.query('REVOKE ALL ON pcx.solution_bundle_log FROM pcx_app_t_alpha')
  const { rows } = await db.admin.query('DELETE FROM public.pcx_schema_migrations WHERE version=$1 RETURNING sha256',[version])
  assert.equal(rows.length,1)
  await migrate(db.admin)
  await migrate(db.admin)
  assert.deepEqual((await db.admin.query('SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1',[version])).rows,rows)
  const insert = type => db.tx('t_alpha',c => c.query(`INSERT INTO pcx.channel_connector
    (tenant_id,connector_id,connector_key,connector_type,display_name,created_by)
    VALUES ('t_alpha','r12-'||$1,'r12-'||$1,$1,$1,'demo')`,[type]),'app')
  for (const type of ['feishu','dingtalk','dingtalk_webhook','wecom','wecom_webhook','wechat_kf','wechat_service_account'])
    assert.equal((await insert(type)).rowCount,1)
  for (const type of ['wechat_personal','wechat_hook','itchat','wechaty','wechat_bot_hook'])
    await assert.rejects(insert(type),{ code:'23514' })

  await db.tx('t_alpha',async c => {
    assert.equal((await c.query("SELECT 1 FROM pcx.channel_connector WHERE connector_id LIKE 'r12-%'")).rowCount,7)
    await c.query('SELECT 1 FROM pcx.solution_bundle_log')
  },'app')
})

test('R12 bundle history is append-only, tenant isolated and read-only for job and audit', async () => {
  const table = 'pcx.solution_bundle_log'
  const flags = await db.admin.query('SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass',[table])
  assert.deepEqual(flags.rows,[{ relrowsecurity:true,relforcerowsecurity:true }])
  const insert = `INSERT INTO pcx.solution_bundle_log(tenant_id,id,action,bundle_sha256,actor)
    VALUES ($1,$2,$3,'fixture-a','demo') RETURNING bundle_version,summary_json`
  const query = (role,sql,params) => db.tx('t_alpha',c => c.query(sql,params),role)
  const read = 'SELECT tenant_id FROM pcx.solution_bundle_log'
  for (const t of tenants) {
    const log = await db.tx(t,c => c.query(insert,[t,'shared','export']),'app')
    assert.deepEqual(log.rows,[{ bundle_version:'pcx-bundle/v1',summary_json:{} }])
  }
  await assert.rejects(query('dir',read),{ code:'42501' })
  await assert.rejects(query('app',insert,['t_beta','other','import_apply']),{ code:'42501' })
  await assert.rejects(query('app',insert,['t_alpha','other','other']),{ code:'23514' })
  await assert.rejects(query('app',insert,['t_alpha','shared','import_apply']),{ code:'23505' })
  for (const role of ['app','job','audit']) {
    await db.tx('t_alpha',async c => {
      assert.deepEqual((await c.query(read)).rows,[{ tenant_id:'t_alpha' }])
      await c.query("SELECT set_config('app.tenant_id','t_beta',true)")
      assert.equal((await c.query(read)).rowCount,0)
    },role)
    if (role !== 'app') await assert.rejects(query(role,insert,['t_alpha','other','import_dry_run']),{ code:'42501' })
    for (const sql of ["UPDATE pcx.solution_bundle_log SET actor='other'",'DELETE FROM pcx.solution_bundle_log'])
      await assert.rejects(query(role,sql),{ code:'42501' })
  }
})
