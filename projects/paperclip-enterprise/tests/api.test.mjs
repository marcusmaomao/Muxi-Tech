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

  describe('explicit work orders and worker handoff', () => {
    const relay = (worker_id, tenant_id = 't_alpha') => issueTestToken({ kind: 'worker', tenant_id, worker_id }, secret)
    const a = relay('assistant'), b = relay('B'), c = relay('C'), outside = relay('assistant','t_beta')
    const task = (key, needs = [], agent_ref = 'assistant') => ({ key, needs, agent_ref, input_refs: ['price-v3'] })
    const transfer = (receiver_binding = 'B', claim_epoch = 1, evidence_refs = ['source:quote-3']) =>
      ({ receiver_binding, claim_epoch, evidence_refs, grant_ref: 'review', pending: ['check'] })
    const read = (path, token = a) => request(path, 200, { token })
    async function ready(business_no) {
      const { confirm, decide, plan } = await propose(business_no)
      const ids = [...selected,'B','C','D']
      await confirm(ids)
      for (const id of ids) await decide(id, 'accept', 202, ['assistant','B','C','D'].includes(id) ? 'tech' : id)
      const room = '/v1/rooms/' + plan.plan_id
      const { tag: match, value } = await request(room, 200, { token: applicant })
      const path = room + '/work-orders'
      const options = { token: applicant, match, body: { business_no, version_no: 3, tasks: [task('price')] } }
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
      for (const [status, overrides] of [[403,{ token: a }],[403,{ token: employee('tech') }],
        [403,{ token: owner }],[404,{ token: beta }],[422,{ key: null }],[422,{ match: null }],[412,{ match: '"old"' }]])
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
      const opts = { ...options, key: 'idem-s3-dispatch-1', body: { ...options.body,
        tasks: [task('price'),task('terms',[],'B'),task('review',['price','terms'])] } }
      const [firstDispatch,replay] = await Promise.all([request(path, 202, opts), request(path, 202, opts)])
      const op = firstDispatch.value
      assert.deepEqual(replay.value, op)
      assert.deepEqual((await request(op.read_path, 200, { token: applicant })).value, op)
      await request(path, 409, { ...opts, body: options.body })
      assert.equal(await count(), 3)
      assert.equal((await post(409, {})).value.code, 'room_concurrency_limit')
      const first = '/v1/tasks/' + op.resource_ref, second = first + '.2', third = first + '.3'
      const review = await read(third)
      const finish = () => ({ token: a, match: review.tag, body: transfer() })
      await request(third + '/handoff', 409, finish())
      const price = await read(first)
      assert.deepEqual(price.value, { task_ref: op.resource_ref, assignee_ref: 'assistant', state: 'active',
        version_no: 3, claim_epoch: 1, visible_evidence: [] })
      await request(first + '/handoff', 202, { token: a, match: price.tag, body: transfer() })
      await request(third + '/handoff', 409, finish())
      const draft = await request(second + '/handoff', 202, { token: b, match: (await read(second,b)).tag,
        body: transfer('C',1,['source:terms','unsourced:note']) })
      assert.equal(draft.value.status, 'failed')
      const current = await read(second,b)
      assert.equal(current.value.state, 'draft')
      assert.deepEqual(current.value.visible_evidence, [])
      await request(third + '/handoff', 409, finish())
      await request(second + '/handoff', 202, { token: b, match: current.tag, body: transfer('C',1,['price-v3']) })
      await request(third + '/handoff', 202, finish())
      await decide('assistant','revoke')
      await request(third, 409, { token: b })
      await request(path, 403, { ...options, match: (await request(path.split('/work-orders')[0], 200,
        { token: applicant })).tag })
    })

    test('closed rooms, disabled bindings and owners stop new work', async () => {
      const { path, options, value } = await ready('Q-access')
      const url = '/v1/tasks/' + (await request(path, 202, options)).value.resource_ref
      const match = (await read(url)).tag
      for (const [table,condition] of [['agent_binding',"agent_id='assistant'"],['person',"person_id='tech'"]]) {
        const active = flag => db.tx('t_alpha', client => client.query(
          `UPDATE pcx.${table} SET active=$1 WHERE ${condition}`, [flag]))
        await active(false)
        try {
          await request(url, 403, { token: a })
          await request(url + '/handoff', 403, { token: a, match, body: transfer() })
          const room = await request('/v1/rooms/' + value.room_ref, 200, { token: applicant })
          await request(path, 403, { ...options, match: room.tag })
        } finally {
          await active(true)
        }
      }
      await db.tx('t_alpha', client => client.query(
        'UPDATE pcx.room SET closed_at=now() WHERE room_id=$1', [value.room_ref]), 'app')
      await request(path, 409, options)
      await request(url + '/handoff', 409, { token: a, match, body: transfer() })
    })

    test('lease generations, scoped evidence, replay, cycle and third hop', async () => {
      const { path, options } = await ready('Q-handoff')
      const id = (await request(path, 202, options)).value.resource_ref
      const url = '/v1/tasks/' + id, post = url + '/handoff'
      const initial = await read(url)
      const opts = { token: a, key: 'idem-s3-handoff-1', match: initial.tag, body: transfer() }
      for (const [token,status] of [[applicant,403],[outside,404],[b,403]]) {
        await request(url, status, { token })
        await request(post, status, { ...opts, token })
      }
      for (const changes of [{ key: null },{ match: null },{ body: { ...transfer(), tenant_id: 't_beta' } },
        { body: transfer('B',1,[]) },{ body: transfer('B',1,['a','a']) }])
        await request(post, 422, { ...opts, ...changes })
      await request(post, 403, { ...opts, body: transfer('unknown') })
      const op = (await request(post, 202, opts)).value
      assert.deepEqual((await request(post, 202, opts)).value, op)
      assert.deepEqual((await read(op.read_path)).value, op)
      await request(op.read_path, 404, { token: b })
      const audit = await db.tx('t_alpha', client => client.query(
        'SELECT operation,outcome FROM pcx.audit_log WHERE event_id=$1', [op.operation_id]), 'audit')
      assert.deepEqual(audit.rows, [{ operation: 'handoff', outcome: 'handed_off' }])
      await request(post, 409, { ...opts, body: transfer('C') })
      await request(url, 403, { token: a })
      const next = await read(url,b)
      assert.notEqual(next.tag, initial.tag)
      assert.equal(next.value.claim_epoch, 2)
      await request(post, 409, { token: a, match: next.tag, body: transfer('C') })
      await request(post, 403, { token: a, match: next.tag, body: transfer('C',2) })
      assert.equal(next.value.assignee_ref, 'B')
      assert.deepEqual(next.value.visible_evidence, ['source:quote-3'])
      await request(post, 412, { token: b, match: initial.tag, body: transfer('C',2) })
      const send = (status, body) => request(post, status, { token: b, match: next.tag, body })
      assert.equal((await send(409, transfer('C'))).value.code, 'claim_lost')
      for (const target of ['assistant','B'])
        assert.equal((await send(409, transfer(target,2))).value.code, 'delegation_cycle')
      await send(202, transfer('C',2,['source:review']))
      const last = await read(url,c)
      assert.deepEqual(last.value.visible_evidence, ['source:review'])
      assert.equal((await request(post, 409, { token: c, match: last.tag, body: transfer('D',3) })).value.code, 'hop_limit')
      const records = await db.tx('t_alpha', client => client.query(
        'SELECT claim_epoch::int AS epoch,pending FROM pcx.delegation WHERE task_ref=$1 ORDER BY claim_epoch', [id]), 'job')
      assert.deepEqual(records.rows, [{ epoch: 2, pending: ['check'] },{ epoch: 3, pending: ['check'] }])
    })

    test('four distinct unsourced submissions require human handling and expired leases cannot write', async () => {
      const { path, options } = await ready('Q-manual')
      const url = '/v1/tasks/' + (await request(path, 202, options)).value.resource_ref
      for (let i = 1; i <= 4; i++) {
        const opts = { token: a, key: 'failure-' + i, match: (await read(url)).tag, body: transfer('B',1,['unverified']) }
        const op = (await request(url + '/handoff', 202, opts)).value
        assert.deepEqual((await request(url + '/handoff', 202, opts)).value, op)
        assert.equal(op.status, i === 4 ? 'manual' : 'failed')
        assert.deepEqual((await read(op.read_path)).value, op)
      }
      const manual = await read(url)
      assert.equal(manual.value.state, 'manual')
      await request(url + '/handoff', 409, { token: a, match: manual.tag, body: transfer() })
      const id = (await request(path, 202, options)).value.resource_ref
      await db.tx('t_alpha', client => client.query(
        "UPDATE pcx.task SET lease_until=now()-interval '1 second' WHERE task_ref=$1", [id]), 'job')
      const expired = '/v1/tasks/' + id
      assert.equal((await request(expired + '/handoff', 409, { token: a, match: (await read(expired)).tag,
        body: transfer() })).value.code, 'claim_lost')
    })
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
