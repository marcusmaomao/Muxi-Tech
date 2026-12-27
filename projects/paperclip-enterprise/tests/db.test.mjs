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
  assert.deepEqual(initial.map(r => r.version), ['001_enterprise','002_s1_foundation','003_s2_rooms','004_s3_tasks'])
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
