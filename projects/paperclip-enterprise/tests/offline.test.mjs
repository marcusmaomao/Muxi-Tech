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

test('R7 channel adapters simulate deterministically and fail closed for live delivery', async t => {
  setTestEnv(t,'PCX_CN_IM_LIVE_ENABLED','false')
  assert.deepEqual([...channels.keys()],['feishu','dingtalk','dingtalk_webhook','wecom','wecom_webhook',
    'wechat_kf','wechat_service_account','paperclip','oa','ledger','cli_bridge','mcp'])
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
    const explicit_level = level === 'L1_PUBLIC' ? level : undefined
    assert.equal(previewBoundary({ text:term,explicit_level }).detected_level,level,term)
    assert.equal(previewBoundary({ payload:{ [term]:1 },explicit_level }).detected_level,level,term)
  }
  const input = { explicit_level:'L1_PUBLIC',text:'对外报价单 1280，底价 975；交付周五，凭据示例',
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
  assert.equal(previewBoundary({ text:'报价单',explicit_level:'L1_PUBLIC' },rule).decision,'allow')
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
      /innerHTML|outerHTML|https?:\/\/|(?:src\s*=|href\s*=|url\(|@import)\s*["']?\/\//i,file.name)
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
  assert.equal(previewNode(node,{ public:'公开信息' },[],undefined,{ explicit_level:'L1_PUBLIC' }).boundary_decision,'allow')
  assert.equal(previewNode(node,{ text:'凭据示例' },[policy]).boundary_decision,'block')
})

test('R10 unclassified amounts and business text fail closed even inside nested arrays', async () => {
  const { previewBoundary } = await import('../src/data_boundary.mjs')
  for (const input of [
    { payload:{ amount_x:120000,note:'底价 98000' } },
    { payload:{ note:'采购单价 98000' } },
    { payload:{ nested:[{ arbitrary:-120000 },'协议价面议','￥98,000.00'] } },
    { payload:{ visible:120000 } },{ text:'待签订单' },{ text:'120000' }
  ]) for (const block_on_violation of [true,false]) {
    const result = previewBoundary(input,{ max_outbound_level:'L1_PUBLIC',block_on_violation })
    assert.equal(result.detected_level,'L3_CONFIDENTIAL')
    assert.equal(result.blocked,block_on_violation)
    assert.equal(result.decision,block_on_violation ? 'block' : 'redact_only')
    assert.doesNotMatch(JSON.stringify(result),/120000|98000|底价|采购单价|协议价|98,000|待签订单/)
  }
  for (const term of ['采购单价','进价','结算价','底价','成本','毛利','折扣底线']) {
    const result = previewBoundary({ explicit_level:'L1_PUBLIC',text:term + ' 98000',payload:{ [term]:98000 } })
    assert.equal(result.detected_level,'L3_CONFIDENTIAL')
    assert.ok(result.matched_rules.includes('pricing'))
    assert.doesNotMatch(JSON.stringify(result.recipient_preview),new RegExp(term + '|98000'))
  }
})

test('R10 explicit field classifications honor specificity, strategy and the policy ceiling', async () => {
  const { previewBoundary } = await import('../src/data_boundary.mjs')
  const payload = { amount_x:24,amount_y:98000,other:'限内部',team_id:40 }
  const rule = (field_pattern,match_mode,data_level,redaction_strategy) =>
    ({ field_pattern,match_mode,data_level,redaction_strategy,replacement_text:'[隐藏]' })
  const classifications = [
    rule('amount_','prefix','L3_CONFIDENTIAL','placeholder'),
    rule('^team_','regex','L2_INTERNAL','remove'),
    rule('other','exact','L2_INTERNAL','mask'),
    rule('amount_x','exact','L1_PUBLIC','allow')
  ]
  const result = previewBoundary({ payload,classifications },{ max_outbound_level:'L1_PUBLIC' })
  assert.deepEqual(result.redacted_payload,{ amount_x:24,amount_y:'[隐藏]',other:'[已脱敏:L2]' })
  assert.equal(result.detected_level,'L3_CONFIDENTIAL')
  assert.deepEqual(result.redacted_fields,['amount_y','other','team_id'])
  const input = { payload:{ amount_x:24 } }
  for (const override of [{ explicit_level:'L1_PUBLIC' },{ classifications }]) {
    const preview = previewBoundary({ ...input,...override })
    assert.equal(preview.detected_level,'L1_PUBLIC')
    assert.equal(preview.decision,'allow')
    assert.deepEqual(preview.recipient_preview.payload,input.payload)
  }
  const limited = previewBoundary({ ...input,classifications:[rule('amount_x','exact','L3_CONFIDENTIAL','allow')] },
    { max_outbound_level:'L1_PUBLIC',block_on_violation:false })
  assert.doesNotMatch(JSON.stringify(limited.recipient_preview),/24/)
  const nested = previewBoundary({ payload:{ team_id:[{ data:'凭据示例' }] },classifications })
  assert.equal(nested.detected_level,'L4_SECRET_ISOLATED')
  assert.deepEqual(nested.redacted_payload,{})
})

test('R10 unregistered actions require light confirmation', async () => {
  const { resolveCheckpointRule } = await import('../src/checkpoints.mjs')
  const empty = { query:async () => ({ rows:[] }) }
  assert.deepEqual(await resolveCheckpointRule(empty,'tenant','new_action','internal'),
    { risk_tier:'G1_LIGHT_CONFIRM',require_oa_approval:false,matched:false })
})

test('R10 ledger excerpts exclude private data authorized only for the recipient', async () => {
  const { previewBoundary,recordBoundaryEvent } = await import('../src/data_boundary.mjs')
  const policies = [{ max_outbound_level:'L3_CONFIDENTIAL' },{ max_outbound_level:'L4_SECRET_ISOLATED' }]
  const classifications = [{ field_pattern:'account',data_level:'L3_CONFIDENTIAL',redaction_strategy:'allow' }]
  const preview = previewBoundary({ payload:{ account:'restricted-value' },classifications },policies)
  assert.equal(preview.recipient_preview.payload.account,'restricted-value')
  let stored
  const client = { query:async (sql,values) => {
    assert.match(sql,/INSERT INTO pcx.outbound_boundary_event/)
    stored = values
    return { rows:[{}] }
  } }
  const ctx = { tenant_id:'tenant',person_id:'reviewer' }
  await recordBoundaryEvent(client,ctx,{ preview,policies })
  assert.doesNotMatch(JSON.stringify(stored),/restricted-value/)
  assert.deepEqual(stored.slice(5,8),['L3_CONFIDENTIAL','L3_CONFIDENTIAL','passed'])
  const publicPreview = previewBoundary({ text:'通知'.repeat(200),explicit_level:'L1_PUBLIC' })
  await recordBoundaryEvent(client,ctx,{ preview:publicPreview,action_taken:'blocked' })
  assert.equal(stored[7],'blocked')
  assert.equal(stored[9].length,240)
})

test('R10 registry regex bounds and workflow continuation preserve safe L2 markers', async () => {
  const { classificationMatcher,previewBoundary } = await import('../src/data_boundary.mjs')
  assert.ok(classificationMatcher('^(?:billing|sales)_\\d+$','regex')('sales_12'))
  for (const pattern of ['(','(a+)+$','^(a)\\1+$','^(?=foo)','^a*a*a*a*a*b$'])
    assert.throws(() => classificationMatcher(pattern,'regex'),{ status:400 })
  const first = previewBoundary({ payload:{ note:'内部评审' } })
  const resumed = previewBoundary(first.recipient_preview,{},first.detected_level)
  assert.equal(resumed.detected_level,'L2_INTERNAL')
  assert.equal(resumed.blocked,false)
  assert.deepEqual(resumed.recipient_preview,first.recipient_preview)
  assert.equal(previewBoundary({ text:'[已脱敏:L2] 98000' },{},first.detected_level).detected_level,'L3_CONFIDENTIAL')
})

test('R10 outbound Feishu consults tenant classifications and records exactly one event before delivery', async () => {
  const { bridgeRequest } = await import('../src/feishu_bridge.mjs')
  const ctx = { tenant_id:'t1',actor:'worker:bot',kind:'worker',route:'outboundFeishuBridge',resource:'room',
    body:{ message_kind:'notice',text:'采购单价 98000',payload:{ listed:42 } } }
  const bridge = { tenant_id:'t1',room_id:'room',bridge_id:'bridge',chat_id:'chat',sync_status:'synced' }
  const policy = { max_outbound_level:'L1_PUBLIC',block_on_violation:true }
  const events = [],sends = []
  const client = { async query(sql,values) {
    if (sql.includes('FROM pcx.room ')) return { rows:[{}] }
    if (sql.includes('FROM pcx.feishu_group_bridge')) return { rows:[bridge] }
    if (sql.includes('FROM pcx.data_boundary_policy')) return { rows:[policy] }
    if (sql.includes('FROM pcx.data_classification')) return { rows:[
      { field_pattern:'listed',data_level:'L1_PUBLIC',redaction_strategy:'allow' },
      { field_pattern:'profit',data_level:'L1_PUBLIC',redaction_strategy:'allow' }
    ] }
    if (sql.includes('INSERT INTO pcx.outbound_boundary_event')) events.push(values)
    else assert.match(sql,/INSERT INTO pcx\.(?:audit_log|feishu_outbox)/)
    return { rows:[{}] }
  } }
  const send = () => bridgeRequest(client,ctx,{ async sendMessage(id,data) {
    assert.equal(events.length,sends.length + 2)
    sends.push(data)
  } })
  assert.equal((await send()).status,403)
  assert.equal(sends.length,0)
  policy.block_on_violation = false
  assert.equal((await send()).status,201)
  assert.equal(sends[0].payload.listed,42)
  assert.doesNotMatch(JSON.stringify([sends,events]),/采购单价|98000/)
  assert.deepEqual(events.map(row => row[7]),['blocked','redacted'])
  assert.deepEqual(events[0].slice(2,5),['room','bridge','feishu'])
  // Feishu retains its mandatory redaction even under a more permissive registry.
  Object.assign(ctx.body,{ explicit_level:'L1_PUBLIC',text:'通知',payload:{ profit:345 } })
  assert.equal((await send()).status,201)
  assert.deepEqual(sends[1].payload,{})
  assert.equal(events[2][7],'redacted')
  assert.deepEqual(JSON.parse(events[2][8]),['profit'])
  assert.doesNotMatch(events[2][9],/345/)
})

test('R10 explicit higher levels persist and inline business text names appear in the ledger', async () => {
  const { previewBoundary } = await import('../src/data_boundary.mjs')
  const input = { payload:{ note:'采购单价 98000' },text:'内部评审',explicit_level:'L4_SECRET_ISOLATED' }
  const result = previewBoundary(input)
  assert.equal(result.detected_level,'L4_SECRET_ISOLATED')
  assert.deepEqual(result.redacted_fields,['note'])
  assert.doesNotMatch(JSON.stringify(result.recipient_preview),/98000|采购单价/)
})

test('R10 OA links accept structured quote identifiers and reject contradictory versions', async () => {
  const { oaLink } = await import('../src/checkpoint_rules.mjs')
  for (const key of ['evidence_payload','payload','input_payload']) {
    const { oa_ref } = oaLink({ [key]:{ business_no:'Q-R10',version_no:2 } })
    assert.equal(oa_ref.oa_business_no,'Q-R10')
    assert.equal(oa_ref.oa_version_no,2)
    assert.throws(() => oaLink({ oa_business_no:'Q-R10',oa_version_no:1,[key]:{ version_no:2 } }),{ status:400 })
  }
})

test('R11 node aliases, skill defaults and both tool allowlists govern bindings', async () => {
  const { validateNodes } = await import('../src/workflows.mjs')
  const { validateSkillBinding } = await import('../src/skills.mjs')
  const skill = { skill_code:'skill.lookup',status:'active',allowed_tools:['docs.read','docs.list'],
    allowed_connector_types:['mcp'],max_data_level:'L3_CONFIDENTIAL',default_checkpoint_level:'G1_LIGHT_CONFIRM' }
  const registry = new Map([[skill.skill_code,skill]])
  const input = { node_key:'lookup',title:'检索文档',agent_id:'reader',skill_code:skill.skill_code,
    connector_id:'library',tool_name:'docs.read',estimated_cost_fen:0 }
  const [node] = validateNodes([input],registry)
  assert.equal(node.skill_key,skill.skill_code)
  assert.equal(node.assigned_agent_id,input.agent_id)
  assert.equal(node.max_data_level,skill.max_data_level)
  assert.equal(node.checkpoint_tier,skill.default_checkpoint_level)
  assert.equal(node.estimated_cost_fen,0)
  for (const change of [{ estimated_cost_fen:-1 },{ estimated_cost_fen:1.25 },{ estimated_cost_fen:2 ** 53 },
    { skill_key:'other' },{ assigned_agent_id:'other' }])
    assert.throws(() => validateNodes([{ ...input,...change }],registry),{ status:400 })
  const connector = { connector_type:'mcp',config_safe:{ allowed_tools:['docs.read','docs.write'] } }
  validateSkillBinding(node,skill,connector)
  for (const missing of [undefined,{ ...skill,status:'disabled' }])
    assert.throws(() => validateSkillBinding(node,missing,connector),{ status:422,code:'SKILL_NOT_REGISTERED' })
  for (const [tool_name,channel] of [['docs.write',connector],['docs.list',connector],
    ['docs.read',{ ...connector,connector_type:'oa' }],['docs.read',{ ...connector,config_safe:{ allowed_tools:[] } }]])
    assert.throws(() => validateSkillBinding({ ...node,tool_name },skill,channel),
      { status:403,code:'TOOL_NOT_BOUND_TO_SKILL' })
  validateSkillBinding(node,{ ...skill,allowed_connector_types:[] },{ connector_type:'oa',config_safe:{} })
})

test('R11 controlled mock execution is deterministic, uses pinned routing and never calls a connector', async t => {
  const { executeControlledMock } = await import('../src/workflow_runs.mjs')
  const dispatch = t.mock.method(channels.get('mcp'),'dispatch')
  const node = { agent_id:'reader',skill_code:'skill.lookup',connector_id:'library',tool_name:'docs.read',
    execution_mode:'live' }
  const input = Object.freeze({ verified:true })
  const result = executeControlledMock(node,input)
  assert.ok(result.receipt_id)
  assert.deepEqual(result,{ ...node,receipt_id:result.receipt_id,execution_mode:'controlled_mock',cost_fen_delta:100,
    output:{ processed:true,result:input } })
  assert.deepEqual(executeControlledMock(node,input),result)
  for (const name of ['agent_id','skill_code','connector_id','tool_name'])
    assert.notEqual(executeControlledMock({ ...node,[name]:'changed' },input).receipt_id,result.receipt_id)
  assert.notEqual(executeControlledMock(node,{ verified:false }).receipt_id,result.receipt_id)
  assert.equal(executeControlledMock({ ...node,estimated_cost_fen:0 },input).cost_fen_delta,0)
  assert.equal(dispatch.mock.callCount(),0)
})

test('R11 the workflow boundary masks unknown input and inspects generated output independently', async () => {
  const { executeControlledMock,previewNode } = await import('../src/workflow_runs.mjs')
  const node = { skill_key:'review',max_data_level:'L3_CONFIDENTIAL' }
  const input = previewNode(node,{ amount_x:120000,note:'底价 98000',ok:true },[])
  assert.equal(input.boundary_decision,'redact')
  assert.equal(input.data_level_detected,'L3_CONFIDENTIAL')
  const { output } = executeControlledMock(node,input.output_preview)
  const post = previewNode(node,output,[],input.data_level_detected)
  assert.equal(post.output_preview.result.ok,true)
  assert.doesNotMatch(JSON.stringify([input,output,post]),/120000|98000|底价/)
  const blocked = previewNode(node,output,[],input.data_level_detected,{
    classifications:[{ field_pattern:'processed',data_level:'L4_SECRET_ISOLATED' }]
  })
  assert.equal(blocked.boundary_decision,'block')
  assert.equal(blocked.data_level_detected,'L4_SECRET_ISOLATED')
  assert.equal(previewNode({ ...node,connector_level:'L2_INTERNAL' },output,[],input.data_level_detected)
    .boundary_decision,'block')
})

function setTestEnv(t,name,value) {
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

test('R12 DingTalk signs the newline-delimited timestamp and encodes the MAC exactly once', async () => {
  const { signDingtalkWebhook,verifyDingtalkSignature } = await import('../src/cn_im_adapters.mjs')
  const { createHmac } = await import('node:crypto')
  const stamp = 1700000000000, key = 'demo-sign-1'
  const expected = encodeURIComponent(createHmac('sha256',key).update('1700000000000\ndemo-sign-1').digest('base64'))
  assert.equal(signDingtalkWebhook(stamp,key),expected)
  assert.ok(verifyDingtalkSignature(stamp,key,expected))
  assert.ok(verifyDingtalkSignature(stamp,key,decodeURIComponent(expected)))
  for (const signature of ['bad',null,'%',expected + 'x']) assert.equal(verifyDingtalkSignature(stamp,key,signature),false)
  assert.equal(verifyDingtalkSignature(stamp + 1,key,expected),false)
})

test('R12 WeCom callback covers ciphertext and webhook text must be nonempty', async () => {
  const { signWecomCallback,verifyWecomSignature,verifyWecomWebhookPayload } = await import('../src/cn_im_adapters.mjs')
  const { createHash } = await import('node:crypto')
  const expected = createHash('sha1').update('123demo-1fixture-asample-b').digest('hex')
  assert.equal(signWecomCallback('fixture-a',123,'sample-b','demo-1'),expected)
  assert.ok(verifyWecomSignature('fixture-a',123,'sample-b',expected,'demo-1'))
  assert.equal(verifyWecomSignature('fixture-a',123,'sample-b',expected,'demo-2'),false)
  assert.equal(verifyWecomSignature('fixture-a',123,'sample-b','short','demo-1'),false)
  assert.ok(verifyWecomWebhookPayload({ msgtype:'text',text:{ content:'通知' } }))
  for (const body of [null,{}, {msgtype:'other'}, {msgtype:'text',text:{ content:' ' }}])
    assert.equal(verifyWecomWebhookPayload(body),false)
})

test('R12 official WeChat callbacks verify sorted fields on both compliant channels', async () => {
  const { signWechatOfficial,verifyWechatOfficialSignature } = await import('../src/cn_im_adapters.mjs')
  const { createHash } = await import('node:crypto')
  const expected = createHash('sha1').update('123demo-1fixture-a').digest('hex')
  assert.equal(signWechatOfficial('fixture-a',123,'demo-1'),expected)
  assert.ok(verifyWechatOfficialSignature('fixture-a',123,'demo-1',expected))
  assert.equal(verifyWechatOfficialSignature('fixture-a',123,'demo-2',expected),false)
  assert.equal(verifyWechatOfficialSignature('fixture-a',123,'demo-1',null),false)
})

test('R12 only the two official WeChat connector names are accepted, and routing keys stay distinct from credentials', async () => {
  const { assertCompliantConnectorType } = await import('../src/cn_im_adapters.mjs')
  for (const name of ['wechat_personal','wechat_hook','wechat_bot_hook','itchat','wechaty','wechaty_personal','WeChat-Hook',
    'wx_personal','个人微信'])
    assert.throws(() => assertCompliantConnectorType(name),{ status:400,code:'unofficial_wechat_hook_forbidden' })
  for (const type of channels.keys()) assert.equal(assertCompliantConnectorType(type),type)
  assert.throws(() => assertCompliantConnectorType('unknown'),{ status:400,code:'invalid_connector_type' })
  for (const field of ['key','app_key','signKey','webhook_url','webhookSign','sign','privateKey'])
    assert.throws(() => rejectSecrets({ config_safe:[{ [field]:'fixture-a' }] }),{ status:400,code:'secret_field_forbidden' })
  for (const note of ['https://example.invalid/?key=fixture-a','app_key=fixture-a','https://a:b@example.invalid/',
    '{"app_key":"fixture-a"}'])
    assert.throws(() => rejectSecrets({ note }),{ status:400,code:'secret_field_forbidden' })
  rejectSecrets({ monkey:'demo' })
  assert.deepEqual(safeConfig({ app_id:'demo',corp_id:'demo',chat_id:'team' },'feishu'),{ chat_id:'team' })
  rejectSecrets({ agent_key:'demo',reports_to_agent_key:'lead',node_key:'step',skill_key:'read',connector_key:'demo' })
})

test('R12 live sends require explicit enablement and env credentials, and never expose provider errors', async t => {
  setTestEnv(t,'PCX_CN_IM_LIVE_TENANT')
  const { createCnImAdapter } = await import('../src/cn_im_adapters.mjs')
  const connector = { connector_id:'demo',mode:'live' }
  setTestEnv(t,'PCX_WECOM_WEBHOOK_URL')
  const calls = []
  const transport = async (url,init) => {
    calls.push([url,init])
    return Response.json({ errcode:1,errmsg:'fixture-a' })
  }
  const adapter = createCnImAdapter('wecom_webhook',{ transport,liveEnabled:true })
  assert.deepEqual(await adapter.testHealth(connector),{ simulated:false,health_status:'disconnected',
    readiness:'missing_env_credentials',detail:'missing_env_credentials' })
  const missing = { accepted:false,reason:'missing_env_credentials' }
  assert.deepEqual(await adapter.dispatch(connector,{ text:'通知' }),missing)
  const endpoint = new URL('https://example.invalid/cgi-bin/webhook/send')
  endpoint.searchParams.set('key','fixture-a')
  process.env.PCX_WECOM_WEBHOOK_URL = endpoint.href
  assert.deepEqual(await adapter.dispatch(connector,{ text:'通知' }),missing)
  endpoint.hostname = 'qyapi.weixin.qq.com'
  process.env.PCX_WECOM_WEBHOOK_URL = endpoint.href
  const disabled = createCnImAdapter('wecom_webhook',{ transport,liveEnabled:false })
  assert.deepEqual(await disabled.dispatch(connector,{ text:'通知' }),missing)
  assert.equal((await adapter.dispatch({ ...connector,mode:'mock' },{ text:'通知' })).accepted,true)
  assert.equal(calls.length,0)
  const rejected = await adapter.dispatch(connector,{ text:'通知' })
  assert.equal(rejected.accepted,false)
  assert.doesNotMatch(JSON.stringify(rejected),/fixture-a/)
  assert.equal(calls.length,1)
  assert.deepEqual(JSON.parse(calls[0][1].body),{ msgtype:'text',text:{ content:'通知' } })
  assert.equal(calls[0][1].redirect,'error')
})

test('R12 configured IM deliveries use only official endpoints and never echo provider data', async t => {
  setTestEnv(t,'PCX_CN_IM_LIVE_TENANT')
  const { cnIm,createCnImAdapter,verifyDingtalkSignature } = await import('../src/cn_im_adapters.mjs')
  const apps = [
    ['feishu',{ chat_id:'team' },'open.feishu.cn','/open-apis/im/v1/messages'],
    ['dingtalk',{ group_id:'team' },'api.dingtalk.com','/v1.0/robot/groupMessages/send'],
    ['wecom',{ touser:'reviewer',agent_id:1 },'qyapi.weixin.qq.com','/cgi-bin/message/send'],
    ['wechat_kf',{ external_userid:'guest',open_kfid:'service' },'qyapi.weixin.qq.com','/cgi-bin/kf/send_msg'],
    ['wechat_service_account',{ open_id:'guest' },'api.weixin.qq.com','/cgi-bin/message/custom/send'],
    ['dingtalk_webhook',{},'oapi.dingtalk.com','/robot/send']
  ]
  for (const [type,config_safe,host,path] of apps) {
    for (const name of cnIm.get(type).required_env_vars) setTestEnv(t,name,'demo-sign-1')
    if (type === 'dingtalk_webhook') {
      const endpoint = new URL('https://oapi.dingtalk.com/robot/send')
      endpoint.searchParams.set('access_token','fixture-a')
      process.env.PCX_DINGTALK_WEBHOOK_URL = endpoint.href
    }
    const requests = []
    const transport = async (url,init) => {
      requests.push({ url:new URL(url),init })
      if (url.includes('/auth/')) return Response.json({ code:0,tenant_access_token:'fixture-a' })
      if (url.includes('/oauth2/')) return Response.json({ accessToken:'fixture-a' })
      if (init.method === 'GET') return Response.json({ access_token:'fixture-a' })
      if (type === 'feishu') return Response.json({ code:0,data:{ message_id:'fixture-a' } })
      if (type === 'dingtalk') return Response.json({ processQueryKey:'fixture-a' })
      return Response.json({ errcode:0,errmsg:'fixture-a' })
    }
    const adapter = createCnImAdapter(type,{ liveEnabled:true,transport })
    const connector = { mode:'live',config_safe:{ group_id:'unrelated',...config_safe,endpoint_url:'https://example.invalid' } }
    const deliver = config_safe => adapter.dispatch({ mode:'live',config_safe },{ text:'通知' })
    assert.deepEqual(await deliver({ ...config_safe,read_only:true }),{ accepted:false,reason:'read_only' })
    if (type !== 'dingtalk_webhook') {
      const wrong = type === 'dingtalk' ? { open_id:'guest' } : { group_id:'unrelated' }
      assert.deepEqual(await deliver(wrong),{ accepted:false,reason:'invalid_recipient' })
    }
    assert.equal(requests.length,0)
    const result = await adapter.dispatch(connector,{ text:'通知' },'once')
    assert.equal(result.accepted,true,type)
    assert.doesNotMatch(JSON.stringify(result),/fixture-a|demo-sign-1/)
    assert.equal(requests.length,type === 'dingtalk_webhook' ? 1 : 2)
    for (const { url,init } of requests) {
      assert.equal(url.origin,'https://' + host)
      assert.equal(init.redirect,'error')
    }
    const { url,init } = requests.at(-1)
    assert.equal(url.pathname,path)
    assert.match(init.body,/通知/)
    assert.doesNotMatch(init.body,/unrelated/)
    if (type === 'dingtalk_webhook') assert.ok(verifyDingtalkSignature(url.searchParams.get('timestamp'),
      'demo-sign-1',url.searchParams.get('sign')))
  }
})
