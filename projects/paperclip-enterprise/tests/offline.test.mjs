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
  assert.deepEqual([...channels.keys()],['dingtalk','feishu','wecom','paperclip','oa','ledger','cli_bridge','mcp'])
  for (const [type,adapter] of channels) {
    const c = { connector_id:'demo',connector_type:type,mode:'mock',config_safe:type === 'mcp' ? { allowed_tools:['docs.search'] } : { group_id:'sales' } }
    assert.deepEqual(await adapter.testHealth(c),{ health_status:'mock_ready',simulated:true })
    const send = () => adapter.dispatch(c,type === 'mcp' ? { tool:'docs.search' } : { text:'hello' },'once')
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

test('R8 classifies text and structured fields, strips nested values and keeps a safe preview', async () => {
  const { previewBoundary } = await import('../src/data_boundary.mjs')
  for (const [level,terms] of [
    ['L1_PUBLIC',['对外报价单']],
    ['L2_INTERNAL',['内部评审','内部群','审批单','会议纪要','员工工号','internal_note','draft_review']],
    ['L3_CONFIDENTIAL',['成本','毛利','底价','进价','返点','内部价','cost_fen','internal_cost','margin_rate','floor_price','oa_instance']],
    ['L4_SECRET_ISOLATED',['凭据','令牌','私钥','密码','Bearer','sk-','app_secret','api_key','private_key','audit_private']]
  ]) for (const term of terms) {
    assert.equal(previewBoundary({ text:term }).detected_level,level,term)
    assert.equal(previewBoundary({ payload:{ [term]:1 } }).detected_level,level,term)
  }
  const input = { text:'对外报价单 1280，底价 975；交付周五，凭据示例',
    payload:{ nested:[{ phone:'hidden',internalNote:'review',cost_fen:975,visible:true }],api_key:'example' } }
  const rule = { max_outbound_level:'L2_INTERNAL',redaction_fields:['PHONE'],block_on_violation:true }
  const result = previewBoundary(input,rule)
  assert.deepEqual(result.matched_levels,['L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED'])
  assert.ok(result.matched_rules.length >= 3)
  assert.equal(result.decision,'block')
  assert.ok(result.blocked && !result.allowed)
  assert.match(result.redacted_text,/1280.*已脱敏:L3.*交付周五.*已脱敏:L4/)
  assert.deepEqual(result.redacted_payload,{ nested:[{ visible:true }] })
  assert.deepEqual(result.redacted_fields,['api_key','cost_fen','internalNote','phone'])
  assert.doesNotMatch(JSON.stringify(result),/975|hidden|example|"review"/)
  assert.equal(input.payload.nested[0].cost_fen,975)
  assert.equal(previewBoundary(input,{ ...rule,block_on_violation:false }).decision,'redact_only')
  assert.equal(previewBoundary({ text:'报价单' },rule).decision,'allow')
  assert.equal(previewBoundary({ payload:{ margin_rate:20 } },{ max_outbound_level:'L3_CONFIDENTIAL' }).decision,'redact_only')
})

test('R8 checkpoint status and signers derive solely from the authenticated actor', async () => {
  const { initialStatus,authorizeDecision } = await import('../src/checkpoints.mjs')
  assert.equal(initialStatus('G0_AUTO'),'auto_passed')
  for (const tier of ['G1_LIGHT_CONFIRM','G2_STRICT_SOD']) assert.equal(initialStatus(tier),'pending')
  assert.throws(() => initialStatus('G3'),{ status:400 })
  const actor = { kind:'employee',roles:['directory_approver'],person_id:'reviewer' }
  const row = { risk_tier:'G2_STRICT_SOD',requested_by:'applicant',status:'pending' }
  authorizeDecision(actor,row)
  assert.throws(() => authorizeDecision({ ...actor,person_id:'applicant' },row),{ code:'SELF_APPROVAL_FORBIDDEN' })
  for (const flags of [{ kind:'worker' },{ principalType:'agent' },{ isAgent:true }])
    assert.throws(() => authorizeDecision({ ...actor,...flags },row),{ code:'AGENT_APPROVAL_FORBIDDEN' })
  const light = { ...row,risk_tier:'G1_LIGHT_CONFIRM',requested_by:'reviewer' }
  authorizeDecision(actor,light)
  assert.throws(() => authorizeDecision({ ...actor,roles:['auditor'] },light),{ status:403 })
  assert.throws(() => authorizeDecision(actor,{ ...light,status:'approved' }),{ status:409 })
})

test('R8 MCP rejects ambiguous tools, unsafe transports and nested credential aliases', () => {
  for (const key of ['audit_private','Bearer','私钥','密钥','令牌','密码','凭据','api.key','client-secret'])
    assert.throws(() => rejectSecrets({ args:[{ [key]:'example' }] }),{ status:400,code:'secret_field_forbidden' })
  const config_safe = safeConfig({ allowed_tools:['docs.search'] },'mcp')
  assert.equal(config_safe.max_data_level,'L2_INTERNAL')
  assert.equal(config_safe.transport_mode,'stdio_disabled')
  for (const changes of [{ allowed_tools:'all' },{ allowed_tools:['*'] },{ allowed_tools:[null] },
    { transport_mode:'stdio' },{ max_data_level:'unknown' },{ command:'run' }])
    assert.throws(() => safeConfig(changes,'mcp'),{ status:400 })
  const adapter = channels.get('mcp'), connector = { mode:'mock',config_safe,connector_id:'m' }
  for (const payload of [{},{ tool:'docs.delete' },{ tool:'docs.search',tool_name:'docs.delete' }])
    assert.throws(() => adapter.dispatch(connector,payload,'one'),{ status:403 })
  assert.equal(adapter.dispatch(connector,{ tool:'docs.search' },'two').accepted,true)
  assert.throws(() => adapter.dispatch(connector,{ tool:'docs.search',args:{ token:'example' } },'bad'),{ status:400 })
  assert.deepEqual(redact({ details:[{ floor_price:37,text:'内部评审' }] }),{
    payload_sent:{ details:[{ text:'[已脱敏:L2]' }] },redacted_fields:['floor_price']
  })
})

test('R8 delimiters cannot leak credential continuations or the tail of a price', async () => {
  const { previewBoundary } = await import('../src/data_boundary.mjs')
  const mixed = previewBoundary({ text:'成本 780 凭据示例' })
  assert.match(mixed.redacted_text,/已脱敏:L3.*已脱敏:L4/)
  for (const text of ['凭据：\nexample','密码: sample;example','authorization=Basic demo,example',
    '底价 1,080 元','成本：\n1080','-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----']) {
    const preview = previewBoundary({ text,payload:{ details:[text] } })
    assert.doesNotMatch(JSON.stringify(preview),/example|080/)
    assert.match(preview.redacted_text,/已脱敏/)
  }
  for (const key of ['pwd','access_key','accessKey','passphrase'])
    assert.throws(() => rejectSecrets({ [key]:'example' }),{ status:400 })
})

test('R9 templates bind three ordered steps to mock resources and independent review tiers', async () => {
  const { workflowTemplates,validateNodes } = await import('../src/workflows.mjs')
  const expected = {
    sales_quote_approval:['销售报价与底价审批流','G2_STRICT_SOD'],
    external_customer_group_watch:['外部客户群报价跟单流','G1_LIGHT_CONFIRM'],
    datacenter_solution_review:['机房与机柜高密供电方案评审流','G1_LIGHT_CONFIRM']
  }
  assert.deepEqual(workflowTemplates.map(t => t.template_key).sort(),Object.keys(expected).sort())
  for (const template of workflowTemplates) {
    rejectSecrets(template)
    const [name,tier] = expected[template.template_key]
    assert.equal(template.display_name,name)
    assert.ok(template.industry_tag && template.description)
    assert.ok(template.agents.every(a => a.adapter_type === 'mock_cli'))
    assert.ok(template.connectors.every(c => c.mode === 'mock'))
    const nodes = validateNodes(template.nodes)
    assert.deepEqual(nodes.map(n => [n.step_order,n.checkpoint_tier]),[[1,'G0_AUTO'],[2,'G0_AUTO'],[3,tier]])
    for (const n of template.nodes) {
      assert.ok(template.agents.some(a => a.agent_key === n.agent_key))
      assert.ok(template.connectors.some(c => c.connector_key === n.connector_key))
    }
  }
  const sales = workflowTemplates.find(t => t.template_key === 'sales_quote_approval')
  assert.equal(sales.nodes[1].skill_key,'quote_margin_check')
  assert.equal(sales.nodes[1].max_data_level,'L3_CONFIDENTIAL')
  const mcp = workflowTemplates.find(t => t.template_key === 'datacenter_solution_review').connectors[0]
  assert.equal(mcp.connector_type,'mcp')
  assert.ok(safeConfig(mcp.config_safe,'mcp').allowed_tools.length)
})

test('R9 node validation normalizes execution order and rejects ambiguous or unsafe blueprints', async () => {
  const { validateNodes } = await import('../src/workflows.mjs')
  const first = { node_key:'collect',title:'采集',skill_key:'read',max_data_level:'L2_INTERNAL',checkpoint_tier:'G0_AUTO' }
  const last = { ...first,node_key:'confirm',step_order:10,checkpoint_tier:'G1_LIGHT_CONFIRM' }
  assert.deepEqual(validateNodes([last,{ ...first,step_order:2 }]).map(n => n.step_order),[2,10])
  assert.equal(validateNodes([first])[0].step_order,1)
  for (const bad of [null,{},[null],[first,first],[first,{ ...last,step_order:1 }],[{ ...first,skill_key:' ' }],
    ...[0,-1,1.5,2 ** 31].map(step_order => [{ ...first,step_order }]),
    [{ ...first,checkpoint_tier:'G3' }],[{ ...first,max_data_level:'L0' }],[{ ...first,connector_id:{} }]])
    assert.throws(() => validateNodes(bad),{ status:400 })
})

test('R9 readiness counts each prerequisite once and provides actionable Chinese guidance', async () => {
  const { readinessScore } = await import('../src/workbench.mjs')
  const report = readinessScore({ directory:20,room:1,agent:3,connector:0,data_boundary:0,workflow:1 })
  assert.equal(report.total_count,6)
  assert.equal(report.ready_count,4)
  assert.equal(report.score_percent,67)
  assert.match(report.simulation_notice,/模拟/)
  assert.deepEqual(report.items.filter(i => !i.ready).map(i => i.action_view),['connectors','data-boundaries'])
  for (const item of report.items) {
    assert.equal(item.ready,item.count > 0)
    for (const message of [item.label,item.status_text,item.fix_hint,item.action_label]) assert.match(message,/\p{Script=Han}/u)
  }
})

test('R9 workflow assets use local resources and DOM text nodes only', async () => {
  const { readFile,readdir } = await import('node:fs/promises')
  const root = new URL('../public/',import.meta.url)
  for (const file of await readdir(root,{ recursive:true,withFileTypes:true })) {
    if (file.isFile()) assert.doesNotMatch(await readFile(file.parentPath + '/' + file.name,'utf8'),
      /innerHTML|https?:\/\/|(?:src\s*=|href\s*=|url\(|@import)\s*["']?\/\//i,file.name)
  }
})

test('R9 inherited classification enforces the next node ceiling without retaining the original cost', async () => {
  const { previewNode } = await import('../src/workflow_runs.mjs')
  const node = { max_data_level:'L2_INTERNAL' }
  const payload = { text:'底价 3408',phone:'omit',ok:true }
  const policy = { max_outbound_level:'L3_CONFIDENTIAL',block_on_violation:false,redaction_fields:['phone'] }
  const result = previewNode(node,payload,[policy])
  assert.equal(result.boundary_decision,'redact')
  assert.equal(result.data_level_detected,'L3_CONFIDENTIAL')
  assert.doesNotMatch(JSON.stringify(result.output_preview),/3408|omit/)
  assert.equal(previewNode(node,result.output_preview,[{ ...policy,block_on_violation:true }],
    result.data_level_detected).boundary_decision,'block')
  assert.equal(previewNode(node,{ public:'公开信息' },[]).boundary_decision,'allow')
  assert.equal(previewNode(node,{ text:'凭据示例' },[policy]).boundary_decision,'block')
})
