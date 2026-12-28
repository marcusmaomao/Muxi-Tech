import { executionBoundary } from './prd_targets.mjs'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { authenticate, issueTestToken } from './auth.mjs'
import { withTenantTx } from './db/pool.mjs'
import { fail, field } from './common.mjs'
import { roomRoster } from './rooms.mjs'
import { authorized } from './quotes.mjs'

// An exact allowlist also excludes encoded separators, traversal and dot segments.
const assets = new Map([
  ['/', ['index.html','text/html']],
  ['/assets/app.js', ['assets/app.js','text/javascript']],
  ['/assets/style.css', ['assets/style.css','text/css']]
].map(([path,[file,type]]) => [path, { type, data: readFileSync(new URL('../public/' + file,import.meta.url)) }]))

export function serveStatic(req,res) {
  const asset = assets.get(req.url.split('?')[0])
  if (!asset || req.method !== 'GET') return false
  res.writeHead(200, {
    'Content-Type': asset.type + '; charset=utf-8',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'
  })
  res.end(asset.data)
  return true
}

const ok = body => ({ status: 200, headers: { 'Cache-Control': 'no-store' }, body })
const demoTenants = ['t_alpha','t_beta']
const employees = ['U01','U02','U03','U04']
const workers = ['worker-1','worker-2']
const valid = v => field(v) && v.trim() === v

async function session(pool,secret,{ tenant_id,kind,actor }) {
  if (!demoTenants.includes(tenant_id) ||
      !(kind === 'employee' && employees.includes(actor) || kind === 'worker' && workers.includes(actor)))
    fail(403,'invalid_perspective')
  await withTenantTx(pool,{ tenantId: tenant_id,roleKind: 'app' },async c => {
    const { rows: [row] } = await c.query(`SELECT has_column_privilege(current_user,
      'pcx.quote_draft','price_fen','INSERT') AS enabled`)
    if (!row.enabled) fail(403,'demo_setup_required')
  })
  const claims = kind === 'worker' ? { worker_id: actor } :
    { person_id: actor, roles: actor === 'U01' ? ['employee','directory_admin'] :
      actor === 'U04' ? ['employee','directory_approver'] : actor === 'U03' ? ['employee','finance'] : ['employee'] }
  return ok({ bearer: issueTestToken({ tenant_id,kind,demo:true,...claims },secret) })
}

async function saveDraft(c,auth,b) {
  const { business_no,version_no,room_id,applicant,sales_id,finance_id,price_fen,cost_fen,valid_until } = b
  if (![business_no,room_id,applicant,sales_id].every(valid) || (finance_id !== null && !valid(finance_id)) ||
      !Number.isSafeInteger(price_fen) || price_fen < 1 || !Number.isSafeInteger(cost_fen) || cost_fen < 0 ||
      !valid(valid_until) || !Number.isFinite(Date.parse(valid_until))) fail(422,'invalid_draft')
  if (auth.person_id !== applicant || !await authorized(c,b,applicant)) fail(403,'applicant_required')
  const result = await c.query(`INSERT INTO pcx.quote_draft AS d
    (tenant_id,business_no,version_no,room_id,applicant,sales_id,finance_id,price_fen,cost_fen,
     customer_ref,recipient_ref,tax_basis,attachment_versions,policy_version,valid_until)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'customer','ledger','exclusive','{terms,cost}','p1',$10)
    ON CONFLICT (tenant_id,business_no,version_no,action) DO UPDATE SET
      room_id=excluded.room_id,sales_id=excluded.sales_id,finance_id=excluded.finance_id,
      price_fen=excluded.price_fen,cost_fen=excluded.cost_fen,valid_until=excluded.valid_until
    WHERE d.frozen_at IS NULL AND d.applicant=excluded.applicant`,
  [auth.tenant_id,business_no,version_no,room_id,applicant,sales_id,finance_id,price_fen,cost_fen,
    new Date(valid_until)])
  if (!result.rowCount) fail(409,'already_frozen')
  return ok({ business_no,version_no })
}

async function drill(pool,auth,b,oa,secret,dispatch) {
  const { tenant_id: tenantId } = auth
  const { mode } = b
  if (!['sales','finance','agent','self','return'].includes(mode)) fail(422,'invalid_drill')
  const q = await withTenantTx(pool,{ tenantId,roleKind: 'app' },async c => {
    const { rows: [row] } = await c.query(`SELECT v.*,s.oa_instance_ref FROM pcx.case_version v
      JOIN pcx.approval_state s USING (tenant_id,business_no,version_no,action)
      WHERE business_no=$1 AND version_no=$2 AND action='register_quote' AND s.state='SUBMITTED'`,
    [b.business_no,b.version_no])
    if (!row?.oa_instance_ref) fail(409,'approval_unavailable')
    if (row.applicant !== auth.person_id || !await authorized(c,row,auth.person_id)) fail(403,'applicant_required')
    return row
  })
  const event_id = randomUUID(), instance_ref = q.oa_instance_ref
  const body = { event_id,instance_ref,connector_ref: 'oa',evidence_ref: 'demo/' + event_id,
    received_at: new Date().toISOString() }
  oa.addNode(instance_ref,{ event_id,actor_type: mode === 'agent' ? 'agent' : 'human',
    person_id: mode === 'self' ? q.applicant : mode === 'finance' ? q.finance_id : q.sales_id,
    role_code: mode === 'finance' ? 'finance' : 'sales_lead',verdict: mode === 'return' ? 'conditional' : 'approve' })
  // Use the same HTTP dispatcher, validation, signature check and post-commit sweep.
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  req.url = '/v1/internal/oa-events'
  req.headers = { authorization: 'Bearer ' + issueTestToken({ kind: 'worker',tenant_id: tenantId,worker_id: 'oa' },secret),
    'idempotency-key': event_id,'x-oa-signature': oa.signWebhook(body) }
  const result = await dispatch(req)
  if (result.status !== 202) return result
  const vote = await withTenantTx(pool,{ tenantId,roleKind: 'app' },c =>
    c.query('SELECT verdict FROM pcx.vote WHERE event_id=$1',[event_id]))
  if (vote.rowCount) return ok({ trace_id: result.body.trace_id,decision: vote.rows[0].verdict })
  return withTenantTx(pool,{ tenantId,roleKind: 'audit' },async c => {
    const { rows: [row] } = await c.query(`SELECT outcome FROM pcx.audit_log WHERE operation='rejectVote'
      AND object_ref=$1 AND CASE WHEN evidence_ref IS JSON OBJECT THEN evidence_ref::json->>'event_id' END=$2`,
    [q.packet_hash,event_id])
    return ok({ trace_id: result.body.trace_id,decision: row?.outcome ?? 'pending' })
  })
}

export async function workbench(req,path,pool,secret,adapters,body,dispatch) {
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host) ||
      (req.method === 'POST' && req.headers['content-type'] !== 'application/json') ||
      (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) fail(403,'local_demo_only')
  if (path === '/workbench/session') return session(pool,secret,body)
  const auth = authenticate(req.headers.authorization,secret)
  if (auth.kind === 'external_guest') fail(403,'external_guest_forbidden')
  if (!auth.demo || !demoTenants.includes(auth.tenant_id)) fail(403,'invalid_perspective')
  if (path === '/workbench/ledger') {
    const { ledger } = adapters
    if ('drop' in body) {
      if (auth.kind !== 'worker' || typeof body.drop !== 'boolean') fail(403,'forbidden')
      ledger.dropNextResponse = body.drop
    }
    return ok({ writeCount: ledger.writeCount,count: ledger.count(),drop: ledger.dropNextResponse })
  }
  if (auth.kind !== 'employee') fail(403,'forbidden')
  if (path.startsWith('/_demo/')) return withTenantTx(pool,{ tenantId: auth.tenant_id,roleKind: 'app' },async c => {
    const { feishu } = adapters
    const enabled = await c.query(`SELECT 1 FROM pcx.person WHERE person_id=$1 AND active
      AND has_column_privilege(current_user,'pcx.quote_draft','price_fen','INSERT')`,[auth.person_id])
    if (!enabled.rowCount) fail(403,'demo_setup_required')
    const { rows } = await c.query(`SELECT r.room_id,r.business_no,r.owner_id,p.project_ref,b.chat_id,b.sync_status,b.expected_members
      FROM pcx.room r JOIN pcx.room_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.room_id
      LEFT JOIN pcx.feishu_group_bridge b ON b.tenant_id=r.tenant_id AND b.room_id=r.room_id
      WHERE r.tenant_id=$1 AND r.closed_at IS NULL ORDER BY p.created_at DESC`,[auth.tenant_id])
    const rooms = []
    for (const row of rows) {
      const roster = await roomRoster(c,{ ...auth,resource:row.room_id })
      const active = roster.filter(r => r.effective && r.consent === 'accepted')
      if (!(roster[0]?.owner_active && row.owner_id === auth.person_id) &&
          !active.some(r => !r.agent_id && r.member_owner === auth.person_id)) continue
      rooms.push({ ...row,members: active.map(r => ({ owner:r.member_owner,agent:r.agent_id })) })
    }
    if (path === '/_demo/rooms') return ok({ rooms,mock: !!feishu.injectDriftMembers,
      simulated_only:true,execution_boundary:executionBoundary })
    if (!feishu.injectDriftMembers) fail(403,'mock_only')
    if (body.action === 'failNextCreateChat') feishu.failNextCreateChat()
    else {
      const room = rooms.find(r => r.room_id === body.room_id)
      if (!room?.chat_id) fail(404,'chat_not_found')
      if (body.action === 'injectDriftMembers') feishu.injectDriftMembers(room.chat_id,['uninvited'])
      else if (body.action === 'clearDriftMembers') feishu.setChatMembers(room.chat_id,room.expected_members)
      else fail(422,'invalid_fault')
    }
    return ok({ action:body.action })
  })
  if (!valid(body.business_no) || !Number.isInteger(body.version_no) ||
      body.version_no < 1 || body.version_no > 2147483647) fail(422,'invalid_version')
  if (path === '/workbench/draft')
    return withTenantTx(pool,{ tenantId: auth.tenant_id,roleKind: 'app' },c => saveDraft(c,auth,body))
  if (path === '/workbench/oa') return drill(pool,auth,body,adapters.oa,secret,dispatch)
  fail(404,'route_not_found')
}

const checks = [
  ['directory','组织目录与成员','directory','加载示例目录，预览差异后请复核人发布。','前往组织目录'],
  ['room','协作房间','room','提议一个房间，确认席位后邀请成员加入。','前往建房规划'],
  ['agent','企业智能助手','agents','创建一位助手，或使用行业模板创建演示助手。','前往助手管理'],
  ['connector','统一连接器','connectors','添加模拟通道并测试连接状态。','前往统一连接器'],
  ['data_boundary','数据边界策略','data-boundaries','为技能或通道设置密级上限，试算后保存策略。','设置数据边界'],
  ['workflow','业务流程编排','workflows','选择下方的行业模板，一键创建演示流程。','选择行业模板']
]

export function readinessScore(counts) {
  const items = checks.map(([key,label,action_view,fix_hint,action_label]) => {
    // A runnable workflow enforces its node limits and the built-in L3 fallback
    // even when its tenant has never saved a scoped policy.
    const builtIn = key === 'data_boundary' && !counts[key] && counts.default_boundary
    const count = builtIn ? 1 : counts[key], ready = count > 0
    const status_text = builtIn ? '默认策略已启用，未分类按 L3 机密处理' : ready ? '已就绪' : '待配置'
    return { key,label,ready,count,status_text,fix_hint,action_view,action_label }
  })
  const ready_count = items.filter(item => item.ready).length
  return { ready_count,total_count:items.length,score_percent:Math.round(100 * ready_count / items.length),items,
    simulation_notice:'流程仅做受控模拟，不执行主机命令，也不会向外部通道发送消息。' }
}

export async function onboardingReadiness(c, { tenant_id }) {
  const { rows:[counts] } = await c.query(`SELECT
    (SELECT count(*)::int FROM pcx.person WHERE tenant_id=$1) AS directory,
    (SELECT count(*)::int FROM pcx.room WHERE tenant_id=$1) AS room,
    (SELECT count(*)::int FROM pcx.enterprise_agent WHERE tenant_id=$1) AS agent,
    (SELECT count(*)::int FROM pcx.channel_connector WHERE tenant_id=$1) AS connector,
    (SELECT count(*)::int FROM pcx.data_boundary_policy WHERE tenant_id=$1) AS data_boundary,
    EXISTS (SELECT 1 FROM pcx.business_workflow w JOIN pcx.workflow_version v USING (tenant_id,workflow_id,version_no)
      WHERE w.tenant_id=$1 AND w.status='active' AND jsonb_array_length(v.nodes_snapshot_json)>0) AS default_boundary,
    (SELECT count(*)::int FROM pcx.business_workflow WHERE tenant_id=$1) AS workflow`,[tenant_id])
  return ok(readinessScore(counts))
}
