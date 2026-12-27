import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chromium } from 'playwright-core'
import { database } from './database.mjs'
import { createService } from '../src/server.mjs'
import { mockAdapters } from '../src/adapters.mjs'
import { prepareDemo } from '../scripts/prepare-demo.mjs'

test('PCX-S6 · enterprise workbench', async t => {
  const executablePath = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/usr/bin/chromium-browser'].find(path => path && existsSync(path))
  assert.ok(executablePath, 'Chrome or Chromium required. Set CHROME_PATH to the executable.')
  const dir = new URL('../test-logs/e2e-screenshots/', import.meta.url)
  mkdirSync(dir, { recursive: true })
  const db = await database()
  const adapters = mockAdapters(), secret = randomUUID()
  const server = createService(db.pool, secret, adapters)
  let browser
  t.after(async () => {
    await browser?.close()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await db.close()
  })
  await prepareDemo(db.admin, db.pool)
  for (const tenant of ['t_alpha','t_beta']) {
    const { rows: [check] } = await db.tx(tenant, c => c.query(`SELECT session_user AS login,
      row_security_active('pcx.quote_draft') AND row_security_active('pcx.case_version')
      AND row_security_active('pcx.action_receipt_meta') AS isolated`), 'app')
    assert.deepEqual(check,{ login:'pcx_runtime',isolated:true })
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  page.setDefaultTimeout(8000)
  const errors = [], negative = [], resources = []
  const operations = new Map()
  page.on('response', response => {
    const url = response.url()
    if (response.status() === 202 && /\/Q-017\/versions\/3\/(applications|registrations)$/.test(url)) {
      if (!operations.has(url)) operations.set(url,[])
      operations.get(url).push(response)
    }
  })
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const match = /^Failed to load resource: the server responded with a status of (4\d\d)\b/.exec(msg.text())
    if (match) resources.push([msg.location().url, Number(match[1])])
    else errors.push(msg.text())
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const by = id => page.getByTestId(id)
  const read = id => by(id).innerText()
  const fill = (id, value) => by(id).fill(value)
  const tab = name => by('nav-' + name).click()
  async function run(id, expected = 200, value) {
    const done = await by('status').getAttribute('data-seq')
    if (value) await by(id).selectOption(value)
    else await by(id).click()
    await page.waitForFunction(seq => document.querySelector('#status').dataset.seq !== seq, done)
    const message = await read('status')
    assert.ok(message.startsWith(String(expected) + ' '), id + ' → ' + message)
    assert.deepEqual(errors, [])
    return message
  }
  async function denied(id, status, path, code) {
    const url = base + path
    const response = page.waitForResponse(r => r.url() === url && r.status() === status)
    const [message, result] = await Promise.all([run(id, status), response])
    negative.push([url, status])
    assert.match(message, new RegExp(code))
    return result.json()
  }
  const role = value => run('role', 200, value)
  async function shot(name) {
    assert.ok(await by('banner').isVisible())
    await page.evaluate(() => window.scrollTo(0,0))
    await page.screenshot({ path: fileURLToPath(new URL(name, dir)) })
    console.log(name)
  }
  async function publish() {
    await tab('directory')
    await by('sample').click()
    await run('preview-directory')
    assert.match(await read('directory-result'), /diff_digest/)
    await run('publish')
    assert.match(await read('directory-result'), /succeeded/)
  }
  async function room(number) {
    await tab('room')
    await fill('room-business', number)
    await run('propose')
    await run('confirm')
    assert.match(await read('members'), /pending/)
    await run('consent')
    await run('read-room')
    assert.match(await read('members'), /ACTIVE/)
  }
  async function submit(number, version) {
    await tab('quote')
    await by('preset').click()
    await fill('business', number)
    await fill('version', version)
    await run('preview')
    assert.match(await read('margin'), /15%.*1500.*sales_lead.*finance/)
    await run('freeze')
    await fill('apply-idem', 'a1')
    await run('apply')
    assert.match(await read('receipt'), /PENDING/)
  }
  async function approve() {
    await run('sales')
    assert.match(await read('receipt'), /PENDING/)
    await run('finance')
    assert.match(await read('receipt'), /APPROVED/)
  }
  const query = async (table, no = 'Q-017', v = 3, condition = 'true') =>
    (await db.admin.query('SELECT * FROM pcx.' + table +
      " WHERE tenant_id='t_alpha' AND business_no=$1 AND version_no=$2 AND action='register_quote' AND " +
      condition, [no,v])).rows
  async function counts() {
    assert.equal((await query('approval')).length, 1)
    assert.equal((await query('vote', 'Q-017', 3, "verdict='approve'")).length, 2)
    assert.equal((await query('effect', 'Q-017', 3, "state='registered'")).length, 1)
    assert.equal((await query('action_receipt_meta', 'Q-017', 3, "state='VERIFIED'")).length, 1)
    assert.equal(adapters.ledger.count(), 1)
    assert.equal(adapters.ledger.writeCount, 1)
  }
  const q = '/v1/cases/Q-017/versions/3/'
  const home = await page.goto(base)
  assert.equal(home.headers()['x-content-type-options'],'nosniff')
  assert.equal(home.headers()['referrer-policy'],'no-referrer')
  assert.equal(home.headers()['content-security-policy'],
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  await by('status').filter({ hasText: '200' }).waitFor()
  assert.match(await read('banner'), /非真实生产系统.*不持有任何 OA 凭据/)
  await publish()
  await room('Q-017')
  await tab('tasks')
  await run('dispatch')
  await run('read-task')
  assert.match(await read('task-result'), /active/)
  await run('handoff')
  assert.match(await read('task-result'), /handed_off/)
  await submit('Q-017','3')
  await approve()
  assert.deepEqual(resources, [])
  await tab('register')
  await fill('register-idem', 'r1')
  await denied('register',403,q + 'registrations','forbidden')
  await role('worker')
  await run('register')
  await run('refresh')
  assert.match(await read('receipt'), /VERIFIED/)
  const registration = adapters.ledger.listRecords()[0].registration_id
  assert.ok((await read('receipt')).includes(registration))
  await shot('01-main-q017-verified.png')
  await tab('audit')
  await run('audit')
  assert.match(await read('trace-result'), /DISPATCHING/)
  await by('category').selectOption('unpriced')
  await run('add-cost')
  await run('costs')
  assert.equal(await read('total-unpriced'), '未定价')
  for (const category of ['reported','estimated','subscription','actual_paid'])
    assert.ok((await read('ledger')).includes(category))
  await counts()
  console.log('DB ASSERTIONS PASS: approval_applications=1, valid_approval_votes=2, external_ledger_registrations=1')

  await role('employee')
  await room('Q-018')
  await submit('Q-018','1')
  await run('agent')
  await run('self')
  assert.match(await read('history'), /non_human/)
  assert.match(await read('history'), /self_approval/)
  assert.equal((await query('vote','Q-018',1)).length, 0)
  assert.equal((await query('approval_state','Q-018',1))[0].state, 'SUBMITTED')
  await shot('02-drill-agent-self-approval-rejected.png')

  await by('preset').click()
  await tab('register')
  await role('worker')
  await run('refresh')
  await fill('register-idem','r2')
  await by('register-tamper').check()
  await denied('register',412,q + 'registrations','snapshot_changed')
  assert.match(await read('status'), /V4.*重新审批/)
  const [frozen] = await query('case_version')
  assert.equal(Number(frozen.price_fen),12600000)
  assert.equal(Number(frozen.cost_fen),10710000)
  await shot('03-drill-tamper-blocked-v4-required.png')

  await by('register-tamper').uncheck()
  await fill('register-idem','r1')
  await run('register')
  assert.ok((await read('receipt')).includes(registration))
  await by('register-tamper').check()
  await denied('register',409,q + 'registrations','idempotency_conflict')
  await by('register-tamper').uncheck()
  await role('employee')
  await tab('quote')
  await fill('apply-idem','a1')
  await run('apply')
  await by('apply-tamper').check()
  await denied('apply',409,q + 'applications','idempotency_conflict')
  await counts()
  assert.equal(adapters.calls.filter(c => c.action === 'createApproval' && c.packet_hash === frozen.packet_hash).length,1)
  for (const route of ['applications','registrations']) {
    const replies = operations.get(base + q + route)
    assert.equal(replies.length,2)
    assert.deepEqual(await replies[0].json(),await replies[1].json())
  }
  await shot('04-drill-idempotency-409.png')

  await room('Q-019')
  await submit('Q-019','1')
  await approve()
  await role('worker')
  await tab('register')
  const before = adapters.ledger.writeCount
  await run('fault')
  await fill('register-idem','r3')
  await run('register')
  assert.match(await read('receipt'), /UNKNOWN.*写锁/s)
  assert.equal((await query('action_receipt_meta','Q-019',1))[0].write_locked,true)
  await fill('register-idem','r4')
  await denied('register',409,'/v1/cases/Q-019/versions/1/registrations','write_locked_unknown')
  await run('reconcile')
  await run('reconcile')
  assert.match(await read('receipt'), /VERIFIED/)
  assert.equal((await query('action_receipt_meta','Q-019',1))[0].reconcile_attempts,2)
  assert.equal(adapters.ledger.writeCount - before,1)
  assert.equal(adapters.ledger.count(),2)
  await shot('05-drill-unknown-reconcile-verified.png')

  await run('tenant',200,'t_beta')
  await publish()
  await tab('register')
  await fill('lookup','Q-017')
  await fill('lookup-version','3')
  const missing = await denied('refresh',404,q + 'receipt','quote_not_found')
  assert.deepEqual(Object.keys(missing).sort(), ['code','reason','retryable','trace_id'])
  assert.doesNotMatch(await page.locator('body').textContent(), new RegExp(registration + '|VERIFIED|'+frozen.packet_hash))
  await shot('06-drill-cross-tenant-404.png')

  await run('tenant',200,'t_alpha')
  await tab('room')
  await by('group-scope').selectOption('external_customer')
  await run('fail-chat')
  await room('Q-020')
  await run('room-Q-020')
  for (const panel of ['room-list','needs-you','timeline','composer','roster','bridge-status'])
    assert.ok(await by(panel).isVisible(),panel)
  assert.match(await read('roster'),/worker-1.*U01/)
  assert.match(await read('bridge-status'),/failed.*external_customer/s)
  await run('bridge-retry')
  assert.match(await read('bridge-status'),/synced/)
  await fill('compose','客户交付安排')
  await run('send',201)
  assert.match(await read('timeline'),/真人.*discussion.*客户交付安排/s)
  await by('mode').selectOption('question')
  await by('question-target').selectOption('U02')
  await fill('compose','何时交付？')
  await run('send',201)
  await role('U02')
  assert.equal(await read('inbox-count'),'1')
  assert.match(await read('needs-you'),/何时交付/)
  await run('inbox-question')
  await fill('answer','周五交付')
  await run('answer-submit')
  assert.equal(await read('inbox-count'),'0')
  assert.match(await read('timeline'),/U02.*周五交付/s)
  await role('U04')
  await by('mode').selectOption('dispatch')
  await fill('compose','delivery')
  await run('send',202)
  assert.match(await read('timeline'),/系统委派回执.*receipt.*worker-1/s)
  await shot('07-r3-collab-workbench.png')

  await run('guest-post',202)
  assert.match(await read('guests'),/pending_first_post/)
  assert.doesNotMatch(await read('timeline'),/请确认交付日期/)
  await run('approve-guest')
  await run('guest-post',201)
  assert.match(await read('timeline'),/飞书入站.*请确认交付日期/s)
  await run('drift')
  await run('bridge-check')
  assert.match(await read('bridge-status'),/drifted_paused.*推送暂停/s)
  assert.ok(await by('outbound').isDisabled())
  await shot('08-r3-feishu-bridge-guest.png')
  await run('bridge-fix')
  assert.match(await read('bridge-status'),/synced/)
  await run('outbound',201)
  assert.match(await read('delivery'),/sent.*redacted/)
  assert.doesNotMatch(await read('delivery'),/cost_fen|margin_rate|oa_instance/)
  assert.equal(adapters.feishu.getOutbox().length,1)
  assert.equal(adapters.feishu.getOutbox()[0].payload.redacted,true)
  assert.equal((await query('vote','Q-017',3,"verdict='approve'")).length,2)
  assert.deepEqual(errors, [])
  for (const item of resources) {
    const index = negative.findIndex(([url,status]) => item[0] === url && item[1] === status)
    assert.notEqual(index,-1,'Unexpected console error ' + item)
    negative.splice(index,1)
  }
})
