import pg from 'pg'
import { tenantPattern } from '../common.mjs'

export const kinds = ['dir', 'app', 'job', 'audit']

export function tenantRole(tenantId, kind) {
  if (typeof tenantId !== 'string' || !tenantPattern.test(tenantId) || !kinds.includes(kind))
    throw new Error('Invalid tenant or role')
  return `pcx_${kind}_${tenantId}`
}

export function runtimePool(config = process.env.PCX_APP_DATABASE_URL
  ? { connectionString: process.env.PCX_APP_DATABASE_URL }
  : { user: 'pcx_runtime', password: process.env.PCX_RUNTIME_PASSWORD }) {
  if (new pg.Client(config).user !== 'pcx_runtime') throw new Error('Expected pcx_runtime login')
  return new pg.Pool(config)
}

export async function verifyRuntime(client) {
  const result = await client.query(`SELECT 1 FROM pg_roles WHERE rolname=session_user
    AND current_user=session_user AND rolname='pcx_runtime'
    AND NOT (rolsuper OR rolbypassrls OR rolinherit)`)
  if (!result.rowCount) throw new Error('Unsafe database role')
}

export async function transaction(client, fn) {
  await client.query('BEGIN')
  try {
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export function withTenantTx(pool, identity, fn) {
  return tenantSession(pool, identity, run => run(fn), false)
}

export function withLockedTenant(pool, identity, fn) {
  return tenantSession(pool, identity, fn, true)
}

async function tenantSession(pool, { tenantId, roleKind }, fn, serialize) {
  const role = tenantRole(tenantId, roleKind)
  const client = await pool.connect()
  const run = work => transaction(client, async () => {
    await client.query(`SET LOCAL ROLE ${role}`)
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId])
    return work(client)
  })
  let discard = false
  try {
    await verifyRuntime(client)
    if (!serialize) return await fn(run)
    // Keep the S1 tenant lock across the intent commit and the dispatch transaction.
    discard = true
    await client.query('SELECT pg_advisory_lock(709002,hashtext($1))', [tenantId])
    try {
      return await fn(run)
    } finally {
      await client.query('SELECT pg_advisory_unlock(709002,hashtext($1))', [tenantId])
      discard = false
    }
  } finally {
    client.release(discard)
  }
}
