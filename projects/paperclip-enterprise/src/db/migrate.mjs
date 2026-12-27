import pg from 'pg'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { transaction, tenantRole, kinds } from './pool.mjs'

export async function migrate(client) {
  // 001 owns its transaction. A session lock spans its COMMIT and the history insert.
  await client.query('SELECT pg_advisory_lock(709001)')
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS public.pcx_schema_migrations (
      version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
    const { rows: [schema] } = await client.query(
      "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'pcx') AS present")
    for (const file of ['contracts/db/001_enterprise', 'migrations/002_s1_foundation', 'migrations/003_s2_rooms', 'migrations/004_s3_tasks', 'migrations/005_s4_quotes_approvals', 'migrations/006_s5_actions_audit_cost', 'migrations/007_r2_room_collab', 'migrations/008_r3_feishu_bridge', 'migrations/009_r5_open_id_and_whiteboard', 'migrations/010_r6_prd_targets', 'migrations/011_r7_agents_and_connectors', 'migrations/012_r8_data_boundary_and_hitl', 'migrations/013_r9_workflow_and_templates', 'migrations/014_r10_strict_boundary_and_rules', 'migrations/015_r11_skill_registry_and_workflow_exec', 'migrations/016_r12_cn_im_and_template_bundles']) {
      const version = file.split('/').at(-1)
      const sql = await readFile(new URL(`../../${file}.sql`, import.meta.url), 'utf8')
      const hash = createHash('sha256').update(sql).digest('hex')
      const { rows: [record] } = await client.query(
        'SELECT sha256 FROM public.pcx_schema_migrations WHERE version=$1', [version])
      if (record && record.sha256 !== hash) throw new Error(`Checksum mismatch: ${version}`)
      if (record && !schema.present && version === '001_enterprise') throw new Error('Missing pcx schema')
      if (record) continue
      const save = () => client.query(
        'INSERT INTO public.pcx_schema_migrations(version,sha256) VALUES($1,$2)', [version, hash])
      if (version === '001_enterprise') {
        if (!schema.present) await client.query(sql)
        else {
          const tables = 'tenant org_unit person assignment agent_binding room room_member delegation case_version approval inbox vote effect outbox audit_log'.split(' ')
          const result = await client.query(`SELECT 1 FROM pg_class WHERE relnamespace='pcx'::regnamespace
            AND relname=ANY($1::text[]) AND relkind='r' AND relrowsecurity AND relforcerowsecurity`, [tables])
          if (result.rowCount !== tables.length) throw new Error('Incomplete existing pcx schema')
        }
        await save()
      } else {
        await transaction(client, async () => {
          await client.query(sql)
          await save()
        })
      }
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    await client.query('SELECT pg_advisory_unlock(709001)')
  }
}

function checkRuntimeName(name) {
  if (!/^pcx_runtime(?:_[a-z0-9_]{1,32})?$/.test(name)) throw new Error('Invalid runtime user')
}

async function ensureRole(client, name, login, password) {
  const { rows: [role] } = await client.query('SELECT * FROM pg_roles WHERE rolname=$1', [name])
  if (role) {
    if (role.rolsuper || role.rolbypassrls || role.rolcanlogin !== login ||
        role.rolcreaterole || role.rolcreatedb || (login && role.rolinherit))
      throw new Error(`Unsafe existing role ${name}`)
    return
  }
  const options = login ? `LOGIN PASSWORD ${(await client.query(
    'SELECT quote_literal($1::text) AS password', [password])).rows[0].password}` : 'NOLOGIN'
  await client.query(`CREATE ROLE ${name} NOSUPERUSER NOBYPASSRLS NOINHERIT ${options}`)
}

export async function provisionRuntimeRole(client, { runtimeUser = 'pcx_runtime', runtimePassword }) {
  checkRuntimeName(runtimeUser)
  if (!runtimePassword) throw new Error('Runtime password required')
  await ensureRole(client, runtimeUser, true, runtimePassword)
}

export async function provisionTenant(client, tenantId, { companyRef, displayName, runtimeUser = 'pcx_runtime' }) {
  checkRuntimeName(runtimeUser)
  const dir = tenantRole(tenantId, 'dir')
  await transaction(client, async () => {
    for (const kind of kinds) {
      const role = tenantRole(tenantId, kind)
      await ensureRole(client, role, false)
      await client.query(`GRANT ${role} TO ${runtimeUser} WITH INHERIT FALSE, SET TRUE`)
    }
    await client.query('CALL pcx.grant_tenant($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_s1($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_s2($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_s3($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_s4($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_s5($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r2($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r3($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r5($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r6($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r7($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r8($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r9($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r10($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r11($1)', [tenantId])
    await client.query('CALL pcx.grant_tenant_r12($1)', [tenantId])
    await client.query(`SET LOCAL ROLE ${dir}`)
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId])
    await client.query('INSERT INTO pcx.tenant VALUES ($1,$2,$3) ON CONFLICT (tenant_id) DO NOTHING',
      [tenantId, companyRef, displayName])
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const client = new pg.Client({ connectionString: env.PCX_ADMIN_DATABASE_URL })
  await client.connect()
  try {
    await migrate(client)
    if (env.PCX_RUNTIME_PASSWORD) await provisionRuntimeRole(client, { runtimePassword: env.PCX_RUNTIME_PASSWORD })
    if (env.PCX_TENANT) await provisionTenant(client, env.PCX_TENANT, {
      companyRef: env.PCX_COMPANY_REF || env.PCX_TENANT, displayName: env.PCX_DISPLAY_NAME || env.PCX_TENANT
    })
  } finally {
    await client.end()
  }
}
