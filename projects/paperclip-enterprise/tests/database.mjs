import pg from 'pg'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { migrate, provisionRuntimeRole, provisionTenant } from '../src/db/migrate.mjs'
import { runtimePool, kinds, tenantRole, withTenantTx } from '../src/db/pool.mjs'

export const tenants = ['t_alpha','t_beta']
export async function database() {
  const name = 'pcx_test_' + randomBytes(10).toString('hex')
  const password = process.env.PCX_RUNTIME_PASSWORD || randomBytes(24).toString('hex')
  const url = process.env.PCX_ADMIN_DATABASE_URL
  const control = new pg.Client({ connectionString: url })
  const roles = ['pcx_runtime', ...tenants.flatMap(t => kinds.map(k => tenantRole(t, k)))]
  let admin, pool, created = false, owned = []
  async function close() {
    try {
      await pool?.end()
      await admin?.end()
      if (created) await control.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      for (const role of owned) await control.query('DROP ROLE IF EXISTS ' + role)
    } finally {
      await control.end()
    }
  }

  function config(runtime) {
    if (!url) return runtime ? { database: name, user: 'pcx_runtime', password } : { database: name }
    const uri = new URL(url)
    uri.pathname = '/' + name
    uri.searchParams.delete('dbname')
    if (runtime) {
      uri.username = 'pcx_runtime'
      uri.password = password
      uri.searchParams.delete('user')
      uri.searchParams.delete('password')
    }
    return { connectionString: uri.toString() }
  }

  try {
    await control.connect()
    assert.match((await control.query('SHOW server_version_num')).rows[0].server_version_num, /^16/)
    await control.query('SELECT pg_advisory_lock(709003)')
    const existing = await control.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])', [roles])
    assert.equal(existing.rowCount, 0, 'Use an isolated cluster without existing test roles')
    await control.query('CREATE DATABASE ' + name)
    created = true
    owned = roles
    admin = new pg.Client(config(false))
    await admin.connect()
    await migrate(admin)
    await provisionRuntimeRole(admin, { runtimePassword: password })
    for (const t of tenants) await provisionTenant(admin, t, { companyRef: t, displayName: t })
    pool = runtimePool(config(true))
    const tx = (tenantId, fn, roleKind = 'dir') => withTenantTx(pool, { tenantId, roleKind }, fn)
    return { admin, pool, roles, tx, close }
  } catch (error) {
    await close()
    throw error
  }
}
