import { checkReporting } from '../src/agent_studio.mjs'
import { channels, policy, redact, rejectSecrets, safeConfig } from '../src/unified_connectors.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sample, invalid } from './sample.mjs'
import { preflight } from '../src/preflight.mjs'
import { authenticate, issueTestToken } from '../src/auth.mjs'
import { createMockFeishuBridge, createLiveFeishuBridge, syncBridge } from '../src/feishu_bridge.mjs'
import { mockAdapters } from '../src/adapters.mjs'

const check = (data, day = '2026-12-26') =>
  preflight(data, 't1', 'hr', { units: [], people: [], jobs: [] }, day)

test('same names, separate grants, inclusive expiry and disabled people', () => {
  const data = sample()
  const preview = check(data)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.summary.privilege_increases, 2)
  assert.deepEqual(check(data, '2027-03-31').diff.jobs, ['J01','J02','J03','J04'])
  assert.deepEqual(check(data, '2027-04-01').diff.jobs, ['J01','J02','J04'])
  data.org_unit[0].status = 'disabled'
  assert.deepEqual(check(data).diff.jobs, [])
})

for (const [code, change] of [
  ...invalid,
  ['mixed_source', d => d.person[0].source = 'other'],
  ['invalid_date', d => d.assignment[0].valid_from = '2026-02-30'],
  ['invalid_columns', d => d.person[0].display_name = ' '],
  ['missing_page', d => d.complete = false],
  ['empty_table', d => d.assignment = []]
]) test('preflight reports ' + code, () => {
  const d = sample()
  change(d)
  assert.ok(check(d).issues.some(i => i.code === code && i.row && i.entity && i.reason))
})

test('signed actor identity and claim validation', () => {
  const claims = { tenant_id: 't1', kind: 'worker', worker_id: 'hr' }
  const token = issueTestToken(claims, 'test')
  assert.equal(token, issueTestToken(claims, 'test'))
  assert.equal(authenticate('Bearer ' + token, 'test').actor, 'worker:hr')
  assert.throws(() => authenticate('Bearer ' + token, 'wrong'), { status: 401 })
  for (const invalid of [{ tenant_id: 'a b' }, { kind: 'employee' }, { worker_id: '' }]) {
    const bad = issueTestToken({ ...claims, ...invalid }, 'test')
    assert.throws(() => authenticate('Bearer ' + bad, 'test'), { status: 401 })
  }
})

test('mock adapter faults do not record success', async () => {
  const adapters = mockAdapters(({ system }) => {
    if (system === 'ledger') throw new Error('offline')
  })
  await assert.rejects(adapters.ledger('register', 'ref'), /offline/)
  assert.equal(adapters.calls.length, 0)
  assert.equal((await adapters.oa('check', 'ref')).simulated, true)
})

test('private channel retries preserve existing members and report only new additions', async () => {
  const { paperclip } = mockAdapters(call => {
    if (call.action === 'addMember' && call.member === 'blocked') throw new Error('offline')
  })
  await paperclip.createPrivateChannel('channel')
  assert.equal(await paperclip.addMember('channel', 'original'), true)
  await paperclip.createPrivateChannel('channel')
  assert.equal(await paperclip.addMember('channel', 'original'), false)
  await assert.rejects(paperclip.addMember('channel', 'blocked'), /offline/)
  await paperclip.addMember('channel', 'new')
  await paperclip.removeMember('channel', 'new')
  assert.deepEqual(await paperclip.listMembers('channel'), ['original'])
})

test('mock Feishu failures are single-use and snapshots cannot change membership or delivery history', async () => {
  const feishu = createMockFeishuBridge()
  const input = { name:'room',owner_id:'a',members:['b','a'],group_scope:'internal' }
  feishu.failNextCreateChat('offline')
  await assert.rejects(feishu.createChat(input),/offline/)
  assert.deepEqual(feishu.listChats(),[])
  const { chat_id } = await feishu.createChat(input)
  await feishu.addMembers(chat_id,['c','b'])
  feishu.listChats()[0].members.push('other')
  assert.deepEqual(await feishu.listMembers(chat_id),['a','b','c'])
  feishu.injectDriftMembers(chat_id,['other'])
  feishu.removeMembers(chat_id,['other'])
  assert.deepEqual(await feishu.listMembers(chat_id),['a','b','c'])
  feishu.setChatMembers(chat_id,['a'])
  assert.deepEqual(await feishu.listMembers(chat_id),['a'])
  const payload = { text:'hi' }
  await feishu.sendMessage(chat_id,payload)
  payload.text = 'changed'
  feishu.getOutbox()[0].payload.text = 'changed'
  assert.equal(feishu.getOutbox()[0].payload.text,'hi')
})

test('R5 assets stay local and migration is registered', async () => {
  const { readFile } = await import('node:fs/promises')
  const read = path => readFile(new URL('../' + path,import.meta.url),'utf8')
  for (const path of ['public/index.html','public/assets/app.js','public/assets/style.css'])
    assert.doesNotMatch(await read(path),/innerHTML|https?:\/\//i)
  const migration = 'migrations/009_r5_open_id_and_whiteboard'
  assert.match(await read(migration + '.sql'),/FORCE ROW LEVEL SECURITY/)
  assert.ok((await read('src/db/migrate.mjs')).includes(migration))
})

test('R5 mock pulls are stable and an explicit empty queue suppresses samples', async () => {
  const adapter = createMockFeishuBridge()
  const { chat_id } = await adapter.createChat({ owner_id:'a',members:[] })
  const sample = await adapter.pullMessages(chat_id)
  assert.match(JSON.stringify(sample),/报价/)
  assert.deepEqual(await adapter.pullMessages(chat_id),sample)
  adapter.setPullMessages(chat_id,[])
  assert.deepEqual(await adapter.pullMessages(chat_id),[])
})

test('R5 live adapter maps invitations, repairs only open IDs and sanitizes pull failures', async t => {
  for (const name of ['FEISHU_APP_ID','FEISHU_APP_SECRET']) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
  process.env.FEISHU_APP_ID = 'demo'
  process.env.FEISHU_APP_SECRET = 'demo-sec'
  const calls = [], states = []
  let repaired = false
  const live = createLiveFeishuBridge({ fetch:async (url,{ method,body,headers }) => {
    if (url.includes('/auth/')) return Response.json({ code:0,tenant_access_token:'demo-tok' })
    calls.push({ url,method,body:body && JSON.parse(body),auth:headers.Authorization })
    if (url.includes('/messages?')) return Response.json({ code:7,msg:'denied demo-sec demo-tok' },{ status:400 })
    if (url.includes('/chats?')) return Response.json({ code:0,data:{ chat_id:'oc_a' } })
    if (method === 'POST') repaired = true
    const items = (repaired ? ['ou_a','ou_b'] : ['ou_a']).map(member_id => ({ member_id }))
    return Response.json({ code:0,data:{ items } })
  } })
  const client = { async query(sql,params) {
    if (sql.includes('feishu_user_mapping')) return { rows:[
      { user_id:'U01',feishu_open_id:'ou_a' },{ user_id:'U02',feishu_open_id:'ou_b' }
    ] }
    assert.match(sql,/INSERT INTO pcx.feishu_group_bridge/)
    states.push([params[5],params[8]])
    return { rows:[{}] }
  } }
  await syncBridge(client,live,{ tenant_id:'t',room_id:'r',owner_id:'U01',business_no:'Q' },
    ['U02','worker-1'],'internal')
  assert.deepEqual(states,[['oc_a','unsynced'],['oc_a','synced']])
  assert.deepEqual(calls[0].body,{ name:'Q',external:false,owner_id:'ou_a',user_id_list:['ou_b'] })
  assert.deepEqual(calls[2].body,{ id_list:['ou_b'] })
  await assert.rejects(live.pullMessages('oc_a'),{ message:'Feishu HTTP 400 (code=7): denied [redacted] [redacted]' })
  assert.equal(calls.at(-1).method,'GET')
  assert.equal(calls.at(-1).auth,'Bearer demo-tok')
  assert.ok(calls.at(-1).url.endsWith('/im/v1/messages?container_id_type=chat&container_id=oc_a&page_size=20'))
})

test('R6 public assets stay local and migration forces RLS', async () => {
  const { readFile, readdir } = await import('node:fs/promises')
  const root = new URL('../public/',import.meta.url)
  for (const entry of await readdir(root,{ recursive:true,withFileTypes:true })) {
    if (entry.isFile()) assert.doesNotMatch(await readFile(entry.parentPath + '/' + entry.name,'utf8'),
      /innerHTML|https?:\/\/|(?:src|href)=["']\/\//i)
  }
  assert.match(await readFile(new URL('../migrations/010_r6_prd_targets.sql',import.meta.url),'utf8'),
    /FORCE ROW LEVEL SECURITY/)
})

test('Feishu redacts both scopes by default and identifies bot senders', async () => {
  const { outboundContent, senderType } = await import('../src/feishu_bridge.mjs')
  const data = { text:'cost_fen=1',payload:[{ cost_fen:1,internal_cost:2,margin_rate:3,oa_instance:'x',ok:true }] }
  for (const scope of ['internal','external_customer']) {
    assert.deepEqual(outboundContent(scope,data,{}),{ text:'[已脱敏]',payload:[{ ok:true }],redacted:true })
    assert.equal(outboundContent(scope,data,{ allow_sensitive_internal_outbound:true }).redacted,
      scope === 'internal' ? undefined : true)
  }
  assert.equal(senderType({ sender_type:'app' },{}),'agent')
  assert.equal(senderType({ open_id:'bot' },{ botOpenId:'bot' }),'agent')
  assert.equal(senderType({ id:'person' },{}),'human')
})

test('R7 rejects credential names throughout arrays and objects without revealing values', () => {
  for (const name of ['Secret','app_secret','API_KEY','apiKey','token','access_token','refresh_token','password',
    'passwd','private-key','webhook_secret','credential','Authorization','cookie','clientSecret']) {
    assert.throws(() => rejectSecrets({ payload:[{ nested:{ [name]:'not-a-real-val' } }] }),
      { status:400,code:'secret_field_forbidden',message:'secret field forbidden' })
  }
  assert.throws(() => safeConfig({ endpoint_url:'https://example.invalid/?x=1' }),{ status:400 })
  rejectSecrets({ connector_key:'demo',config_safe:{ app_id:'demo',group_scope_policy:'internal' } })
})

test('R7 mandatory redaction survives policy replacement and leaves the input intact', () => {
  const payload = { cost_fen:1,list:[{ internal_cost:2,margin_rate:3,oa_instance:'x',extra:4,ok:true }] }
  const fields = ['cost_fen','internal_cost','margin_rate','oa_instance']
  assert.deepEqual(policy({ strip_fields:[] }).strip_fields,fields)
  assert.deepEqual(redact(payload,{ strip_fields:['extra'] }),{
    payload_sent:{ list:[{ ok:true }] },redacted_fields:[...fields,'extra'].sort()
  })
  assert.equal(payload.list[0].internal_cost,2)
})

test('R7 reporting checks reject self and indirect cycles and missing parents', () => {
  const rows = ['lead','sub','third'].map((agent_id,i,ids) => ({ agent_id,reports_to_agent_id:ids[i-1] ?? null }))
  checkReporting(rows,'third','lead')
  for (const parent of ['lead','third']) assert.throws(() => checkReporting(rows,'lead',parent),{ status:400 })
  assert.throws(() => checkReporting(rows,'lead','other'),{ status:404 })
})

test('R7 channel adapters simulate deterministically and fail closed for live delivery', async () => {
  assert.deepEqual([...channels.keys()],['dingtalk','feishu','wecom','paperclip','oa','ledger','cli_bridge'])
  for (const [type,adapter] of channels) {
    const c = { connector_id:'demo',connector_type:type,mode:'mock',config_safe:{ group_id:'sales' } }
    assert.deepEqual(await adapter.testHealth(c),{ health_status:'mock_ready',simulated:true })
    const send = () => adapter.dispatch(c,{ text:'hello' },'once')
    const result = await send()
    assert.equal(result.channel,type)
    if (type === 'dingtalk') {
      assert.equal(result.group_id,'sales')
      assert.equal(result.group_scope_policy,'internal')
      const message = adapter.envelope(c,{ text:'hello',group_id:'different' })
      assert.equal(message.openConversationId,'sales')
      assert.deepEqual(message.msgParam,{ content:'hello' })
    }
    assert.equal(result.accepted,true)
    assert.deepEqual(await send(),result)
    c.mode = 'live'
    assert.equal((await adapter.testHealth(c)).health_status,'disconnected')
    assert.equal((await send()).accepted,false)
  }
})
