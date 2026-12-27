import { mockAdapters } from '../src/adapters.mjs'
import { sample, invalid } from './sample.mjs'
import { before, after, test, describe } from 'node:test'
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
let sequence = 0, failMember
const adapters = mockAdapters(call => {
  if (call.action === 'addMember' && failMember && call.member === failMember) throw new Error('add failed')
})

before(async () => {
  db = await database()
  for (const t of tenants) await db.tx(t, c => c.query(`INSERT INTO pcx.person
    (tenant_id,person_id,issuer,subject) VALUES ($1,'owner','idp','1'),($1,'reviewer','idp','2')`, [t]))
  server = createService(db.pool, secret, adapters)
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

async function request(path, status, { token = owner, body, key = `request-${++sequence}`, match } = {}) {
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
  const body = await register(), key = `request-${++sequence}`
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
    key: `request-${++sequence}`, token: reviewer, match: tag }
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
  await request(publish, 409, { ...options, key: `request-${++sequence}`, match: current.tag })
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

const plans = '/v1/room-plans', applicant = employee('seller')
const proposal = business_no => ({ business_no, project_ref: 'P-09', instruction: '请售前和财务核对报价', bridge: 'none' })

describe('private quote rooms', () => {
  before(async () => {
    await db.tx('t_alpha', async c => {
      await c.query("INSERT INTO pcx.org_unit VALUES ('t_alpha','project',null,'Project')")
      for (const [id, role] of Object.entries({ seller: 'propose', lead: 'sales_lead', tech: 'review',
        fin: 'finance', backup: 'finance', suspended: 'finance' })) {
        await c.query(`INSERT INTO pcx.person VALUES ('t_alpha',$1,'project',$1,$2,$3)`, [id, 'pc-' + id, id !== 'suspended'])
        await c.query("INSERT INTO pcx.assignment VALUES ('t_alpha',$1,'project',$2)", [id,role])
        await c.query("INSERT INTO pcx.project_member VALUES ('t_alpha','P-09',$1)", [id])
      }
      await c.query("INSERT INTO pcx.agent_binding VALUES ('t_alpha','assistant','tech','pc-agent')")
    })
  })

  async function propose(number, key = 'propose-' + number) {
    const options = { token: applicant, body: proposal(number), key }
    const { value } = await request(plans, 202, options)
    assert.deepEqual((await request(plans, 202, options)).value, value)
    await request(plans, 409, { ...options, body: proposal(number + '-changed') })
    const path = plans + '/' + value.resource_ref
    const { value: plan, tag } = await request(path, 200, { token: applicant })
    const seats = Object.fromEntries(plan.members.map(m => [m.subject_ref,m.seat_id]))
    const confirm = (ids, match = tag, status = 202, token = applicant) => request(path + '/confirm', status,
      { token, match, body: { seats: ids.map(id => seats[id] || id), scope_version: plan.scope_version } })
    async function decide(id, choice = 'accept', status = 202, actor = id === 'assistant' ? 'tech' : id, overrides = {}) {
      const token = employee(actor)
      const { tag: match } = await request(path, 200, { token: applicant })
      return request(path + '/consents', status, { token, match, body: { seat_id: seats[id], choice,
        scopes: choice === 'accept' ? ['technical.read'] : [], spend_limit_fen: 0,
        expires_at: new Date(Date.now() + 3600000).toISOString() }, ...overrides })
    }
    return { path, plan, tag, seats, confirm, decide }
  }

  const selected = ['lead','tech','fin','assistant']
  test('directory choices, redaction, separate owner consent, exact readback and duplicate protection', async () => {
    const body = proposal('Q-017')
    for (const extra of [{ tenant_id: 't_beta' }, { members: ['other'] }, { instruction: ' ' }])
      await request(plans, 422, { token: applicant, body: { ...body, ...extra } })
    await request(plans, 422, { token: applicant, body, key: null })
    await request(plans, 403, { token: worker, body })
    await request(plans, 403, { token: reviewer, body })
    const { path, plan, tag, seats, confirm, decide } = await propose('Q-017')
    const competing = await propose('Q-017', 'other-proposal')
    assert.equal(seats.suspended, undefined)
    assert.equal(plan.state, 'blocked')
    assert.ok(plan.members.some(m => m.reason.includes('select')))
    await request(path, 404, { token: employee('reviewer','t_beta') })
    const redacted = await request(path, 200, { token: reviewer })
    assert.ok(redacted.value.members.every(m => m.subject_ref === 'hidden' && m.owner_ref === 'hidden'))
    await confirm(selected, null, 422)
    await confirm(selected, '"old"', 412)
    await confirm(selected, tag, 403, reviewer)
    await confirm([...selected,'backup'], tag, 422)
    await confirm(['lead','tech'], tag, 422)
    await confirm([...selected,'other'], tag, 422)
    await confirm(selected)
    await decide('assistant','accept',403,'lead')
    await decide('lead','accept',412,'lead',{ match: tag })
    await decide('lead','accept',422,'lead',{ match: null })
    for (const id of selected.slice(0,3)) await decide(id)
    assert.equal(adapters.calls.length, 0)
    const op = (await decide('assistant')).value
    assert.equal(op.status, 'succeeded')
    const room = '/v1/rooms/' + op.resource_ref
    await request(room, 404, { token: employee('reviewer','t_beta') })
    const { value } = await request(room, 200, { token: applicant })
    assert.equal(value.state, 'ACTIVE')
    assert.deepEqual(value.subject_refs.sort(), [...selected].sort())
    assert.deepEqual(adapters.calls.map(c => c.action),
      ['createPrivateChannel','addMember','addMember','addMember','addMember','listMembers'])
    assert.deepEqual((await adapters.paperclip.listMembers(value.channel_ref)).sort(),
      ['pc-agent','pc-fin','pc-lead','pc-tech'])
    await request(plans, 409, { body, token: applicant })
    await competing.confirm(selected, competing.tag, 409)
    await decide('assistant','revoke')
    const revoked = await request(room, 200, { token: applicant })
    assert.equal(revoked.value.state, 'SUSPENDED')
    assert.ok(!revoked.value.subject_refs.includes('assistant'))
    assert.ok(!(await adapters.paperclip.listMembers(value.channel_ref)).includes('pc-agent'))
  })

  for (const mode of ['reject','expire']) test('replace finance after ' + mode, async () => {
    const { path, seats, confirm, decide, plan } = await propose('Q-' + mode)
    await confirm(['lead','tech','fin'])
    if (mode === 'reject') await decide('fin','reject')
    else {
      await db.tx('t_alpha', c => c.query(`UPDATE pcx.plan_seat SET expires_at=now()-interval '1 minute'
        WHERE plan_id=$1 AND seat_id=$2`, [plan.plan_id,seats.fin]), 'app')
      await decide('fin','accept',422)
    }
    const current = await request(path, 200, { token: applicant })
    assert.equal(current.value.state, mode === 'reject' ? 'blocked' : 'expired')
    await confirm(['lead','tech','fin'], current.tag, 422)
    await confirm(['lead','tech','backup'], current.tag)
    await decide('fin','accept',422)
    await decide('lead')
    await decide('tech')
    const result = await decide('backup')
    const room = await request('/v1/rooms/' + result.value.resource_ref, 200, { token: applicant })
    assert.deepEqual(room.value.subject_refs.sort(), ['backup','lead','tech'])
  })

  test('partial failure preserves original member, records compensation and retries once', async () => {
    const { plan, confirm, decide, path, seats } = await propose('Q-retry')
    await confirm(selected)
    const channel = 't_alpha/' + plan.plan_id
    await adapters.paperclip.createPrivateChannel(channel)
    await adapters.paperclip.addMember(channel,'pc-lead')
    for (const id of selected.slice(0,3)) await decide(id)
    failMember = 'pc-agent'
    const token = employee('tech')
    const options = { token, key: 'consent-retry', match: (await request(path, 200, { token })).tag,
      body: { seat_id: seats.assistant, choice: 'accept', scopes: ['technical.read'], spend_limit_fen: 0,
        expires_at: new Date(Date.now()+3600000).toISOString() } }
    const op = (await request(path + '/consents', 202, options)).value
    failMember = undefined
    assert.equal(op.status, 'failed')
    assert.match(op.resource_ref, /addMember.*compensated/)
    assert.deepEqual((await request(op.read_path, 200, { token })).value, op)
    assert.deepEqual((await request(path + '/consents', 202, options)).value, op)
    assert.deepEqual(await adapters.paperclip.listMembers(channel), ['pc-lead'])
    const audit = await db.tx('t_alpha', c => c.query('SELECT evidence_ref FROM pcx.audit_log WHERE event_id=$1',
      [op.operation_id]), 'audit')
    const detail = JSON.parse(audit.rows[0].evidence_ref)
    assert.equal(detail.trace_id, op.trace_id)
    assert.equal(detail.failed_member, 'pc-agent')
    assert.deepEqual(detail.removed.sort(), ['pc-fin','pc-tech'])
    const retry = await decide('assistant')
    assert.equal(retry.value.status, 'succeeded')
    assert.equal((await adapters.paperclip.listMembers(channel)).length, 4)
  })

  test('same-size readback mismatch blocks activation and compensates the attempt', async () => {
    const { confirm, decide, plan } = await propose('Q-drift')
    await confirm(['lead','tech','fin'])
    await decide('lead')
    await decide('tech')
    const { paperclip } = adapters
    const list = paperclip.listMembers
    paperclip.listMembers = async ref => [...(await list(ref)).slice(1),'unexpected']
    try {
      const op = (await decide('fin')).value
      assert.equal(op.status, 'failed')
      assert.match(op.resource_ref, /listMembers/)
      await request('/v1/rooms/' + plan.plan_id, 404, { token: applicant })
      assert.deepEqual(await list('t_alpha/' + plan.plan_id), [])
    } finally {
      paperclip.listMembers = list
    }
  })

  test('reject invalid scope, dates, spending limits and missing project roles', async () => {
    const { path, confirm, seats } = await propose('Q-scopes')
    await confirm(selected)
    const token = employee('tech')
    const { tag: match } = await request(path, 200, { token })
    const input = { seat_id: seats.assistant, choice: 'accept', scopes: ['technical.read'],
      spend_limit_fen: 0, expires_at: new Date(Date.now()+3600000).toISOString() }
    for (const extra of [{ scopes: ['other'] }, { scopes: ['technical.read','technical.read'] },
      { choice: 'reject' }, { expires_at: '2000-01-01T00:00:00Z' }, { spend_limit_fen: -1 },
      { spend_limit_fen: 0.5 }, { tenant_id: 't_beta' }])
      await request(path + '/consents', 422, { token, match, body: { ...input,...extra } })
    await db.tx('t_alpha', c => c.query("INSERT INTO pcx.project_member VALUES ('t_alpha','empty','seller')"))
    const result = await request(plans, 422, { token: applicant, body: { ...proposal('Q-missing'), project_ref: 'empty' } })
    assert.match(result.value.code, /missing_/)
  })

  test('suspension after proposal and invitation prevents confirmation and activation', async () => {
    const active = await propose('Q-active')
    await active.confirm(['lead','tech','fin'])
    for (const id of ['lead','tech','fin']) await active.decide(id)
    const first = await propose('Q-suspend'), second = await propose('Q-invited')
    await second.confirm(selected)
    await request(suspensions, 202, { token: worker, body: { source: 'hr', external_id: 'fin',
      event_id: 'ev-20', effective_at: new Date().toISOString() } })
    const room = await request('/v1/rooms/' + active.plan.plan_id, 200, { token: applicant })
    assert.equal(room.value.state, 'SUSPENDED')
    assert.ok(!room.value.subject_refs.includes('fin'))
    await first.confirm(selected, first.tag, 422)
    await second.decide('fin','accept',403)
    await second.decide('tech','accept',422)
    assert.equal((await propose('Q-after')).seats.fin, undefined)
  })
})
