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

async function request(path, status, { caller = owner, body, key = `request-${++sequence}`, etag, hmacVal } = {}) {
  const method = body === undefined ? 'GET' : 'POST'
  const headers = { 'Content-Type': 'application/json' }
  if (caller) headers.Authorization = 'Bearer ' + caller
  if (key && body) headers['Idempotency-Key'] = key
  if (etag) headers['If-Match'] = etag
  if (hmacVal) headers['X-OA-Signature'] = hmacVal
  const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) })
  const text = await res.text()
  const value = JSON.parse(text)
  const tag = res.headers.get('etag')
  if (path === '/healthz') assert.deepEqual(value, { status: 'ok', db: 'ok' })
  else {
    const template = Object.keys(spec.paths).find(p =>
      new RegExp('^' + p.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(path))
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
  await request('/healthz', 200, { caller: null })
  const body = input('unknown')
  for (const caller of [null,'bad',issueTestToken({ kind: 'worker' }, 'wrong')])
    await request(imports, 401, { caller, body })
  await request(imports, 403, { caller: worker, body })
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
  await request(path + '/publish', 422, { etag: tag, caller: reviewer,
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
  await request(op.read_path, 404, { caller: beta })
  await request(op.read_path, 404, { caller: reviewer })
  const path = imports + '/' + op.resource_ref
  await request(path, 404, { caller: beta })
  const { value, tag } = await request(path, 200)
  assert.deepEqual(value.blocking_errors, [])
  assert.equal(value.privilege_increases, 2)
  const publish = path + '/publish'
  const options = { body: { diff_digest: value.diff_digest, review_ref: 'approval' },
    key: `request-${++sequence}`, caller: reviewer, etag: tag }
  await request(publish, 404, { ...options, caller: beta })
  await request(publish, 422, { ...options, etag: null })
  await request(publish, 412, { ...options, etag: '"old"' })
  await request(publish, 412, { ...options, body: { ...options.body, diff_digest: 'stale' } })
  await request(publish, 403, { ...options, caller: owner })
  await request(publish, 403, { ...options, caller: employee('reviewer','t_alpha',[]) })
  const grants = () => db.tx('t_alpha', c => c.query('SELECT role_code FROM pcx.assignment ORDER BY role_code'))
  assert.equal((await grants()).rowCount, 0)
  const applied = await request(publish, 202, options)
  assert.equal((await request(publish, 202, options)).text, applied.text)
  const current = await request(path, 200)
  assert.notEqual(current.tag, tag)
  await request(publish, 409, { ...options, key: `request-${++sequence}`, etag: current.tag })
  assert.deepEqual((await grants()).rows.map(r => r.role_code), ['finance','propose','review','sales_lead'])
  assert.equal((await db.tx('t_alpha', c => c.query('SELECT * FROM pcx.org_unit'))).rowCount, 4)
  assert.equal((await db.tx('t_alpha', c => c.query("SELECT * FROM pcx.audit_log WHERE operation='publishDirectory'"), 'audit')).rowCount, 1)
})

test('worker suspension immediately blocks employees and stale events never regress', async () => {
  const body = { source: 'hr', external_id: 'owner', event_id: 'ev-10', effective_at: '2026-12-26T12:00:00Z' }
  await request(suspensions, 403, { body })
  await request(suspensions, 422, { caller: worker, body: { ...body, active: true } })
  await request(suspensions, 422, { caller: worker, body: { ...body, effective_at: '2026-02-30T10:00:00Z' } })
  const op = await request(suspensions, 202, { caller: worker, body })
  await request(op.value.read_path, 200, { caller: worker })
  await request(imports, 403, { body: input('unknown') })
  for (const event of [{ event_id: 'ev-11', effective_at: '2025-01-01T00:00:00Z' },
    { event_id: 'ev-9', effective_at: '2027-01-01T00:00:00Z' }]) {
    const result = await request(suspensions, 202, { caller: worker, body: { ...body, ...event } })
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
    const options = { caller: applicant, body: proposal(number), key }
    const { value } = await request(plans, 202, options)
    assert.deepEqual((await request(plans, 202, options)).value, value)
    await request(plans, 409, { ...options, body: proposal(number + '-changed') })
    const path = plans + '/' + value.resource_ref
    const { value: plan, tag } = await request(path, 200, { caller: applicant })
    const seats = Object.fromEntries(plan.members.map(m => [m.subject_ref,m.seat_id]))
    const confirm = (ids, etag = tag, status = 202, caller = applicant) => request(path + '/confirm', status,
      { caller, etag, body: { seats: ids.map(id => seats[id] || id), scope_version: plan.scope_version } })
    async function decide(id, choice = 'accept', status = 202, actor = id === 'assistant' ? 'tech' : id, overrides = {}) {
      const caller = employee(actor)
      const { tag: etag } = await request(path, 200, { caller: applicant })
      return request(path + '/consents', status, { caller, etag, body: { seat_id: seats[id], choice,
        scopes: choice === 'accept' ? ['technical.read'] : [], spend_limit_fen: 0,
        expires_at: new Date(Date.now() + 3600000).toISOString() }, ...overrides })
    }
    return { path, plan, tag, seats, confirm, decide }
  }

  const selected = ['lead','tech','fin','assistant']
  test('directory choices, redaction, separate owner consent, exact readback and duplicate protection', async () => {
    const body = proposal('Q-017')
    for (const extra of [{ tenant_id: 't_beta' }, { members: ['other'] }, { instruction: ' ' }])
      await request(plans, 422, { caller: applicant, body: { ...body, ...extra } })
    await request(plans, 422, { caller: applicant, body, key: null })
    await request(plans, 403, { caller: worker, body })
    await request(plans, 403, { caller: reviewer, body })
    const { path, plan, tag, seats, confirm, decide } = await propose('Q-017')
    const competing = await propose('Q-017', 'other-proposal')
    assert.equal(seats.suspended, undefined)
    assert.equal(plan.state, 'blocked')
    assert.ok(plan.members.some(m => m.reason.includes('select')))
    await request(path, 404, { caller: employee('reviewer','t_beta') })
    const redacted = await request(path, 200, { caller: reviewer })
    assert.ok(redacted.value.members.every(m => m.subject_ref === 'hidden' && m.owner_ref === 'hidden'))
    await confirm(selected, null, 422)
    await confirm(selected, '"old"', 412)
    await confirm(selected, tag, 403, reviewer)
    await confirm([...selected,'backup'], tag, 422)
    await confirm(['lead','tech'], tag, 422)
    await confirm([...selected,'other'], tag, 422)
    await confirm(selected)
    await decide('assistant','accept',403,'lead')
    await decide('lead','accept',412,'lead',{ etag: tag })
    await decide('lead','accept',422,'lead',{ etag: null })
    for (const id of selected.slice(0,3)) await decide(id)
    assert.equal(adapters.calls.length, 0)
    const op = (await decide('assistant')).value
    assert.equal(op.status, 'succeeded')
    const room = '/v1/rooms/' + op.resource_ref
    await request(room, 404, { caller: employee('reviewer','t_beta') })
    const { value } = await request(room, 200, { caller: applicant })
    assert.equal(value.state, 'ACTIVE')
    assert.deepEqual(value.subject_refs.sort(), [...selected].sort())
    assert.deepEqual(adapters.calls.map(c => c.action),
      ['createPrivateChannel','addMember','addMember','addMember','addMember','listMembers'])
    assert.deepEqual((await adapters.paperclip.listMembers(value.channel_ref)).sort(),
      ['pc-agent','pc-fin','pc-lead','pc-tech'])
    await request(plans, 409, { body, caller: applicant })
    await competing.confirm(selected, competing.tag, 409)
    await decide('assistant','revoke')
    const revoked = await request(room, 200, { caller: applicant })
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
    const current = await request(path, 200, { caller: applicant })
    assert.equal(current.value.state, mode === 'reject' ? 'blocked' : 'expired')
    await confirm(['lead','tech','fin'], current.tag, 422)
    await confirm(['lead','tech','backup'], current.tag)
    await decide('fin','accept',422)
    await decide('lead')
    await decide('tech')
    const result = await decide('backup')
    const room = await request('/v1/rooms/' + result.value.resource_ref, 200, { caller: applicant })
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
    const caller = employee('tech')
    const options = { caller, key: 'c1', etag: (await request(path, 200, { caller })).tag,
      body: { seat_id: seats.assistant, choice: 'accept', scopes: ['technical.read'], spend_limit_fen: 0,
        expires_at: new Date(Date.now()+3600000).toISOString() } }
    const op = (await request(path + '/consents', 202, options)).value
    failMember = undefined
    assert.equal(op.status, 'failed')
    assert.match(op.resource_ref, /addMember.*compensated/)
    assert.deepEqual((await request(op.read_path, 200, { caller })).value, op)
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
      await request('/v1/rooms/' + plan.plan_id, 404, { caller: applicant })
      assert.deepEqual(await list('t_alpha/' + plan.plan_id), [])
    } finally {
      paperclip.listMembers = list
    }
  })

  test('reject invalid scope, dates, spending limits and missing project roles', async () => {
    const { path, confirm, seats } = await propose('Q-scopes')
    await confirm(selected)
    const caller = employee('tech')
    const { tag: etag } = await request(path, 200, { caller })
    const input = { seat_id: seats.assistant, choice: 'accept', scopes: ['technical.read'],
      spend_limit_fen: 0, expires_at: new Date(Date.now()+3600000).toISOString() }
    for (const extra of [{ scopes: ['other'] }, { scopes: ['technical.read','technical.read'] },
      { choice: 'reject' }, { expires_at: '2000-01-01T00:00:00Z' }, { spend_limit_fen: -1 },
      { spend_limit_fen: 0.5 }, { tenant_id: 't_beta' }])
      await request(path + '/consents', 422, { caller, etag, body: { ...input,...extra } })
    await db.tx('t_alpha', c => c.query("INSERT INTO pcx.project_member VALUES ('t_alpha','empty','seller')"))
    const result = await request(plans, 422, { caller: applicant, body: { ...proposal('Q-missing'), project_ref: 'empty' } })
    assert.match(result.value.code, /missing_/)
  })

  describe('explicit work orders and worker handoff', () => {
    const relay = (worker_id, tenant_id = 't_alpha') => issueTestToken({ kind: 'worker', tenant_id, worker_id }, secret)
    const a = relay('assistant'), b = relay('B'), c = relay('C'), outside = relay('assistant','t_beta')
    const task = (key, needs = [], agent_ref = 'assistant') => ({ key, needs, agent_ref, input_refs: ['price-v3'] })
    const transfer = (receiver_binding = 'B', claim_epoch = 1, evidence_refs = ['source:quote-3']) =>
      ({ receiver_binding, claim_epoch, evidence_refs, grant_ref: 'review', pending: ['check'] })
    const read = (path, caller = a) => request(path, 200, { caller })
    async function ready(business_no) {
      const { confirm, decide, plan } = await propose(business_no)
      const ids = [...selected,'B','C','D']
      await confirm(ids)
      for (const id of ids) await decide(id, 'accept', 202, ['assistant','B','C','D'].includes(id) ? 'tech' : id)
      const room = '/v1/rooms/' + plan.plan_id
      const { tag: etag, value } = await request(room, 200, { caller: applicant })
      const path = room + '/work-orders'
      const options = { caller: applicant, etag, body: { business_no, version_no: 3, tasks: [task('price')] } }
      return { path, options, value, decide }
    }

    before(async () => {
      for (const id of ['B','C','D']) await db.tx('t_alpha', client => client.query(
        "INSERT INTO pcx.agent_binding VALUES ('t_alpha',$1,'tech',$1)", [id]))
    })

    test('discussion cannot dispatch, closed schemas, authorization, graph and concurrency limits', async () => {
      const { path, options, value, decide } = await ready('Q-orders')
      const count = async () => (await db.tx('t_alpha', client => client.query(
        'SELECT 1 FROM pcx.task WHERE room_id=$1', [value.room_ref]), 'app')).rowCount
      await adapters.paperclip.discuss(value.channel_ref, '@assistant 可以')
      assert.equal(await count(), 0)
      for (const [status, overrides] of [[403,{ caller: a }],[403,{ caller: employee('tech') }],
        [403,{ caller: owner }],[404,{ caller: beta }],[422,{ key: null }],[422,{ etag: null }],[412,{ etag: '"old"' }]])
        await request(path, status, { ...options, ...overrides })
      const post = (status, changes) => request(path, status, { ...options, body: { ...options.body, ...changes } })
      for (const changes of [{ tenant_id: 't_beta' },{ business_no: 'other' },{ version_no: 0 },
        { tasks: [{ ...task('a'), input_refs: ['price-v2'] }] },
        { tasks: [{ ...task('a'), tenant_id: 't_beta' }] },{ tasks: [task('x'),task('x')] },
        { tasks: [task('x',['x'])] },{ tasks: [task('x',['y'])] },
        { tasks: [task('x',['y']),task('y',['x'])] }]) await post(422, changes)
      await post(403, { tasks: [task('other',[],'lead')] })
      await post(409, { tasks: ['a','b','c','d'].map(key => task(key)) })
      assert.equal(await count(), 0)
      const opts = { ...options, key: 'd1', body: { ...options.body,
        tasks: [task('price'),task('terms',[],'B'),task('review',['price','terms'])] } }
      const [firstDispatch,replay] = await Promise.all([request(path, 202, opts), request(path, 202, opts)])
      const op = firstDispatch.value
      assert.deepEqual(replay.value, op)
      assert.deepEqual((await request(op.read_path, 200, { caller: applicant })).value, op)
      await request(path, 409, { ...opts, body: options.body })
      assert.equal(await count(), 3)
      assert.equal((await post(409, {})).value.code, 'room_concurrency_limit')
      const first = '/v1/tasks/' + op.resource_ref, second = first + '.2', third = first + '.3'
      const review = await read(third)
      const finish = () => ({ caller: a, etag: review.tag, body: transfer() })
      await request(third + '/handoff', 409, finish())
      const price = await read(first)
      assert.deepEqual(price.value, { task_ref: op.resource_ref, assignee_ref: 'assistant', state: 'active',
        version_no: 3, claim_epoch: 1, visible_evidence: [] })
      await request(first + '/handoff', 202, { caller: a, etag: price.tag, body: transfer() })
      await request(third + '/handoff', 409, finish())
      const draft = await request(second + '/handoff', 202, { caller: b, etag: (await read(second,b)).tag,
        body: transfer('C',1,['source:terms','unsourced:note']) })
      assert.equal(draft.value.status, 'failed')
      const current = await read(second,b)
      assert.equal(current.value.state, 'draft')
      assert.deepEqual(current.value.visible_evidence, [])
      await request(third + '/handoff', 409, finish())
      await request(second + '/handoff', 202, { caller: b, etag: current.tag, body: transfer('C',1,['price-v3']) })
      await request(third + '/handoff', 202, finish())
      await decide('assistant','revoke')
      await request(third, 409, { caller: b })
      await request(path, 403, { ...options, etag: (await request(path.split('/work-orders')[0], 200,
        { caller: applicant })).tag })
    })

    test('closed rooms, disabled bindings and owners stop new work', async () => {
      const { path, options, value } = await ready('Q-access')
      const url = '/v1/tasks/' + (await request(path, 202, options)).value.resource_ref
      const etag = (await read(url)).tag
      for (const [table,condition] of [['agent_binding',"agent_id='assistant'"],['person',"person_id='tech'"]]) {
        const active = flag => db.tx('t_alpha', client => client.query(
          `UPDATE pcx.${table} SET active=$1 WHERE ${condition}`, [flag]))
        await active(false)
        try {
          await request(url, 403, { caller: a })
          await request(url + '/handoff', 403, { caller: a, etag, body: transfer() })
          const room = await request('/v1/rooms/' + value.room_ref, 200, { caller: applicant })
          await request(path, 403, { ...options, etag: room.tag })
        } finally {
          await active(true)
        }
      }
      await db.tx('t_alpha', client => client.query(
        'UPDATE pcx.room SET closed_at=now() WHERE room_id=$1', [value.room_ref]), 'app')
      await request(path, 409, options)
      await request(url + '/handoff', 409, { caller: a, etag, body: transfer() })
    })

    test('lease generations, scoped evidence, replay, cycle and third hop', async () => {
      const { path, options } = await ready('Q-handoff')
      const id = (await request(path, 202, options)).value.resource_ref
      const url = '/v1/tasks/' + id, post = url + '/handoff'
      const initial = await read(url)
      const opts = { caller: a, key: 'h1', etag: initial.tag, body: transfer() }
      for (const [caller,status] of [[applicant,403],[outside,404],[b,403]]) {
        await request(url, status, { caller })
        await request(post, status, { ...opts, caller })
      }
      for (const changes of [{ key: null },{ etag: null },{ body: { ...transfer(), tenant_id: 't_beta' } },
        { body: transfer('B',1,[]) },{ body: transfer('B',1,['a','a']) }])
        await request(post, 422, { ...opts, ...changes })
      await request(post, 403, { ...opts, body: transfer('unknown') })
      const op = (await request(post, 202, opts)).value
      assert.deepEqual((await request(post, 202, opts)).value, op)
      assert.deepEqual((await read(op.read_path)).value, op)
      await request(op.read_path, 404, { caller: b })
      const audit = await db.tx('t_alpha', client => client.query(
        'SELECT operation,outcome FROM pcx.audit_log WHERE event_id=$1', [op.operation_id]), 'audit')
      assert.deepEqual(audit.rows, [{ operation: 'handoff', outcome: 'handed_off' }])
      await request(post, 409, { ...opts, body: transfer('C') })
      await request(url, 403, { caller: a })
      const next = await read(url,b)
      assert.notEqual(next.tag, initial.tag)
      assert.equal(next.value.claim_epoch, 2)
      await request(post, 409, { caller: a, etag: next.tag, body: transfer('C') })
      await request(post, 403, { caller: a, etag: next.tag, body: transfer('C',2) })
      assert.equal(next.value.assignee_ref, 'B')
      assert.deepEqual(next.value.visible_evidence, ['source:quote-3'])
      await request(post, 412, { caller: b, etag: initial.tag, body: transfer('C',2) })
      const send = (status, body) => request(post, status, { caller: b, etag: next.tag, body })
      assert.equal((await send(409, transfer('C'))).value.code, 'claim_lost')
      for (const target of ['assistant','B'])
        assert.equal((await send(409, transfer(target,2))).value.code, 'delegation_cycle')
      await send(202, transfer('C',2,['source:review']))
      const last = await read(url,c)
      assert.deepEqual(last.value.visible_evidence, ['source:review'])
      assert.equal((await request(post, 409, { caller: c, etag: last.tag, body: transfer('D',3) })).value.code, 'hop_limit')
      const records = await db.tx('t_alpha', client => client.query(
        'SELECT claim_epoch::int AS epoch,pending FROM pcx.delegation WHERE task_ref=$1 ORDER BY claim_epoch', [id]), 'job')
      assert.deepEqual(records.rows, [{ epoch: 2, pending: ['check'] },{ epoch: 3, pending: ['check'] }])
    })

    test('four distinct unsourced submissions require human handling and expired leases cannot write', async () => {
      const { path, options } = await ready('Q-manual')
      const url = '/v1/tasks/' + (await request(path, 202, options)).value.resource_ref
      for (let i = 1; i <= 4; i++) {
        const opts = { caller: a, key: 'f' + i, etag: (await read(url)).tag, body: transfer('B',1,['unverified']) }
        const op = (await request(url + '/handoff', 202, opts)).value
        assert.deepEqual((await request(url + '/handoff', 202, opts)).value, op)
        assert.equal(op.status, i === 4 ? 'manual' : 'failed')
        assert.deepEqual((await read(op.read_path)).value, op)
      }
      const manual = await read(url)
      assert.equal(manual.value.state, 'manual')
      await request(url + '/handoff', 409, { caller: a, etag: manual.tag, body: transfer() })
      const id = (await request(path, 202, options)).value.resource_ref
      await db.tx('t_alpha', client => client.query(
        "UPDATE pcx.task SET lease_until=now()-interval '1 second' WHERE task_ref=$1", [id]), 'job')
      const expired = '/v1/tasks/' + id
      assert.equal((await request(expired + '/handoff', 409, { caller: a, etag: (await read(expired)).tag,
        body: transfer() })).value.code, 'claim_lost')
    })
  })

  test('suspension after proposal and invitation prevents confirmation and activation', async () => {
    const active = await propose('Q-active')
    await active.confirm(['lead','tech','fin'])
    for (const id of ['lead','tech','fin']) await active.decide(id)
    const first = await propose('Q-suspend'), second = await propose('Q-invited')
    await second.confirm(selected)
    await request(suspensions, 202, { caller: worker, body: { source: 'hr', external_id: 'fin',
      event_id: 'ev-20', effective_at: new Date().toISOString() } })
    const room = await request('/v1/rooms/' + active.plan.plan_id, 200, { caller: applicant })
    assert.equal(room.value.state, 'SUSPENDED')
    assert.ok(!room.value.subject_refs.includes('fin'))
    await first.confirm(selected, first.tag, 422)
    await second.decide('fin','accept',403)
    await second.decide('tech','accept',422)
    assert.equal((await propose('Q-after')).seats.fin, undefined)
  })
})

describe('S4 quote approvals', () => {
  const tenant = 't_alpha', action = 'register_quote', caller = employee('qa')
  const path = v => '/v1/cases/Q-017/versions/' + v
  const events = '/v1/internal/oa-events'
  const query = async (sql, args = []) => (await db.admin.query(sql, args)).rows
  const state = async v => (await query('SELECT * FROM pcx.approval_state WHERE version_no=$1', [v]))[0]
  const preview = v => request(path(v) + '/preview', 200, { caller })
  const poll = async (op, actor = caller) => {
    const result = await request(op.value.read_path, 200, { caller: actor })
    assert.equal(result.value.operation_id, op.value.operation_id)
  }

  before(async () => {
    await db.tx(tenant, async c => {
      await c.query("INSERT INTO pcx.org_unit VALUES ('t_alpha','quotes',null,'Quotes')")
      for (const id of ['qa','qs','qf','qx']) await c.query("INSERT INTO pcx.person VALUES ('t_alpha',$1,'quotes',$1)", [id])
      await c.query(`INSERT INTO pcx.assignment VALUES ('t_alpha','qs','quotes','sales_lead'),
        ('t_alpha','qs','quotes','finance'),('t_alpha','qf','quotes','finance')`)
      await c.query("INSERT INTO pcx.agent_binding VALUES ('t_alpha','bot','qs','external')")
    })
    await db.tx(tenant, async c => {
      await c.query("INSERT INTO pcx.room VALUES ('t_alpha','quote','qa','quote')")
      for (const id of ['qa','qs','qf','qx']) await c.query(`INSERT INTO pcx.room_member
        (tenant_id,room_id,seat_id,person_id,owner_id,consent,decided_by,decided_at)
        VALUES ('t_alpha','quote',$1,$1,$1,'accepted',$1,now())`, [id])
    }, 'app')
  })

  async function draft(v, price = 12600000, cost = 10710000, finance = 'qf', sales = 'qs', seconds = 3600) {
    await query(`INSERT INTO pcx.quote_draft(tenant_id,business_no,version_no,room_id,applicant,sales_id,finance_id,
      price_fen,cost_fen,customer_ref,recipient_ref,tax_basis,attachment_versions,policy_version,valid_until)
      VALUES ('t_alpha','Q-017',$1,'quote','qa',$2,$3,$4,$5,'customer','ledger','exclusive','{terms,cost}','p',
        clock_timestamp()+$6*interval '1 second')`, [v,sales,finance,price,cost,seconds])
    const { value, tag } = await preview(v)
    const { business_no, version_no, required_roles, valid_until, ...fields } = value
    assert.equal(version_no, v)
    return { caller, etag: tag, body: { action, ...fields }, roles: required_roles }
  }

  async function submit(v, options) {
    const frozen = await request(path(v) + '/freeze', 202, options)
    await poll(frozen)
    const body = { action, snapshot_digest: options.body.preview_digest }
    const url = path(v) + '/applications'
    await request(url, 412, { caller, body, etag: options.etag })
    await request(url, 412, { caller, body: { ...body, snapshot_digest: 'x' }, etag: frozen.tag })
    const op = await request(url, 202, { caller, body, etag: frozen.tag })
    await poll(op)
    return { caller, body, etag: op.tag }
  }

  async function event(instance_ref, event_id, person_id, role_code, verdict = 'approve', actor_type = 'human') {
    const body = { instance_ref, event_id, connector_ref: 'oa', evidence_ref: 'ref', received_at: new Date().toISOString() }
    adapters.oa.addNode(instance_ref, { event_id, person_id, role_code, verdict, actor_type })
    const options = { caller: worker, body, hmacVal: adapters.oa.signWebhook(body) }
    const op = await request(events, 202, options)
    await poll(op, worker)
    return options
  }

  test('closed inputs, exact margin, independent active signers and access', async () => {
    const opts = await draft(1, 10000000, 8200000, null)
    assert.deepEqual(opts.roles, ['sales_lead'])
    const url = path(1) + '/freeze'
    await request(path(1) + '/preview', 403, { caller: employee('qx') })
    await request(path(1) + '/preview', 403, { caller: worker })
    await request(path(1) + '/preview', 404, { caller: beta })
    await request(url, 404, { ...opts, caller: beta })
    await request(url, 422, { ...opts, key: null })
    await request(url, 422, { ...opts, etag: null })
    for (const change of [{ tenant_id: tenant }, { price_fen: 0 }, { price_fen: -1 }, { price_fen: 1.2 },
      { cost_fen: -1 }, { cost_fen: 0.1 }, { attachment_versions: [] }, { attachment_versions: undefined }])
      await request(url, 422, { ...opts, body: { ...opts.body, ...change } })
    for (const change of [{ price_fen: 1 }, { preview_digest: 'x' }, { customer_ref: 'x' }, { attachment_versions: ['x'] }])
      await request(url, 412, { ...opts, body: { ...opts.body, ...change } })
    await request(url, 412, { ...opts, etag: 'x' })
    await request(url, 202, opts)
    const low = await draft(2, 10000000, 8200001, null)
    assert.deepEqual(low.roles, ['sales_lead','finance'])
    await request(path(2) + '/freeze', 422, low)
    for (const [v, f, s] of [[20,'qs','qs'],[21,'qa','qs'],[22,'qf','qa'],[23,'qx','qs']])
      await request(path(v) + '/freeze', 422, await draft(v, 100, 90, f, s))
  })

  test('lost OA response, buffered callback, duplicate, SoD and immutable approval', async () => {
    const opts = await draft(3)
    assert.deepEqual(opts.roles, ['sales_lead','finance'])
    opts.key = 'f1'
    adapters.oa.dropNextResponse = true
    await submit(3, opts)
    const url = path(3) + '/freeze'
    await request(url, 202, opts)
    await request(url, 409, { ...opts, body: { ...opts.body, cost_fen: 1 } })
    await request(url, 409, { ...opts, key: 'f2', etag: (await preview(3)).tag })
    const pending = await state(3)
    assert.equal(pending.oa_instance_ref, null)
    assert.equal((await query("SELECT * FROM pcx.outbox WHERE command='create_approval' AND sent_at IS NULL")).length, 1)
    const ref = (await adapters.oa.findByRequestNo(pending.oa_request_no)).instance_ref
    const body = { instance_ref: ref, event_id: 'bad', connector_ref: 'oa', evidence_ref: 'ref', received_at: new Date().toISOString() }
    await request(events, 403, { caller, body })
    await request(events, 401, { caller: worker, body, hmacVal: 'bad' })
    await request(events, 401, { caller: worker, body })
    assert.equal((await query("SELECT * FROM pcx.inbox WHERE event_id='bad'")).length, 0)
    assert.equal((await query("SELECT * FROM pcx.audit_log WHERE outcome='invalid_signature'")).length, 2)
    const early = await event(ref, 'e1', 'qs', 'sales_lead')
    assert.equal((await query('SELECT * FROM pcx.vote')).length, 0)
    const { runApprovalWorker } = await import('../src/quotes.mjs')
    const start = adapters.calls.length
    await runApprovalWorker(db.pool, tenant, adapters.oa)
    assert.equal(adapters.calls[start].action, 'findByRequestNo')
    assert.equal(adapters.calls.filter(c => c.action === 'createApproval').length, 1)
    assert.equal((await state(3)).oa_instance_ref, ref)
    await request(events, 202, early)
    assert.equal((await query("SELECT * FROM pcx.inbox WHERE event_id='e1'")).length, 1)
    assert.equal((await query("SELECT attempts FROM pcx.outbox WHERE version_no=3"))[0].attempts, 2)
    await event(ref, 'e2', 'qa', 'finance')
    await event(ref, 'e3', 'qf', 'finance', 'approve', 'agent')
    await event(ref, 'e4', 'qs', 'finance')
    await event(ref, 'e5', 'bot', 'finance')
    assert.equal((await query("SELECT * FROM pcx.audit_log WHERE operation='rejectVote'")).length, 4)
    assert.equal((await query('SELECT * FROM pcx.vote')).length, 1)
    assert.equal((await state(3)).state, 'SUBMITTED')
    await event(ref, 'e6', 'qf', 'finance')
    await event(ref, 'e7', 'qs', 'sales_lead', 'reject')
    assert.equal((await state(3)).state, 'APPROVED')
    const old = await state(3)
    const approved = await query('SELECT * FROM pcx.approval WHERE version_no=3')
    await submit(4, await draft(4, 13000000))
    assert.deepEqual(await state(3), old)
    assert.deepEqual(await query('SELECT * FROM pcx.approval WHERE version_no=3'), approved)
    await request(path(3) + '/cancellations', 409, { caller, etag: (await preview(3)).tag,
      body: { action, snapshot_digest: opts.body.preview_digest } })
    assert.equal((await query('SELECT price_fen FROM pcx.case_version WHERE version_no=3'))[0].price_fen, '12600000')
  })

  for (const [v, verdict] of [[5,'reject'],[6,'conditional']]) test(verdict + ' returns the frozen version', async () => {
    const opts = await draft(v)
    await submit(v, opts)
    const ref = (await state(v)).oa_instance_ref
    await event(ref, 'r' + v, 'qs', 'sales_lead', verdict)
    await event(ref, 'l' + v, 'qf', 'finance')
    assert.equal((await state(v)).state, 'RETURNED')
    await request(path(v) + '/freeze', 409, { ...opts, etag: (await preview(v)).tag })
  })

  test('withdrawal and expiration block late votes', async () => {
    const opts = await submit(7, await draft(7))
    const url = path(7) + '/cancellations'
    await request(url, 412, { ...opts, etag: 'x' })
    await request(url, 412, { ...opts, body: { ...opts.body, snapshot_digest: 'x' } })
    await request(url, 404, { ...opts, caller: beta })
    await poll(await request(url, 202, opts))
    await event((await state(7)).oa_instance_ref, 'c1', 'qs', 'sales_lead')
    assert.equal((await state(7)).state, 'CANCELLED')
    assert.ok(adapters.calls.some(c => c.action === 'cancelApproval'))
    await submit(8, await draft(8, 100, 82, null, 'qs', 2))
    await query('SELECT pg_sleep(2)')
    await event((await state(8)).oa_instance_ref, 'c2', 'qs', 'sales_lead')
    assert.equal((await state(8)).state, 'EXPIRED')
    assert.equal((await query('SELECT * FROM pcx.vote WHERE version_no IN (7,8)')).length, 0)
    assert.equal((await query('SELECT * FROM pcx.approval WHERE version_no IN (5,6,7,8) AND invalidated_at IS NOT NULL')).length, 4)
  })

  test('live grants, optional finance and a single signer at exactly 18 percent', async () => {
    const opts = await draft(9, 100, 82, 'qf')
    assert.deepEqual(opts.roles, ['sales_lead','finance'])
    await submit(9, opts)
    const ref = (await state(9)).oa_instance_ref
    await query("UPDATE pcx.person SET active=false WHERE person_id='qf'")
    await event(ref, 'i1', 'qf', 'finance')
    await query("UPDATE pcx.person SET active=true WHERE person_id='qf'")
    await query("UPDATE pcx.assignment SET valid_to=clock_timestamp() WHERE person_id='qf'")
    await event(ref, 'i2', 'qf', 'finance')
    assert.equal((await query('SELECT * FROM pcx.vote WHERE version_no=9')).length, 0)
    assert.equal((await state(9)).state, 'SUBMITTED')
    const next = await draft(10, 100, 82, null)
    const body = { action, snapshot_digest: next.body.preview_digest }
    await request(path(10) + '/applications', 404, { caller, body, etag: next.etag })
    await submit(10, next)
    await event((await state(10)).oa_instance_ref, 'i3', 'qs', 'sales_lead')
    assert.equal((await state(10)).state, 'APPROVED')
    await request(path(10) + '/applications', 409, { caller, body, etag: (await preview(10)).tag })
  })
})
