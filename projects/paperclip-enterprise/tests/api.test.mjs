import { sample, invalid } from './sample.mjs'
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { database, tenants } from './database.mjs'
import { createService } from '../src/server.mjs'
import { issueTestToken } from '../src/auth.mjs'
import { registerManifest } from '../src/db/register.mjs'

const spec = JSON.parse(readFileSync(new URL('../contracts/openapi.json', import.meta.url)))
const responses = []
const imports = '/v1/directory/imports', suspensions = '/v1/directory/suspensions'
const secret = randomUUID()
const employee = (person_id, tenant_id = 't_alpha', roles = ['directory_admin']) =>
  issueTestToken({ kind: 'employee', tenant_id, person_id, roles }, secret)
const owner = employee('owner'), reviewer = employee('reviewer'), beta = employee('owner','t_beta')
const worker = issueTestToken({ kind: 'worker', tenant_id: 't_alpha', worker_id: 'hr' }, secret)
let db, server, base

before(async () => {
  db = await database()
  for (const t of tenants) await db.tx(t, c => c.query(`INSERT INTO pcx.person
    (tenant_id,person_id,issuer,subject) VALUES ($1,'owner','idp','1'),($1,'reviewer','idp','2')`, [t]))
  server = createService(db.pool, secret)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
})

after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve))
  await db?.close()
  // Validate all bodies against the frozen schemas using the DevKit's validator.
  execFileSync(process.env.PYTHON_BIN || 'python3', ['-B','-c', `
import sys,json
from jsonschema import Draft202012Validator,FormatChecker
schemas,responses=json.load(sys.stdin)
for name,body in responses:
    Draft202012Validator(schemas[name],format_checker=FormatChecker()).validate(body)
`], { input: JSON.stringify([spec.components.schemas, responses]) })
})

async function request(path, status, { token = owner, body, key = randomUUID(), match } = {}) {
  const method = body === undefined ? 'GET' : 'POST'
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  if (key && body) headers['Idempotency-Key'] = key
  if (match) headers['If-Match'] = match
  const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) })
  const text = await res.text()
  const value = JSON.parse(text)
  const tag = res.headers.get('etag')
  if (path === '/healthz') assert.deepEqual(value, { status: 'ok', db: 'ok' })
  else {
    const template = Object.keys(spec.paths).find(p =>
      new RegExp('^' + p.replace(/\{[^}]+\}/, '[^/]+') + '$').test(path))
    const schema = spec.paths[template][method.toLowerCase()].responses[res.status].content['application/json'].schema
    responses.push([schema.$ref.split('/').at(-1), value])
    if (res.status === 200) assert.match(tag, /^"[^"]+"$/)
  }
  assert.equal(res.status, status, text)
  return { value, tag, text }
}

const input = manifest_ref => ({ source: 'hr', source_version: 'v1', mode: 'full', manifest_ref })
async function register(change = () => {}) {
  const data = sample('t_alpha')
  for (const a of data.assignment) {
    a.valid_from = '2000-01-01'
    a.valid_to = ''
  }
  change(data)
  const ref = randomUUID()
  await db.tx('t_alpha', c => registerManifest(c, 't_alpha', ref, data))
  return input(ref)
}

test('health, authentication, closed inputs, required key and registered references', async () => {
  await request('/healthz', 200, { token: null })
  const body = input('unknown')
  for (const token of [null,'bad',issueTestToken({ kind: 'worker' }, 'wrong')])
    await request(imports, 401, { token, body })
  await request(imports, 403, { token: worker, body })
  await request(imports, 422, { body, key: null })
  await request(imports, 422, { body: { ...body, tenant_id: 't_beta' } })
  await request(imports, 422, { body: { ...body, source: { tenant_id: 't_beta' } } })
  await request(imports, 422, { body: { ...body, mode: 'other' } })
  await request(imports, 422, { body })
  for (const scheme of ['http','https','file','ftp']) {
    const result = await request(imports, 422, { body: input(scheme + '://example.invalid') })
    assert.equal(result.value.code, 'invalid_manifest_ref')
  }
})

for (const [code, change] of invalid) test('blocked preflight ' + code, async () => {
  const op = await request(imports, 202, { body: await register(change) })
  const path = imports + '/' + op.value.resource_ref
  const { value, tag } = await request(path, 200)
  const issue = value.blocking_errors.map(s => JSON.parse(s)).find(i => i.code === code)
  assert.ok(issue?.row >= 2 && issue.entity && issue.reason)
  await request(path + '/publish', 422, { match: tag, token: reviewer,
    body: { diff_digest: value.diff_digest, review_ref: 'review' } })
})

test('concurrent replay, private operations, optimistic publish and independent approval', async () => {
  const body = await register(), key = randomUUID()
  const [first, second] = await Promise.all([request(imports, 202, { body, key }),
    request(imports, 202, { body: Object.fromEntries(Object.entries(body).reverse()), key })])
  assert.equal(first.text, second.text)
  await request(imports, 409, { body: { ...body, source_version: 'v2' }, key })
  const op = first.value
  assert.deepEqual((await request(op.read_path, 200)).value, op)
  await request(op.read_path, 404, { token: beta })
  await request(op.read_path, 404, { token: reviewer })
  const path = imports + '/' + op.resource_ref
  await request(path, 404, { token: beta })
  const { value, tag } = await request(path, 200)
  assert.deepEqual(value.blocking_errors, [])
  assert.equal(value.privilege_increases, 2)
  const publish = path + '/publish'
  const options = { body: { diff_digest: value.diff_digest, review_ref: 'approval' },
    key: randomUUID(), token: reviewer, match: tag }
  await request(publish, 404, { ...options, token: beta })
  await request(publish, 422, { ...options, match: null })
  await request(publish, 412, { ...options, match: '"old"' })
  await request(publish, 412, { ...options, body: { ...options.body, diff_digest: 'stale' } })
  await request(publish, 403, { ...options, token: owner })
  await request(publish, 403, { ...options, token: employee('reviewer','t_alpha',[]) })
  const grants = () => db.tx('t_alpha', c => c.query('SELECT role_code FROM pcx.assignment ORDER BY role_code'))
  assert.equal((await grants()).rowCount, 0)
  const applied = await request(publish, 202, options)
  assert.equal((await request(publish, 202, options)).text, applied.text)
  const current = await request(path, 200)
  assert.notEqual(current.tag, tag)
  await request(publish, 409, { ...options, key: randomUUID(), match: current.tag })
  assert.deepEqual((await grants()).rows.map(r => r.role_code), ['finance','propose','review','sales_lead'])
  assert.equal((await db.tx('t_alpha', c => c.query('SELECT * FROM pcx.org_unit'))).rowCount, 4)
  assert.equal((await db.tx('t_alpha', c => c.query("SELECT * FROM pcx.audit_log WHERE operation='publishDirectory'"), 'audit')).rowCount, 1)
})

test('worker suspension immediately blocks employees and stale events never regress', async () => {
  const body = { source: 'hr', external_id: 'owner', event_id: 'ev-10', effective_at: '2026-12-26T12:00:00Z' }
  await request(suspensions, 403, { body })
  await request(suspensions, 422, { token: worker, body: { ...body, active: true } })
  await request(suspensions, 422, { token: worker, body: { ...body, effective_at: '2026-02-30T10:00:00Z' } })
  const op = await request(suspensions, 202, { token: worker, body })
  await request(op.value.read_path, 200, { token: worker })
  await request(imports, 403, { body: input('unknown') })
  for (const event of [{ event_id: 'ev-11', effective_at: '2025-01-01T00:00:00Z' },
    { event_id: 'ev-9', effective_at: '2027-01-01T00:00:00Z' }]) {
    const result = await request(suspensions, 202, { token: worker, body: { ...body, ...event } })
    assert.match(result.value.resource_ref, /ignored/)
  }
  const result = await db.tx('t_alpha', c => c.query(`SELECT active,source_version FROM pcx.person
    JOIN pcx.suspension_version USING (tenant_id,person_id) WHERE person_id='owner'`))
  assert.deepEqual(result.rows, [{ active: false, source_version: 'ev-10' }])
})
