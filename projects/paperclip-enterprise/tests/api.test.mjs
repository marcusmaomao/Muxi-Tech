import { createLiveFeishuBridge } from '../src/feishu_bridge.mjs'
import { channels } from '../src/unified_connectors.mjs'
import { digest } from '../src/common.mjs'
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
const outsider = employee('U99','t_alpha',['employee'])
const auditor = employee('U99','t_alpha',['auditor'])
const tenantAdmin = employee('U99','t_alpha',['tenant_admin'])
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
  await db.tx('t_alpha', c => c.query("INSERT INTO pcx.person VALUES ('t_alpha','U99','idp','99')"))
  server = createService(db.pool, secret, adapters)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
  // R9 and R10 fixtures define custom workflow steps independently of industry templates.
  for (const [caller,codes] of [
    [owner,['prepare','collect','review','archive','read','draft','confirm','release','finish','bypass',
      'publish','dispatch','transfer','intake','read_only','docs.lookup','first_review','review_outbound']],
    [beta,['different']]
  ]) for (const skill_code of codes) await request(skills,201,{ caller,body:{
    skill_code,name:skill_code,max_data_level:'L3_CONFIDENTIAL',default_checkpoint_level:'G0_AUTO'
  } })
})

after(async () => {
  if (server?.listening) await new Promise(resolve => server.close(resolve))
  if (!db) return // Setup failed before any HTTP requests could run.
  await db.close()
  // Validate all bodies against the frozen schemas using the DevKit's validator.
  execFileSync(process.env.PYTHON_BIN || 'python3', ['-B','-c', `
import sys,json
from jsonschema import Draft202012Validator,FormatChecker
schemas,responses=json.load(sys.stdin)
for name,body in responses:
    Draft202012Validator(schemas[name],format_checker=FormatChecker()).validate(body)
`], { input: JSON.stringify([spec.components.schemas, responses]) })
})

async function request(path, status, { caller = owner, body, key = `request-${++sequence}`, etag, hmacVal, scope,
  method = body === undefined ? 'GET' : 'POST' } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (caller) headers.Authorization = 'Bearer ' + caller
  if (key && body) headers['Idempotency-Key'] = key
  if (etag) headers['If-Match'] = etag
  if (scope) headers['x-feishu-group-scope'] = scope
  if (hmacVal) headers['X-OA-Signature'] = hmacVal
  const res = await fetch(base + path, { method, headers, body: JSON.stringify(body) })
  const text = await res.text()
  const value = JSON.parse(text)
  const tag = res.headers.get('etag')
  if (path === '/healthz') assert.deepEqual(value, { status: 'ok', db: 'ok' })
  else if ((!path.startsWith('/v1/internal/') || path === '/v1/internal/oa-events') &&
      !/^\/v1\/(budget-quotas|executor-devices|rooms\/[^/]+\/(file-grants|execution-runs|tool-grants|tasks))\b/.test(path) &&
      !(status === 402 && path.endsWith('/work-orders'))) {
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

async function forbidden(path, options = {}) {
  const { value } = await request(path,403,{ caller: outsider,...options })
  assert.deepEqual(Object.keys(value).sort(),['code','reason','retryable','trace_id'])
  assert.equal(value.retryable,false)
  if (path.startsWith('/v1/internal/')) responses.push(['Error',value])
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

test('PCX-R1 directory roles protect preview, diff, publish and replay', async () => {
  const body = { ...await register(),source_version: 'v2' }
  const counts = async () => (await db.tx('t_alpha', c => c.query(`SELECT
    (SELECT count(*) FROM pcx.directory_import_batch) AS batches,
    (SELECT count(*) FROM pcx.operation) AS operations`))).rows[0]
  const before = await counts()
  await forbidden(imports,{ body })
  assert.deepEqual(await counts(),before)
  const op = await request(imports,202,{ caller: tenantAdmin,body,key: 'p1' })
  await forbidden(imports,{ body,key: 'p1' })
  const path = imports + '/' + op.value.resource_ref
  const { value,tag } = await request(path,200,{ caller: tenantAdmin })
  const publish = { etag: tag,body: { diff_digest: value.diff_digest,review_ref: 'review' } }
  for (const caller of [outsider,worker]) {
    await forbidden(path,{ caller })
    await forbidden(path + '/publish',{ caller,...publish })
  }
  await request(path,404,{ caller: employee('owner','t_beta',['employee']) })
  await request(path + '/publish',202,{ caller: employee('reviewer','t_alpha',['tenant_admin']),...publish })
  const trace = '/v1/internal/audit-traces/' + op.value.trace_id
  await request(trace,200,{ caller: outsider })
  await forbidden(trace,{ caller: reviewer })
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

  async function propose(number, key = 'propose-' + number, scope) {
    const options = { caller: applicant, body: proposal(number), key, scope }
    if (scope) options.body.bridge = 'feishu'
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
    async function ready(business_no, scope) {
      const { confirm, decide, plan } = await propose(business_no,undefined,scope)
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

    const timeline = id => '/v1/internal/rooms/' + id + '/messages'
    const counts = async () => (await db.admin.query(`SELECT
      (SELECT count(*) FROM pcx.task) AS tasks,(SELECT count(*) FROM pcx.vote) AS votes`)).rows[0]

    function liveBridge(t, handle) {
      for (const name of ['FEISHU_APP_ID','FEISHU_APP_SECRET','FEISHU_OWNER_OPEN_ID']) {
        const previous = process.env[name]
        t.after(() => {
          if (previous === undefined) delete process.env[name]
          else process.env[name] = previous
        })
      }
      process.env.FEISHU_APP_ID = 'demo-app'
      process.env.FEISHU_APP_SECRET = 'demo-sec'
      delete process.env.FEISHU_OWNER_OPEN_ID
      return createLiveFeishuBridge({ fetch: async (url, options) => {
        if (url.endsWith('/auth/v3/tenant_access_token/internal'))
          return Response.json({ code:0, tenant_access_token:'demo-tok' })
        return handle(url,options)
      } })
    }

    test('R4 live chat filters open IDs and preserves safe Feishu errors', async t => {
      const bodies = []
      let response = () => Response.json({ code:0, data:{ chat_id:'oc_demo' } })
      const bridge = liveBridge(t,(url,options) => {
        assert.ok(url.endsWith('/im/v1/chats?user_id_type=open_id'))
        assert.equal(options.method,'POST')
        bodies.push(JSON.parse(options.body))
        return response()
      })
      const input = { name:'Q-x', owner_id:'U04', members:['U04','U01','seller'], group_scope:'internal' }
      await bridge.createChat(input)
      assert.deepEqual(bodies[0],{ name:'Q-x', external:false })
      process.env.FEISHU_OWNER_OPEN_ID = 'ou_owner1'
      await bridge.createChat(input)
      assert.equal(bodies[1].owner_id,'ou_owner1')
      await bridge.createChat({ ...input, owner_id:'ou_boss', members:['ou_boss','ou_member2','U01','ou_'] })
      assert.equal(bodies[2].owner_id,'ou_boss')
      assert.deepEqual(bodies[2].user_id_list,['ou_member2'])

      for (const status of [400,200]) {
        response = () => Response.json({ code:99991672, msg:'Access denied' },{ status })
        await assert.rejects(bridge.createChat(input),{
          message: `Feishu HTTP ${status} (code=99991672): Access denied`
        })
      }
      response = () => new Response('demo-sec',{ status:502 })
      await assert.rejects(bridge.createChat(input),{ message:'Feishu HTTP 502' })
      response = () => new Response('not JSON')
      await assert.rejects(bridge.createChat(input),{ message:'Invalid Feishu response' })
      response = () => Response.json({ code:1, tenant_access_token:'demo-new',
        msg:'demo-sec demo-tok demo-new ' + 'x'.repeat(250) },{ status:400 })
      await assert.rejects(bridge.createChat(input),{
        message: 'Feishu HTTP 400 (code=1): ' + ('[redacted] '.repeat(3) + 'x'.repeat(250)).slice(0,200)
      })
    })

    test('R4 live member read failure pauses delivery and retries reuse the created group', async t => {
      let creates = 0, membersFail = true, expected
      const feishu = liveBridge(t,(url,{ method }) => {
        if (method === 'POST' && url.endsWith('/im/v1/chats?user_id_type=open_id')) {
          creates++
          return Response.json({ code:0, data:{ chat_id:'oc_demo1' } })
        }
        assert.ok(url.endsWith('/im/v1/chats/oc_demo1/members?member_id_type=open_id'))
        if (method === 'POST') return Response.json({ code:0, data:{} })
        if (membersFail) return Response.json({ code:99991672, msg:'Access denied' },{ status:400 })
        return Response.json({ code:0, data:{ items:expected.map(member_id => ({ member_id })), has_more:false } })
      })
      const live = createService(db.pool,secret,{ ...adapters, feishu })
      live.listen(0,'127.0.0.1')
      await once(live,'listening')
      const previous = base
      t.after(async () => {
        base = previous
        await new Promise(resolve => live.close(resolve))
      })
      base = 'http://127.0.0.1:' + live.address().port
      const { value } = await ready('Q-live','internal')
      const path = '/v1/internal/rooms/' + value.room_ref + '/feishu-bridge'
      const { value:{ bridge } } = await request(path,200,{ caller:applicant })
      assert.equal(bridge.chat_id,'oc_demo1')
      assert.equal(bridge.sync_status,'drifted_paused')
      assert.equal(bridge.push_paused,true)
      assert.equal(bridge.last_error,'member_read_failed: Feishu HTTP 400 (code=99991672): Access denied')
      const { rows:[stored] } = await db.admin.query(
        'SELECT chat_id,expected_members FROM pcx.feishu_group_bridge WHERE tenant_id=$1 AND room_id=$2',
        ['t_alpha',value.room_ref])
      assert.equal(stored.chat_id,'oc_demo1')
      expected = stored.expected_members
      await request(path + '/outbound',409,{ caller:applicant, body:{ message_kind:'notice', text:'hello' } })
      const retry = async () => (await request(path + '/retry',200,{ caller:employee('lead'), body:{} })).value
      const paused = await retry()
      assert.equal(creates,1)
      assert.equal(paused.chat_id,bridge.chat_id)
      assert.equal(paused.sync_status,'drifted_paused')
      membersFail = false
      const synced = await retry()
      assert.equal(creates,1)
      assert.equal(synced.chat_id,bridge.chat_id)
      assert.equal(synced.sync_status,'synced')
      assert.equal(synced.push_paused,false)
      assert.equal(synced.last_error,null)
    })

    const mappings = '/v1/internal/feishu/user-mappings'
    const put = (path,caller,body,status = 200) => request(path,status,{ caller,body,method:'PUT' })
    const guest = issueTestToken({ kind:'external_guest',tenant_id:'t_alpha',guest_id:'g' },secret)

    test('R6 room permissions, quota enforcement, simulated execution and deliverable acceptance', async () => {
      const { path,options,value } = await ready('Q-r6','internal')
      const room_id = value.room_ref, room = '/v1/rooms/' + room_id
      const files = room + '/file-grants', runs = room + '/execution-runs', tools = room + '/tool-grants'
      const devices = '/v1/executor-devices', budgets = '/v1/budget-quotas'
      const call = async (url,status,body,method) => (await request(url,status,{ caller:applicant,body,method })).value
      for (const url of [files,runs,tools]) {
        await request(url,403,{ caller:outsider })
        await request(url,404,{ caller:beta })
      }
      const grant = { file_name:'offer.pdf',path_scope:'docs//offers/',access_level:'read',granted_to_principal:'assistant' }
      for (const path_scope of ['../private','/etc','C:\\docs']) await call(files,422,{ ...grant,path_scope })
      const file = await call(files,201,grant)
      assert.equal(file.path_scope,'docs/offers')
      assert.equal((await call(files,200)).grants[0].status,'active')
      assert.equal((await call(files + '/' + file.grant_id + '/revoke',200,{})).status,'revoked')
      const device = await call(devices,201,{ display_name:'Desk',cli_adapter:'codex' })
      const devicePath = devices + '/' + device.device_id
      assert.ok((await call(devicePath + '/heartbeat',200,{})).simulated_only)
      const quota = (used_cost_fen,scope = room_id) => call(budgets,200,{
        room_id:scope,monthly_budget_fen:100,token_limit:100,used_cost_fen,used_tokens:0,hard_cap_enabled:true
      },'PUT')
      for (const [cost,status] of [[0,'normal'],[80,'warning'],[100,'exceeded']])
        assert.equal((await quota(cost)).status,status)
      const start = { device_id:device.device_id,prompt_summary:'Review',estimated_cost_fen:10,estimated_tokens:20 }
      for (const denied of [(await request(path,402,options)).value,await call(runs,402,start)]) {
        assert.equal(denied.code,'BUDGET_QUOTA_EXCEEDED')
        assert.equal((await db.admin.query(`SELECT 1 FROM pcx.audit_log WHERE outcome=$1
          AND evidence_ref LIKE $2`,[denied.code,'%' + denied.trace_id + '%'])).rowCount,1)
      }
      await quota(70)
      await quota(91,null)
      await call(runs,402,start)
      await request(room + '/tasks',402,{ ...options,body:{ ...options.body,estimated_cost_fen:10 } })
      await quota(0,null)
      const run = await call(runs,201,start), url = runs + '/' + run.run_id
      assert.equal(run.simulated_only,true)
      assert.equal(run.execution_boundary,'simulated_cli_adapter_no_host_shell')
      assert.equal((await call(url,200)).progress_pct,35)
      assert.equal((await call(url + '/stop',200,{})).status,'stopped')
      await quota(100)
      await call(url + '/retry',402,{})
      await quota(70)
      const retry = await call(url + '/retry',201,{})
      assert.notEqual(retry.run_id,run.run_id)
      assert.equal(retry.retry_of_run_id,run.run_id)
      const { quotas } = await call(budgets + '?room_id=' + room_id,200)
      assert.equal(quotas.length,2)
      assert.equal(quotas.find(q => q.room_id).status,'warning')
      assert.equal(quotas.find(q => !q.room_id).used_tokens,40)
      assert.equal((await call(runs,200)).runs.length,2)
      assert.equal((await call(devices,200)).devices[0].device_id,device.device_id)
      await call(runs,402,{ ...start,estimated_tokens:61 })
      await call(runs,201,{ ...start,estimated_tokens:60 })
      assert.equal((await call(budgets,200)).quotas.find(q => !q.room_id).status,'exceeded')
      await call(runs,402,{ ...start,estimated_tokens:0 })
      await call(budgets,200,{ monthly_budget_fen:100,token_limit:100,hard_cap_enabled:false },'PUT')
      await call(runs,201,start)
      await quota(0,null)
      await call(devicePath + '/revoke',200,{})
      await call(devicePath + '/heartbeat',409,{})
      await call(runs,409,start)
      await call(url + '/retry',409,{})
      const tool = await call(tools,201,{ tool_name:'export',action_scope:'pdf',target_principal:'assistant' })
      assert.equal(tool.status,'pending')
      assert.equal((await call(tools,200)).grants[0].tool_grant_id,tool.tool_grant_id)
      const action = tools + '/' + tool.tool_grant_id
      assert.equal((await call(action + '/decision',200,{ decision:'approved' })).status,'approved')
      assert.equal((await call(action + '/consume',200,{ deliverable_summary:'PDF' })).acceptance_status,'pending')
      await call(action + '/consume',409,{ deliverable_summary:'PDF' })
      assert.equal((await call(action + '/accept',200,{ acceptance_status:'accepted' })).acceptance_status,'accepted')
    })

    test('MM-14 internal outbound defaults to redaction and pulls distinguish bots from people', async t => {
      const { value } = await ready('Q-mm14','internal')
      const url = '/v1/internal/rooms/' + value.room_ref + '/feishu-bridge'
      const post = async (name,status,body) => (await request(url + '/' + name,status,{ caller:applicant,body })).value
      const sent = await post('outbound',201,{ message_kind:'notice',text:'update',
        payload:{ cost_fen:1,internal_cost:2,margin_rate:3,oa_instance:'x',visible:true } })
      assert.deepEqual(sent.payload_redacted.payload,{ visible:true })
      const { chat_id } = (await read(url,applicant)).value.bridge
      const bridge = adapters.feishu
      bridge.botOpenId = 'ou_bot'
      bridge.botAppId = 'app-demo'
      t.after(() => { delete bridge.botOpenId; delete bridge.botAppId })
      bridge.setPullMessages(chat_id,[{ id:'app',sender_type:'app' },{ open_id:'ou_bot' },
        { app_id:'app-demo' },{ id:'user',sender_type:'user' }].map((sender,i) =>
        ({ sender,message_id:'mm14-' + i,text:'message' })))
      assert.equal((await post('pull-messages',200,{})).inserted_count,4)
      const { messages } = (await read(timeline(value.room_ref))).value
      assert.equal(messages.filter(m => m.sender_type === 'agent').length,3)
      assert.equal(messages.find(m => m.sender_ref === 'user').sender_type,'human')
      assert.equal(messages.find(m => m.sender_ref === 'app').meta.feishu_sender_type,'app')
    })

    test('R5 mapping roles, internal pulls and shared progress respect tenant and room access', async () => {
      const { value } = await ready('Q-r5','internal')
      const room = '/v1/internal/rooms/' + value.room_ref
      const board = room + '/whiteboard', item = board + '/price'
      const bridge = room + '/feishu-bridge', pull = bridge + '/pull-messages'
      const member = employee('lead','t_alpha',[]), seller = employee('seller','t_alpha',[])
      const mapping = { user_id:'lead',feishu_open_id:'ou_l' }
      for (const caller of [worker,guest]) await request(mappings,403,{ caller })
      for (const caller of [member,worker,guest]) await put(mappings,caller,mapping,403)
      await put(mappings,reviewer,{ ...mapping,user_id:' ' },400)
      await put(mappings,reviewer,{ ...mapping,feishu_open_id:'lead' },400)
      await put(mappings,reviewer,mapping)
      await put(mappings,seller,{ ...mapping,display_name:'Lead' })
      assert.equal((await read(mappings,member)).value.mappings.find(m => m.user_id === 'lead').updated_by,'seller')
      assert.deepEqual((await read(mappings,beta)).value.mappings,[])
      assert.equal((await put(mappings,reviewer,{ ...mapping,user_id:'fin' },409)).value.code,'feishu_open_id_in_use')

      const body = { title:'报价',status:'blocked',evidence_ref:'q',unblocks:'合同' }
      for (const [caller,status] of [[worker,403],[guest,403],[outsider,403],[beta,404]]) {
        await request(board,status,{ caller })
        await put(item,caller,body,status)
        await request(pull,status,{ caller,body:{} })
      }
      await put(item,a,body,403)
      await request(pull,403,{ caller:a,body:{} })
      for (const invalid of [{ title:' ' },{ status:'other' },{ archived:1 }])
        await put(item,member,{ ...body,...invalid },422)
      await put(board + '/%20',member,body,422)
      const first = (await put(item,seller,body)).value
      const updated = (await put(item,member,{ ...body,status:'ready',archived:true })).value
      assert.equal(first.id,updated.id)
      assert.equal(updated.updated_by,'lead')
      assert.equal(updated.status,'ready')
      assert.equal(updated.archived,true)
      assert.deepEqual((await read(board)).value.items,[updated])

      const { chat_id } = (await read(bridge,member)).value.bridge
      adapters.feishu.setPullMessages(chat_id,[
        { message_id:'m5',sender_ref:'ou_l',text:'@机器人 报价 Price delivery APPROVAL' },
        { message_id:'m6',sender_ref:'ou_l',text:'收到' }
      ])
      const effects = async () => ({ ...await counts(),sent:adapters.feishu.getOutbox().length,
        outbox:(await db.admin.query('SELECT count(*) FROM pcx.feishu_outbox')).rows[0].count })
      const before = await effects()
      for (const inserted of [2,0]) {
        const { value:r } = await request(pull,200,{ caller:member,body:{} })
        assert.equal(r.pulled_count,2)
        assert.equal(r.inserted_count,inserted)
        assert.equal(r.deduplicated_count,2-inserted)
        assert.equal(r.quote_watch_summary.read_only,true)
        assert.equal(r.quote_watch_summary.matched_count,1)
        assert.deepEqual(r.quote_watch_summary.items[0].matched_keywords,['approval','delivery','price','报价'])
      }
      assert.deepEqual(await effects(),before)
      const messages = (await read(timeline(value.room_ref))).value.messages
      assert.equal(messages.length,2)
      assert.ok(messages.every(m => m.kind === 'discussion' && m.source_channel === 'feishu_internal' &&
        m.sender_type === 'human' && m.meta.pulled && m.meta.source === 'feishu_inbound'))
    })

    test('R5 live invitation, repair, comparison and read-only message fetch use Feishu IDs', async t => {
      for (const user_id of ['seller','lead','fin','tech'])
        await put(mappings,reviewer,{ user_id,feishu_open_id:'ou_' + user_id })
      let created,added,failed = false
      const feishu = liveBridge(t,(url,{ method,body,headers }) => {
        assert.equal(headers.Authorization,'Bearer demo-tok')
        if (url.includes('/messages?')) {
          assert.equal(method,'GET')
          assert.ok(url.endsWith('/im/v1/messages?container_id_type=chat&container_id=oc_5&page_size=20'))
          if (failed) return Response.json({ code:7,msg:'denied demo-tok demo-sec' },{ status:400 })
          return Response.json({ code:0,data:{ items:[
            { message_id:'om_5',sender:{ id:'ou_fin' },body:{ content:JSON.stringify({ text:'报价审批' }) },create_time:'1700000000000' },
            { message_id:'om_6',sender:{ id:'ou_fin' },body:{ content:'合同' } }
          ] } })
        }
        if (url.includes('/chats?')) {
          created = JSON.parse(body)
          return Response.json({ code:0,data:{ chat_id:'oc_5' } })
        }
        if (method === 'POST') added = JSON.parse(body).id_list
        const items = ['ou_seller','ou_lead','ou_fin',...(added || [])].map(member_id => ({ member_id }))
        return Response.json({ code:0,data:{ items } })
      })
      const previous = adapters.feishu
      adapters.feishu = feishu
      t.after(() => { adapters.feishu = previous })
      const { value } = await ready('Q-live5','internal')
      const path = '/v1/internal/rooms/' + value.room_ref + '/feishu-bridge'
      assert.equal(created.owner_id,'ou_seller')
      assert.deepEqual(created.user_id_list,['ou_fin','ou_lead','ou_tech'])
      assert.deepEqual(added,['ou_tech'])
      const post = (action,status) => request(path + '/' + action,status,{ caller:applicant,body:{} })
      const sync = (await post('reconcile',200)).value
      assert.equal(sync.sync_status,'synced')
      assert.deepEqual(sync.expected_members,sync.observed_members)
      const summary = (await post('pull-messages',200)).value.quote_watch_summary
      assert.equal(summary.matched_count,2)
      assert.ok(summary.items.some(i => i.excerpt === '报价审批' && Date.parse(i.created_at) === 1700000000000))
      failed = true
      const error = await post('pull-messages',502)
      assert.match(error.value.reason,/code=7.*denied/)
      assert.doesNotMatch(error.text,/demo-tok|demo-sec/)
    })

    test('R8 room policy is checked before Feishu delivery or ingestion', async () => {
      const { value } = await ready('Q-boundary','internal')
      const room_id = value.room_ref, path = '/v1/internal/rooms/' + room_id + '/feishu-bridge'
      const scope = { ...boundary,scope_type:'room',scope_ref:room_id,max_inbound_level:'L1_PUBLIC' }
      await govern(scope)
      const before = adapters.feishu.getOutbox().length
      const body = { message_kind:'discussion',text:'交付，底价 763',payload:{ phone:'remove' } }
      await request(path + '/outbound',422,{ caller:applicant,body:{ message_kind:'成本 763',text:'公开' } })
      const blocked = await request(path + '/outbound',403,{ caller:applicant,body })
      assert.equal(blocked.value.code,'DATA_BOUNDARY_BLOCKED')
      assert.doesNotMatch(JSON.stringify(blocked.value.recipient_preview),/763|remove/)
      assert.equal(adapters.feishu.getOutbox().length,before)
      await request(timeline(room_id),400,{ caller:applicant,body:{ body:'公开',token:'example' } })
      await request(timeline(room_id),403,{ caller:applicant,body:{ body:'内部评审',meta:{ cost_fen:50 } } })
      const event = { room_id,external_event_id:'r8-in',sender_open_id:'lead',text:'内部评审' }
      await request('/v1/internal/feishu/events',403,{ caller:worker,body:event })
      assert.deepEqual((await read(timeline(room_id))).value.messages,[])
      await govern({ ...scope,block_on_violation:false })
      const posted = await request(timeline(room_id),201,{ caller:applicant,body:{ body:'内部评审',meta:{ phone:'omit' } } })
      assert.deepEqual(posted.value.meta,{})
      assert.equal(posted.value.body,'[已脱敏:L2]')
      await request(path + '/outbound',201,{ caller:applicant,body })
      assert.doesNotMatch(JSON.stringify(adapters.feishu.getOutbox().at(-1).payload),/763|remove/)
    })

    test('R3 failed creation preserves the room, retry syncs and drift blocks delivery', async () => {
      adapters.feishu.failNextCreateChat('offline')
      const { value } = await ready('Q-bridge','internal')
      const id = value.room_ref, path = '/v1/internal/rooms/' + id + '/feishu-bridge'
      const readState = async () => (await request(path,200,{ caller:applicant })).value
      const post = async (action,status,body = {}) =>
        (await request(path + '/' + action,status,{ caller:employee('lead'),body })).value
      assert.equal(value.state,'ACTIVE')
      const { bridge } = await readState()
      assert.equal(bridge.sync_status,'failed')
      assert.equal(bridge.last_error,'offline')
      assert.equal(bridge.chat_id,null)
      assert.equal((await post('pull-messages',409)).code,'bridge_not_synced')
      assert.equal(bridge.push_paused,true)
      await request(path,403,{ caller:outsider })
      await request(path,404,{ caller:beta })
      for (const action of ['retry','reconcile','outbound']) {
        await request(path + '/' + action,403,{ caller:outsider,body:{} })
        await request(path + '/' + action,404,{ caller:beta,body:{} })
      }
      adapters.feishu.failNextCreateChat()
      await post('retry',502)
      assert.equal((await readState()).bridge.sync_status,'failed')
      const synced = await post('retry',200)
      assert.equal(synced.room_id,id)
      assert.equal(synced.bridge_id,bridge.bridge_id)
      assert.equal(synced.sync_status,'synced')
      assert.deepEqual(synced.expected_members,['B','C','D','assistant','fin','lead','seller','tech'])
      assert.deepEqual(synced.expected_members,synced.observed_members)
      assert.deepEqual((await request('/v1/rooms/' + id,200,{ caller:applicant })).value,value)
      const before = await counts()
      const event = async (external_event_id,status,extra = {}) => (await request('/v1/internal/feishu/events',status,{
        caller:worker,body:{ room_id:id,external_event_id,sender_open_id:'lead',text:'同意',...extra }
      })).value
      const first = await event('e1',201)
      assert.equal(first.message.kind,'discussion')
      assert.equal(first.message.source_channel,'feishu_internal')
      assert.equal(first.message.meta.dispatch_hint,false)
      const duplicate = await event('e1',200)
      assert.equal(duplicate.deduplicated,true)
      assert.equal(duplicate.ingested,false)
      assert.deepEqual(duplicate.message,first.message)
      assert.equal((await event('e2',201,{ text:'@机器人 帮忙' })).message.meta.dispatch_hint,true)
      assert.equal((await event('e3',201,{ mentions:['bot'] })).message.meta.dispatch_hint,true)
      assert.equal((await event('e4',201,{ event_type:'card_action',button_action:'approve' })).vote_created,false)
      assert.equal((await read(timeline(id))).value.messages.length,4)
      assert.deepEqual(await counts(),before)
      const message = { message_kind:'discussion',text:'ok' }
      const size = adapters.feishu.getOutbox().length
      adapters.feishu.injectDriftMembers(synced.chat_id,['outside'])
      const drift = await post('reconcile',200,{ observed_members:synced.expected_members })
      assert.equal(drift.sync_status,'drifted_paused')
      assert.equal(drift.push_paused,true)
      assert.deepEqual(drift.unexpected_members,['outside'])
      const denied = await post('outbound',409,message)
      assert.equal(denied.code,'bridge_push_paused')
      assert.equal(denied.outbox.status,'paused_drift')
      assert.equal((await readState()).outbox[0].attempts,0)
      assert.equal(adapters.feishu.getOutbox().length,size)
      adapters.feishu.removeMembers(synced.chat_id,['outside'])
      const restored = await post('reconcile',200)
      assert.equal(restored.sync_status,'synced')
      assert.equal(restored.push_paused,false)
      assert.equal((await post('outbound',201,message)).status,'sent')
      assert.equal(adapters.feishu.getOutbox().length,size + 1)
    })

    test('R3 customer first posts stay pending, approved guests only discuss and sends are sanitized', async () => {
      const { value } = await ready('Q-customer','external_customer')
      const room_id = value.room_ref, path = '/v1/internal/rooms/' + room_id
      const before = await counts()
      const event = async (external_event_id,status) => (await request('/v1/internal/feishu/events',status,{
        caller:worker,body:{ room_id,external_event_id,sender_open_id:'guest',is_external_guest:true,
          sender_name:'G',company_label:'co',text:'@机器人 同意' }
      })).value
      await request(path + '/feishu-bridge/pull-messages',403,{ caller:applicant,body:{} })
      const first = await event('g1',202)
      assert.equal(first.status,'pending_first_post')
      assert.equal(first.guest.post_count,1)
      assert.equal(first.timeline_ingested,false)
      assert.equal((await event('g1',200)).deduplicated,true)
      assert.equal((await event('g2',202)).guest.post_count,2)
      assert.deepEqual((await read(timeline(room_id))).value.messages,[])
      const approve = path + '/guests/' + first.guest.guest_id + '/approve'
      await request(approve,403,{ caller:outsider,body:{} })
      await request(approve,404,{ caller:beta,body:{} })
      const approved = (await request(approve,200,{ caller:applicant,body:{} })).value
      assert.equal(approved.approval_status,'approved')
      assert.equal(approved.approved_by_person_id,'seller')
      const { message } = await event('g3',201)
      assert.equal(message.kind,'discussion')
      assert.equal(message.sender_ref,'guest:guest')
      assert.equal(message.source_channel,'feishu_external_guest')
      assert.equal(message.meta.dispatch_hint,false)
      assert.equal(message.meta.vote_created,false)
      await request(approve,200,{ caller:applicant,body:{ action:'block' } })
      await event('g4',403)
      assert.equal((await read(timeline(room_id))).value.messages.length,1)
      assert.deepEqual(await counts(),before)
      const payload = { cost_fen:12,nested:[{ margin_rate:15,oa_instance:'hidden',gross_margin:1,
        internal_margin:3,profit:9,internal_cost:1,oa_instance_ref:'hidden',safe:'ok' }] }
      const { value: sent } = await request(path + '/feishu-bridge/outbound',201,{ caller:worker,
        body:{ message_kind:'discussion',explicit_level:'L1_PUBLIC',text:'cost_fen=12 毛利率15% oa_instance=hidden',payload } })
      assert.equal(sent.payload_redacted.redacted,true)
      assert.deepEqual(sent.payload_redacted.payload,{ nested:[{ safe:'ok' }] })
      assert.doesNotMatch(JSON.stringify(sent.payload_redacted),/cost_fen|margin|oa_instance|毛利率|hidden/)
      assert.deepEqual(adapters.feishu.getOutbox().at(-1).payload,sent.payload_redacted)
    })

    test('R3 external identities are denied before employee lookup, validation or role checks', async () => {
      const guests = [employee('g','t_alpha',['external_guest']),
        issueTestToken({ tenant_id:'t_alpha',kind:'employee',person_id:'seller',role:'external_guest' },secret),
        issueTestToken({ tenant_id:'t_alpha',kind:'external_guest',guest_id:'g',roles:['external_guest'] },secret)]
      const internal = '/v1/internal/', bridge = internal + 'rooms/r/feishu-bridge'
      const routes = Object.entries(spec.paths).flatMap(([path,ops]) => Object.keys(ops)
        .filter(m => ['get','post'].includes(m)).map(m => [m,path.replace(/\{[^}]+\}/g,'1')]))
      routes.push(['get',internal + 'audit-traces/t'],['get',internal + 'cost-ledger'],['post',internal + 'cost-ledger'],
        ['post',internal + 'cases/q/versions/1/notifications'],['post',internal + 'feishu/events'],
        ['post',internal + 'rooms/r/guests/g/approve'],['get',bridge],
        ...['retry','reconcile','outbound'].map(m => ['post',bridge + '/' + m]))
      for (const caller of guests) for (const [method,path] of routes) {
        const response = await fetch(base + path,{ method,headers:{ Authorization:'Bearer ' + caller } })
        assert.equal(response.status,403,path)
        assert.equal((await response.json()).code,'external_guest_forbidden')
      }
    })

    test('R2 discussion is inert, ordered, threaded and deduplicated within a room', async () => {
      const { value, decide } = await ready('Q-chat')
      const path = timeline(value.room_ref)
      assert.equal((await request(path.replace('/messages','/feishu-bridge/pull-messages'),404,
        { caller:applicant,body:{} })).value.code,'bridge_not_found')
      const before = await counts()
      const body = { body: '@tech 同意 / 可以 / 批了 / 帮我执行 @a.b-c @tech', client_msg_id: 'm',
        mentions: ['lead','lead','tech'], source_channel: 'feishu_internal', meta: { n: 1 } }
      const root = (await request(path, 201, { caller: applicant, body })).value
      assert.deepEqual(root.mentions, ['lead','tech','a.b-c'])
      assert.equal(root.kind, 'discussion')
      assert.deepEqual((await request(path, 200, { caller: applicant, body: { ...body, body: 'retry' } })).value, root)
      const reply = (await request(path, 201, { caller: a,
        body: { kind: 'approval', body: 'ok', thread_root_id: root.message_id } })).value
      assert.equal(reply.sender_type, 'agent')
      assert.deepEqual((await read(path)).value, { room_id: value.room_ref, messages: [root,reply] })
      for (const filter of ['kind=approval','thread_root_id=' + root.message_id])
        assert.deepEqual((await read(path + '?' + filter)).value.messages, [reply])
      assert.deepEqual(await counts(), before)
      for (const extra of [{ body: ' ' },{ mentions: [''] },{ kind: 'other' },{ source_channel: 'other' },
        { meta: [] },{ client_msg_id: '' },{ thread_root_id: 'missing' }])
        await request(path, 422, { caller: a, body: { body: 'hi', ...extra } })
      for (const [caller,status] of [[outsider,403],[worker,403],[beta,404]]) {
        await request(path, status, { caller })
        await request(path, status, { caller, body })
        await request(path.replace('/messages','/questions'), status,
          { caller, body: { target_person_id: 'lead', prompt: 'ok?' } })
      }
      await decide('assistant','revoke')
      await request(path, 403, { caller: a })
      await db.tx('t_alpha', c => c.query('UPDATE pcx.room SET closed_at=now() WHERE room_id=$1',
        [value.room_ref]), 'app')
      await request(path, 409, { caller: applicant, body: { body: 'closed' } })
      assert.equal((await request(path.replace('/messages','/questions'),409,{
        caller:applicant, body:{ target_person_id:'lead',prompt:'closed?' }
      })).value.code,'room_closed')
    })

    test('R2 questions reach only the target inbox and answers never cast votes', async () => {
      const { value } = await ready('Q-ask')
      const path = timeline(value.room_ref), ask = path.replace('/messages','/questions')
      const inbox = '/v1/internal/inbox/needs-you', lead = employee('lead')
      const pending = await propose('Q-invite')
      await pending.confirm(selected)
      const body = { target_person_id: 'lead', prompt: 'ok?', options: ['yes','no'] }
      for (const extra of [{ target_person_id: 'U99' },{ task_id: 'missing' },{ options: [''] },{ prompt: ' ' }])
        await request(ask, 422, { caller: a, body: { ...body,...extra } })
      const q = (await request(ask, 201, { caller: a, body })).value
      assert.equal(q.status, 'open')
      const [notice] = (await read(path)).value.messages
      assert.equal(notice.message_id, q.message_id)
      assert.deepEqual(notice.mentions, ['lead'])
      assert.deepEqual(notice.meta, { question_id: q.question_id, task_id: null })
      await request(ask, 201, { caller: applicant, body: { ...body,target_person_id: 'tech' } })
      await request(inbox, 403, { caller: a })
      const items = (await read(inbox,lead)).value
      assert.equal(items.person_id, 'lead')
      assert.deepEqual(items.open_questions.map(r => r.question_id), [q.question_id])
      assert.ok(items.pending_seat_consents.every(s => s.owner_id === 'lead'))
      assert.ok(items.pending_seat_consents.some(s => s.seat_id === pending.seats.lead))
      await db.tx('t_beta', c => c.query("INSERT INTO pcx.person VALUES ('t_beta','lead','local','lead')"))
      const otherLead = employee('lead','t_beta')
      assert.deepEqual((await read(inbox,otherLead)).value, {
        person_id: 'lead', open_questions: [], pending_seat_consents: [], checkpoints: [], items: [], total: 0
      })
      const answer = '/v1/internal/questions/' + q.question_id + '/answer'
      const reply = { answer_text: '同意' }
      for (const [caller,status] of [[a,403],[applicant,403],[otherLead,404]])
        await request(answer, status, { caller, body: reply })
      await request(answer, 422, { caller: lead, body: { answer_text: ' ' } })
      const before = await counts()
      const result = (await request(answer, 200, { caller: lead, body: reply })).value
      assert.equal(result.status, 'answered')
      assert.equal(result.answered_by_person_id, 'lead')
      await request(answer, 409, { caller: lead, body: reply })
      assert.deepEqual((await read(inbox,lead)).value.open_questions, [])
      const message = (await read(path)).value.messages.at(-1)
      assert.deepEqual(message.meta, { question_id: q.question_id, answer: true })
      assert.equal(message.sender_ref, 'lead')
      assert.deepEqual(await counts(), before)
    })

    test('R2 work order and handoff replays each leave one system receipt', async () => {
      const { path, options, value } = await ready('Q-receipt')
      const order = { ...options, key: 'wo' }
      const id = (await request(path, 202, order)).value.resource_ref
      await request(path, 202, order)
      const url = '/v1/tasks/' + id
      const hand = { caller: a, key: 'ho', etag: (await read(url)).tag, body: transfer() }
      for (let i = 0; i < 2; i++) await request(url + '/handoff', 202, hand)
      const { messages } = (await read(timeline(value.room_ref))).value
      assert.deepEqual(messages.map(m => m.client_msg_id), ['receipt:work-order:wo','receipt:handoff:' + id + ':1:ho'])
      assert.deepEqual(messages[0].mentions, ['assistant'])
      assert.ok(messages.every(m => m.kind === 'receipt' && m.sender_type === 'system' && m.sender_ref === 'system'))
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
      const { path, options, value } = await ready('Q-manual')
      const url = '/v1/tasks/' + (await request(path, 202, options)).value.resource_ref
      for (let i = 1; i <= 4; i++) {
        const opts = { caller: a, key: 'f' + i, etag: (await read(url)).tag, body: transfer('B',1,['unverified']) }
        const op = (await request(url + '/handoff', 202, opts)).value
        assert.deepEqual((await request(url + '/handoff', 202, opts)).value, op)
        assert.equal(op.status, i === 4 ? 'manual' : 'failed')
        assert.deepEqual((await read(op.read_path)).value, op)
      }
      const receipts = (await read(timeline(value.room_ref) + '?kind=receipt')).value.messages
      assert.equal(receipts.length, 2)
      assert.equal(receipts[1].meta.status, 'manual')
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

  const otherWorker = issueTestToken({ kind: 'worker', tenant_id: 't_beta', worker_id: 'hr' },secret)
  const receipt = v => request(path(v) + '/receipt',200,{ caller })
  async function options(v) {
    const { value, tag } = await receipt(v)
    return { caller: worker, etag: tag, body: { action, snapshot_digest: value.snapshot_digest } }
  }
  async function approved(v) {
    adapters.ledger = mockAdapters().ledger
    await submit(v,await draft(v,100,82,null))
    const sheet = await state(v)
    await event(sheet.oa_instance_ref,'a' + v,'qs','sales_lead')
    assert.equal((await receipt(v)).value.state,'APPROVED')
    return options(v)
  }

  test('S5 employee and tenant boundaries, strict inputs and live approval checks', async () => {
    for (const [v,expected] of [[1,'FROZEN'],[5,'RETURNED'],[7,'REVOKED'],[8,'EXPIRED'],[9,'PENDING'],[3,'APPROVED']]) {
      assert.equal((await receipt(v)).value.state,expected)
      await request(path(v) + '/registrations',409,await options(v))
    }
    const opts = await approved(11), url = path(11) + '/registrations'
    await request(path(11) + '/receipt',404,{ caller: beta })
    for (const endpoint of [url,path(11) + '/reconciliations']) {
      await request(endpoint,403,{ ...opts,caller })
      await request(endpoint,404,{ ...opts,caller: otherWorker })
      await request(endpoint,422,{ ...opts,key: null })
      await request(endpoint,422,{ ...opts,etag: null })
      await request(endpoint,422,{ ...opts,body: { ...opts.body,extra: 1 } })
      for (const action of ['send_external','sign_contract','pay_invoice'])
        await request(endpoint,422,{ ...opts,body: { ...opts.body,action } })
      await request(endpoint,412,{ ...opts,etag: 'stale' })
      await request(endpoint,412,{ ...opts,body: { action,snapshot_digest: 'wrong' } })
    }
    await request(path(11) + '/reconciliations',409,opts)
    await request('/v1/internal/cases/Q-017/versions/11/notifications',409,{ caller: worker,body: {} })
    const sheet = await adapters.oa.findByRequestNo((await state(11)).oa_request_no)
    for (const prop of ['price_fen','cost_fen','packet_hash','cancelled','revoked']) {
      const old = sheet[prop]
      sheet[prop] = true
      await request(url,409,opts)
      sheet[prop] = old
    }
    await query("UPDATE pcx.person SET active=false WHERE person_id='qs'")
    await request(url,422,opts)
    await query("UPDATE pcx.person SET active=true WHERE person_id='qs'")
    await query("UPDATE pcx.room SET closed_at=now() WHERE room_id='quote'")
    await request(url,409,opts)
    await query("UPDATE pcx.room SET closed_at=null WHERE room_id='quote'")
    await query("UPDATE pcx.room_member SET consent='revoked' WHERE room_id='quote' AND person_id='qx'")
    await request(url,409,opts)
    await query("UPDATE pcx.room_member SET consent='accepted' WHERE room_id='quote' AND person_id='qx'")
    adapters.oa.addNode(sheet.instance_ref,{ event_id: 'bad', person_id: 'qa',role_code: 'sales_lead',verdict: 'approve' })
    await request(url,409,opts)
    await request(path(11) + '/cancellations',202,{ ...opts,caller })
    await request(url,409,await options(11))
    assert.equal(adapters.ledger.writeCount,0)
    assert.equal((await query('SELECT * FROM pcx.effect')).length,0)
  })

  test('S5 registration, replay, readback evidence, notifications and redacted audit chain', async () => {
    const opts = { ...await approved(12),key: 'r1' }, url = path(12) + '/registrations'
    const op = await request(url,202,opts)
    await poll(op,worker)
    assert.equal(op.value.status,'succeeded')
    assert.deepEqual(await request(url,202,opts),op)
    await request(url,409,{ ...opts,body: { action,snapshot_digest: 'x' } })
    const { value,tag } = await receipt(12)
    assert.equal(tag,op.tag)
    assert.deepEqual(await request(url,202,{ ...opts,etag: tag }),op)
    assert.equal(value.state,'VERIFIED')
    assert.ok(value.registration_id && value.verified_at && value.evidence_refs.length)
    assert.deepEqual(await query('SELECT state,receipt_ref FROM pcx.effect WHERE version_no=12'),
      [{ state: 'registered',receipt_ref: value.registration_id }])
    assert.deepEqual(await query("SELECT attempts,sent_at IS NOT NULL AS sent FROM pcx.outbox WHERE version_no=12 AND command='register_quote'"),
      [{ attempts: 1,sent: true }])
    await request(url,409,{ ...opts,key: 'r2',etag: tag })
    const notify = '/v1/internal/cases/Q-017/versions/12/notifications'
    const n = { caller: worker,body: {},key: 'n1' }
    await request(notify,403,{ ...n,caller })
    await request(notify,422,{ ...n,key: null })
    adapters.ledger.failNextNotify = true
    assert.equal((await request(notify,202,n)).value.status,'failed')
    const retry = await request(notify,202,{ ...n,key: 'n2' })
    assert.equal(retry.value.status,'succeeded')
    assert.deepEqual(await request(notify,202,{ ...n,key: 'n2' }),retry)
    const trace = '/v1/internal/audit-traces/' + op.value.trace_id
    const audit = await request(trace,200,{ caller })
    assert.equal(audit.value.redacted,true)
    assert.equal(audit.value.receipts[0].notification_count,2)
    assert.equal(audit.value.operations.length,3)
    assert.deepEqual(audit.value.events.map(e => e.outcome),['DISPATCHING','VERIFIED','notification_failed','notified'])
    assert.doesNotMatch(audit.text,/customer|actor_ref|object_ref|"own"|evidence_ref|worker:hr/)
    await request(trace,404,{ caller: beta })
    await request(trace,404,{ caller: otherWorker })
    assert.equal(adapters.ledger.count(),1)
    assert.equal(adapters.ledger.writeCount,1)
  })

  test('S5 lost response locks writes, unavailable and missing lookups then repeated reconciliation', async () => {
    const opts = await approved(13), ledger = adapters.ledger
    const url = path(13) + '/registrations', lookup = path(13) + '/reconciliations'
    ledger.dropNextResponse = true
    const op = await request(url,202,{ ...opts,key: 'r1' })
    assert.equal(op.value.status,'manual')
    const unknown = await receipt(13)
    assert.equal(unknown.value.state,'UNKNOWN')
    assert.equal(unknown.value.registration_id,null)
    assert.equal(unknown.value.verified_at,null)
    assert.equal((await request(url,409,{ ...opts,key: 'r2',etag: op.tag })).value.code,'write_locked_unknown')
    const check = async idem => request(lookup,202,{ ...await options(13),key: idem })
    ledger.unreachable = true
    await check('u1')
    ledger.unreachable = false
    const original = ledger.lookupByBusinessKey
    ledger.lookupByBusinessKey = async () => null
    await check('u2')
    ledger.lookupByBusinessKey = original
    const meta = async () => (await query('SELECT * FROM pcx.action_receipt_meta WHERE version_no=13'))[0]
    assert.equal((await meta()).write_locked,true)
    assert.equal((await meta()).state,'UNKNOWN')
    const first = await check('rec1')
    assert.deepEqual(await check('rec1'),first)
    const verified = await request(path(13) + '/receipt',200,{ caller: worker })
    assert.equal(verified.tag,first.tag)
    assert.equal(verified.value.state,'VERIFIED')
    assert.ok(verified.value.registration_id && verified.value.verified_at && verified.value.evidence_refs.length)
    await check('rec2')
    assert.deepEqual((await receipt(13)).value,verified.value)
    assert.equal((await meta()).reconcile_attempts,4)
    assert.equal((await meta()).write_locked,false)
    assert.equal(ledger.count(),1)
    assert.equal(ledger.writeCount,1)
  })

  test('S5 mismatched readback requires correction and never issues a replacement write', async () => {
    const opts = await approved(14)
    for (const prop of ['price_fen','cost_fen','customer_name','snapshot_digest','registration_id']) {
      adapters.ledger.corruptReadback = { [prop]: 'wrong' }
      const first = prop === 'price_fen'
      await request(path(14) + (first ? '/registrations' : '/reconciliations'),202,first ? opts : await options(14))
      const { value } = await receipt(14)
      assert.equal(value.state,'CORRECTION_REQUIRED')
      assert.equal(value.registration_id,null)
      assert.equal(value.verified_at,null)
      assert.equal((await query('SELECT state FROM pcx.effect WHERE version_no=14'))[0].state,'manual')
    }
    await request(path(14) + '/registrations',409,await options(14))
    assert.equal(adapters.ledger.writeCount,1)
  })

  test('S5 live finance sign-off is required for low margins', async () => {
    adapters.ledger = mockAdapters().ledger
    await query("UPDATE pcx.assignment SET valid_to=null WHERE person_id='qf'")
    await submit(15,await draft(15))
    const ref = (await state(15)).oa_instance_ref
    await event(ref,'s15','qs','sales_lead')
    await event(ref,'f15','qf','finance')
    const opts = await options(15)
    const url = path(15) + '/registrations'
    await query("UPDATE pcx.assignment SET valid_to=clock_timestamp() WHERE person_id='qf'")
    await request(url,422,opts)
    assert.equal(adapters.ledger.writeCount,0)
    await query("UPDATE pcx.assignment SET valid_to=null WHERE person_id='qf'")
    await request(url,202,opts)
    assert.equal((await receipt(15)).value.state,'VERIFIED')
    assert.equal(adapters.ledger.writeCount,1)
  })

  test('S5 CNY costs separate retries, unknown values, subscriptions and tenants', async () => {
    const url = '/v1/internal/cost-ledger'
    const base = { trace_id: 't',business_no: 'Q-017',currency: 'CNY',amount_fen: 10,rmb_fen: 10,is_retry: false }
    const post = (category,change = {},status = 201) =>
      request(url,status,{ caller: worker,body: { ...base,category,...change } })
    for (const category of ['reported','estimated','actual_paid']) await post(category)
    await post('reported',{ is_retry: true })
    await post('unpriced',{ amount_fen: null,rmb_fen: null })
    await post('unpriced',{ amount_fen: 0,rmb_fen: 0 },422)
    for (const change of [{ amount_fen: null },{ rmb_fen: -1 },{ is_retry: 1 },{ amount_fen: 1.1 },
      { rmb_fen: 2**53 },{ currency: 'USD' },{ tenant_id: 't_beta' }]) await post('reported',change,422)
    await post('other',{},422)
    await post('subscription',{ subscription_batch_id: 'b' })
    await post('subscription',{ subscription_batch_id: 'b' },409)
    await post('estimated',{ trace_id: 'other' })
    await post('reported',{ business_no: 'other' })
    const { value } = await request(url + '?trace_id=t&business_no=Q-017',200,{ caller: auditor })
    assert.equal(value.items.length,6)
    assert.equal(value.retry_count,1)
    assert.equal(value.retry_rmb_fen,10)
    assert.deepEqual(value.totals_by_category,{ reported: { count: 2,rmb_fen: 20 },estimated: { count: 1,rmb_fen: 10 },
      unpriced: { count: 1,rmb_fen: null },subscription: { count: 1,rmb_fen: 10 },actual_paid: { count: 1,rmb_fen: 10 } })
    const betaFinance = employee('owner','t_beta',['finance'])
    assert.deepEqual((await request(url,200,{ caller: betaFinance })).value.items,[])
    await request(url,201,{ caller: betaFinance,body: { ...base,category: 'subscription',subscription_batch_id: 'b' } })
    assert.equal((await request(url,200,{ caller: worker })).value.items.length,8)
  })

  test('PCX-R1 receipts and traces enforce tenant visibility and live room membership', async () => {
    const registered = await request(path(16) + '/registrations',202,await approved(16))
    const trace = '/v1/internal/audit-traces/' + registered.value.trace_id
    const member = employee('qx',tenant,['employee'])
    const url = path(17) + '/receipt'
    const frozen = await request(path(17) + '/freeze',202,await draft(17))
    const freezeTrace = '/v1/internal/audit-traces/' + frozen.value.trace_id
    const [oa] = await query("SELECT trace_id FROM pcx.operation WHERE resource_ref='a16'")
    const oaTrace = '/v1/internal/audit-traces/' + oa.trace_id
    for (const resource of [url,trace,freezeTrace,oaTrace]) {
      await forbidden(resource)
      await request(resource,404,{ caller: beta })
      for (const caller of [worker,member,auditor,tenantAdmin]) await request(resource,200,{ caller })
    }
    await request(path(99) + '/receipt',404,{ caller: outsider })
    await request('/v1/internal/audit-traces/missing',404,{ caller: outsider })
    const notification = await request('/v1/internal/cases/Q-017/versions/16/notifications',202,
      { caller: worker,body: {} })
    await request('/v1/internal/audit-traces/' + notification.value.trace_id,200,{ caller: member })
    await query("UPDATE pcx.room_member SET consent='revoked' WHERE room_id='quote'")
    for (const id of ['qa','qs','qf']) await request(url,200,{ caller: employee(id,tenant,['employee']) })
    await forbidden(url,{ caller: member })
    await forbidden(trace,{ caller: member })
    await request(trace,200,{ caller }) // room owner
    await query("UPDATE pcx.room_member SET consent='accepted' WHERE room_id='quote'")
  })

  test('R10 G2 decisions require live mock OA approval and an independent signer', async t => {
    await submit(18,await draft(18))
    const ref = (await state(18)).oa_instance_ref
    const action_type = 'quote_signoff'
    await request(rulePath,201,{ caller:tenantAdmin,body:{ action_type,risk_tier:'G2_STRICT_SOD',require_oa_approval:true } })
    const { value:connector } = await r10('/v1/internal/connectors',201,
      { connector_type:'oa',connector_key:'quote_oa',display_name:'报价审批' })
    t.after(() => query('DELETE FROM pcx.channel_connector WHERE tenant_id=$1 AND connector_id=$2',[tenant,connector.connector_id]))
    const { value:tag } = await r10(classifications,201,
      { field_pattern:'private_amount',data_level:'L3_CONFIDENTIAL',redaction_strategy:'allow' })
    t.after(() => request(classifications + '/' + tag.classification_id,200,{ caller:tenantAdmin,method:'DELETE' }))
    const spy = t.mock.method(channels.get('oa'),'dispatch')
    const dispatch = (amount,status,checkpoint_id) => r10('/v1/internal/connectors/' + connector.connector_id + '/dispatch',
      status,{ action_type,oa_business_no:'Q-017',oa_version_no:18,oa_instance_ref:ref,checkpoint_id,
        payload:{ private_amount:amount } })
    const { value:held } = await dispatch(31012,409)
    assert.equal(held.checkpoint.oa_approval_status,'pending')
    assert.doesNotMatch(JSON.stringify(held.checkpoint.evidence_payload.recipient_preview),/31012/)
    assert.equal((await decideStep(held.checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
    assert.equal(spy.mock.callCount(),0)
    const create = changes => request(checkpoints,201,{ caller:tenantAdmin,body:{ action_type,risk_tier:'G2_STRICT_SOD',
      reason_summary:'核对审批记录',...changes } })
    const { value:card } = await create({ oa_business_no:'Q-017',oa_version_no:18,oa_instance_ref:ref,
      require_oa_approval:false })
    const status = async id => (await request(checkpoints,200,{ caller:tenantAdmin })).value.checkpoints.find(c => c.checkpoint_id === id)
    assert.equal(card.require_oa_approval,true)
    assert.equal(card.oa_approval_status,'pending')
    await decideStep(card.checkpoint_id,tenantAdmin,'approve',403)
    const denied = await decideStep(card.checkpoint_id,reviewer,'approve',409)
    assert.equal(denied.value.code,'OA_APPROVAL_REQUIRED')
    assert.equal((await status(card.checkpoint_id)).status,'pending')
    assert.equal((await query("SELECT 1 FROM pcx.audit_log WHERE object_ref=$1 AND outcome='OA_APPROVAL_REQUIRED'",
      [card.checkpoint_id])).length,1)
    await event(ref,'r10-sales','qs','sales_lead')
    assert.equal((await status(card.checkpoint_id)).oa_approval_status,'pending')
    await event(ref,'r10-finance','qf','finance')
    assert.equal((await status(card.checkpoint_id)).oa_approval_status,'approved')
    await decideStep(held.checkpoint_id,reviewer)
    const { value:changed } = await dispatch(31013,409,held.checkpoint_id)
    assert.equal(changed.code,'CHECKPOINT_REQUIRED')
    assert.notEqual(changed.checkpoint_id,held.checkpoint_id)
    assert.equal(spy.mock.callCount(),0)
    await decideStep(changed.checkpoint_id,reviewer,'reject')
    await dispatch(31012,200,held.checkpoint_id)
    assert.equal(spy.mock.callCount(),1)
    assert.deepEqual(spy.mock.calls[0].arguments[1],{ private_amount:31012 })
    const { value:approved } = await decideStep(card.checkpoint_id,reviewer)
    assert.equal(approved.status,'approved')
    assert.equal(approved.decided_by,'reviewer')
    for (const changes of [{},{ oa_business_no:'Q-017',oa_version_no:17,oa_instance_ref:ref }]) {
      const { value:missing } = await create(changes)
      assert.equal(missing.oa_approval_status,'missing')
      assert.equal((await decideStep(missing.checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
      await decideStep(missing.checkpoint_id,reviewer,'reject')
    }
    const { value:linked } = await create({ action_type:'another_action',oa_instance_ref:ref })
    assert.equal(linked.oa_approval_status,'approved')
    await decideStep(linked.checkpoint_id,reviewer)
  })

  test('PCX-R1 cost ledger distinguishes readers and writers before validation', async () => {
    const url = '/v1/internal/cost-ledger'
    const body = { trace_id: 'c',category: 'reported',currency: 'CNY',amount_fen: 1,rmb_fen: 1,is_retry: false }
    await forbidden(url)
    await forbidden(url,{ body })
    await forbidden(url,{ body: {} })
    await forbidden(url + '?bad=1')
    await forbidden(url,{ caller: auditor,body })
    await forbidden(url,{ caller }) // directory_admin
    await request(url,200,{ caller: auditor })
    for (const caller of [worker,employee('U99',tenant,['finance']),tenantAdmin]) {
      await request(url,200,{ caller })
      await request(url,201,{ caller,body })
      await request(url,422,{ caller,body: {} })
      await request(url + '?bad=1',422,{ caller })
    }
  })
})

const memberR7 = employee('U02','t_alpha',['employee'])
const managerR7 = employee('reviewer','t_alpha',['directory_approver'])
const auditR7 = async ref => (await db.tx('t_alpha',c => c.query(
  'SELECT operation,evidence_ref FROM pcx.audit_log WHERE object_ref=$1',[ref]),'audit')).rows

test('R7 Agent Studio hierarchy, lifecycle, replay and management boundary', async () => {
  const path = '/v1/internal/agents'
  const lead = { agent_key:'lead',display_name:'Lead',role_title:'Manager',adapter_type:'codex',monthly_budget_fen:100 }
  const create = { caller:managerR7,body:lead,key:'lead-once' }
  await forbidden(path,{ ...create,caller:memberR7 })
  for (const extra of [{ monthly_budget_fen:-1 },{ monthly_budget_fen:0.1 },{ monthly_budget_fen:2 ** 53 },
    { display_name:' ' },{ adapter_type:'shell' },{ permission_profile:{ nested:[{ password:'not-a-real-val' }] } }])
    await request(path,400,{ caller:tenantAdmin,body:{ ...lead,...extra } })
  const first = await request(path,201,create)
  assert.equal((await request(path,201,create)).text,first.text)
  const parent = first.value.agent_id
  const body = { ...lead,agent_key:'sub',display_name:'Sub',reports_to_agent_id:parent }
  await request(path,404,{ caller:beta,body })
  const sub = (await request(path,201,{ caller:tenantAdmin,body })).value
  const url = path + '/' + sub.agent_id
  const patch = (changes,caller = tenantAdmin) => ({ method:'PATCH',caller,body:changes })
  const list = (await request(path,200,{ caller:memberR7 })).value
  assert.equal(list.org_tree[0].children[0].agent_id,sub.agent_id)
  assert.deepEqual(list.summary,{ total:2,active:2,paused:0,terminated:0,total_monthly_budget_fen:200 })
  for (const id of [parent,sub.agent_id])
    await request(path + '/' + parent,400,patch({ reports_to_agent_id:id }))
  await request(url,404,patch({ status:'paused' },beta))
  await forbidden(url,patch({ status:'paused' },memberR7))
  await forbidden(url + '/heartbeat',{ caller:worker,body:{} })
  assert.equal((await request(url,200,patch({ role_title:'Engineer' }))).value.role_title,'Engineer')
  for (const status of ['paused','active','terminated']) {
    assert.equal((await request(url,200,patch({ status }))).value.status,status)
    const { value } = await request(url + '/heartbeat',200,{ caller:managerR7,body:{} })
    assert.equal(value.healthy,status === 'active')
    assert.ok(value.simulated && value.heartbeat_at)
  }
  assert.equal((await auditR7(parent)).length,1)
  assert.deepEqual((await auditR7(sub.agent_id)).map(r => r.operation).sort(),
    ['createAgent',...Array(3).fill('heartbeatAgent'),...Array(4).fill('updateAgent')])
})

test('R7 channel registry, secret rejection, mandatory stripping and single dispatch audit', async () => {
  const path = '/v1/internal/connectors', caller = tenantAdmin
  const create = type => ({ connector_type:type,connector_key:type,display_name:type,config_safe:{ app_id:'demo' } })
  await forbidden(path,{ caller:memberR7,body:create('dingtalk') })
  for (const type of ['dingtalk','feishu','paperclip'])
    await request(path,201,{ caller,body:create(type) })
  const list = (await request(path,200,{ caller:memberR7 })).value
  assert.equal(list.connectors.length,3)
  assert.equal(list.supported_types.length,12)
  const { connector_id } = list.connectors.find(c => c.connector_type === 'dingtalk')
  const url = path + '/' + connector_id
  const patch = { method:'PATCH',caller,body:{ display_name:'Sales',redaction_policy:{ strip_fields:[] } } }
  const fields = ['cost_fen','internal_cost','margin_rate','oa_instance']
  assert.deepEqual((await request(url,200,patch)).value.redaction_policy.strip_fields,fields)
  const payload = { text:'hello',nested:[{ cost_fen:1,internal_cost:1,margin_rate:1,oa_instance:'demo',ok:true }] }
  await registerAuto('connector_dispatch:dingtalk','dingtalk')
  const send = { caller,key:null,body:{ payload,explicit_level:'L1_PUBLIC',idempotency_key:'sales-once' } }
  for (const [route,options] of [[url,patch],[url + '/test',{ body:{} }],[url + '/dispatch',send]]) {
    await request(route,404,{ ...options,caller:beta })
    await forbidden(route,{ ...options,caller:memberR7 })
  }
  const health = (await request(url + '/test',200,{ caller,body:{} })).value
  assert.ok(health.simulated && health.last_checked_at)
  assert.equal(health.health_status,'mock_ready')
  for (const name of ['app_secret','api_key','token','webhook_secret']) {
    const bad = { [name]:'not-a-real-val' }
    for (const [route,method,body] of [[path,'POST',{ ...create('oa'),...bad }],
      [url,'PATCH',{ config_safe:{ nested:[bad] } }],[url,'PATCH',{ redaction_policy:bad }],
      [url + '/dispatch','POST',{ payload:{ nested:[bad] } }]]) {
      const result = await request(route,400,{ caller,method,body })
      assert.equal(result.value.code,'secret_field_forbidden')
      assert.doesNotMatch(result.text,/not-a-real-val/)
    }
  }
  const result = await request(url + '/dispatch',200,send)
  assert.deepEqual(result.value.payload_sent,{ text:'hello',nested:[{ ok:true }] })
  assert.deepEqual(result.value.redacted_fields,fields)
  assert.equal((await request(url + '/dispatch',200,send)).text,result.text)
  assert.equal((await request(url + '/dispatch',200,{ caller,key:'sales-once',body:{ payload,explicit_level:'L1_PUBLIC' } })).text,result.text)
  await request(url + '/dispatch',409,{ ...send,body:{ ...send.body,payload:{} } })
  const audit = await auditR7(connector_id)
  assert.deepEqual(audit.map(r => r.operation).sort(),['createConnector','dispatchConnector','testConnector','updateConnector'])
  assert.doesNotMatch(JSON.stringify(audit) + (await request(path,200,{ caller })).text,/not-a-real-val/)
  await request(url,200,{ ...patch,body:{ mode:'live' } })
  assert.equal((await request(url + '/test',200,{ caller,body:{} })).value.health_status,'disconnected')
  const live = (await request(url + '/dispatch',200,{ caller,body:{ payload } })).value
  assert.equal(live.receipt.accepted,false)
  assert.equal(live.payload_sent,null)
})

const boundaries = '/v1/internal/data-boundaries', checkpoints = '/v1/internal/checkpoints'
const rulePath = '/v1/internal/checkpoint-rules', classifications = boundaries + '/classifications'
const eventPath = boundaries + '/events'
const registerAuto = (action_type,channel_scope = '*') => request(rulePath,201,{ caller:tenantAdmin,
  body:{ action_type,channel_scope,risk_tier:'G0_AUTO' } })
async function registerAutoSteps(nodes) {
  for (const node of nodes) if (node.checkpoint_tier === 'G0_AUTO')
    await registerAuto('workflow_node:' + node.node_key,node.connector_key)
}
const boundary = { scope_type:'skill',scope_ref:'quote-export',max_inbound_level:'L3_CONFIDENTIAL',
  max_outbound_level:'L1_PUBLIC',redaction_fields:['phone'],block_on_violation:true }
const govern = (body,status = 200,caller = managerR7) => request(boundaries,status,{ caller,body,method:'PUT' })

test('R8 governed upsert, tenant filters and preview versus audited enforcement', async () => {
  await govern(boundary,403,memberR7)
  await govern({ ...boundary,max_inbound_level:'L0' },400)
  await govern({ ...boundary,max_outbound_level:undefined },400)
  await govern({ ...boundary,block_on_violation:'false' },400)
  const { value:first } = await govern(boundary)
  const { value:updated } = await govern({ ...boundary,max_outbound_level:'L2_INTERNAL' })
  assert.equal(updated.policy_id,first.policy_id)
  assert.equal(updated.updated_by,'reviewer')
  const filtered = boundaries + '?scope_type=skill&scope_ref=quote-export'
  assert.deepEqual((await request(filtered,200,{ caller:memberR7 })).value.policies,[updated])
  assert.deepEqual((await request(filtered,200,{ caller:beta })).value.policies,[])
  assert.equal((await auditR7(first.policy_id)).length,2)
  const url = boundaries + '/preview'
  const body = { scope_type:'skill',scope_ref:'quote-export',explicit_level:'L1_PUBLIC',text:'报价单，成本 831；凭据样例',
    payload:{ rows:[{ phone:'omit',floor_price:831,visible:1 }] } }
  await request(url,404,{ caller:beta,body })
  const preview = (await request(url,200,{ caller:memberR7,body })).value
  assert.equal(preview.detected_level,'L4_SECRET_ISOLATED')
  assert.deepEqual(preview.redacted_payload,{ rows:[{ visible:1 }] })
  assert.equal(preview.recipient_preview.text,preview.redacted_text)
  assert.equal(preview.decision,'block')
  assert.ok(preview.blocked && !preview.allowed)
  for (const opts of [{ enforce:true },{ mode:'enforce' }]) {
    const denied = await request(url,403,{ caller:memberR7,body:{ ...body,...opts,block_on_violation:false } })
    assert.equal(denied.value.code,'DATA_BOUNDARY_BLOCKED')
    assert.deepEqual(denied.value.recipient_preview,preview.recipient_preview)
    assert.doesNotMatch(JSON.stringify(denied.value.recipient_preview),/凭据样例|831|omit/)
    const trace = await request('/v1/internal/audit-traces/' + denied.value.trace_id,200,{ caller:memberR7 })
    assert.equal(trace.value.events[0].outcome,'DATA_BOUNDARY_BLOCKED')
  }
  const direct = await request(url,200,{ caller:memberR7,body:{ text:'底价 112',max_outbound_level:'L1_PUBLIC',
    block_on_violation:false,enforce:true } })
  assert.equal(direct.value.decision,'redact_only')
  assert.equal(direct.value.allowed,true)
  await request(url,400,{ caller:memberR7,body:{ payload:{ api_key:'example' } } })
})

test('R8 G0/G1/G2 sanitized evidence, live inbox, tenant checks and independent human decisions', async () => {
  const caller = managerR7, inbox = '/v1/internal/inbox/needs-you'
  const body = { risk_tier:'G0_AUTO',action_type:'export',reason_summary:'核对收件人',
    evidence_payload:{ title:'报价单',nested:[{ cost_fen:563,details:'底价 563',comment:'凭据示例文本' }] },
    irreversible_impact:'客户收到副本',rollback_hint:'撤销分享' }
  const create = async changes => (await request(checkpoints,201,{ caller,body:{ ...body,...changes } })).value
  const decide = (row,status,caller,decision = 'approve') => request(checkpoints + '/' + row.checkpoint_id + '/decide',
    status,{ caller,body:{ decision,decision_note:'checked' } })
  await request(checkpoints,404,{ caller:beta,body:{ ...body,room_id:'r8-demo' } })
  await request(checkpoints,400,{ caller,body:{ ...body,evidence_payload:{ items:[{ audit_private:'example' }] } } })
  await registerAuto(body.action_type)
  const auto = await create({ requested_by:'other',requested_by_type:'agent' })
  assert.equal(auto.status,'auto_passed')
  assert.equal(auto.requested_by,'reviewer')
  assert.equal(auto.requested_by_type,'human')
  assert.ok(auto.decided_at && auto.evidence_payload.recipient_preview)
  assert.doesNotMatch(JSON.stringify(auto.evidence_payload),/563|示例文本/)
  assert.equal((await auditR7(auto.checkpoint_id))[0].operation,'createCheckpoint')
  await decide(auto,409,caller)
  const light = await create({ risk_tier:'G1_LIGHT_CONFIRM' })
  assert.equal(light.status,'pending')
  await decide(light,403,auditor)
  const rejected = (await decide(light,200,caller,'reject')).value
  assert.equal(rejected.status,'rejected')
  assert.equal(rejected.decision_note,'checked')
  const room_id = 'r8-demo'
  await db.tx('t_alpha',c => c.query("INSERT INTO pcx.room VALUES ('t_alpha','r8-demo','reviewer','r8-demo')"),'app')
  await request(checkpoints,404,{ caller:beta,body:{ ...body,room_id } })
  await request(checkpoints,404,{ caller,body:{ ...body,room_id:'missing' } })
  const strict = await create({ risk_tier:'G2_STRICT_SOD',room_id })
  await decide(strict,404,beta)
  assert.equal((await decide(strict,403,caller)).value.code,'SELF_APPROVAL_FORBIDDEN')
  assert.equal((await decide(strict,403,worker)).value.code,'AGENT_APPROVAL_FORBIDDEN')
  await decide(strict,403,memberR7)
  const listed = (await request(checkpoints + '?status=pending&risk_tier=G2_STRICT_SOD&room_id=' + room_id,200,{ caller })).value
  assert.deepEqual(listed.checkpoints,[strict])
  const summary = (await request(inbox,200,{ caller:memberR7 })).value.checkpoints
  assert.ok(summary.some(row => row.checkpoint_id === strict.checkpoint_id))
  assert.ok(summary.every(row => !row.evidence_payload && !row.reason_summary))
  assert.doesNotMatch((await request(checkpoints + '?room_id=' + room_id,200,{ caller:memberR7 })).text,/报价单|核对收件人/)
  const pending = (await request(inbox,200,{ caller:tenantAdmin })).value
  assert.ok(pending.items.some(item => item.checkpoint_id === strict.checkpoint_id))
  assert.equal(pending.total,pending.checkpoints.length + pending.open_questions.length + pending.pending_seat_consents.length)
  assert.deepEqual((await request(inbox,200,{ caller:beta })).value.checkpoints,[])
  const approved = (await decide(strict,200,tenantAdmin)).value
  assert.equal(approved.status,'approved')
  assert.ok(approved.decided_at && approved.decided_by === 'U99')
  await decide(strict,409,tenantAdmin)
  assert.ok(!(await request(inbox,200,{ caller })).value.checkpoints.some(row => row.checkpoint_id === strict.checkpoint_id))
  const saved = await db.admin.query('SELECT evidence_payload FROM pcx.human_checkpoint WHERE checkpoint_id=$1',[strict.checkpoint_id])
  assert.doesNotMatch(JSON.stringify(saved.rows),/563|示例文本|example/)
  const audit = await auditR7(strict.checkpoint_id)
  assert.doesNotMatch(JSON.stringify(audit),/底价|cost_fen|example/)
  assert.equal(audit.filter(event => event.operation === 'decideCheckpoint').length,4)
})

test('R8 MCP exact tools, simulated health, secret refusal and enforced outbound policies', async () => {
  const path = '/v1/internal/connectors', caller = managerR7
  const config_safe = { allowed_tools:['docs.search','crm.read_quote'],transport_mode:'http_mock' }
  const body = { connector_type:'mcp',connector_key:'kb',display_name:'知识库',config_safe }
  for (const bad of [{ command:'exec' },{ allowed_tools:['*'] },{ transport_mode:'stdio' },{ max_data_level:'none' }])
    await request(path,400,{ caller,body:{ ...body,config_safe:bad } })
  await request(path,400,{ caller,body:{ ...body,mode:'live' } })
  const { value:c } = await request(path,201,{ caller,body })
  assert.equal(c.config_safe.max_data_level,'L2_INTERNAL')
  const url = path + '/' + c.connector_id
  assert.ok((await request(url + '/test',200,{ caller,body:{} })).value.simulated)
  await registerAuto('connector_dispatch:mcp','mcp')
  const send = (payload,status = 200,actor = caller) => request(url + '/dispatch',status,
    { caller:actor,body:{ payload,explicit_level:'L1_PUBLIC' } })
  const payload = { tool:'docs.search',arguments:{ query:'报价',cost_fen:734,text:'进价 734',phone:'omit' } }
  await send(payload,404,beta)
  await send(payload,403,memberR7)
  assert.equal((await send({ ...payload,tool:'docs.write' },403)).value.code,'MCP_TOOL_FORBIDDEN')
  for (const key of ['authorization','api_key','private_key','cookie','token','password','audit_private']) {
    const bad = { [key]:'example' }
    const result = await request(path,400,{ caller,body:{ ...body,config_safe:{ ...config_safe,...bad } } })
    assert.doesNotMatch(result.text,/example/)
    await send({ ...payload,arguments:[bad] },400)
  }
  const sent = (await send(payload)).value
  assert.equal(sent.receipt.accepted,true)
  assert.equal(sent.exceeds_limit,true)
  await govern({ ...boundary,scope_type:'mcp',scope_ref:c.connector_key,max_outbound_level:'L4_SECRET_ISOLATED' })
  await send(payload,403)
  await request(url,200,{ caller,method:'PATCH',body:{ config_safe:{ ...config_safe,max_data_level:'L3_CONFIDENTIAL' } } })
  assert.equal((await send(payload)).value.exceeds_limit,false)
  assert.deepEqual(sent.payload_sent.arguments,{ query:'报价',text:'[已脱敏:L3]',phone:'omit' })
  await govern({ ...boundary,scope_type:'mcp',scope_ref:c.connector_key })
  const blocked = await send(payload,403)
  assert.equal(blocked.value.code,'DATA_BOUNDARY_BLOCKED')
  assert.doesNotMatch(JSON.stringify(blocked.value.recipient_preview),/734|omit/)
  await govern({ ...boundary,scope_type:'mcp',scope_ref:c.connector_key,block_on_violation:false })
  assert.deepEqual((await send(payload)).value.payload_sent.arguments,{ query:'报价',text:'[已脱敏:L3]' })
  await govern({ ...boundary,scope_type:'connector',scope_ref:c.connector_id })
  await send(payload,403)
  const { rows } = await db.admin.query('SELECT response_body FROM pcx.idempotency_record WHERE resource_key=$1',[c.connector_id])
  for (const row of rows) assert.doesNotMatch(JSON.stringify(row.response_body.payload_sent),/734|example/)
})

const workflows = '/v1/internal/workflows', workflowRuns = '/v1/internal/workflow-runs'
const skills = '/v1/internal/skills'
const templates = '/v1/internal/workflow-templates', readiness = '/v1/internal/onboarding/readiness'
const step = (name,checkpoint_tier = 'G0_AUTO') => ({ node_key:name,title:name,skill_key:name,
  assigned_role:'sales',max_data_level:'L3_CONFIDENTIAL',checkpoint_tier })
const flow = (name,nodes) => ({ workflow_key:name,display_name:name,nodes })

test('R13 readiness counts the built-in L3 boundary once for a configured workflow without writing a policy', async t => {
  const caller = beta
  const read = async () => (await request(readiness,200,{ caller })).value
  const policy = report => report.items.find(item => item.key === 'data_boundary')
  const alpha = await request(readiness,200,{ caller:outsider })
  const { value:workflow } = await request(workflows,201,{ caller,body:flow('onboarding',[]) })
  t.after(() => db.tx('t_beta',c => c.query('DELETE FROM pcx.business_workflow WHERE workflow_id=$1',
    [workflow.workflow_id]),'app'))
  const empty = await read()
  assert.equal(policy(empty).ready,false)
  await request(workflows + '/' + workflow.workflow_id + '/nodes',200,{ caller,method:'PUT',
    body:{ version_no:workflow.version_no,nodes:[step('different')] } })
  const configured = await read()
  assert.equal(configured.ready_count,empty.ready_count + 1)
  assert.equal(policy(configured).count,1)
  assert.match(policy(configured).status_text,/默认.*L3/)
  assert.deepEqual(await read(),configured)
  assert.deepEqual((await request(boundaries,200,{ caller })).value.policies,[])
  assert.deepEqual((await request(readiness,200,{ caller:outsider })).value,alpha.value)
})

test('R13 preview blocks unclassified numbers and still rejects credential-like JSON keys', async () => {
  const preview = payload => ({ caller:beta,body:{ payload } })
  const { value } = await request(boundaries + '/preview',200,preview({ bid:88000 }))
  assert.equal(value.detected_level,'L3_CONFIDENTIAL')
  assert.equal(value.blocked,true)
  assert.equal(value.recipient_preview.payload.bid,'[已脱敏:L3]')
  const denied = await request(boundaries + '/preview',400,preview({ public_sku:'A100',secret_bid:88000 }))
  assert.equal(denied.value.code,'secret_field_forbidden')
  assert.doesNotMatch(denied.text,/88000/)
})

test('R9 readiness reflects six live tenant counts, simulation limits and next actions', async () => {
  const read = async caller => (await request(readiness,200,{ caller })).value
  const baseline = await read(beta), alpha = await read(outsider)
  const { rows:[{ count }] } = await db.tx('t_beta',c =>
    c.query("SELECT count(*)::int FROM pcx.person WHERE tenant_id='t_beta'"),'app')
  assert.equal(baseline.total_count,6)
  assert.equal(baseline.items.length,6)
  assert.deepEqual(Object.fromEntries(baseline.items.map(row => [row.key,row.count])),
    { directory:count,room:0,agent:0,connector:0,data_boundary:0,workflow:0 })
  assert.equal(baseline.ready_count,1)
  assert.equal(baseline.score_percent,17)
  assert.ok(baseline.simulation_notice)
  for (const row of baseline.items) {
    assert.equal(row.ready,row.key === 'directory')
    assert.ok(row.label && row.status_text && row.action_view && row.action_label)
    if (!row.ready) assert.ok(row.fix_hint)
  }
  await db.tx('t_beta',c => c.query("INSERT INTO pcx.room VALUES ('t_beta','onboard','owner','onboard')"),'app')
  await govern({ ...boundary,scope_ref:'onboarding' },200,beta)
  const partial = await read(beta)
  assert.equal(partial.ready_count,3)
  assert.equal(partial.score_percent,50)
  const applied = await request(templates + '/sales_quote_approval/apply',201,{ caller:beta,body:{} })
  const ready = await read(beta)
  assert.equal(ready.ready_count,6)
  assert.equal(ready.score_percent,100)
  assert.ok(ready.items.every(row => row.ready))
  assert.deepEqual(Object.fromEntries(ready.items.map(row => [row.key,row.count])),{
    directory:count,room:1,agent:applied.value.agents.length,connector:applied.value.connectors.length,
    data_boundary:1,workflow:1
  })
  assert.deepEqual(await read(outsider),alpha)
})

test('R9 workflow editing validates ordered nodes and tenant references atomically', async () => {
  const caller = managerR7, initial = flow('manual',[step('prepare')])
  await request(workflows,401,{ caller:null })
  for (const actor of [outsider,worker]) await forbidden(workflows,{ caller:actor,body:initial })
  for (const extra of [{ display_name:' ' },{ status:'unknown' },{ nodes:[{ ...step('bad'),title:'' }] }])
    await request(workflows,400,{ caller,body:{ ...initial,...extra } })
  const { value:first } = await request(workflows,201,{ caller,body:initial })
  await request(workflows,409,{ caller,body:initial })
  const path = workflows + '/' + first.workflow_id
  const patch = { method:'PATCH',body:{ display_name:'客户跟进',description:'准备材料',industry_tag:'sales' } }
  const nodes = [step('collect'),step('review','G1_LIGHT_CONFIRM')]
  const replace = { method:'PUT',body:{ nodes } }
  for (const [url,options] of [[path,patch],[path + '/nodes',replace],[path + '/runs',{ body:{} }]]) {
    await forbidden(url,options)
    await request(url,404,{ ...options,caller:beta })
  }
  await request(path,404,{ caller:beta })
  const { value:renamed } = await request(path,200,{ ...patch,caller:tenantAdmin })
  assert.equal(renamed.display_name,'客户跟进')
  assert.equal(renamed.description,'准备材料')
  assert.equal(renamed.industry_tag,'sales')
  assert.equal(renamed.nodes[0].node_id,first.nodes[0].node_id)
  const { value:edited } = await request(path + '/nodes',200,{ ...replace,caller })
  assert.deepEqual(edited.nodes.map(n => [n.step_order,n.node_key,n.checkpoint_tier]),
    [[1,'collect','G0_AUTO'],[2,'review','G1_LIGHT_CONFIRM']])
  const invalid = [{ checkpoint_tier:'G3' },{ max_data_level:'L0' },{ step_order:0 },{ node_key:'collect' }]
  for (const change of invalid)
    await request(path + '/nodes',400,{ caller,method:'PUT',body:{ nodes:[nodes[0],{ ...nodes[1],...change }] } })
  const agent = await request('/v1/internal/agents',201,{ caller:beta,
    body:{ agent_key:'remote',display_name:'Remote',role_title:'Sales',adapter_type:'mock_cli' } })
  const connector = await request('/v1/internal/connectors',201,{ caller:beta,
    body:{ connector_key:'remote',display_name:'Remote',connector_type:'oa' } })
  for (const ref of [{ assigned_agent_id:agent.value.agent_id },{ connector_id:connector.value.connector_id }])
    await request(path + '/nodes',404,{ caller,method:'PUT',body:{ nodes:[nodes[0],{ ...nodes[1],...ref }] } })
  await request(path + '/runs',404,{ caller,body:{ room_id:'missing' } })
  const unsafe = { nested:[{ password:'example' }] }, unsafeText = { nested:[{ note:'密码样例' }] }
  for (const [url,method,body] of [[workflows,'POST',{ ...flow('unsafe',nodes),...unsafe }],
    [path,'PATCH',{ ...patch.body,...unsafe }],[path + '/nodes','PUT',{ nodes:[{ ...nodes[0],...unsafe }] }],
    [path + '/runs','POST',{ input_payload:unsafe }],[path + '/runs','POST',{ input_payload:unsafeText }],
    [templates + '/sales_quote_approval/apply','POST',unsafeText]]) {
    const denied = await request(url,400,{ caller,method,body })
    assert.equal(denied.value.code,'secret_field_forbidden')
    assert.doesNotMatch(denied.text,/example|密码样例/)
  }
  const detail = (await request(path,200,{ caller:outsider })).value
  assert.deepEqual(detail.nodes,edited.nodes)
  assert.deepEqual(detail.recent_runs,[])
  const list = (await request(workflows,200,{ caller:outsider })).value
  assert.equal(list.can_manage,false)
  assert.ok(list.workflows.some(w => w.workflow_id === first.workflow_id && w.nodes.length === 2))
  assert.ok(!(await request(workflows,200,{ caller:beta })).value.workflows.some(w => w.workflow_id === first.workflow_id))
})

const decideStep = (id,caller,decision = 'approve',status = 200) =>
  request(checkpoints + '/' + id + '/decide',status,{ caller,body:{ decision,decision_note:'已核对' } })
const readRun = async id => (await request(workflowRuns + '/' + id,200,{ caller:outsider })).value

test('R9 industry templates create runnable resources once per tenant and preserve local edits', async () => {
  const caller = managerR7
  const { value:catalog } = await request(templates,200,{ caller:outsider })
  assert.equal(catalog.can_manage,false)
  assert.equal((await request(templates,200,{ caller })).value.can_manage,true)
  await request(templates + '/missing/apply',404,{ caller,body:{} })
  const tiers = { sales_quote_approval:'G2_STRICT_SOD',external_customer_group_watch:'G1_LIGHT_CONFIRM',
    datacenter_solution_review:'G1_LIGHT_CONFIRM' }
  for (const [key,tier] of Object.entries(tiers)) {
    const template = catalog.templates.find(t => t.template_key === key)
    assert.ok(template?.display_name && template.description && template.industry_tag)
    assert.ok(template.agents.length && template.connectors.length)
    assert.deepEqual(template.nodes.map(n => n.checkpoint_tier),['G0_AUTO','G0_AUTO',tier])
    const path = templates + '/' + key + '/apply'
    await forbidden(path,{ body:{} })
    const { value:first } = await request(path,201,{ caller,body:{} })
    assert.equal(first.template_key,key)
    assert.equal(first.idempotent_reused,false)
    assert.deepEqual(first.created_counts,{ workflows:1,nodes:3,agents:1,connectors:1 })
    assert.equal(first.agents.length,template.agents.length)
    assert.equal(first.connectors.length,template.connectors.length)
    assert.ok(first.connectors.every(c => c.mode === 'mock'))
    assert.deepEqual(first.nodes.map(n => n.checkpoint_tier),['G0_AUTO','G0_AUTO',tier])
    for (const n of first.nodes) {
      assert.ok(n.assigned_agent_id && first.agents.some(a => a.agent_id === n.assigned_agent_id))
      assert.ok(n.connector_id && first.connectors.some(c => c.connector_id === n.connector_id))
    }
    const url = workflows + '/' + first.workflow.workflow_id
    await request(url,404,{ caller:beta })
    await request(url,200,{ caller,method:'PATCH',body:{ display_name:'本地流程' } })
    const { value:again } = await request(path,200,{ caller:tenantAdmin,body:{} })
    assert.equal(again.idempotent_reused,true)
    assert.deepEqual(again.created_counts,{ workflows:0,nodes:0,agents:0,connectors:0 })
    assert.equal(again.workflow.workflow_id,first.workflow.workflow_id)
    assert.deepEqual(again.nodes.map(n => n.node_id),first.nodes.map(n => n.node_id))
    const detail = (await request(url,200,{ caller:outsider })).value
    assert.equal(detail.display_name,'本地流程')
    assert.deepEqual(detail.nodes,first.nodes)
    await registerAutoSteps(template.nodes)
    const { value:run } = await request(url + '/runs',201,{ caller,body:{} })
    assert.equal(run.simulated_only,true)
    assert.deepEqual(run.node_runs.map(n => n.status),['succeeded','succeeded','waiting_checkpoint'])
    const approved = await decideStep(run.node_runs[2].checkpoint_id,tenantAdmin)
    assert.equal(approved.value.workflow_run.status,'completed')
  }
})

test('R9 all-G0 runs finish synchronously in step order without human intervention', async () => {
  const caller = managerR7
  const nodes = [{ ...step('archive'),step_order:20 },{ ...step('read'),step_order:10 }]
  await registerAutoSteps(nodes)
  const { value:w } = await request(workflows,201,{ caller,body:flow('auto',nodes) })
  const { value:run } = await request(workflows + '/' + w.workflow_id + '/runs',201,{ caller,body:{} })
  assert.equal(run.status,'completed')
  assert.ok(run.completed_at)
  const saved = await readRun(run.run_id)
  assert.deepEqual(saved.node_runs.map(n => [n.step_order,n.status,n.boundary_decision]),
    [[10,'succeeded','allow'],[20,'succeeded','allow']])
  assert.ok(saved.node_runs.every(n => n.checkpoint_status !== 'pending'))
})

test('R9 approval resumes once, preserving the original requester across G1 and G2', async () => {
  const caller = managerR7, room_id = 'workflow-room'
  await db.tx('t_alpha',c => c.query("INSERT INTO pcx.room VALUES ('t_alpha',$1,'reviewer',$1)",[room_id]),'app')
  const nodes = [step('draft'),step('confirm','G1_LIGHT_CONFIRM'),step('release','G2_STRICT_SOD'),step('finish')]
  await registerAutoSteps(nodes)
  const { value:w } = await request(workflows,201,{ caller,body:flow('sequence',nodes) })
  const url = workflows + '/' + w.workflow_id
  const { value:run } = await request(url + '/runs',201,{ caller,body:{ room_id,explicit_level:'L1_PUBLIC',input_payload:{ note:'跟进材料' } } })
  assert.equal(run.workflow_id,w.workflow_id)
  assert.equal(run.status,'waiting_checkpoint')
  assert.equal(run.current_step_order,2)
  assert.deepEqual(run.node_runs.slice(0,2).map(n => n.status),['succeeded','waiting_checkpoint'])
  assert.equal(run.node_runs[1].checkpoint_status,'pending')
  assert.equal(run.node_runs.length,2)
  const visible = await readRun(run.run_id)
  assert.ok(visible.node_runs.every(n => !Object.hasOwn(n,'output_preview')))
  assert.ok(visible.node_runs.every(n => !Object.hasOwn(n,'input_redacted_json') && !Object.hasOwn(n,'output_redacted_json')))
  assert.doesNotMatch(JSON.stringify((await request(workflowRuns,200,{ caller:outsider })).value),/跟进材料/)
  assert.match(JSON.stringify(run.node_runs[1].output_preview),/跟进材料/)
  const light = run.node_runs[1].checkpoint_id
  assert.ok(light)
  // Checkpoint text and evidence alone cannot authorize a workflow transition.
  const { value:unlinked } = await request(checkpoints,201,{ caller,body:{
    action_type:'workflow_node:confirm',risk_tier:'G1_LIGHT_CONFIRM',reason_summary:'独立复核',
    evidence_payload:{ workflow_id:w.workflow_id,run_id:run.run_id,node_id:w.nodes[1].node_id }
  } })
  const { value:independent } = await decideStep(unlinked.checkpoint_id,tenantAdmin)
  assert.equal(independent.status,'approved')
  assert.ok(!Object.hasOwn(independent,'workflow_run'))
  assert.equal((await readRun(run.run_id)).current_step_order,2)
  await request(url + '/nodes',409,{ caller,method:'PUT',body:{ nodes:[step('bypass')] } })
  await request(url,409,{ caller,method:'PATCH',body:{ nodes:[step('bypass')] } })
  await request(workflowRuns + '/' + run.run_id,404,{ caller:beta })
  assert.ok(!(await request(workflowRuns,200,{ caller:beta })).value.runs.some(r => r.run_id === run.run_id))
  const waiting = async () => (await request(checkpoints + '?status=pending&room_id=' + room_id,200,{ caller })).value.checkpoints
  const inbox = async () => (await request('/v1/internal/inbox/needs-you',200,{ caller:tenantAdmin })).value.checkpoints
  assert.deepEqual((await waiting()).map(row => row.checkpoint_id),[light])
  assert.ok((await inbox()).some(row => row.checkpoint_id === light && row.risk_tier === 'G1_LIGHT_CONFIRM'))
  assert.deepEqual((await request('/v1/internal/needs-you',200,{ caller:tenantAdmin })).value.checkpoints,await inbox())
  await decideStep(light,beta,'approve',404)
  await decideStep(light,outsider,'approve',403)
  const { value:confirmed } = await decideStep(light,tenantAdmin)
  assert.equal(confirmed.status,'approved')
  assert.equal(confirmed.workflow_run.status,'waiting_checkpoint')
  assert.equal(confirmed.workflow_run.current_step_order,3)
  await decideStep(light,tenantAdmin,'approve',409)
  const next = (await request(workflowRuns + '/' + run.run_id,200,{ caller })).value
  assert.ok(Date.parse(next.node_runs[1].finished_at) >= Date.parse(confirmed.decided_at))
  assert.ok(Date.parse(next.node_runs[2].started_at) >= Date.parse(confirmed.decided_at))
  assert.equal(next.node_runs[1].status,'succeeded')
  assert.equal(next.node_runs[1].checkpoint_status,'approved')
  const strict = next.node_runs[2].checkpoint_id
  assert.ok(strict && strict !== light)
  const pending = await waiting()
  assert.deepEqual(pending.map(row => row.checkpoint_id),[strict])
  assert.equal(pending[0].requested_by,'reviewer')
  assert.equal(pending[0].risk_tier,'G2_STRICT_SOD')
  assert.equal(pending[0].action_type,'workflow_node:release')
  const evidence = pending[0].evidence_payload
  const expected = { workflow_id:w.workflow_id,workflow_key:'sequence',run_id:run.run_id,node_id:w.nodes[2].node_id,
    node_key:'release',step_order:3,skill_key:'release',max_data_level:'L3_CONFIDENTIAL',boundary_decision:'allow',
    output_preview:next.node_runs[2].output_preview }
  for (const [field,value] of Object.entries(expected)) assert.deepEqual(evidence[field],value,field)
  assert.equal((await decideStep(strict,caller,'approve',403)).value.code,'SELF_APPROVAL_FORBIDDEN')
  assert.equal((await decideStep(strict,worker,'approve',403)).value.code,'AGENT_APPROVAL_FORBIDDEN')
  assert.equal((await readRun(run.run_id)).status,'waiting_checkpoint')
  const { value:approved } = await decideStep(strict,tenantAdmin)
  assert.equal(approved.workflow_run.status,'completed')
  const done = await readRun(run.run_id)
  assert.equal(done.status,'completed')
  assert.deepEqual(done.node_runs.map(n => n.status),Array(4).fill('succeeded'))
  assert.deepEqual(done.node_runs.map(n => n.node_id),w.nodes.map(n => n.node_id))
  assert.ok(!(await inbox()).some(row => [strict,light].includes(row.checkpoint_id)))
  const detail = (await request(url,200,{ caller:outsider })).value
  assert.equal(detail.recent_runs[0].run_id,run.run_id)
  const latest = (await request(workflows,200,{ caller })).value.workflows.find(row => row.workflow_id === w.workflow_id)
  assert.equal(latest.latest_run.status,'completed')
  assert.ok((await request(workflowRuns,200,{ caller })).value.runs.some(row => row.run_id === done.run_id))
})

test('R9 rejected checkpoints stop downstream work and cannot be reopened', async () => {
  const caller = tenantAdmin, nodes = [step('confirm','G1_LIGHT_CONFIRM'),step('publish','G2_STRICT_SOD')]
  const { value:w } = await request(workflows,201,{ caller,body:flow('hold',nodes) })
  const { value:run } = await request(workflows + '/' + w.workflow_id + '/runs',201,{ caller,body:{} })
  const checkpoint = run.node_runs[0].checkpoint_id
  const { value:decision } = await decideStep(checkpoint,caller,'reject')
  assert.equal(decision.status,'rejected')
  assert.equal(decision.workflow_run.status,'rejected')
  await decideStep(checkpoint,managerR7,'approve',409)
  const stopped = await readRun(run.run_id)
  assert.equal(stopped.status,'rejected')
  assert.equal(stopped.node_runs[0].status,'rejected')
  assert.equal(stopped.node_runs[0].checkpoint_status,'rejected')
  assert.equal(stopped.node_runs.length,1)
})

test('R9 skill policies redact previews and checkpoint evidence or block before creating a checkpoint', async () => {
  const caller = managerR7, node = step('dispatch','G1_LIGHT_CONFIRM')
  const { value:w } = await request(workflows,201,{ caller,body:flow('outbound',[node]) })
  const run = () => request(workflows + '/' + w.workflow_id + '/runs',201,{ caller,
    body:{ explicit_level:'L1_PUBLIC',input_payload:{ rows:[{ title:'客户材料',phone:'omit-this',cost_fen:656321,text:'底价 656321' }] } } })
  const policy = { ...boundary,scope_ref:node.skill_key }
  await govern({ ...policy,block_on_violation:false })
  const { value:waiting,text } = await run()
  assert.equal(waiting.status,'waiting_checkpoint')
  assert.ok(!Object.hasOwn(waiting,'input_payload'))
  const [redacted] = waiting.node_runs
  assert.equal(redacted.data_level_detected,'L3_CONFIDENTIAL')
  assert.equal(redacted.boundary_decision,'redact')
  assert.match(JSON.stringify(redacted.output_preview),/客户材料/)
  assert.doesNotMatch(text,/656321|omit-this/)
  const { rows:[checkpoint] } = await db.admin.query(
    'SELECT evidence_payload FROM pcx.human_checkpoint WHERE checkpoint_id=$1',[redacted.checkpoint_id])
  assert.match(JSON.stringify(checkpoint.evidence_payload),/客户材料/)
  assert.doesNotMatch(JSON.stringify(checkpoint.evidence_payload),/656321|omit-this/)
  const approved = await decideStep(redacted.checkpoint_id,caller)
  assert.equal(approved.value.workflow_run.status,'completed')
  await govern(policy)
  const blocked = await run()
  assert.equal(blocked.value.status,'blocked')
  assert.equal(blocked.value.node_runs[0].status,'blocked')
  assert.equal(blocked.value.node_runs[0].boundary_decision,'block')
  assert.equal(blocked.value.node_runs[0].checkpoint_id,null)
  assert.doesNotMatch(blocked.text,/656321|omit-this/)
  const { rows } = await db.admin.query(`SELECT r.input_payload,n.output_preview FROM pcx.workflow_run r
    JOIN pcx.workflow_node_run n USING (tenant_id,run_id) WHERE r.tenant_id='t_alpha' AND r.workflow_id=$1`,[w.workflow_id])
  assert.equal(rows.length,2)
  assert.doesNotMatch(JSON.stringify(rows),/656321|omit-this/)
  const audit = await auditR7(blocked.value.run_id)
  assert.ok(audit.length)
  assert.doesNotMatch(JSON.stringify(audit),/656321|omit-this/)
})

test('R9 resumption checks a newly tightened policy against the original data level', async () => {
  const caller = managerR7
  const nodes = [step('review','G1_LIGHT_CONFIRM'),step('transfer')]
  await registerAutoSteps(nodes)
  const { value:w } = await request(workflows,201,{ caller,body:flow('policy-change',nodes) })
  const policy = { ...boundary,scope_ref:'transfer' }
  await govern({ ...policy,max_outbound_level:'L3_CONFIDENTIAL' })
  const { value:run } = await request(workflows + '/' + w.workflow_id + '/runs',201,{ caller,
    body:{ input_payload:{ details:'底价 483211' } } })
  assert.equal(run.status,'waiting_checkpoint')
  await govern(policy)
  const decision = await decideStep(run.node_runs[0].checkpoint_id,tenantAdmin)
  assert.equal(decision.value.status,'approved')
  assert.equal(decision.value.workflow_run.status,'blocked')
  const saved = await readRun(run.run_id)
  assert.deepEqual(saved.node_runs.map(n => n.status),['succeeded','blocked'])
  assert.equal(saved.node_runs[1].boundary_decision,'block')
  assert.equal(saved.node_runs[1].data_level_detected,'L3_CONFIDENTIAL')
  assert.doesNotMatch(decision.text + JSON.stringify(saved),/483211/)
})

test('R9 an existing workflow key cannot silently substitute unrelated steps for a template', async () => {
  const caller = beta
  const name = 'datacenter_solution_review'
  const { value:custom } = await request(workflows,201,{ caller,body:flow(name,[step('different')]) })
  const before = await request(readiness,200,{ caller })
  await request(templates + '/' + name + '/apply',409,{ caller,body:{} })
  assert.deepEqual((await request(readiness,200,{ caller })).value,before.value)
  assert.deepEqual((await request(workflows + '/' + custom.workflow_id,200,{ caller })).value.nodes,custom.nodes)
  await db.tx('t_beta',c => c.query('DELETE FROM pcx.business_workflow WHERE workflow_id=$1',[custom.workflow_id]),'app')
})

test('R9 conflicting mock resource keys never repurpose a live connector or an unrelated bot', async () => {
  const caller = beta
  const { value:{ templates:catalog } } = await request(templates,200,{ caller })
  const customer = catalog.find(t => t.template_key === 'external_customer_group_watch')
  const review = catalog.find(t => t.template_key === 'datacenter_solution_review')
  await request('/v1/internal/connectors',201,{ caller,body:{ ...customer.connectors[0],mode:'live' } })
  await request('/v1/internal/agents',201,{ caller,body:{ ...review.agents[0],adapter_type:'codex' } })
  const before = await request(readiness,200,{ caller })
  for (const t of [customer,review])
    await request(templates + '/' + t.template_key + '/apply',409,{ caller,body:{} })
  assert.deepEqual((await request(readiness,200,{ caller })).value,before.value)
})

test('R9 replacing a finished definition retains the exact earlier run and executes only the new steps', async () => {
  const caller = managerR7, node = step('intake')
  const nodes = [node,step('archive')]
  await registerAutoSteps(nodes)
  const { value:w } = await request(workflows,201,{ caller,body:flow('revisions',nodes) })
  const path = workflows + '/' + w.workflow_id
  const { value:first } = await request(path + '/runs',201,{ caller,body:{} })
  const { value:revised } = await request(path,200,{ caller,method:'PATCH',body:{
    display_name:'仅做采集',nodes:[{ ...node,skill_key:'read_only' }] } })
  assert.equal(revised.nodes.length,1)
  assert.notEqual(revised.nodes[0].node_id,w.nodes[0].node_id)
  const { value:second } = await request(path + '/runs',201,{ caller,body:{} })
  assert.deepEqual(second.node_runs.map(n => n.node_id),[revised.nodes[0].node_id])
  assert.deepEqual((await readRun(first.run_id)).node_runs,first.node_runs)
  const { value:third } = await request(path + '/nodes',200,{ caller,method:'PUT',body:{ nodes:[
    { ...node,step_order:2147483647 }] } })
  assert.deepEqual(third.nodes.map(n => n.step_order),[2147483647])
  const { value:detail } = await request(path,200,{ caller })
  assert.deepEqual(detail.nodes,third.nodes)
  assert.deepEqual(detail.recent_runs.map(r => r.run_id),[second.run_id,first.run_id])
})

test('R9 room, bot, channel and MCP policies all apply to the simulated node', async () => {
  const caller = tenantAdmin, room_id = 'scope-room'
  await db.tx('t_alpha',c => c.query("INSERT INTO pcx.room VALUES ('t_alpha',$1,'owner',$1)",[room_id]),'app')
  const { value:agent } = await request('/v1/internal/agents',201,{ caller,body:{
    agent_key:'power_assistant',display_name:'评审助手',role_title:'架构师',adapter_type:'mock_cli'
  } })
  const { value:connector } = await request('/v1/internal/connectors',201,{ caller,body:{
    connector_key:'power_library',connector_type:'mcp',display_name:'供电文档',
    config_safe:{ allowed_tools:['docs.lookup'],max_data_level:'L2_INTERNAL' }
  } })
  await registerAuto('workflow_node:docs.lookup',connector.connector_key)
  const { value:w } = await request(workflows,201,{ caller,body:flow('policy-scopes',[
    { ...step('docs.lookup'),assigned_agent_id:agent.agent_id,connector_id:connector.connector_id }
  ]) })
  for (const [scope_type,scope_ref,field] of [
    ['room',room_id,'address'],['agent',agent.agent_key,'contact'],
    ['connector',connector.connector_id,'number'],['mcp',connector.connector_key,'link']
  ]) await govern({ ...boundary,scope_type,scope_ref,max_outbound_level:'L3_CONFIDENTIAL',
    redaction_fields:[field],block_on_violation:false },200,caller)
  const run = input_payload => request(workflows + '/' + w.workflow_id + '/runs',201,{ caller,body:{ room_id,explicit_level:'L1_PUBLIC',input_payload } })
  const { value:safe } = await run({ fields:{ contact:1,address:2,number:3,link:4,visible:5 } })
  assert.ok(safe.simulated_only && safe.simulated)
  assert.equal(safe.status,'completed')
  assert.equal(safe.node_runs[0].boundary_decision,'redact')
  assert.deepEqual(safe.node_runs[0].output_preview,{ fields:{ visible:5 } })
  await govern({ ...boundary,scope_type:'mcp',scope_ref:'docs.lookup',max_outbound_level:'L3_CONFIDENTIAL' },200,caller)
  const { value:limited } = await run({ text:'成本 439' })
  assert.equal(limited.status,'blocked')
  assert.equal(limited.node_runs[0].data_level_detected,'L3_CONFIDENTIAL')
  assert.equal(limited.node_runs[0].boundary_decision,'block')
  assert.doesNotMatch(JSON.stringify(limited.node_runs[0].output_preview),/439/)
})

const r10 = (path,status = 200,body,caller = tenantAdmin) => request(path,status,{ caller,body })
const ledger = async params => (await r10(eventPath + '?' + new URLSearchParams(params))).value.events

test('R10 governance registries and event reads reject foreign tenants and insufficient roles', async () => {
  const tag = { field_pattern:'public_code',data_level:'L1_PUBLIC',redaction_strategy:'allow' }
  const rule = { action_type:'publish',risk_tier:'G2_STRICT_SOD' }
  for (const [path,body,id,list] of [[classifications,tag,'classification_id','classifications'],
    [rulePath,rule,'rule_id','rules']]) {
    const { value:created } = await r10(path,201,body)
    const { value:updated } = await r10(path,201,{ ...body,description:'已核对' })
    assert.equal(updated[id],created[id])
    assert.equal(updated.description,'已核对')
    assert.ok((await r10(path)).value[list].some(row => row[id] === created[id]))
    assert.ok(!(await r10(path,200,undefined,beta)).value[list].some(row => row[id] === created[id]))
    await r10(path,403,undefined,memberR7)
    await r10(path,403,body,memberR7)
    await r10(path + '?tenant_id=t_alpha',404,undefined,beta)
    await r10(path,404,{ ...body,tenant_id:'t_alpha' },beta)
    await r10(path,404,{ ...body,[id]:created[id] },beta)
    const del = (status,caller) => request(path + '/' + created[id],status,{ method:'DELETE',caller })
    await del(404,beta)
    await del(403,memberR7)
    await del(200,tenantAdmin)
    await del(404,tenantAdmin)
  }
  await r10(eventPath + '?tenant_id=t_alpha',404,undefined,beta)
  await r10(eventPath,403,undefined,memberR7)
  await r10(classifications,400,{ ...tag,match_mode:'regex',field_pattern:'(' })
  await r10(rulePath,400,{ ...rule,require_oa_approval:'false' })
  for (const filter of ['limit=0','action_taken=other','from=invalid','to=2026-02-30'])
    await r10(eventPath + '?' + filter,400)
})

test('R10 L1–L4 matrix, registry precedence, strict probes and exactly one sanitized ledger row per decision', async () => {
  const levels = ['L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED']
  const channel_type = 'matrix'
  const run = (body,status = 200) => r10(boundaries + '/preview',status,{ channel_type,record_event:true,...body })
  await r10(classifications,201,{ field_pattern:'listed',data_level:levels[0],redaction_strategy:'allow' })
  const inputs = [{ payload:{ listed:123 } },{ text:'内部评审' },{ payload:{ price_x:7365 } },{ text:'凭据样例' }]
  for (const [rank,input] of inputs.entries()) for (const [max,max_outbound_level] of levels.entries()) {
    const { value } = await run({ ...input,max_outbound_level,enforce:true },rank > max ? 403 : 200)
    assert.equal(value.detected_level,levels[rank])
    assert.equal(value.blocked,rank > max)
    if (!rank) assert.equal(value.redacted_payload.listed,123)
    else assert.doesNotMatch(JSON.stringify(value.recipient_preview),/内部评审|7365|凭据样例/)
  }
  assert.equal((await ledger({ channel_type })).length,16)
  const filters = { room_id:'r10-preview',channel_type:'test_channel' }
  const from = new Date(Date.now() - 1000).toISOString()
  const probes = [{ amount_x:120000,note:'底价 98000' },{ note:'采购单价 98000' }]
  for (const payload of probes) for (const block_on_violation of [true,false]) {
    const before = await ledger(filters)
    const { value } = await run({ ...filters,payload,block_on_violation,max_outbound_level:levels[0] })
    assert.equal(value.detected_level,levels[2])
    assert.equal(value.blocked,block_on_violation)
    assert.doesNotMatch(JSON.stringify([value.recipient_preview,value.redacted_payload]),/120000|98000|底价|采购单价/)
    const after = await ledger(filters)
    assert.equal(after.length,before.length + 1)
    assert.equal(after[0].action_taken,block_on_violation ? 'blocked' : 'redacted')
    assert.equal(after[0].max_allowed_level,levels[0])
    assert.ok(after[0].preview_excerpt.length <= 240)
    assert.doesNotMatch(after[0].preview_excerpt,/120000|98000|底价|采购单价/)
  }
  const to = new Date(Date.now() + 1000).toISOString()
  assert.equal((await ledger({ ...filters,from,to,action_taken:'redacted' })).length,2)
  assert.equal((await ledger({ ...filters,action_taken:'blocked',limit:1 })).length,1)
  assert.equal((await ledger({ ...filters,from:to })).length,0)
  assert.equal((await ledger({ ...filters,to:from })).length,0)
  assert.equal((await ledger({ ...filters,room_id:'another' })).length,0)
  assert.deepEqual((await r10(eventPath + '?channel_type=test_channel',200,undefined,beta)).value.events,[])
  const { value:untrusted } = await run({ classifications:[{ field_pattern:'amount_x',match_mode:'exact',
    data_level:levels[0],redaction_strategy:'allow' }],payload:{ amount_x:120000 } })
  assert.equal(untrusted.detected_level,levels[2])
})

test('R10 G1 default, exact G2 override and G0 wildcard intercept before the adapter and ledger once', async t => {
  const connector_type = 'wecom', caller = tenantAdmin
  const { value:connector } = await r10('/v1/internal/connectors',201,
    { connector_type,connector_key:'r10-notices',display_name:'通知' })
  const path = '/v1/internal/connectors/' + connector.connector_id + '/dispatch'
  const spy = t.mock.method(channels.get(connector_type),'dispatch')
  const dispatch = (body,status = 409,key) => request(path,status,{ caller,body,key })
  const body = { payload:{ amount_x:120000,note:'采购单价 98000' } }
  const events = async () => (await ledger({ channel_type:connector_type })).filter(e => e.connector_id === connector.connector_id)
  assert.equal((await r10(rulePath)).value.default_unregistered_tier,'G1_LIGHT_CONFIRM')
  const { value:held } = await dispatch(body,409,'r10-first')
  assert.equal(held.code,'CHECKPOINT_REQUIRED')
  assert.equal(held.risk_tier,'G1_LIGHT_CONFIRM')
  assert.equal(held.dispatched,false)
  assert.equal(held.dispatch_calls,0)
  assert.equal(held.checkpoint.status,'pending')
  assert.equal(held.checkpoint.action_type,'connector_dispatch:wecom')
  assert.doesNotMatch(JSON.stringify(held.checkpoint.evidence_payload),/120000|98000|采购单价/)
  assert.deepEqual((await events()).map(e => e.action_taken),['blocked'])
  assert.equal(spy.mock.callCount(),0)
  await decideStep(held.checkpoint_id,reviewer)
  const action_type = 'send_notice'
  await r10(rulePath,201,{ action_type,risk_tier:'G0_AUTO' })
  const { value:exact } = await r10(rulePath,201,{ action_type,channel_scope:connector_type,
    risk_tier:'G2_STRICT_SOD',require_oa_approval:true })
  const { value:strict } = await dispatch({ ...body,action_type,checkpoint_id:held.checkpoint_id })
  assert.equal(strict.risk_tier,'G2_STRICT_SOD')
  assert.equal(strict.require_oa_approval,true)
  assert.equal(strict.checkpoint.oa_approval_status,'missing')
  assert.equal(strict.dispatch_calls,0)
  assert.equal((await decideStep(strict.checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
  assert.equal(spy.mock.callCount(),0)
  assert.equal((await events()).length,2)
  const approved = { ...body,checkpoint_id:held.checkpoint_id }
  const sent = await dispatch(approved,200,'r10-first')
  assert.equal(sent.value.receipt.accepted,true)
  assert.doesNotMatch(JSON.stringify(spy.mock.calls[0].arguments[1]),/120000|98000|采购单价/)
  assert.equal((await dispatch(approved,200,'r10-first')).text,sent.text)
  assert.equal(spy.mock.callCount(),1)
  assert.deepEqual((await events()).map(e => e.action_taken),['redacted','blocked','blocked'])
  await request(rulePath + '/' + exact.rule_id,200,{ method:'DELETE',caller })
  await dispatch({ action_type,payload:{ listed:123 },explicit_level:'L1_PUBLIC' },200)
  assert.equal((await events())[0].action_taken,'passed')
  await govern({ ...boundary,scope_type:'connector',scope_ref:connector.connector_id })
  const blocked = await dispatch({ ...body,action_type },403)
  assert.equal(blocked.value.code,'DATA_BOUNDARY_BLOCKED')
  assert.equal(spy.mock.callCount(),2)
  assert.deepEqual((await events()).map(e => e.action_taken),['blocked','passed','redacted','blocked','blocked'])
})

test('R10 caller and workflow tiers cannot undercut the rule, and resumed G2 keeps its OA link', async () => {
  const create = action_type => r10(checkpoints,201,{ action_type,risk_tier:'G0_AUTO',reason_summary:'复核发送范围' })
  const { value:unregistered } = await create('unregistered_auto')
  assert.equal(unregistered.risk_tier,'G1_LIGHT_CONFIRM')
  assert.equal(unregistered.status,'pending')
  const action_type = 'workflow_node:review_outbound'
  await r10(rulePath,201,{ action_type,risk_tier:'G2_STRICT_SOD',require_oa_approval:true })
  const { value:upgraded } = await create(action_type)
  assert.equal(upgraded.risk_tier,'G2_STRICT_SOD')
  assert.equal(upgraded.require_oa_approval,true)
  assert.equal((await decideStep(upgraded.checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
  const room_id = 'r10-room'
  await db.tx('t_alpha',c => c.query("INSERT INTO pcx.room VALUES ('t_alpha',$1,'reviewer',$1)",[room_id]),'app')
  const { value:w } = await r10(workflows,201,flow('verify-approval',[step('first_review'),step('review_outbound')]))
  const run = () => r10(workflows + '/' + w.workflow_id + '/runs',201,{ room_id,oa_business_no:'Q-R10',oa_version_no:7,
    input_payload:{ amount_x:120000,note:'底价 98000' } })
  const { value:first } = await run()
  assert.equal(first.status,'waiting_checkpoint')
  assert.equal(first.node_runs[0].boundary_decision,'redact')
  const filters = { room_id,channel_type:'workflow' }
  const events = await ledger(filters)
  assert.deepEqual(events.map(row => row.action_taken),['redacted'])
  assert.doesNotMatch(JSON.stringify(events),/120000|98000|底价/)
  await decideStep(first.node_runs[0].checkpoint_id,reviewer)
  const pending = (await r10(checkpoints + '?room_id=' + room_id + '&status=pending')).value.checkpoints
  assert.equal(pending.length,1)
  assert.equal(pending[0].risk_tier,'G2_STRICT_SOD')
  assert.deepEqual(pending[0].oa_ref,{ oa_business_no:'Q-R10',oa_version_no:7 })
  assert.equal((await decideStep(pending[0].checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
  assert.equal((await readRun(first.run_id)).status,'waiting_checkpoint')
  await govern({ ...boundary,scope_type:'room',scope_ref:room_id })
  assert.equal((await run()).value.status,'blocked')
  assert.deepEqual((await ledger(filters)).map(row => row.action_taken),['blocked','redacted'])
})

test('R11 applying any template seeds all built-in skills once for this tenant', async () => {
  const { value:{ templates:catalog } } = await r10(templates)
  const codes = ['skill.quote_collect','skill.finance_review','skill.customer_intent','skill.dc_power_audit',
    'skill.outbound_notify',...catalog.flatMap(t => t.nodes.map(n => n.skill_key))]
  const key = 'sales_quote_approval', path = templates + '/' + key + '/apply'
  const exists = (await r10(workflows)).value.workflows.some(w => w.workflow_key === key)
  const { value:first } = await r10(path,exists ? 200 : 201,{})
  const list = async () => (await r10(skills + '?status=active')).value.skills
  const before = await list()
  for (const code of codes)
    assert.equal(before.filter(s => s.skill_code === code && s.status === 'active').length,1,code)
  const { value:again } = await r10(path,200,{})
  assert.equal(again.workflow.version_no,first.workflow.version_no)
  assert.deepEqual(await list(),before)
  const { value:{ versions } } = await r10(workflows + '/' + first.workflow.workflow_id + '/versions')
  assert.equal(versions.at(-1).version_no,1)
  assert.deepEqual(versions.at(-1).nodes_snapshot_json.map(n => n.skill_key),['quote_collect','quote_margin_check','finance_review'])
})

async function executionFixture(name,monthly_budget_fen = 0) {
  const { value:skill } = await r10(skills,201,{ skill_code:'skill.' + name,name,category:name,
    allowed_connector_types:['mcp'],allowed_tools:['r11.read','r11.skill_only'],
    max_data_level:'L3_CONFIDENTIAL',default_checkpoint_level:'G0_AUTO' })
  const { value:connector } = await r10('/v1/internal/connectors',201,{
    connector_type:'mcp',connector_key:name,display_name:name,
    config_safe:{ allowed_tools:['r11.read','r11.connector_only'],max_data_level:'L3_CONFIDENTIAL' }
  })
  const { value:agent } = await r10('/v1/internal/agents',201,{ agent_key:name,display_name:name,
    role_title:'分析师',adapter_type:'mock_cli',monthly_budget_fen })
  assert.equal(agent.spent_month_fen,0)
  const node = { ...step(name),skill_key:undefined,skill_code:skill.skill_code,
    agent_id:agent.agent_id,connector_id:connector.connector_id,tool_name:'r11.read',estimated_cost_fen:75 }
  const spent = async () => (await r10('/v1/internal/agents')).value.agents.find(a => a.agent_id === agent.agent_id).spent_month_fen
  return { skill,node,spent }
}

test('R11 skill management is tenant-scoped and tools require both allowlists and a matching channel', async () => {
  const { skill,node } = await executionFixture('r11_binding')
  const path = skills + '/' + skill.skill_code
  const patch = (body,status = 200,caller = tenantAdmin) => request(path,status,{ method:'PATCH',caller,body })
  await r10(skills,403,undefined,outsider)
  await r10(skills,403,{ skill_code:'excluded',name:'No access' },outsider)
  await patch({ status:'disabled' },403,outsider)
  await patch({ status:'disabled' },404,beta)
  await r10(skills + '?tenant_id=t_alpha',404,undefined,beta)
  await r10(skills,404,{ tenant_id:'t_alpha',skill_code:'excluded',name:'Foreign' },beta)
  assert.ok(!(await r10(skills,200,undefined,beta)).value.skills.some(s => s.id === skill.id))
  assert.deepEqual((await r10(skills + '?category=r11_binding&status=active')).value.skills,[skill])
  const create = (change,status) => r10(workflows,status,flow('r11_binding',[{ ...node,...change }]))
  for (const skill_code of ['missing.skill','different']) { // "different" belongs to the other tenant.
    const { value } = await create({ skill_code },422)
    assert.equal(value.error,'SKILL_NOT_REGISTERED')
  }
  assert.equal((await patch({ status:'disabled' })).value.id,skill.id)
  assert.deepEqual((await r10(skills + '?category=r11_binding&status=active')).value.skills,[])
  assert.equal((await create({},422)).value.error,'SKILL_NOT_REGISTERED')
  await patch({ status:'active' })
  const { value:channel } = await r10('/v1/internal/connectors',201,{
    connector_type:'oa',connector_key:'r11_other_type',display_name:'OA',config_safe:{ allowed_tools:['r11.read'] }
  })
  for (const change of [{ tool_name:'r11.skill_only' },{ tool_name:'r11.connector_only' },{ connector_id:channel.connector_id }])
    assert.equal((await create(change,403)).value.error,'TOOL_NOT_BOUND_TO_SKILL')
  const { value:w } = await create({},201)
  assert.equal(w.nodes[0].skill_key,skill.skill_code)
  const url = workflows + '/' + w.workflow_id
  for (const [change,status,code] of [
    [{ skill_code:undefined,skill_key:'unregistered' },422,'SKILL_NOT_REGISTERED'],
    [{ tool_name:'r11.connector_only' },403,'TOOL_NOT_BOUND_TO_SKILL']
  ]) {
    const { value } = await request(url,status,{ method:'PATCH',caller:tenantAdmin,body:{ nodes:[{ ...node,...change }] } })
    assert.equal(value.error,code)
  }
  assert.deepEqual((await r10(url)).value.nodes,w.nodes)
  assert.equal((await r10(url + '/versions')).value.versions.length,1)
})

test('R11 controlled execution persists sanitized I/O, charges once and enforces the output boundary', async t => {
  const { node,spent } = await executionFixture('r11_execute')
  await registerAutoSteps([node])
  const { value:w } = await r10(workflows,201,flow('r11_execute',[node]))
  const run = input_payload => r10(workflows + '/' + w.workflow_id + '/runs',201,{ input_payload })
  const dispatch = t.mock.method(channels.get('mcp'),'dispatch')
  const { value:first } = await run({ amount_x:120000,note:'底价 98000',verified:true })
  assert.equal(first.status,'completed')
  const [log] = first.node_runs
  assert.equal(log.execution_mode,'controlled_mock')
  for (const field of ['agent_id','skill_code','connector_id','tool_name']) assert.equal(log[field],node[field])
  assert.equal(log.input_redacted_json.verified,true)
  assert.match(log.input_redacted_json.amount_x,/已脱敏:L3/)
  assert.equal(log.output_redacted_json.processed,true)
  assert.equal(log.output_redacted_json.result.verified,true)
  assert.equal(log.boundary_action,'redact')
  assert.equal(log.cost_fen_delta,75)
  assert.ok(Number.isInteger(log.duration_ms) && log.duration_ms >= 1)
  assert.equal(await spent(),75)
  const audit = await auditR7(log.node_run_id)
  assert.ok(audit.some(a => a.operation === 'runWorkflowNode' && JSON.parse(a.evidence_ref).receipt_id))
  const events = async () => (await ledger({ channel_type:'mcp' })).filter(e => e.connector_id === node.connector_id)
  assert.ok((await events()).some(e => e.action_taken === 'redacted' && e.detected_level === 'L3_CONFIDENTIAL'))
  const stored = await db.tx('t_alpha',c => c.query(`SELECT r.input_payload,n.input_redacted_json,n.output_redacted_json
    FROM pcx.workflow_run r JOIN pcx.workflow_node_run n USING (tenant_id,run_id) WHERE r.run_id=$1`,[first.run_id]),'app')
  assert.deepEqual(stored.rows[0].input_redacted_json,log.input_redacted_json)
  assert.deepEqual(stored.rows[0].output_redacted_json,log.output_redacted_json)
  assert.doesNotMatch(JSON.stringify([stored.rows,first,audit,await events()]),/\b(?:120000|98000)\b|底价/)

  // The executor adds this field. A pre-check alone would let the next execution succeed.
  const { value:tag } = await r10(classifications,201,{ field_pattern:'processed',data_level:'L4_SECRET_ISOLATED' })
  t.after(() => request(classifications + '/' + tag.classification_id,200,{ method:'DELETE',caller:tenantAdmin }))
  const { value:blocked } = await run({ verified:true })
  assert.equal(blocked.status,'blocked')
  assert.equal(blocked.node_runs[0].boundary_action,'block')
  assert.equal(blocked.node_runs[0].cost_fen_delta,0)
  assert.ok((await events()).some(e => e.action_taken === 'blocked' && e.detected_level === 'L4_SECRET_ISOLATED'))
  assert.equal(await spent(),75)
  assert.equal(dispatch.mock.callCount(),0)
})

test('R11 masking the generated result removes it from downstream input and historical previews', async t => {
  const { node } = await executionFixture('r11_projection')
  const nodes = [node,{ ...node,node_key:'r11_next' }]
  await registerAutoSteps(nodes)
  const { value:w } = await r10(workflows,201,flow('r11_projection',nodes))
  const { value:tag } = await r10(classifications,201,{ field_pattern:'result',data_level:'L3_CONFIDENTIAL' })
  t.after(() => request(classifications + '/' + tag.classification_id,200,{ method:'DELETE',caller:tenantAdmin }))
  const { value:run } = await r10(workflows + '/' + w.workflow_id + '/runs',201,{ input_payload:{ verified:true } })
  assert.equal(run.status,'completed')
  const [first,next] = run.node_runs
  assert.equal(first.boundary_action,'redact')
  assert.equal(first.output_redacted_json.result,'[已脱敏:L3]')
  assert.deepEqual(first.output_preview,{})
  assert.deepEqual(next.input_redacted_json,{})
  assert.equal(next.data_level_detected,'L3_CONFIDENTIAL')
})

test('R11 monthly limit pauses before execution, and one G1 override authorizes exactly one node run', async t => {
  const { node,spent } = await executionFixture('r11_budget',100)
  const nodes = [{ ...node,estimated_cost_fen:100 },{ ...node,node_key:'r11_extra',estimated_cost_fen:35 }]
  await registerAutoSteps(nodes)
  const { value:w } = await r10(workflows,201,flow('r11_budget',nodes))
  const dispatch = t.mock.method(channels.get('mcp'),'dispatch')
  const run = async () => (await r10(workflows + '/' + w.workflow_id + '/runs',201,{})).value
  const first = await run()
  assert.equal(first.status,'paused_budget')
  assert.equal(first.completed_at,null)
  assert.deepEqual(first.node_runs.map(n => n.status),['succeeded','paused_budget'])
  const paused = first.node_runs[1]
  assert.equal(paused.error_code,'AGENT_BUDGET_EXCEEDED')
  assert.equal(paused.cost_fen_delta,0)
  assert.deepEqual(paused.output_redacted_json,{})
  assert.equal(await spent(),100)
  assert.equal(dispatch.mock.callCount(),0)
  const advance = workflowRuns + '/' + first.run_id + '/advance'
  const { value:waiting } = await r10(advance,200,{})
  assert.equal(waiting.node_runs[1].checkpoint_id,paused.checkpoint_id)
  assert.equal(waiting.status,'paused_budget')
  const pending = (await r10(checkpoints + '?status=pending')).value.checkpoints
    .filter(p => p.evidence_payload.node_run_id === paused.node_run_id)
  assert.equal(pending.length,1)
  assert.equal(pending[0].checkpoint_id,paused.checkpoint_id)
  assert.equal(pending[0].risk_tier,'G1_LIGHT_CONFIRM')
  assert.match(pending[0].reason_summary,/预算超额审批/)
  for (const [field,value] of Object.entries({ agent_id:node.agent_id,monthly_budget_fen:100,spent_month_fen:100,
    step_cost_fen:35,overage_fen:35,run_id:first.run_id,node_run_id:paused.node_run_id }))
    assert.equal(pending[0].evidence_payload[field],value,field)
  await decideStep(paused.checkpoint_id,beta,'approve',404)
  await decideStep(paused.checkpoint_id,outsider,'approve',403)
  assert.equal(await spent(),100)
  assert.equal((await decideStep(paused.checkpoint_id,reviewer)).value.workflow_run.status,'completed')
  await decideStep(paused.checkpoint_id,reviewer,'approve',409)
  const { value:done } = await r10(advance,200,{})
  assert.equal(done.status,'completed')
  assert.deepEqual(done.node_runs.map(n => n.cost_fen_delta),[100,35])
  assert.equal(done.node_runs[1].node_run_id,paused.node_run_id)
  assert.equal(done.node_runs[1].status,'succeeded')
  assert.equal(await spent(),135)
  assert.equal((await auditR7(paused.node_run_id)).filter(a => a.operation === 'workflowBudgetOverride').length,1)
  const second = await run()
  assert.equal(second.status,'paused_budget')
  assert.equal(second.node_runs.length,1)
  assert.notEqual(second.node_runs[0].checkpoint_id,paused.checkpoint_id)
  const rejected = await decideStep(second.node_runs[0].checkpoint_id,reviewer,'reject')
  assert.equal(rejected.value.workflow_run.status,'rejected')
  assert.equal((await readRun(second.run_id)).node_runs[0].status,'rejected')
  assert.equal(await spent(),135)
  assert.equal(dispatch.mock.callCount(),0)
})

test('R11 version history and manual advance are isolated, and in-flight approval executes only pinned steps', async () => {
  const review = { ...step('r11_review','G1_LIGHT_CONFIRM'),skill_key:'review' }
  const nodes = [review,{ ...step('r11_old'),skill_key:'read' }]
  const revised = [review,{ ...step('r11_new'),skill_key:'read_only' },{ ...step('r11_added'),skill_key:'archive' }]
  await registerAutoSteps([...nodes,...revised])
  const { value:v1 } = await r10(workflows,201,flow('r11_versions',nodes))
  const path = workflows + '/' + v1.workflow_id
  const run = async () => (await r10(path + '/runs',201,{})).value
  const first = await run()
  assert.equal(v1.version_no,1)
  assert.equal(first.workflow_version_no,1)
  assert.equal(first.status,'waiting_checkpoint')
  const advance = workflowRuns + '/' + first.run_id + '/advance'
  for (const [caller,status] of [[outsider,403],[beta,404]]) {
    await r10(path + '/versions',status,undefined,caller)
    await r10(advance,status,{},caller)
  }
  const { value:v2 } = await request(path,200,{ method:'PATCH',caller:tenantAdmin,body:{ nodes:revised } })
  assert.equal(v2.version_no,2)
  assert.equal((await r10(path)).value.version_no,2)
  assert.equal((await r10(workflows)).value.workflows.find(w => w.workflow_id === v1.workflow_id).version_no,2)
  const { value:{ versions } } = await r10(path + '/versions')
  assert.deepEqual(versions.map(v => v.version_no),[2,1])
  assert.equal(first.workflow_version_id,versions[1].id)
  for (const [index,definition] of [v2,v1].entries())
    assert.deepEqual(versions[index].nodes_snapshot_json.map(n => n.node_id),definition.nodes.map(n => n.node_id))
  const { value:waiting } = await r10(advance,200,{})
  assert.equal(waiting.status,'waiting_checkpoint')
  assert.equal(waiting.node_runs[0].checkpoint_id,first.node_runs[0].checkpoint_id)
  const complete = async (started,definition) => {
    const decision = await decideStep(started.node_runs[0].checkpoint_id,reviewer)
    assert.equal(decision.value.workflow_run.status,'completed')
    const { value:saved } = await r10(workflowRuns + '/' + started.run_id)
    assert.equal(saved.workflow_version_no,definition.version_no)
    assert.deepEqual(saved.node_runs.map(n => n.node_id),definition.nodes.map(n => n.node_id))
    assert.deepEqual(saved.node_runs.map(n => n.skill_code),definition.nodes.map(n => n.skill_key))
  }
  await complete(first,v1)
  const second = await run()
  assert.equal(second.workflow_version_no,2)
  assert.equal(second.workflow_version_id,versions[0].id)
  await complete(second,v2)
})

for (const [name,initialBudget,tiers] of [
  ['budget first',50,['G1_LIGHT_CONFIRM','G2_STRICT_SOD']],
  ['budget reduced during review',100,['G2_STRICT_SOD','G1_LIGHT_CONFIRM']]
]) test('R11 independent G2 review and budget approval both required · ' + name, async () => {
  const key = 'r11_independent_' + initialBudget
  const { node,spent } = await executionFixture(key,initialBudget)
  const { value:w } = await r10(workflows,201,flow(key,[{ ...node,checkpoint_tier:'G2_STRICT_SOD' }]))
  let { value:run } = await r10(workflows + '/' + w.workflow_id + '/runs',201,{})
  const id = run.node_runs[0].node_run_id
  if (initialBudget === 100) await request('/v1/internal/agents/' + node.agent_id,200,{
    method:'PATCH',caller:tenantAdmin,body:{ monthly_budget_fen:50 }
  })
  for (const tier of tiers) {
    const [held] = run.node_runs
    assert.equal(held.node_run_id,id)
    assert.equal(held.checkpoint_tier,tier)
    assert.equal(held.cost_fen_delta,0)
    assert.equal(await spent(),0)
    if (tier === 'G2_STRICT_SOD')
      assert.equal((await decideStep(held.checkpoint_id,tenantAdmin,'approve',403)).value.code,'SELF_APPROVAL_FORBIDDEN')
    else assert.equal(run.status,'paused_budget')
    await decideStep(held.checkpoint_id,reviewer)
    run = await readRun(run.run_id)
  }
  assert.equal(run.status,'completed')
  assert.equal(await spent(),75)
})

test('R11 manual advance executes a staged run from its snapshot and concurrent retries charge once', async () => {
  const { node,spent } = await executionFixture('r11_advance',100)
  await registerAutoSteps([node])
  const { value:w } = await r10(workflows,201,flow('r11_advance',[node]))
  const runId = randomUUID()
  // Normal starts advance synchronously. Stage the state immediately after pinning
  // to exercise recovery through the manual endpoint with a changed definition.
  await db.tx('t_alpha',c => c.query(`INSERT INTO pcx.workflow_run
      (tenant_id,run_id,workflow_id,status,started_by,workflow_version_id,workflow_version_no,nodes_snapshot_json)
    SELECT tenant_id,$1,workflow_id,'running','reviewer',id,version_no,nodes_snapshot_json
    FROM pcx.workflow_version WHERE workflow_id=$2 AND version_no=1`,[runId,w.workflow_id]),'app')
  await request(workflows + '/' + w.workflow_id,200,{ caller:tenantAdmin,method:'PATCH',
    body:{ nodes:[{ ...node,estimated_cost_fen:120 }] } })
  const advance = () => r10(workflowRuns + '/' + runId + '/advance',200,{})
  const [first,replay] = await Promise.all([advance(),advance()])
  assert.deepEqual(first.value,replay.value)
  assert.equal(first.value.workflow_version_no,1)
  assert.equal(first.value.status,'completed')
  assert.equal(first.value.node_runs[0].node_id,w.nodes[0].node_id)
  assert.equal(first.value.node_runs[0].cost_fen_delta,75)
  assert.equal(await spent(),75)
  const { value:{ runs } } = await r10(workflowRuns + '?workflow_id=' + w.workflow_id)
  assert.deepEqual(runs,[first.value])
})

const imTypes = ['feishu','dingtalk','dingtalk_webhook','wecom','wecom_webhook','wechat_kf','wechat_service_account']
const connectorPath = '/v1/internal/connectors'
const bundlePath = '/v1/internal/solution-bundle'
const newChannel = (connector_type,mode = 'mock') => ({
  connector_type,mode,connector_key:'r12-' + mode + '-' + connector_type,display_name:'演示 · ' + connector_type
})

test('R12 registry refuses personal WeChat and secrets, and reports only tenant counts and environment names', async t => {
  const probe = connectorPath + '/readiness'
  await request(probe,401,{ caller:null })
  await r10(probe + '?tenant_id=t_alpha',404,undefined,beta)
  await r10(connectorPath,404,{ ...newChannel('wechat_kf'),tenant_id:'t_beta' })
  await r10(connectorPath,403,newChannel('wechat_kf'),employee('owner','t_alpha',['agent','tenant_admin']))
  for (const type of ['wechat_personal','wechat_hook','wechat_bot_hook','itchat','wechaty','wechaty_personal'])
    assert.equal((await r10(connectorPath,400,newChannel(type))).value.code,'unofficial_wechat_hook_forbidden')
  for (const name of ['webhook_url','app_secret','sign_key','access_token','password','credential']) {
    const result = await r10(connectorPath,400,{ ...newChannel('wechat_kf'),config_safe:{ nested:[{ [name]:'fixture-a' }] } })
    assert.equal(result.value.code,'secret_field_forbidden')
    assert.doesNotMatch(result.text,/fixture-a/)
  }
  const transport = t.mock.fn(() => { throw new Error('unexpected delivery') })
  adapters.cnIm = { liveEnabled:false,transport }
  t.after(() => { delete adapters.cnIm })
  for (const type of imTypes) {
    const { value:c } = await r10(connectorPath,201,newChannel(type,'live'))
    const path = connectorPath + '/' + c.connector_id
    const { value:health } = await r10(path + '/test',200,{})
    assert.equal(health.health_status,'disconnected')
    assert.equal(health.detail,'missing_env_credentials')
    assert.equal(health.readiness,'missing_env_credentials')
    assert.equal(health.simulated,false)
    await registerAuto('connector_dispatch:' + type,c.connector_key)
    const { value:sent } = await r10(path + '/dispatch',200,{ payload:{ text:'demo' },explicit_level:'L1_PUBLIC' })
    assert.equal(sent.dispatched,false)
    assert.equal(sent.dispatch_calls,0)
    assert.equal(sent.payload_sent,null)
    assert.deepEqual(sent.receipt,{ accepted:false,reason:'missing_env_credentials' })
  }
  assert.equal(transport.mock.callCount(),0)
  const { value:matrix } = await r10(probe)
  const { connectors } = (await r10(connectorPath)).value
  for (const [group,types] of [['cn_im',imTypes],['business_tools',['paperclip','oa','mcp','ledger','cli_bridge']]]) {
    assert.deepEqual(matrix[group].map(r => r.connector_type).sort(),[...types].sort())
    for (const row of matrix[group]) {
      assert.equal(row.group,group)
      assert.ok(row.platform_label && row.compliance_mode)
      assert.ok(['L1_PUBLIC','L2_INTERNAL'].includes(row.default_max_data_level))
      assert.ok(row.required_env_vars.every(name => /^PCX_[A-Z0-9_]+$/.test(name)))
      const registered = connectors.filter(c => c.connector_type === row.connector_type)
      assert.equal(row.configured_count,registered.length)
      assert.equal(row.mock_count,registered.filter(c => c.mode === 'mock').length)
      assert.equal(row.live_count,registered.length-row.mock_count)
      if (group === 'cn_im') {
        assert.ok(row.required_env_vars.length)
        assert.equal(row.readiness,'missing_env_credentials')
      }
    }
  }
})

test('R12 all IM channels redact unclassified L3 values, intercept checkpoints and block before sending', async t => {
  for (const type of imTypes) {
    const { value:c } = await r10(connectorPath,201,newChannel(type))
    const send = (status,body = {}) => r10(connectorPath + '/' + c.connector_id + '/dispatch',status,
      { payload:{ raw:785321,margin_rate:79 },...body })
    const spy = t.mock.method(channels.get(type),'dispatch')
    const rule = { action_type:'connector_dispatch:' + type,channel_scope:c.connector_key }
    await r10(rulePath,201,{ ...rule,risk_tier:'G1_LIGHT_CONFIRM' })
    const { value:held } = await send(409)
    assert.equal(held.code,'CHECKPOINT_REQUIRED')
    assert.equal(held.dispatch_calls,0)
    assert.doesNotMatch(JSON.stringify(held.checkpoint.evidence_payload),/785321/)
    assert.equal(spy.mock.callCount(),0)
    await decideStep(held.checkpoint_id,reviewer)
    const { value:sent } = await send(200,{ checkpoint_id:held.checkpoint_id })
    assert.equal(sent.receipt.accepted,true)
    assert.deepEqual(sent.payload_sent,{ raw:'[已脱敏:L3]' })
    assert.deepEqual(spy.mock.calls[0].arguments[1],sent.payload_sent)
    await r10(rulePath,201,{ ...rule,risk_tier:'G2_STRICT_SOD',require_oa_approval:true })
    const { value:strict } = await send(409,{ checkpoint_id:held.checkpoint_id,oa_business_no:'R12' })
    assert.equal(strict.checkpoint.oa_approval_status,'missing')
    assert.equal((await decideStep(strict.checkpoint_id,reviewer,'approve',409)).value.code,'OA_APPROVAL_REQUIRED')
    await govern({ ...boundary,scope_type:'connector',scope_ref:c.connector_id })
    const { value:blocked } = await send(403)
    assert.equal(blocked.code,'DATA_BOUNDARY_BLOCKED')
    assert.equal(blocked.dispatch_calls,0)
    assert.equal(spy.mock.callCount(),1)
    const events = (await ledger({ channel_type:type })).filter(e => e.connector_id === c.connector_id)
    assert.deepEqual(events.map(e => e.action_taken),['blocked','blocked','redacted','blocked'])
    assert.doesNotMatch(JSON.stringify(events),/785321/)
  }
})

test('R12 configured webhook reaches only the injected transport after the checkpoint and boundary pass', async t => {
  const name = 'PCX_WECOM_WEBHOOK_URL', saved = process.env[name]
  const owner = process.env.PCX_CN_IM_LIVE_TENANT
  process.env.PCX_CN_IM_LIVE_TENANT = 't_alpha'
  const transport = t.mock.fn(async () => Response.json({ errcode:0,errmsg:'ok' }))
  t.after(() => {
    delete adapters.cnIm
    if (saved === undefined) delete process.env[name]
    else process.env[name] = saved
    if (owner === undefined) delete process.env.PCX_CN_IM_LIVE_TENANT
    else process.env.PCX_CN_IM_LIVE_TENANT = owner
  })
  adapters.cnIm = { liveEnabled:true,transport }
  delete process.env[name]
  const { value:c } = await r10(connectorPath,201,{ ...newChannel('wecom_webhook','live'),connector_key:'r12-controlled' })
  const path = connectorPath + '/' + c.connector_id
  assert.equal((await r10(path + '/test',200,{})).value.health_status,'disconnected')
  const endpoint = new URL('https://qyapi.weixin.qq.com/cgi-bin/webhook/send')
  endpoint.searchParams.set('key','fixture-a')
  process.env[name] = endpoint.href
  const probe = await r10(connectorPath + '/readiness')
  const row = probe.value.cn_im.find(r => r.connector_type === c.connector_type)
  assert.equal(row.readiness,'live_configured')
  assert.deepEqual(row.required_env_vars,[name])
  assert.doesNotMatch(probe.text,/fixture-a|qyapi/)
  const foreign = await r10(connectorPath,201,newChannel('wecom_webhook','live'),beta)
  const health = await r10(connectorPath + '/' + foreign.value.connector_id + '/test',200,{},beta)
  assert.equal(health.value.readiness,'missing_env_credentials')
  const send = (status,extra = {}) => r10(path + '/dispatch',status,{ payload:{ text:'成本 1234' },...extra })
  const action = 'connector_dispatch:' + c.connector_type
  await r10(rulePath,201,{ action_type:action,channel_scope:c.connector_key,risk_tier:'G1_LIGHT_CONFIRM' })
  const { value:held } = await send(409)
  await decideStep(held.checkpoint_id,reviewer)
  endpoint.searchParams.set('key','fixture-b')
  process.env[name] = endpoint.href
  await send(409,{ checkpoint_id:held.checkpoint_id })
  await govern({ ...boundary,scope_type:'connector',scope_ref:c.connector_id })
  await send(403)
  assert.equal(transport.mock.callCount(),0)
  await registerAuto(action,c.connector_key)
  await govern({ ...boundary,scope_type:'connector',scope_ref:c.connector_id,block_on_violation:false })
  const result = await send(200)
  assert.equal(result.value.receipt.accepted,true)
  assert.equal(transport.mock.callCount(),1)
  assert.doesNotMatch(transport.mock.calls[0].arguments[1].body,/1234/)
  const stored = await db.admin.query('SELECT response_body FROM pcx.idempotency_record WHERE resource_key=$1',[c.connector_id])
  assert.doesNotMatch(result.text + JSON.stringify(stored.rows) + (await r10(connectorPath)).text,/fixture-a|qyapi/)
})

test('R12 import rejects secrets before opening a database connection, foreign targets, and unauthorized callers', async t => {
  const connect = t.mock.method(db.pool,'connect')
  const submit = (body,status = 400,caller = tenantAdmin) => r10(bundlePath + '/import',status,body,caller)
  for (const nested of [{ token:'fixture-a' },{ key:'fixture-a' },{ client_secret:'fixture-a' },
    { password:'fixture-a' },{ credentials:['fixture-a'] },{ note:'Bearer fixture-a' }]) {
    const result = await submit({ bundle:{ workflows:[{ nodes:[nested] }] },dry_run:true })
    assert.equal(result.value.code,'secret_field_forbidden')
    assert.doesNotMatch(result.text,/fixture-a/)
  }
  assert.equal(connect.mock.callCount(),0)
  const empty = { schema_version:'pcx-solution-bundle/v1',agents:[],skills:[],data_classifications:[],
    checkpoint_rules:[],workflows:[],connector_skeletons:[] }
  await submit({ bundle:empty },403,outsider)
  await submit({ bundle:empty },403,worker)
  await submit({ bundle:empty },403,employee('owner','t_alpha',['agent','tenant_admin']))
  await submit({ bundle:empty,tenant_id:'t_beta' },404)
  await submit({ bundle:{ ...empty,tenant_id:'t_beta' } },404)
  await r10(bundlePath + '/logs?tenant_id=t_alpha',404,undefined,beta)
  await r10(bundlePath + '/export?tenant_id=t_beta',404)
  await submit({ bundle:{ ...empty,workflows:{} } })
  await submit({ bundle:empty,dry_run:'false' })
  const bad = await submit({ ...empty,dry_run:true,connector_skeletons:[newChannel('wechat_hook')] })
  assert.equal(bad.value.code,'unofficial_wechat_hook_forbidden')
})

test('R12 portable definitions round trip across tenants with no source identifiers, duplicate rows or version churn', async () => {
  const agent = (agent_key,reports_to_agent_id = null) => r10('/v1/internal/agents',201,{
    agent_key,display_name:agent_key,adapter_type:'mock_cli',role_title:'复核',reports_to_agent_id
  })
  const { value:parent } = await agent('r12-lead')
  const { value:child } = await agent('r12-child',parent.agent_id)
  const { value:channel } = await r10(connectorPath,201,{ ...newChannel('wechat_kf','live'),connector_key:'r12-bundle',
    config_safe:{ group_id:'local-only',group_scope_policy:'internal' } })
  const { value:skill } = await r10(skills,201,{ skill_code:'r12-review',name:'确认交付',allowed_connector_types:['wechat_kf'] })
  await r10(classifications,201,{ field_pattern:'r12_field',data_level:'L3_CONFIDENTIAL' })
  await r10(rulePath,201,{ action_type:'r12-review',risk_tier:'G2_STRICT_SOD',require_oa_approval:true })
  const { value:w } = await r10(workflows,201,flow('r12-solution',[{
    ...step(skill.skill_code,'G2_STRICT_SOD'),assigned_agent_id:child.agent_id,connector_id:channel.connector_id
  }]))
  const exported = await r10(bundlePath + '/export')
  const { value:bundle } = exported
  assert.equal(bundle.schema_version,'pcx-solution-bundle/v1')
  assert.ok(bundle.source_tenant_label && Number.isFinite(Date.parse(bundle.exported_at)))
  const sections = ['agents','skills','data_classifications','checkpoint_rules','workflows','connector_skeletons']
  for (const name of sections) assert.ok(bundle[name].length,name)
  assert.ok(bundle.connector_skeletons.every(c => c.mode === 'mock'))
  assert.doesNotMatch(exported.text,/local-only|"(?:tenant_id|created_by|spent_month_fen|app_secret|token|password)"/)
  for (const id of [parent.agent_id,child.agent_id,skill.id,channel.connector_id,w.workflow_id,w.nodes[0].node_id])
    assert.ok(!exported.text.includes(id))
  const workflow = bundle.workflows.find(row => row.workflow_key === w.workflow_key)
  assert.equal(workflow.nodes[0].agent_key,child.agent_key)
  assert.equal(workflow.nodes[0].connector_key,channel.connector_key)
  const logs = async caller => (await r10(bundlePath + '/logs',200,undefined,caller)).value.logs
  const sha = digest(bundle), [sourceLog] = await logs(tenantAdmin)
  assert.equal(sourceLog.action,'export')
  assert.equal(sourceLog.bundle_sha256,sha)
  const submit = (body,status = 200) => r10(bundlePath + '/import',status,body,beta)
  const target = async () => (await db.tx('t_beta',c => c.query(`SELECT
    (SELECT count(*) FROM pcx.enterprise_agent) AS agents,(SELECT count(*) FROM pcx.skill_registry) AS skills,
    (SELECT count(*) FROM pcx.data_classification) AS data_classifications,
    (SELECT count(*) FROM pcx.checkpoint_rule) AS checkpoint_rules,(SELECT count(*) FROM pcx.business_workflow) AS workflows,
    (SELECT count(*) FROM pcx.channel_connector) AS connector_skeletons,
    (SELECT count(*) FROM pcx.workflow_node) AS nodes,(SELECT count(*) FROM pcx.workflow_version) AS versions`),'app')).rows[0]
  const before = await target()
  const { value:dry } = await submit({ bundle,dry_run:true })
  assert.equal(dry.dry_run,true)
  assert.equal(dry.bundle_sha256,sha)
  for (const name of sections) {
    const { total,create,update } = dry.preview[name]
    assert.equal(total,bundle[name].length)
    assert.equal(total,create + update)
  }
  assert.deepEqual(await target(),before)
  const cyclic = structuredClone(bundle)
  cyclic.agents.find(a => a.agent_key === parent.agent_key).reports_to_agent_key = child.agent_key
  assert.equal((await submit({ bundle:cyclic },400)).value.code,'circular_reporting_line')
  const foreign = structuredClone(bundle)
  foreign.workflows.find(row => row.workflow_key === w.workflow_key).nodes[0].agent_key = 'unknown-parent'
  await submit({ bundle:foreign },404)
  assert.deepEqual(await target(),before)
  const { value:applied } = await submit({ bundle })
  assert.equal(applied.applied,true)
  assert.equal(applied.dry_run,false)
  assert.equal(applied.bundle_sha256,sha)
  const after = await target()
  for (const name of sections) {
    assert.equal(applied.counts[name],bundle[name].length)
    assert.equal(Number(after[name]),Number(before[name]) + dry.preview[name].create)
  }
  const readWorkflow = async () => (await r10(workflows,200,undefined,beta)).value.workflows.find(x => x.workflow_key === w.workflow_key)
  const imported = await readWorkflow()
  const { agents } = (await r10('/v1/internal/agents',200,undefined,beta)).value
  const local = key => agents.find(a => a.agent_key === key)
  assert.equal(local(child.agent_key).reports_to_agent_id,local(parent.agent_key).agent_id)
  assert.equal(imported.nodes[0].assigned_agent_id,local(child.agent_key).agent_id)
  const { connectors } = (await r10(connectorPath,200,undefined,beta)).value
  const skeleton = connectors.find(c => c.connector_key === channel.connector_key)
  assert.equal(skeleton.mode,'mock')
  assert.equal(imported.nodes[0].connector_id,skeleton.connector_id)
  assert.notEqual(skeleton.connector_id,channel.connector_id)
  await r10(workflows + '/' + w.workflow_id,404,undefined,beta)
  assert.deepEqual((await submit({ bundle })).value,applied)
  assert.deepEqual(await target(),after)
  assert.deepEqual(await readWorkflow(),imported)
  assert.deepEqual((await logs(beta)).filter(l => l.bundle_sha256 === sha).map(l => l.action),
    ['import_apply','import_apply','import_dry_run'])
  assert.deepEqual(await logs(tenantAdmin),[sourceLog])
})

test('R12 failure to append the apply log rolls back the import, and live input cannot enable a delivery', async () => {
  const channel = { ...newChannel('wechat_service_account','live'),connector_key:'rollback-demo',
    config_safe:{ open_id:'only-in-source' } }
  const bundle = { schema_version:'pcx-solution-bundle/v1',agents:[],skills:[],data_classifications:[],
    checkpoint_rules:[],workflows:[],connector_skeletons:[channel] }
  const lookup = async () => (await r10(connectorPath,200,undefined,beta)).value.connectors
    .find(c => c.connector_key === channel.connector_key)
  await db.admin.query('REVOKE INSERT ON pcx.solution_bundle_log FROM pcx_app_t_beta')
  try {
    await r10(bundlePath + '/import',503,{ bundle },beta)
    assert.equal(await lookup(),undefined)
  } finally {
    await db.admin.query("CALL pcx.grant_tenant_r12('t_beta')")
  }
  await r10(bundlePath + '/import',200,{ ...bundle,dry_run:false },beta)
  const saved = await lookup()
  assert.equal(saved.mode,'mock')
  assert.deepEqual(saved.config_safe,{})
})
