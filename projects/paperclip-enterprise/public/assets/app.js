const $ = id => document.getElementById(id)
const value = id => $(id).value.trim()
const show = (id, text) => { $(id).textContent = text }
const json = (id, data) => show(id, JSON.stringify(data, null, 2))
function element(tag, text, testId) {
  const node = document.createElement(tag)
  node.textContent = text
  if (testId) node.dataset.testid = testId
  return node
}
for (const node of document.querySelectorAll('[id]')) node.dataset.testid = node.id
const form = document.querySelector('form')
form.onsubmit = e => e.preventDefault()
for (const button of form.querySelectorAll('button')) button.type = 'button'
const panels = ['collab','agents','connectors','workflows','directory','room','tasks','quote','register','audit','data-boundaries','checkpoints']
const panelIds = { workflows:'view-workflows',audit:'audit-panel',register:'register-panel' }
const rightPanels = { execution:'execution-panel',permissions:'room-info',whiteboard:'whiteboard-panel',feishu:'feishu-panel',receipts:'receipts-panel' }
function rightTab(name) {
  for (const [key,panel] of Object.entries(rightPanels)) {
    $(panel).hidden = key !== name
    $('right-tab-' + key).setAttribute('aria-pressed',String(key === name))
  }
}
for (const key of Object.keys(rightPanels)) $('right-tab-' + key).onclick = () => rightTab(key)
const mobile = matchMedia('(max-width: 768px)')
function navigation(expanded) {
  $('nav-menu').setAttribute('aria-expanded',String(expanded))
  show('nav-menu',expanded ? '收起导航' : '全部导航')
}
$('nav-menu').onclick = () => navigation($('nav-menu').getAttribute('aria-expanded') !== 'true')
function resizeWorkbench() {
  navigation(false)
  $('checkpoint-compose').open = $('checkpoint-filters').open = !mobile.matches
  $('demo-guide').open = !mobile.matches || !$('collab').hidden || !$('view-workflows').hidden
}
mobile.addEventListener('change',resizeWorkbench)
resizeWorkbench()
function tab(name) {
  navigation(false)
  document.querySelector('.demo-highlight')?.classList.remove('demo-highlight')
  $('demo-guide').hidden = !['collab','workflows','data-boundaries','checkpoints','connectors','audit'].includes(name)
  $('demo-guide').open = !mobile.matches || ['collab','workflows'].includes(name)
  document.querySelector('main').classList.toggle('studio',['agents','connectors','workflows','data-boundaries','checkpoints'].includes(name))
  rightTab(name === 'collab' ? 'permissions' : 'receipts')
  for (const item of panels) {
    $(panelIds[item] || item).hidden = item !== name
    $('nav-' + item).setAttribute('aria-current', String(item === name))
  }
}
for (const name of panels) $('nav-' + name).onclick = () => tab(name)
tab('workflows')

let bearer, tenant, actor, seq = 0, lastStatus
let manifest, diff, plan, room, task, assignee, preview, receipt, drop = false
const rooms = new Map(), frozenTags = new Map()
const action = 'register_quote'
const employee = () => value('role') !== 'worker'
const now = () => new Date().toISOString()
const id = () => crypto.randomUUID()
const path = (no, v) => '/v1/cases/' + encodeURIComponent(no) + '/versions/' + v
const current = () => path(value('business'),Number(value('version')))
const lookup = () => path(value('lookup'),Number(value('lookup-version')))
const reapprove = () => '需新建 V' + ((receipt?.data.version_no || Number(value('version'))) + 1) + ' 重新审批'

const errorMessages = {
  invalid_budget:'月预算无效，请输入不小于 0 的金额（元，最多两位小数）。',
  invalid_field:'字段内容无效，请填写必填项并检查格式与长度。',
  invalid_amount:'金额无效，请输入不小于 0 的元金额，最多两位小数。',
  invalid_body:'提交内容格式有误，请核对必填项后重试。',
  invalid_json:'无法解析 JSON，请检查引号、逗号和括号。',
  invalid_text:'文字包含无效字符，请清理后重试。',
  invalid_filter:'筛选条件无效，请重置后重新选择。',
  invalid_object:'请填写 JSON 对象，使用花括号包裹字段。',
  invalid_depth:'内容嵌套过深，请简化 JSON 层级后重试。',
  dependency_unavailable:'服务暂不可用，请稍后重试或联系管理员。',
  invalid_token:'登录状态已失效，请重新选择身份或刷新页面。',
  forbidden:'当前身份没有权限，请切换到有权操作的身份。',
  applicant_required:'此操作需由报价发起人提交。模拟 OA 签批请切换到 U01。',
  circular_reporting_line:'汇报关系形成循环，请选择其他上级或设为顶层。',
  secret_field_forbidden:'禁止提交密钥或凭据，请移除相关字段。实时凭据由服务端配置。',
  unofficial_wechat_hook_forbidden:'禁止使用个人微信外挂，请选用企业微信、微信客服或官方服务号。',
  resource_not_found:'找不到可访问的记录，请核对当前企业和标识。',
  agent_not_found:'找不到助手，请刷新列表并重新选择。',
  agent_key_conflict:'助手标识已存在，请换一个标识。',
  connector_not_found:'找不到连接器，请刷新列表并重新选择。',
  invalid_connector_type:'接入渠道无效，请重新选择受支持的连接器。',
  invalid_mapping:'账号映射无效，请核对员工编号和飞书账号。',
  bridge_not_synced:'飞书群尚未同步，请在飞书盯盘中检查成员并重试。',
  chat_not_found:'未找到关联群聊，请先核对房间的飞书桥接状态。',
  connector_key_conflict:'连接器标识已存在，请换一个标识。',
  invalid_allowed_tools:'工具名称无效，请检查白名单并用逗号分隔。',
  invalid_endpoint:'端点地址无效，请移除凭据和查询参数。',
  MCP_TOOL_FORBIDDEN:'工具未获授权，请先检查 MCP 工具白名单。',
  invalid_solution_bundle:'方案包格式有误，请使用本工作台导出的 JSON。',
  invalid_bundle_field:'方案包字段不受支持，请对照导出的方案包检查。',
  invalid_scope:'作用域无效，请核对对象类型和标识。',
  invalid_field_pattern:'字段名或匹配模式无效，请检查名称或简化正则表达式。',
  invalid_redaction_strategy:'请核对脱敏策略，使用替换文本时需填写替换内容。',
  invalid_data_level:'请选择有效的数据密级。',
  DATA_BOUNDARY_BLOCKED:'出站内容超过数据边界上限，已阻断。请移除敏感内容后重试。',
  CHECKPOINT_REQUIRED:'分发已暂停，请前往人工确认点核对，通过后重试。',
  OA_APPROVAL_REQUIRED:'关联 OA 尚未批准，请由发起人完成签批后刷新确认点。',
  SELF_APPROVAL_FORBIDDEN:'申请人不能自批，请另一位审批人处理。',
  AGENT_APPROVAL_FORBIDDEN:'助手不能审批，请切换到真人审批人。',
  AGENT_BUDGET_EXCEEDED:'助手月预算不足，请处理预算确认点或在助手管理中调整预算。',
  checkpoint_already_decided:'确认点已处理，请刷新待确认列表。',
  checkpoint_not_found:'找不到确认点，请刷新列表。',
  invalid_checkpoint_rule:'请核对动作类型、通道范围及确认级别，OA 审批只适用于 G2。',
  invalid_risk_tier:'风险等级无效，请重新选择确认级别。',
  confirmation_required:'当前身份不能确认，请切换到有权复核的员工。',
  invalid_oa_reference:'OA 关联信息无效，请检查业务单号、正整数版本号或实例标识。',
  conflicting_oa_reference:'OA 关联信息不一致，请核对单号和版本。',
  approval_unavailable:'当前版本没有待签批的 OA 申请，请检查单号和版本并刷新回执。',
  invalid_draft:'请核对报价信息，报价须大于零，成本不能为负，金额最多两位小数。',
  invalid_version:'请填写业务单号和正整数版本号。',
  quote_not_found:'未找到报价，请核对当前企业、业务单号和版本。',
  snapshot_changed:'报价快照已变更，请核对报价内容。',
  draft_changed:'草稿已变更，请重新预览。',
  already_frozen:'当前版本已冻结，请核对报价版本。',
  idempotency_conflict:'幂等键与上次提交内容冲突，请核对原请求或为新操作更换幂等键。',
  write_locked_unknown:'登记结果待核实，写锁已生效。请先只读对账，避免重复登记。',
  stale_etag:'记录已更新，请刷新并核对最新内容后重试。',
  active_room_exists:'该业务已有房间，请从房间列表打开或更换业务单号。',
  room_not_found:'未找到房间，请查看邀请或重新选择房间。',
  room_closed:'房间已关闭，请选择其他可用房间。',
  room_not_ready:'房间尚未就绪，请核对邀请和席位授权。',
  invalid_message:'消息内容无效，请检查正文、长度和接收人。',
  project_permission_required:'请先在组织目录预览并复核发布示例目录，再由 U04 提议房间。',
  room_owner_required:'仅房主可操作，请切换为房主。',
  independent_approval_required:'需要另一位复核人，请由目录复核人独立发布。',
  trace_not_found:'未找到审计记录，请核对追踪编号。',
  invalid_quota:'请检查额度与用量，预警比例须在 1 到 100 之间。',
  invalid_nodes:'请填写步骤标题，并为新增步骤选择已启用的技能、助手和匹配的连接器。',
  invalid_node_order_or_key:'步骤编号或顺序重复，请重新排列节点。',
  invalid_estimated_cost:'预计费用无效，请检查金额，不能为负。',
  workflow_version_conflict:'流程已有新版本，请重新打开流程并核对最新节点后再保存。',
  workflow_not_found:'找不到流程，请刷新列表并重新选择。',
  workflow_run_not_found:'找不到运行记录，请刷新当前流程。',
  workflow_checkpoint_conflict:'流程的确认状态已变化，请刷新流程再处理待办。',
  skill_not_found:'未找到技能，请刷新技能注册表。',
  skill_code_conflict:'技能代码已存在，请更换代码。',
  invalid_skill_allowlist:'请核对工具名称和连接器类型，多个值用逗号分隔。',
  invalid_skill:'请核对技能代码、名称、分类和默认确认级别。',
  template_agent_conflict:'模板标识已被其他助手使用，请在助手管理中核对执行适配器。',
  template_connector_conflict:'模板标识已被其他通道使用，请在统一连接器中核对类型和模拟模式。',
  template_workflow_conflict:'已有同名流程绑定了其他助手或通道。已保留原流程，请先核对配置。',
  management_required:'请切换到管理员或目录复核人视角后再试。',
  SKILL_NOT_REGISTERED:'请先在技能注册表中登记并启用流程所需的技能。',
  TOOL_NOT_BOUND_TO_SKILL:'请核对技能和连接器的工具白名单及允许的通道类型。',
  workflow_has_no_nodes:'请先为流程配置节点。',
  workflow_not_active:'该流程当前无法运行，请选择已启用的流程。'
}

function validationError(code,detail) {
  const message = Object.hasOwn(errorMessages,code) ? errorMessages[code] : '操作未完成，请核对输入或刷新后重试。'
  return Object.assign(new Error(detail || message),{ code })
}
function requireFields(...ids) {
  for (const id of ids) {
    const input = $(id)
    if (input.value.trim()) continue
    const label = input.getAttribute('aria-label') || input.closest('label')?.firstChild.textContent.trim()
    throw validationError('invalid_field',label && '请填写「' + label + '」')
  }
}

async function request(url, body, { auth = bearer, etag, idem, scope, background, method } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (scope) headers['x-feishu-group-scope'] = scope
  if (auth) headers.Authorization = 'Bearer ' + auth
  if (body && url.startsWith('/v1/')) headers['Idempotency-Key'] = idem || id()
  if (etag) headers['If-Match'] = etag
  const res = await fetch(url, { method: method ?? (body ? 'POST' : 'GET'), headers, body: JSON.stringify(body) })
  if (!background) lastStatus = res.status
  const data = await res.json().catch(() => {
    throw Object.assign(validationError('invalid_body','服务返回格式有误，请稍后重试。'),{ status:res.status })
  })
  if (!res.ok) {
    throw Object.assign(validationError(data?.code || 'unknown'),{ status:res.status,checkpoint_id:data?.checkpoint_id })
  }
  if (data.trace_id) $('trace').value = data.trace_id
  return { data, etag: res.headers.get('ETag') }
}

async function perform(label, work) {
  form.inert = true
  lastStatus = null
  let message
  try {
    const detail = await work()
    message = [lastStatus,label,detail].filter(Boolean).join(' · ')
    $('status').dataset.error = 'false'
  } catch (error) {
    const hint = ['draft_changed','snapshot_changed','already_frozen'].includes(error.code) ? reapprove() : ''
    const detail = error.code ? error.message : '服务暂不可用，请检查连接后重试。'
    message = [error.status || lastStatus || '请检查输入',detail,hint].filter(Boolean).join(' · ')
    $('status').dataset.error = 'true'
    if (!error.code && !(error instanceof TypeError && error.message === 'Failed to fetch')) console.error(error)
  } finally {
    show('status',message)
    $('history').prepend(element('div',message))
    if ($('history').children.length > 8) $('history').lastChild.remove()
    form.inert = false
    if ($('status').dataset.error === 'true') $('status').scrollIntoView({ block:'nearest' })
    $('status').dataset.seq = String(++seq)
  }
}
function bind(name, work) {
  $(name).onclick = () => perform($(name).textContent,async () => {
    const requirements = [
      [['preview-directory'],manifest,'请先加载示例目录'],
      [['publish'],diff,'请先预览差异'],
      [['confirm','consent','read-room'],plan,'请先提议房间'],
      [['dispatch'],room,'请先完成席位授权并回读房间'],
      [['read-task','handoff'],task,'请先派工'],
      [['freeze'],preview,'请先保存草稿并预览'],
      [['apply','cancel','sales','finance','agent','self','return'],receipt?.url === current(),'请先冻结当前版本或刷新对应回执'],
      [['refresh','register','reconcile'],value('lookup') && value('lookup-version'),'请输入业务单号和版本']
    ]
    for (const [names,ready,reason] of requirements)
      if (names.includes(name) && !ready) throw validationError('missing_step',reason)
    const required = {
      propose:['room-business'],dispatch:['task-version'],handoff:['evidence'],suspend:['suspend-id'],
      audit:['trace'], 'mapping-save':['mapping-user','mapping-open'], 'device-create':['device-name'],
      'file-create':['file-name','file-path','file-principal'], 'tool-create':['tool-name','tool-scope','tool-principal'],
      'run-create':['run-device','run-prompt','run-cost','run-tokens'],
      'quota-save':['quota-budget','quota-cost','quota-tokens','quota-used','quota-warn']
    }
    if (required[name]) requireFields(...required[name])
    return work()
  })
}
async function session(kind, person) {
  const result = await request('/workbench/session',{ tenant_id:tenant,kind,actor:person },{ auth:null })
  return result.data.bearer
}
// Named demo participants use their own bearer for each scoped action.
async function as(person) {
  if (!employee()) throw validationError('perspective','请切换到普通员工视角')
  return person === actor ? bearer : session('employee',person)
}
function clearQuote() {
  preview = receipt = undefined
  show('margin','')
  show('receipt','暂无当前版本回执')
  for (const name of ['apply','register']) {
    $(name + '-tamper').checked = false
    $(name + '-idem').value = ''
  }
}
function reset() {
  const selected = value('tenant')
  form.reset()
  $('tenant').value = selected
  selectedRoom = mock = undefined
  selectedWorkflowId = undefined
  rooms.clear()
  frozenTags.clear()
  manifest = diff = plan = room = task = assignee = undefined
  drop = false
  show('fault','注入下一次登记丢回执故障 (dropNextResponse)')
  clearQuote()
  for (const name of ['members','task-result','history','directory-result','ledger','trace-result','telemetry','actor'])
    show(name,'')
  $('amount').disabled = false
  $('mode').onchange()
  tab('workflows')
}
function switchSession() {
  return perform('切换身份',async () => {
    if (tenant !== value('tenant')) reset()
    for (const name of ['agent-summary','agent-tree','agent-list','agent-parent','connector-summary','connector-grid','dispatch-preview'])
      $(name).replaceChildren()
    clearBundle()
    for (const input of $('connector-editor').querySelectorAll('input')) input.value = ''
    clearGovernance()
    clearWorkflows()
    $('agent-editor').disabled = $('connector-editor').disabled = true
    tenant = value('tenant')
    $('compose').value = $('room-search').value = ''
    clearEditors()
    setFilter('all')
    actor = employee() ? (value('role') === 'employee' ? 'U01' : value('role')) : 'worker-1'
    updateOaControls()
    bearer = null
    bearer = await session(employee() ? 'employee' : 'worker',actor)
    show('actor',employee() ? actor + ' · 禁止登记' : 'worker-1 · 受控登记与对账')
    await refreshRooms()
    for (const view of ['agents','connectors']) if (!$(view).hidden) await loadStudio(view)
    if (!$('data-boundaries').hidden) await loadBoundaries()
    if (!$('checkpoints').hidden) await loadCheckpoints()
    if (!$('view-workflows').hidden) await loadWorkflows()
    return tenant + ' / ' + actor
  })
}
$('tenant').onchange = $('role').onchange = switchSession

const imports = '/v1/directory/imports'
bind('sample',async () => {
  manifest = { source:'hr',source_version:'v' + Date.now(),mode:'full',manifest_ref:'demo-s6-' + tenant }
  json('directory-result', { ...manifest,人员:['U01 复核与申请','U02 销售','U03 财务','U04 房主与发布'] })
  return '样例已加载'
})
bind('preview-directory',async () => {
  const op = await request(imports,manifest || {})
  const result = await request(op.data.read_path)
  diff = await request(imports + '/' + result.data.resource_ref)
  json('directory-result',{ operation:result.data,diff:diff.data })
})
bind('publish',async () => {
  const auth = await as('U04')
  const op = await request(imports + '/' + diff?.data.batch_id + '/publish',
    { diff_digest:diff?.data.diff_digest,review_ref:'review' },{ auth,etag:diff?.etag })
  const result = await request(op.data.read_path,undefined,{ auth })
  json('directory-result',{ operation:result.data,diff:diff.data })
})
bind('suspend',async () => {
  const op = await request('/v1/directory/suspensions',
    { source:'hr',external_id:value('suspend-id'),effective_at:now(),event_id:String(Date.now()) })
  json('directory-result',(await request(op.data.read_path)).data)
})

const plans = '/v1/room-plans'
async function readPlan(ref, auth) {
  plan = await request(plans + '/' + ref,undefined,{ auth })
  show('members',[plan.data.state,ref,...plan.data.members.map(s =>
    [s.subject_ref,s.reason,'所有者 ' + s.owner_ref,s.decision].join(' · '))].join('\n'))
}
bind('propose',async () => {
  const auth = await as('U04')
  const business_no = value('room-business')
  const scope = value('group-scope')
  const bridge = scope === 'none' ? 'none' : 'feishu'
  const op = await request(plans,{ business_no,project_ref:'P-09',instruction:'核对报价',bridge },
    { auth,scope:bridge === 'none' ? undefined : scope })
  room = task = undefined
  show('task-result','')
  await readPlan(op.data.resource_ref,auth)
  plan.business = business_no
})
async function reloadPlan(auth) {
  const number = plan.business
  await readPlan(plan.data.plan_id,auth)
  plan.business = number
}
bind('confirm',async () => {
  const auth = await as('U04')
  await request(plans + '/' + plan.data.plan_id + '/confirm',
    { seats:plan.data.members.map(s => s.seat_id),scope_version:plan.data.scope_version },{ auth,etag:plan.etag })
  await reloadPlan(auth)
  await refreshRooms()
})
async function readRoom() {
  const auth = await as('U04')
  await reloadPlan(auth)
  room = await request('/v1/rooms/' + plan.data.plan_id,undefined,{ auth })
  await refreshRooms(room.data.room_ref)
  show('members',room.data.state + ' · ' + plan.business + '\n' + $('members').textContent)
}
bind('consent',async () => {
  const owner = await as('U04')
  for (const seat of plan.data.members.filter(s => s.decision === 'pending')) {
    const auth = await as(seat.owner_ref)
    await request(plans + '/' + plan.data.plan_id + '/consents',{
      seat_id:seat.seat_id,choice:'accept',scopes:['technical.read'],spend_limit_fen:0,
      expires_at:new Date(Date.now() + 3600000).toISOString()
    },{ auth,etag:plan.etag })
    await reloadPlan(owner)
  }
  await readRoom()
})
bind('read-room',readRoom)

async function readTask() {
  const auth = await session('worker',assignee)
  task = await request('/v1/tasks/' + task.data.task_ref,undefined,{ auth })
  json('task-result',task.data)
}
bind('dispatch',async () => {
  const auth = await as('U04')
  const version_no = Number(value('task-version'))
  const op = await request('/v1/rooms/' + room.data.room_ref + '/work-orders',{
    business_no:plan.business,version_no,
    tasks:[{ key:'price',needs:[],agent_ref:'worker-1',input_refs:['price-v' + version_no] }]
  },{ auth,etag:room.etag })
  task = { data:{ task_ref:op.data.resource_ref } }
  assignee = 'worker-1'
  await readTask()
})
bind('read-task',readTask)
bind('handoff',async () => {
  const auth = await session('worker',assignee)
  const receiver_binding = assignee === 'worker-1' ? 'worker-2' : 'worker-1'
  const op = await request('/v1/tasks/' + task.data.task_ref + '/handoff',{
    claim_epoch:task.data.claim_epoch,receiver_binding,grant_ref:'review',
    evidence_refs:[value('evidence')],pending:['check']
  },{ auth,etag:task.etag })
  if (op.data.status === 'succeeded') assignee = receiver_binding
  await readTask()
})

function target() {
  clearQuote()
  $('lookup').value = value('business')
  $('lookup-version').value = value('version')
  $('room-id').value = rooms.get(value('business')) || ''
  updateOaControls()
}
$('business').oninput = $('version').oninput = target
$('preset').onclick = () => {
  const until = new Date(Date.now() + 86400000)
  until.setMinutes(until.getMinutes() - until.getTimezoneOffset())
  const fields = { business:'Q-017',version:3,price:126000,cost:107100,applicant:'U01',
    'sales-id':'U02','finance-id':'U03',until:until.toISOString().slice(0,16) }
  for (const [name,v] of Object.entries(fields)) $(name).value = v
  target()
}
const identity = () => ({ business_no:value('business'),version_no:Number(value('version')) })
function fen(name) {
  const amount = value(name)
  if (!/^\d+(\.\d{1,2})?$/.test(amount)) return null
  const [whole,fraction = ''] = amount.split('.')
  const result = Number(whole + fraction.padEnd(2,'0'))
  return Number.isSafeInteger(result) ? result : null
}
function amountFen(name,code = 'invalid_amount') {
  const amount = fen(name)
  if (amount === null) throw validationError(code)
  return amount
}
bind('preview',async () => {
  requireFields('business','version','room-id','applicant','sales-id','price','cost','until')
  if (!$('version').validity.valid || !(fen('price') > 0) || fen('cost') === null) throw validationError('invalid_draft')
  await request('/workbench/draft',{ ...identity(),room_id:value('room-id'),applicant:value('applicant'),
    sales_id:value('sales-id'),finance_id:value('finance-id') || null,price_fen:fen('price'),cost_fen:fen('cost'),
    valid_until:value('until') ? new Date(value('until')).toISOString() : '' })
  preview = await request(current() + '/preview')
  const p = preview.data
  const bps = Math.round(10000 * (p.price_fen - p.cost_fen) / p.price_fen)
  const roles = { sales_lead:'销售负责人（sales_lead）',finance:'财务负责人（finance）' }
  show('margin','毛利率 ' + bps/100 + '% · ' + bps + ' bps · 需签批 ' + p.required_roles.map(role => roles[role]).join(' + ') +
    '\npreview_digest ' + p.preview_digest + '\nETag ' + preview.etag)
})
async function refresh() {
  const url = lookup()
  receipt = undefined
  updateOaControls()
  show('receipt','暂无当前版本回执')
  receipt = await request(url + '/receipt')
  receipt.url = url
  const r = receipt.data
  updateOaControls()
  const hint = r.state === 'UNKNOWN' ? ' · 写锁生效' : r.state === 'RETURNED' ? ' · ' + reapprove() : ''
  $('receipt').replaceChildren(element('div',r.business_no + '  /  V' + r.version_no),
    element('strong',r.state + hint))
  for (const k of ['registration_id','verified_at','oa_instance','snapshot_digest','evidence_refs','ETag']) {
    const v = k === 'ETag' ? receipt.etag : k === 'evidence_refs' ? r[k].join('\n') : r[k]
    $('receipt').append(element('small',k),element('div',v || '—'))
  }
  return r.state + hint
}
bind('refresh',refresh)
$('lookup').oninput = $('lookup-version').oninput = () => {
  receipt = undefined
  updateOaControls()
  show('receipt','请刷新当前版本回执')
}

function updateOaControls() {
  const applicant = actor === 'U01'
  const state = receipt?.url === current() && receipt.data.state
  for (const mode of ['sales','finance','agent','self','return']) $(mode).disabled = !applicant || state !== 'PENDING'
  show('oa-guide',!applicant ? '模拟 OA 签批需由发起人 U01 触发。请切换到 U01 视角，刷新本单回执后签批。' :
    state === 'PENDING' ? '请依次模拟销售负责人和财务负责人签批，完成后返回人工确认点，由另一位复核人放行。' :
    state === 'APPROVED' ? 'OA 已批准。请由发起人以外的复核人返回人工确认点核对。' :
      '请先提交审批。已提交的报价可填写业务单号和版本，直接刷新本单回执。')
}
bind('oa-refresh',() => {
  requireFields('business','version')
  if (!$('version').validity.valid) throw validationError('invalid_oa_reference')
  $('lookup').value = value('business')
  $('lookup-version').value = value('version')
  return refresh()
})
bind('oa-back',() => openCheckpoints('pending'))

async function openQuoteApproval(point) {
  const { oa_business_no = '',oa_version_no = '' } = point.oa_ref ?? {}
  tab('quote')
  if (value('business') !== oa_business_no || value('version') !== String(oa_version_no)) {
    for (const name of ['price','cost','until','applicant','sales-id','finance-id']) $(name).value = $(name).defaultValue
  }
  $('business').value = oa_business_no
  $('version').value = oa_version_no
  target()
  if (!oa_business_no || !oa_version_no) {
    const guide = !oa_business_no && !point.oa_ref?.oa_instance_ref ?
      '此确认点缺少 OA 关联，请发起人重新创建并关联报价，当前确认点无法放行。' :
      '请核对关联报价，填入业务单号和版本号后刷新本单回执。'
    show('oa-guide',guide + '模拟 OA 签批需由发起人 U01 触发。')
    highlight('oa-heading')
    return guide
  }
  if (actor === 'U01' && point.oa_approval_status === 'pending') await refresh()
  highlight('oa-heading')
  return $('oa-guide').textContent
}
bind('freeze',async () => {
  const { business_no,version_no,required_roles,valid_until,...fields } = preview.data
  const op = await request(current() + '/freeze',{ action,...fields,price_fen:fen('price'),cost_fen:fen('cost') },
    { etag:preview.etag })
  frozenTags.set(current(),op.etag)
  return refresh()
})
function payload(tamper) {
  return { action,snapshot_digest:tamper && $(tamper).checked ? 'wrong' : receipt?.data.snapshot_digest }
}
bind('apply',async () => {
  await request(current() + '/applications',payload('apply-tamper'),
    { etag:frozenTags.get(current()) || receipt?.etag,idem:value('apply-idem') })
  return refresh()
})
bind('cancel',async () => {
  await request(current() + '/cancellations',payload(),{ etag:receipt?.etag })
  return refresh()
})
for (const mode of ['sales','finance','agent','self','return']) bind(mode,async () => {
  const { data } = await request('/workbench/oa',{ ...identity(),mode })
  const state = await refresh()
  const verdict = { approve:'签批已通过',conditional:'有条件通过，已退回',pending:'等待签批',
    non_human:'助手不能代签，未计票（non_human）',self_approval:'申请人不能自批，未计票（self_approval）' }
  return (verdict[data.decision] || '签批被拒，未计票') + ' · ' + state
})
async function telemetry(body = {}) {
  const { data } = await request('/workbench/ledger',body)
  drop = data.drop
  show('telemetry','模拟台账累计写入 ' + data.writeCount + ' 次 · 记录 ' + data.count + ' 条 · 丢回执 ' + (drop ? '已开启' : '关闭'))
  show('fault',drop ? '取消丢回执故障' : '注入下一次登记丢回执故障 (dropNextResponse)')
}
bind('fault',() => telemetry({ drop:!drop }))
for (const name of ['register','reconcile']) bind(name,async () => {
  const write = name === 'register'
  const url = lookup()
  if (receipt?.url !== url) await refresh()
  await request(url + (write ? '/registrations' : '/reconciliations'),payload(write && 'register-tamper'),
    { etag:receipt.etag,idem:write && value('register-idem') })
  const state = await refresh()
  await telemetry()
  return state
})

bind('audit',async () => {
  json('trace-result',(await request('/v1/internal/audit-traces/' + encodeURIComponent(value('trace')))).data)
})
const yuan = n => BigInt(n)/100n + '.' + String(BigInt(n)%100n).padStart(2,'0')
const money = n => n === null ? '未定价' : '¥' + yuan(n)
const costCategories = { reported:'上报费用',estimated:'预估费用',unpriced:'未定价',subscription:'订阅费用',actual_paid:'实付费用' }
async function costs() {
  const { data } = await request('/v1/internal/cost-ledger')
  $('ledger').replaceChildren()
  for (const [name,total] of Object.entries(data.totals_by_category)) {
    const row = element('div',labeledCode(costCategories,name,'费用') + ' · ' + total.count + ' 笔')
    row.append(element('span',money(total.rmb_fen),'total-' + name))
    $('ledger').append(row)
  }
  for (const item of data.items)
    $('ledger').append(element('div',[labeledCode(costCategories,item.category,'费用'),money(item.rmb_fen),item.trace_id].join(' · ')))
}
choices('category',costCategories)
$('category').onchange = () => {
  $('amount').disabled = value('category') === 'unpriced'
  if ($('amount').disabled) $('amount').value = ''
}
bind('costs',costs)
bind('add-cost',async () => {
  requireFields('trace')
  const category = value('category'), amount = category === 'unpriced' ? null : amountFen('amount')
  await request('/v1/internal/cost-ledger',{ category,trace_id:value('trace'),currency:'CNY',
    amount_fen:amount,rmb_fen:amount,is_retry:false })
  await costs()
})

let selectedRoom, mock, questions = [], available = [], messages = [], filter = 'all'
const mappingPath = '/v1/internal/feishu/user-mappings'
const roomPath = () => '/v1/internal/rooms/' + selectedRoom.room_id
const bridgePath = () => roomPath() + '/feishu-bridge'
function control(label, testId, work) {
  const button = element('button',label,testId)
  button.type = 'button'
  button.onclick = () => perform(label,work)
  return button
}
function badge(label, style) {
  const node = element('span',label)
  node.className = 'badge ' + style
  return node
}

async function refreshRooms(preferred = selectedRoom?.room_id) {
  clearExecution()
  const previous = selectedRoom?.room_id
  available = messages = questions = []
  $('attention').hidden = true
  show('attention','')
  $('attention').onclick = null
  $('board-editor').disabled = $('mapping-editor').disabled = $('pull-feishu-messages').disabled = true
  for (const name of ['room-list','needs-you','timeline','humans','room-agents','mentions','bridge-status','guests',
    'delivery','question-target','board-items','mapping-list','quote-watch'])
    $(name).replaceChildren()
  for (const name of ['bridge-retry','drift','bridge-check','bridge-fix','guest-post','outbound','fail-chat'])
    $(name).hidden = true
  selectedRoom = undefined
  $('composer').disabled = true
  show('room-title','房间协作')
  show('inbox-count','0')
  show('timeline',employee() ? '发布组织目录后，前往建房规划邀请成员。' : '请选择员工视角进入房间。')
  show('humans','请选择房间')
  if (!employee()) return
  const { data } = await request('/_demo/rooms')
  if (!data.mock && mock !== false) $('group-scope').value = 'none'
  mock = data.mock
  show('bridge-mode',mock ? ' · 飞书模拟' : ' · 飞书实时模式，建群与推送会调用真实接口')
  $('fail-chat').hidden = !mock
  selectedRoom = data.rooms.find(r => r.room_id === preferred) || data.rooms[0]
  available = data.rooms
  if (previous !== selectedRoom?.room_id) clearEditors()
  for (const r of available) rooms.set(r.business_no,r.room_id)
  const [inbox,mappings] = await Promise.all(['/v1/internal/inbox/needs-you',mappingPath].map(url => request(url)))
  renderInbox(inbox.data)
  renderMappings(mappings.data.mappings)
  if (!selectedRoom) return
  const { business_no, project_ref, owner_id, members } = selectedRoom
  show('room-title',business_no + ' · ' + project_ref)
  $('composer').disabled = false
  show('humans',owner_id + ' · 房主 / 显式派工')
  const humans = [owner_id]
  for (const m of members) {
    if (!m.agent) humans.push(m.owner)
    $(m.agent ? 'room-agents' : 'humans').append(element('div',m.agent ? m.agent + ' · 技术读取 / 责任人 ' + m.owner : m.owner + ' · 真人成员'))
  }
  for (const person of humans) $('question-target').append(element('option',person))
  for (const ref of new Set([...humans,...members.map(m => m.agent).filter(Boolean)])) {
    const chip = element('button','@' + ref,'mention-' + ref)
    chip.type = 'button'
    chip.onclick = () => {
      const box = $('compose')
      box.setRangeText('@' + ref + ' ',box.selectionStart,box.selectionEnd,'end')
      box.focus()
    }
    $('mentions').append(chip)
  }
  const [timeline,bridge,board] = await Promise.all(
    [roomPath() + '/messages',bridgePath(),roomPath() + '/whiteboard'].map(url => request(url)))
  renderTimeline(timeline.data)
  renderBridge(bridge.data)
  $('board-editor').disabled = false
  renderBoard(board.data.items)
  if (!$('execution-panel').hidden) await loadExecution()
}

function renderMappings(mappings) {
  const humans = selectedRoom ? [selectedRoom.owner_id,...selectedRoom.members.filter(m => !m.agent).map(m => m.owner)] : []
  $('mapping-editor').disabled = !['U01','U04'].includes(actor) && !available.some(r => r.owner_id === actor)
  const mapped = new Map(mappings.map(m => [m.user_id,m]))
  for (const user of new Set([...humans,...mapped.keys()])) {
    const m = mapped.get(user)
    $('mapping-list').append(element('div',[user,m?.display_name,m?.feishu_open_id || '未映射'].filter(Boolean).join(' · ')))
  }
}

async function openRoom(ref) {
  $('compose').value = ''
  setFilter('all')
  tab('collab')
  await refreshRooms(ref)
}

function renderInbox(inbox) {
  $('needs-you').replaceChildren()
  questions = inbox.open_questions
  renderRooms()
  const latest = questions.at(-1)
  $('attention').hidden = !latest
  const name = available.find(r => r.room_id === latest?.room_id)?.business_no
  show('attention',latest ? '需要你处理 · ' + questions.length + '　' + (name || latest.room_id) + '　' + latest.prompt : '')
  $('attention').onclick = () => perform('查看提问',() => focusQuestion(latest))
  const count = inbox.total
  if (inbox.checkpoints.length) {
    const label = '人工确认点 · ' + inbox.checkpoints.length + ' 项待处理'
    $('attention').hidden = false
    show('attention','需要你处理 · ' + count + '　' + label + '　查看待确认事项 →')
    $('attention').onclick = () => perform('查看人工确认点',() => openCheckpoints('pending'))
    $('needs-you').append(control(label,'inbox-checkpoints',() => openCheckpoints('pending')))
  }
  show('inbox-count',count)
  if (!count) show('needs-you','暂无待办')
  for (const q of questions) $('needs-you').append(control(q.prompt,'inbox-question',() => focusQuestion(q)))
  for (const seat of inbox.pending_seat_consents) $('needs-you').append(control(seat.business_no + ' · ' + seat.role_code,
    'inbox-seat',async () => {
      tab('room')
      await readPlan(seat.plan_id,await as('U04'))
      plan.business = seat.business_no
      $('room-business').value = seat.business_no
    }))
}

function renderTimeline(timeline) {
  $('timeline').replaceChildren()
  messages = timeline.messages
  for (const message of messages) {
    const question = !!message.meta.question_id, inbound = message.source_channel.startsWith('feishu')
    if (filter === 'all' || (filter === 'question' && question) || (filter === 'feishu' && inbound) ||
        (filter === 'discussion' && message.kind === 'discussion' && !question && !inbound) ||
        (filter === 'receipt' && message.kind === 'receipt')) renderMessage(message)
  }
  if (!$('timeline').children.length) show('timeline',filter === 'all' ? '暂无消息，开始第一条讨论吧。' : '暂无此类消息')
  $('timeline').scrollTop = $('timeline').scrollHeight
}

// The inbox is global. Poll timeline and shared progress only while visible.
async function pollRoom() {
  const room = selectedRoom, identity = bearer, previousRun = workflowRun, version = seq
  try {
    if (!identity || !employee() || document.hidden || form.inert) return
    const background = url => request(url,undefined,{ background:true })
    const [inbox,timeline,board,execution,run] = await Promise.all([
      background('/v1/internal/inbox/needs-you'),
      room && !$('collab').hidden && background(roomPath() + '/messages'),
      room && !$('whiteboard-panel').hidden && background(roomPath() + '/whiteboard'),
      room && !$('execution-panel').hidden && background(executionPath('execution-runs')),
      !$('view-workflows').hidden && workflowPaused(previousRun) &&
        background(workflowRunPath(previousRun.run_id))
    ])
    if (identity !== bearer || room !== selectedRoom || form.inert || version !== seq) return
    renderInbox(inbox.data)
    if (run && previousRun === workflowRun && !$('view-workflows').hidden &&
        (run.data.status !== previousRun.status || run.data.current_step_order !== previousRun.current_step_order))
      renderPipeline(run.data)
    if (board) renderBoard(board.data.items)
    if (execution && !$('execution-panel').hidden && !$('run-list').contains(document.activeElement))
      renderRuns(execution.data.runs)
    if (!timeline || $('collab').hidden ||
        [...$('timeline').querySelectorAll('input')].some(input => input.value || input === document.activeElement)) return
    if (timeline.data.messages.length !== messages.length) renderTimeline(timeline.data)
    show('reload','刷新动态')
  } catch {
    if (room === selectedRoom) show('reload','更新失败 · 重试')
  } finally {
    setTimeout(pollRoom,5000)
  }
}

function renderMessage(m) {
  const row = element('div','')
  row.className = 'note'
  const type = m.source_channel.startsWith('feishu') ? 'feishu' : m.sender_type
  const labels = { human:'真人',agent:'Agent',system:'系统委派回执',feishu:'飞书入站' }
  const label = type === 'feishu' && m.sender_type === 'agent' ? '飞书入站 · Agent' : labels[type]
  row.append(element('time',new Date(m.created_at).toLocaleTimeString()),badge(label,type),
    badge(labeledCode({ discussion:'讨论',receipt:'回执',approval:'审批',dispatch:'派工' },m.kind,'消息'),m.kind),element('span',m.sender_ref),element('p',m.body))
  if (m.meta.question_id && !m.meta.answer) {
    row.className += ' question'
    row.dataset.question = m.meta.question_id
    row.append(element('small','向 ' + m.mentions.join('、') + ' 提问'))
    const q = questions.find(q => q.question_id === m.meta.question_id)
    if (q) {
      const input = element('input','','answer')
      input.placeholder = '输入你的回答'
      row.append(input,control('提交回答','answer-submit',() => {
        if (!input.value.trim()) throw validationError('invalid_field','请先填写回答。')
        return updateRoom('/v1/internal/questions/' + q.question_id + '/answer',{ answer_text:input.value })
      }))
    }
  }
  $('timeline').append(row)
}

const syncLabels = { synced:'已同步',failed:'同步失败',drifted_paused:'成员变动，已暂停',none:'未桥接',pending:'等待同步' }
function renderBridge({ bridge, guests, outbox }) {
  if (!bridge) return show('bridge-status','此房间未启用飞书')
  const { group_scope, sync_status, push_paused } = bridge
  $('bridge-status').append(badge(labeledCode(syncLabels,sync_status,'同步状态'),sync_status),element('span',channelLabel(group_scope)),
    element('div',push_paused ? '推送暂停 · 请核对成员或重试建群' : '推送正常'))
  $('pull-feishu-messages').disabled = !bridge.chat_id || group_scope !== 'internal'
  if (group_scope !== 'internal') show('quote-watch','仅支持内部群，客户发言须经访客审核。')
  $('bridge-retry').hidden = !['failed','drifted_paused'].includes(sync_status)
  $('drift').hidden = !mock || !bridge.chat_id
  $('bridge-check').hidden = !bridge.chat_id
  $('bridge-fix').hidden = !mock || sync_status !== 'drifted_paused'
  $('guest-post').hidden = !mock || group_scope !== 'external_customer' || !bridge.chat_id
  $('outbound').hidden = !mock || group_scope !== 'external_customer'
  $('outbound').disabled = push_paused
  for (const guest of guests) {
    $('guests').append(element('div',guest.display_name + ' · ' + labeledCode({ pending_first_post:'待审核首次发言',approved:'已通过',blocked:'已阻止' },guest.approval_status,'访客状态')))
    if (guest.approval_status === 'pending_first_post') $('guests').append(control('批准访客','approve-guest',
      () => updateRoom(roomPath() + '/guests/' + guest.guest_id + '/approve',{})))
  }
  if (outbox.length) show('delivery',labeledCode({ sent:'已发送',failed:'发送失败' },outbox[0].status,'发送状态') + ' · ' + JSON.stringify(outbox[0].payload_redacted))
}

async function updateRoom(url, body, options) {
  await request(url,body,options)
  const status = lastStatus
  await refreshRooms()
  lastStatus = status
}
bind('reload',() => refreshRooms())
$('nav-collab').onclick = () => {
  tab('collab')
  return perform('刷新动态',() => refreshRooms())
}
$('mode').onchange = () => {
  const dispatch = value('mode') === 'dispatch'
  $('target-label').hidden = value('mode') !== 'question'
  $('dispatch-note').hidden = !dispatch
  for (const b of $('modes').children) b.setAttribute('aria-pressed',String(b.id === 'mode-' + value('mode')))
  show('mode-hint',dispatch ? '提交后创建工作单。' : value('mode') === 'question'
    ? '进入回答人的待办，不触发审批。' : '讨论和 @ 提及不会派工或计票。')
  $('compose').placeholder = dispatch ? '输入工作单引用' : '输入消息，@ 提及不会自动派工'
  show('send',dispatch ? '确认派工' : value('mode') === 'question' ? '提交问题' : '发送')
}
bind('send',async () => {
  const text = value('compose')
  if (!text) throw validationError('invalid_field','请先填写内容')
  if (value('mode') === 'question') {
    await updateRoom(roomPath() + '/questions',{ prompt:text,target_person_id:value('question-target') })
  } else if (value('mode') === 'dispatch') {
    const { room_id, business_no, owner_id } = selectedRoom
    if (actor !== owner_id) return '仅房主可派工'
    const url = '/v1/rooms/' + room_id
    const { etag } = await request(url)
    await updateRoom(url + '/work-orders',{ business_no,version_no:Number(value('task-version')),
      tasks:[{ key:'review',needs:[],agent_ref:'worker-1',input_refs:[text] }] },{ etag })
  } else await updateRoom(roomPath() + '/messages',{ body:text,client_msg_id:id() })
  $('compose').value = ''
})
const fault = action => request('/_demo/feishu/fault',{ action,room_id:selectedRoom?.room_id })
bind('fail-chat',async () => { await fault('failNextCreateChat') })
bind('drift',async () => { await fault('injectDriftMembers') })
bind('bridge-retry',() => updateRoom(bridgePath() + '/retry',{}))
bind('bridge-check',() => updateRoom(bridgePath() + '/reconcile',{}))
bind('bridge-fix',async () => {
  await fault('clearDriftMembers')
  await updateRoom(bridgePath() + '/reconcile',{})
})
bind('guest-post',() => updateRoom('/v1/internal/feishu/events',{
  room_id:selectedRoom.room_id,external_event_id:id(),sender_open_id:'visitor',sender_name:'客户代表',
  company_label:'客户企业',is_external_guest:true,text:'请确认交付日期。'
}))
bind('outbound',() => updateRoom(bridgePath() + '/outbound',{
  message_kind:'discussion',text:'交付计划已确认',payload:{ cost_fen:100,details:{ margin_rate:15,oa_instance:'demo' } }
}))
function renderRooms() {
  $('room-list').replaceChildren()
  const term = value('room-search').toLowerCase()
  for (const r of available) {
    const name = r.project_ref + ' / ' + r.business_no
    if (!name.toLowerCase().includes(term)) continue
    const button = control(name,'room-' + r.business_no,() => openRoom(r.room_id))
    button.setAttribute('aria-current',String(r === selectedRoom))
    const state = r.sync_status || 'none'
    const dot = element('span','')
    dot.className = 'dot ' + state
    dot.title = '飞书 · ' + (syncLabels[state] || '等待同步')
    dot.setAttribute('aria-label',dot.title)
    button.prepend(dot)
    button.append(badge(questions.filter(q => q.room_id === r.room_id).length,'pending'))
    $('room-list').append(button)
  }
  if (!$('room-list').children.length) show('room-list',term ? '无匹配房间' : '暂无房间')
}
$('room-search').oninput = renderRooms

async function focusQuestion(q) {
  $('room-search').value = ''
  await openRoom(q.room_id)
  requestAnimationFrame(() => {
    const row = [...$('timeline').children].find(node => node.dataset.question === q.question_id)
    row?.scrollIntoView({ block:'center' })
    row?.querySelector('input')?.focus()
  })
}

function setFilter(type) {
  filter = type
  for (const b of $('filters').children) b.setAttribute('aria-pressed',String(b.id === 'filter-' + type))
  renderTimeline({ messages })
}
for (const b of $('filters').children) b.onclick = () => setFilter(b.id.slice(7))
for (const b of $('modes').children) b.onclick = () => {
  $('mode').value = b.id.slice(5)
  $('mode').onchange()
}
function editBoard(item) {
  $('board-key').value = item.item_key || ''
  $('board-title').value = item.title || ''
  $('board-status').value = item.status || 'in_progress'
  $('board-owner').value = item.owner_user_id || ''
  $('board-evidence').value = item.evidence_ref || ''
  $('board-unblocks').value = item.unblocks || ''
  $('board-archived').checked = !!item.archived
}
function clearEditors() {
  editBoard({})
  for (const field of ['mapping-user','mapping-name','mapping-open']) $(field).value = ''
}
function renderBoard(items) {
  const list = $('board-items')
  list.replaceChildren()
  for (const { value:status,text } of $('board-status').options) {
    const group = items.filter(i => i.status === status)
    list.append(badge(text + ' · ' + group.length,status))
    for (const item of group) {
      const card = element('button','', 'board-item-' + item.item_key)
      card.type = 'button'
      card.append(element('div',(item.archived ? '已归档 · ' : '') + item.item_key + ' · ' + item.title),
        element('small',[item.owner_user_id,item.evidence_ref,item.unblocks && '解除 ' + item.unblocks,
          item.updated_by + ' 更新'].filter(Boolean).join(' / ')))
      card.onclick = () => { editBoard(item); $('board-title').focus() }
      list.append(card)
    }
  }
}
bind('board-save',async () => {
  const key = value('board-key'), title = value('board-title')
  if (!key || !title) throw validationError('invalid_field','请填写条目编号和标题')
  await updateRoom(roomPath() + '/whiteboard/' + encodeURIComponent(key),{
    title,status:value('board-status'),owner_user_id:value('board-owner') || null,
    evidence_ref:value('board-evidence') || null,unblocks:value('board-unblocks') || null,
    archived:$('board-archived').checked
  },{ method:'PUT' })
  editBoard({})
})
bind('mapping-save',async () => {
  await updateRoom(mappingPath,{ user_id:value('mapping-user'),feishu_open_id:value('mapping-open'),
    display_name:value('mapping-name') || null },{ method:'PUT' })
})
bind('pull-feishu-messages',async () => {
  const { data } = await request(bridgePath() + '/pull-messages',{})
  const summary = data.quote_watch_summary
  renderTimeline((await request(roomPath() + '/messages')).data)
  const watch = $('quote-watch')
  watch.replaceChildren(element('strong','报价盯盘 · 只读 · ' + summary.matched_count + ' 条'),
    element('div',summary.keywords.join(' / ')))
  for (const item of summary.items) watch.append(element('p',item.sender_ref + ' · ' + item.excerpt))
  return '新增 ' + data.inserted_count + ' 条，去重 ' + data.deduplicated_count + ' 条'
})
const executionPath = name => '/v1/rooms/' + selectedRoom.room_id + '/' + name
const devicePath = '/v1/executor-devices', budgetPath = '/v1/budget-quotas'
const executionLists = ['quota-list','device-list','run-list','file-list','tool-list','run-device']
function clearExecution() {
  $('execution-controls').disabled = true
  show('execution-room','请选择房间')
  for (const name of executionLists) $(name).replaceChildren()
  for (const input of $('execution-controls').querySelectorAll('input')) input.value = input.defaultValue
  for (const details of $('execution-controls').querySelectorAll('details')) details.open = false
}

function entry(list, ...children) {
  const node = element('div','')
  node.className = 'entry'
  node.append(...children)
  $(list).append(node)
  return node
}

function line(text, ...children) {
  const node = element('div',''), title = element('span',text)
  node.className = 'row'
  title.className = 'grow'
  node.append(title,...children)
  return node
}

function progress(label, used, limit) {
  const bar = element('progress','')
  bar.max = limit || 1
  bar.value = limit ? Math.min(limit,used) : 0
  bar.setAttribute('aria-label',label)
  return bar
}

function renderQuotas(quotas) {
  const labels = { normal:'正常',warning:'预警',exceeded:'超限' }
  for (const q of quotas) {
    const scope = q.room_id ? '房间' : '租户'
    const node = entry('quota-list',line(scope + (q.hard_cap_enabled ? ' · 硬上限开启' : ' · 仅提醒'),
      badge(labels[q.status],q.status === 'exceeded' ? 'blocked' : q.status === 'normal' ? 'ready' : 'warning')),
    element('small',money(q.used_cost_fen) + ' / ' + (q.monthly_budget_fen ? money(q.monthly_budget_fen) : '不限')),
    progress(scope + '预算',q.used_cost_fen,q.monthly_budget_fen),
    element('small',q.used_tokens + ' / ' + (q.token_limit || '不限') + ' Token'),
    progress(scope + ' Token',q.used_tokens,q.token_limit))
    node.classList.add(q.status)
  }
  const room = quotas.find(q => q.room_id)
  if (!room) entry('quota-list','本房间未设置额度')
  $('quota-budget').value = yuan(room?.monthly_budget_fen ?? 0)
  $('quota-tokens').value = room?.token_limit ?? 0
  $('quota-cost').value = $('quota-cost').dataset.saved = yuan(room?.used_cost_fen ?? 0)
  $('quota-used').value = $('quota-used').dataset.saved = String(room?.used_tokens ?? 0)
  $('quota-warn').value = room?.warn_threshold_pct ?? 80
  $('quota-cap').checked = room?.hard_cap_enabled ?? true
}

async function changeExecution(url, body = {}, method = 'POST') {
  await request(url,body,{ method })
  await loadExecution()
}

function actionButton(label, name, url, body) {
  return control(label,name,() => changeExecution(url,body))
}

function renderExecution(devices, runs) {
  for (const device of devices) {
    const url = devicePath + '/' + device.device_id
    const row = line(device.display_name,badge(modeLabel(device.cli_adapter),''))
    if (device.status === 'online') {
      const option = element('option',device.display_name + ' · ' + modeLabel(device.cli_adapter))
      option.value = device.device_id
      $('run-device').append(option)
    }
    if (device.status !== 'revoked' && device.owner_person_id === actor)
      row.append(actionButton('心跳','device-heartbeat',url + '/heartbeat'),
        actionButton('撤销','device-revoke',url + '/revoke'))
    const status = { online:'在线',offline:'离线',revoked:'已撤销' }[device.status]
    entry('device-list',row,element('small',status + ' · 上次心跳 ' + new Date(device.last_heartbeat_at).toLocaleString()))
  }
  $('run-create').disabled = !$('run-device').options.length
  renderRuns(runs)
}

function renderRuns(runs) {
  $('run-list').replaceChildren()
  const statuses = { running:'执行中',queued:'排队中',stopped:'已停止',succeeded:'已完成',failed:'失败' }
  for (const run of runs) {
    const url = executionPath('execution-runs/') + run.run_id
    const active = ['running','queued'].includes(run.status)
    const row = line(run.prompt_summary + ' · ' + run.progress_pct + '%',badge(statuses[run.status],active ? 'ready' : ''))
    if (active) row.append(actionButton('停止','run-stop',url + '/stop'))
    else if ([...$('run-device').options].some(option => option.value === run.device_id))
      row.append(actionButton('重试','run-retry',url + '/retry'))
    entry('run-list',row,progress(run.prompt_summary,run.progress_pct,100),
      element('small',modeLabel(run.cli_adapter) + ' · ' + run.output_excerpt))
  }
}

function renderGrants(files, tools) {
  for (const file of files) {
    const row = line(file.file_name,badge(file.status === 'active' ? '有效' : '已撤销',''))
    if (file.status === 'active') row.append(actionButton('撤销','file-revoke',
      executionPath('file-grants/') + file.grant_id + '/revoke'))
    entry('file-list',row,element('small',file.path_scope + ' · ' + file.granted_to_principal +
      (file.access_level === 'read' ? ' · 读取' : ' · 写入')))
  }
  for (const tool of tools) {
    const url = executionPath('tool-grants/') + tool.tool_grant_id
    const label = { pending:'待批准',approved:'已批准',consumed:'已执行',rejected:'已拒绝' }[tool.status]
    const acceptance = { pending:'待验收',accepted:'已验收',rejected:'已退回' }[tool.acceptance_status]
    const row = line(tool.tool_name + ' · ' + tool.target_principal,badge(acceptance || label,''))
    const node = entry('tool-list',row,element('small',tool.action_scope))
    if (tool.status === 'pending') row.append(
      actionButton('批准','tool-approve',url + '/decision',{ decision:'approved' }),
      actionButton('拒绝','tool-reject',url + '/decision',{ decision:'rejected' }))
    if (tool.status === 'approved') {
      const input = element('input','','deliverable')
      input.placeholder = '成果摘要'
      input.setAttribute('aria-label','成果摘要')
      node.append(input,control('标记已执行 / 提交成果','tool-consume',() => {
        if (!input.value.trim()) throw validationError('invalid_field','请填写成果摘要。')
        return changeExecution(url + '/consume',{ deliverable_summary:input.value })
      }))
    }
    if (tool.deliverable_summary) node.append(element('small',tool.deliverable_summary))
    if (tool.acceptance_status === 'pending') row.append(
      actionButton('成果验收','tool-accept',url + '/accept',{ acceptance_status:'accepted' }),
      actionButton('退回','tool-return',url + '/accept',{ acceptance_status:'rejected' }))
  }
}

async function loadExecution() {
  if (!selectedRoom) return '请选择房间'
  const status = lastStatus
  const [quota,devices,runs,files,tools] = await Promise.all([budgetPath + '?room_id=' + selectedRoom.room_id,
    devicePath,executionPath('execution-runs'),executionPath('file-grants'),executionPath('tool-grants')]
    .map(url => request(url)))
  const previous = value('run-device')
  for (const name of executionLists) $(name).replaceChildren()
  $('execution-controls').disabled = false
  show('execution-room',selectedRoom.business_no + ' · 授权与执行')
  renderQuotas(quota.data.quotas)
  renderExecution(devices.data.devices,runs.data.runs)
  if (devices.data.devices.some(d => d.device_id === previous && d.status === 'online')) $('run-device').value = previous
  renderGrants(files.data.grants,tools.data.grants)
  if (status) lastStatus = status
}

bind('right-tab-execution',async () => {
  rightTab('execution')
  $('execution-panel').closest('aside').scrollTop = 0
  return loadExecution()
})
bind('execution-refresh',loadExecution)
// Keep usage accrued after the last refresh unless the operator explicitly edits it.
const editedUsage = name => value(name) === $(name).dataset.saved ? undefined :
  name === 'quota-cost' ? amountFen(name) : Number(value(name))
bind('quota-save',() => changeExecution(budgetPath,{ room_id:selectedRoom.room_id,
  monthly_budget_fen:amountFen('quota-budget','invalid_budget'),used_cost_fen:editedUsage('quota-cost'),
  token_limit:Number(value('quota-tokens')),used_tokens:editedUsage('quota-used'),
  warn_threshold_pct:Number(value('quota-warn')),hard_cap_enabled:$('quota-cap').checked },'PUT'))
bind('device-create',() => changeExecution(devicePath,{ display_name:value('device-name'),cli_adapter:value('device-adapter') }))
bind('run-create',() => changeExecution(executionPath('execution-runs'),{ device_id:value('run-device'),
  prompt_summary:value('run-prompt'),estimated_cost_fen:amountFen('run-cost'),estimated_tokens:Number(value('run-tokens')) }))
bind('file-create',() => changeExecution(executionPath('file-grants'),{ file_name:value('file-name'),
  path_scope:value('file-path'),access_level:value('file-access'),granted_to_principal:value('file-principal') }))
bind('tool-create',() => changeExecution(executionPath('tool-grants'),{ tool_name:value('tool-name'),
  action_scope:value('tool-scope'),target_principal:value('tool-principal') }))


const channelNames = { dingtalk:'钉钉',dingtalk_webhook:'钉钉群机器人',feishu:'飞书',wecom:'企业微信',
  wecom_webhook:'企业微信群机器人',wechat_kf:'微信客服',wechat_service_account:'微信服务号 / 公众号',
  paperclip:'Paperclip',oa:'OA',ledger:'台账',cli_bridge:'CLI 桥接',mcp:'MCP 连接器' }
const agentStates = { active:'运行中',paused:'已暂停',terminated:'已停用' }
const healthLabels = { mock_ready:'模拟就绪',connected:'已连接',disconnected:'未连接',degraded:'降级',
  live_configured:'实时配置完成',missing_env_credentials:'缺少服务端凭据' }
const modes = { controlled_mock:'受控模拟',stdio_disabled:'已禁用标准输入输出',http_mock:'模拟 HTTP',
  mock_cli:'模拟命令行',paperclip_http:'Paperclip 接口',codex:'Codex',claude_code:'Claude Code',openclaw:'OpenClaw' }
const boundaryActions = { allow:'符合密级上限，放行',redact:'敏感字段已脱敏',block:'超过密级上限，阻断',
  passed:'已放行',redacted:'已脱敏',blocked:'已阻断' }
const channelLabels = { ...channelNames,internal:'内部通道',external_customer:'外部客户群',workflow:'业务流程' }
const labeledCode = (labels,code,fallback) => code ?
  (Object.hasOwn(labels,code) ? labels[code] : fallback) + '（' + code + '）' : '—'
const modeLabel = mode => labeledCode(modes,mode,'执行方式')
const channelLabel = channel => labeledCode(channelLabels,channel,'自定义通道')
const boundaryActionLabel = action => labeledCode(boundaryActions,action,'边界处理')
const studioPath = view => '/v1/internal/' + view

async function loadStudio(view, background = false) {
  const { data } = await request(studioPath(view),undefined,{ background })
  if (view === 'agents') renderAgents(data)
  else {
    const readiness = await request(studioPath('connectors/readiness'),undefined,{ background:true })
    renderConnectors(data,readiness.data)
    $('bundle-panel').hidden = !employee() || !data.can_manage
    if (!$('bundle-panel').hidden) await loadBundleLogs()
  }
  return data.can_manage ? '' : '只读视角 · 请由目录管理员或复核人管理'
}
for (const view of ['agents','connectors']) {
  bind('nav-' + view,() => {
    tab(view)
    show('dispatch-preview','')
    return loadStudio(view)
  })
}

async function studioChange(view, suffix, body, method) {
  const { data } = await request(studioPath(view) + suffix,body,{ method })
  await loadStudio(view,true)
  return data
}

function renderAgents({ agents,org_tree,summary,can_manage }) {
  $('agent-editor').disabled = !can_manage
  show('agent-summary',summary.active + ' / ' + summary.total + ' 运行中　月预算 ' + money(summary.total_monthly_budget_fen))
  const names = new Map(agents.map(a => [a.agent_id,a.display_name]))
  $('agent-parent').replaceChildren(option('无 · 顶层',''),...agents.map(a => option(a.display_name,a.agent_id)))
  show('agent-list',agents.length ? '' : '尚未创建 Agent')
  function branch(nodes) {
    const list = element('ul','')
    for (const node of nodes) {
      const item = element('li',node.display_name + ' · ' + node.role_title)
      item.append(badge(agentStates[node.status],node.status === 'active' ? 'ready' : 'warning'))
      if (node.children.length) item.append(branch(node.children))
      list.append(item)
    }
    return list
  }
  $('agent-tree').replaceChildren(branch(org_tree))
  for (const a of agents) {
    const card = element('div','','agent-card-' + a.agent_key)
    card.className = 'studio-card'
    card.append(element('strong',a.display_name),badge(modeLabel(a.adapter_type),'agent'),
      badge(agentStates[a.status],a.status === 'active' ? 'ready' : 'warning'),
      element('p',a.agent_key + ' · ' + a.role_title + '　汇报给 ' + (names.get(a.reports_to_agent_id) ?? '无（顶层）')),
      element('div','月预算 ' + money(a.monthly_budget_fen) + '　已用 ' + money(a.spent_month_fen)))
    if (a.last_heartbeat_at) card.append(element('small','上次模拟心跳 ' + new Date(a.last_heartbeat_at).toLocaleString()))
    const controls = element('div','')
    controls.className = 'row'
    const path = '/' + a.agent_id
    function transition(label,status) {
      controls.append(control(label,'agent-' + status + '-' + a.agent_key,async () => {
        await studioChange('agents',path,{ status },'PATCH')
        return agentStates[status]
      }))
    }
    if (a.status !== 'terminated') {
      if (a.status === 'active') transition('暂停','paused')
      else transition('恢复','active')
      transition('停用','terminated')
    }
    controls.append(control('测试心跳','agent-heartbeat-' + a.agent_key,async () => {
      const result = await studioChange('agents',path + '/heartbeat',{})
      return result.healthy ? '模拟心跳正常' : '模拟心跳 · ' + agentStates[result.status]
    }))
    if (can_manage) {
      const edit = element('button','编辑','agent-edit-' + a.agent_key)
      edit.type = 'button'
      edit.onclick = () => {
        controls.hidden = true
        const editor = element('div','')
        editor.className = 'row agent-settings'
        const amount = element('input','','agent-budget-' + a.agent_key)
        amount.id = 'agent-monthly-' + a.agent_id
        amount.type = 'number'
        amount.inputMode = 'decimal'
        amount.min = '0'
        amount.step = '0.01'
        amount.required = true
        amount.value = yuan(a.monthly_budget_fen)
        const parent = element('select','','agent-parent-' + a.agent_key)
        parent.append(option('无 · 顶层',''),...agents.filter(other => other.agent_id !== a.agent_id)
          .map(other => option(other.display_name,other.agent_id)))
        parent.value = a.reports_to_agent_id || ''
        for (const [text,input] of [['月预算（元，0 表示不限）',amount],['汇报上级',parent]]) {
          const label = element('label',text)
          label.append(input)
          editor.append(label)
        }
        const save = control('保存','agent-save-' + a.agent_key,async () => {
          const saved = await studioChange('agents',path,{ monthly_budget_fen:amountFen(amount.id,'invalid_budget'),
            reports_to_agent_id:parent.value || null },'PATCH')
          return saved.display_name + ' · 月预算 ' + money(saved.monthly_budget_fen)
        })
        save.className = 'primary'
        const cancel = element('button','取消','agent-cancel-' + a.agent_key)
        cancel.type = 'button'
        cancel.onclick = () => {
          editor.remove()
          controls.hidden = false
          edit.focus()
        }
        editor.append(save,cancel)
        card.append(editor)
        amount.focus()
      }
      controls.prepend(edit)
      card.append(controls)
    }
    $('agent-list').append(card)
  }
}

bind('agent-create',async () => {
  const monthly_budget_fen = amountFen('agent-budget','invalid_budget')
  requireFields('agent-key','agent-name','agent-role')
  const agent = await studioChange('agents','',{
    agent_key:value('agent-key'),display_name:value('agent-name'),role_title:value('agent-role'),
    reports_to_agent_id:value('agent-parent') || null,adapter_type:value('agent-adapter'),
    system_prompt:value('agent-prompt'),monthly_budget_fen,
    permission_profile:{ read_scope:value('agent-read'),write_scope:value('agent-write'),
      tool_grants:value('agent-tools').split(/[,，]/).map(s => s.trim()).filter(Boolean) }
  })
  for (const node of $('agent-editor').querySelectorAll('input,textarea')) node.value = node.defaultValue
  return agent.display_name
})

// The sample send is fixed. Keep only the intercepted ID until the requester
// explicitly retries, scoped to that actor, tenant and connector.
const pendingDispatches = new Map()
async function sendSample(c) {
  const ref = JSON.stringify([tenant,actor,c.connector_id])
  const checkpoint_id = pendingDispatches.get(ref)
  if (checkpoint_id) {
    const { data } = await request(studioPath('checkpoints'))
    const review = data.checkpoints.find(row => row.checkpoint_id === checkpoint_id)
    if (review?.status === 'pending') {
      await openCheckpoints('pending')
      return '尚未分发 · 请先完成确认'
    }
    if (review?.status !== 'approved') {
      pendingDispatches.delete(ref)
      return '原确认点未通过，本次没有分发。再次点击可重新申请。'
    }
  }
  try {
    const result = await studioChange('connectors','/' + c.connector_id + '/dispatch',{
      explicit_level:'L1_PUBLIC',checkpoint_id,
      payload:{ tool:c.connector_type === 'mcp' ? c.config_safe.allowed_tools[0] : undefined,text:'协作进度更新',
        quote:{ cost_fen:100,internal_cost:50,margin_rate:1,oa_instance:'demo' } }
    })
    pendingDispatches.delete(ref)
    json('dispatch-preview',result)
    return '模拟完成 · 已脱敏 ' + result.redacted_fields.length + ' 个字段'
  } catch (error) {
    if (error.code === 'CHECKPOINT_REQUIRED') {
      pendingDispatches.set(ref,error.checkpoint_id)
      show('dispatch-preview','已暂停分发。确认通过后，再次点击“模拟安全分发”即可重试。')
      await refreshGovernance(false)
    }
    throw error
  }
}

const connectorGroups = {
  cn_im:'国内 IM 四大通道（飞书 / 钉钉 / 企业微信 / 微信合规机器人）',
  business_tools:'业务与工具（Paperclip / OA / MCP / 账本）'
}
function renderConnectors({ connectors,supported_types,can_manage },readiness) {
  $('connector-editor').disabled = !can_manage
  show('connector-summary',connectors.length + ' 个已登记 · ' + supported_types.length + ' 种接入渠道 · 密级标识为默认出站上限')
  const select = $('connector-type'), previous = select.value
  select.replaceChildren(...supported_types.map(type => {
    const item = option(channelNames[type],type)
    if (readiness.cn_im.some(entry => entry.connector_type === type)) item.dataset.im = 'true'
    return item
  }))
  if (previous) select.value = previous
  select.onchange()
  $('connector-grid').replaceChildren()
  for (const [group,label] of Object.entries(connectorGroups)) {
    const section = element('section','',group)
    const matrix = element('div',''), cards = element('div','')
    matrix.className = 'readiness-matrix'
    cards.className = 'connector-instances'
    section.append(element('h2',label),matrix,cards)
    for (const entry of readiness[group]) {
      const type = entry.connector_type
      const row = element('div','','readiness-' + type)
      const platform = element('strong',channelNames[type])
      platform.title = entry.platform_label + ' · ' + type
      const state = badge(healthLabels[entry.readiness],entry.readiness === 'missing_env_credentials' ? 'warning' : 'ready')
      state.title = healthLabels[entry.readiness] + '（' + entry.readiness + '） · 已登记 ' + entry.configured_count + ' · 实时 ' + entry.live_count + ' · 模拟 ' + entry.mock_count
      row.append(platform,element('span',entry.compliance_mode),levelBadge(entry.default_max_data_level,true),state)
      if (can_manage) {
        const setup = element('button','配置')
        setup.type = 'button'
        setup.setAttribute('aria-label','配置' + channelNames[type])
        setup.onclick = () => {
          $('connector-wizard').open = true
          select.value = type
          select.onchange()
          $('connector-key').focus()
        }
        row.append(setup)
      }
      matrix.append(row)
      for (const c of connectors.filter(c => c.connector_type === type))
        cards.append(connectorCard(c,can_manage))
    }
    $('connector-grid').append(section)
  }
}

function connectorCard(c,canManage) {
  const type = c.connector_type, live = c.mode === 'live'
  const card = element('div','')
  card.className = 'studio-card'
  const health = healthLabels[c.health_status]
  card.append(element('strong',c.display_name),
    badge(live ? '实时 · ' + health : health,live && c.health_status !== 'connected' ? 'warning' : 'ready'),
    element('p',channelNames[type] + ' · ' + c.connector_key),
    badge('默认脱敏 · ' + c.redaction_policy.strip_fields.join(' / '),'policy'))
  if (type === 'mcp') renderMcp(card,c)
  if (c.last_checked_at) card.append(element('small','最近测试 ' + new Date(c.last_checked_at).toLocaleString()))
  if (canManage) {
    const actions = element('div','')
    actions.className = 'row'
    actions.append(control('连通性测试','connector-test-' + c.connector_key,async () => {
      const result = await studioChange('connectors','/' + c.connector_id + '/test',{})
      return channelNames[type] + ' · ' + healthLabels[result.health_status]
    }))
    if (!live && (type !== 'mcp' || c.config_safe.allowed_tools.length))
      actions.append(control('模拟安全分发','connector-send-' + c.connector_key,() => sendSample(c)))
    card.append(actions)
  }
  return card
}

const bundlePath = studioPath('solution-bundle/')
const bundleSections = { agents:'Agents',skills:'技能',data_classifications:'分类',checkpoint_rules:'规则',
  workflows:'流程',connector_skeletons:'连接器' }

function clearBundle() {
  const link = $('bundle-download')
  if (link.href) URL.revokeObjectURL(link.href)
  link.removeAttribute('href')
  link.hidden = $('bundle-panel').hidden = true
  $('bundle-input').value = ''
  for (const name of ['bundle-preview','bundle-counts','bundle-logs','bundle-result']) $(name).replaceChildren()
}

async function loadBundleLogs() {
  const { data } = await request(bundlePath + 'logs',undefined,{ background:true })
  const labels = { export:'导出',import_dry_run:'干跑预览',import_apply:'导入应用' }
  show('bundle-logs',data.logs.length ? '' : '暂无操作记录')
  for (const log of data.logs.slice(0,5)) {
    const item = element('li','')
    item.append(badge(labels[log.action],'neutral'),element('time',new Date(log.created_at).toLocaleString()),
      element('small',log.actor + ' · ' + log.bundle_sha256.slice(0,12)))
    $('bundle-logs').append(item)
  }
}

bind('bundle-export',async () => {
  const { data } = await request(bundlePath + 'export')
  const link = $('bundle-download')
  if (link.href) URL.revokeObjectURL(link.href)
  json('bundle-preview',data)
  link.href = URL.createObjectURL(new Blob([$('bundle-preview').textContent],{ type:'application/json' }))
  link.hidden = false
  $('bundle-counts').replaceChildren(...Object.entries(bundleSections)
    .map(([key,label]) => badge(label + ' ' + data[key].length,'ready')))
  await loadBundleLogs()
  return '已生成无密钥 JSON'
})

$('bundle-input').oninput = () => show('bundle-result','')
async function importBundle(dry_run) {
  let bundle
  show('bundle-result','')
  try { bundle = JSON.parse(value('bundle-input')) }
  catch { throw validationError('invalid_json','请粘贴有效的方案包 JSON') }
  let data
  try { data = (await request(bundlePath + 'import',{ bundle,dry_run })).data }
  catch (error) {
    if (error.code === 'secret_field_forbidden') $('bundle-input').value = ''
    throw error
  }
  const counts = dry_run ? data.preview : data.counts
  const summary = Object.entries(bundleSections).map(([key,label]) => {
    const count = counts[key]
    return element('div',label + ' · ' + (dry_run ? '新增 ' + count.create + ' / 更新 ' + count.update : count))
  })
  $('bundle-result').replaceChildren(element('strong',dry_run ? '干跑预览 · 尚未应用' : '已应用'),...summary)
  if (dry_run) await loadBundleLogs()
  else await loadStudio('connectors',true)
}
bind('bundle-dry-run',() => importBundle(true))
bind('bundle-apply',() => importBundle(false))

bind('connector-create',async () => {
  const mcp = value('connector-type') === 'mcp'
  const config_safe = mcp ? { allowed_tools:splitFields('mcp-tools'),max_data_level:value('mcp-level'),
    transport_mode:value('mcp-transport') } : { group_scope_policy:value('connector-scope') }
  for (const input of $('connector-editor').querySelectorAll('[data-im-type] input:required')) {
    const destination = input.value.trim()
    if (!destination) throw validationError('missing_destination','请填写' + input.closest('label').textContent)
    if (input.name === 'agent_id' && (!/^[1-9]\d*$/.test(destination) || !Number.isSafeInteger(Number(destination))))
      throw validationError('invalid_agent_id','企业微信应用编号须为安全范围内的正整数')
    config_safe[input.name] = input.name === 'agent_id' ? Number(destination) : destination
  }
  for (const [name,key] of [['app','app_id'],['corp','corp_id'],['endpoint','endpoint_url']]) {
    if ($('connector-' + name).closest('label').hidden) continue
    const input = value('connector-' + name)
    if (name === 'endpoint' && input) {
      let url
      try { url = new URL(input) } catch { /* Invalid addresses are handled below. */ }
      if (!url || !['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        $('connector-endpoint').value = ''
        throw validationError('invalid_endpoint')
      }
    }
    if (input) config_safe[key] = input
  }
  requireFields('connector-key','connector-name')
  const result = await studioChange('connectors','',{ connector_key:value('connector-key'),
    connector_type:value('connector-type'),display_name:value('connector-name'),mode:value('connector-mode'),config_safe })
  for (const input of $('connector-editor').querySelectorAll('input')) input.value = ''
  $('connector-wizard').open = false
  return result.display_name
})

const levelNames = { L1_PUBLIC:'公开',L2_INTERNAL:'内部',L3_CONFIDENTIAL:'机密',L4_SECRET_ISOLATED:'绝密隔离' }
const tierNames = { G0_AUTO:'自动放行',G1_LIGHT_CONFIRM:'轻确认',G2_STRICT_SOD:'职责分离' }
const checkpointStates = { pending:'待确认',auto_passed:'已自动放行',approved:'已通过',rejected:'已驳回',expired:'已过期' }
const splitFields = key => value(key).split(/[,，]/).map(s => s.trim()).filter(Boolean)
const levelBadge = (level,compact = false) => badge(levelChoices[level] + (compact ? '' : '（' + level + '）'),level.slice(0,2))
const tierBadge = tier => badge(tierNames[tier] + '（' + tier + '）',tier.slice(0,2))
function actionLabel(action) {
  if (!/^[a-z][\w:.-]*$/i.test(action)) return action
  const [kind,ref] = action.split(':')
  const labels = { connector_dispatch:'连接器分发',workflow_node:'流程节点',workflow_budget:'预算审批',
    release_quote:'发出报价',register_quote:'登记报价' }
  const label = Object.hasOwn(labels,kind) ? labels[kind] : '自定义动作'
  const channel = kind === 'connector_dispatch' && Object.hasOwn(channelNames,ref) && channelNames[ref]
  return label + (channel ? ' · ' + channel : '') + '（' + action + '）'
}
function option(text,value) {
  const node = element('option',text)
  node.value = value
  return node
}
function choices(key, labels, placeholder) {
  const select = $(key), previous = select.value
  select.replaceChildren(...Object.entries(labels).map(([code,label]) => option(label,code)))
  if (placeholder) select.prepend(option(placeholder,''))
  if (Object.hasOwn(labels,previous) || placeholder) select.value = Object.hasOwn(labels,previous) ? previous : ''
}
for (const [code,label] of Object.entries(levelNames)) $('level-key').append(badge(code.slice(0,2) + ' ' + label,code.slice(0,2)))
const levelChoices = Object.fromEntries(Object.entries(levelNames).map(([k,v]) => [k,k.slice(0,2) + ' · ' + v]))
for (const key of ['boundary-in','boundary-out','mcp-level','skill-level']) {
  choices(key,levelChoices)
  $(key).options[1].defaultSelected = true
}
const tierChoices = Object.fromEntries(Object.entries(tierNames).map(([k,v]) => [k,k.slice(0,2) + ' · ' + v]))
choices('checkpoint-tier',tierChoices)
choices('checkpoint-status',checkpointStates,'全部状态')
choices('checkpoint-risk',tierChoices,'全部风险')
$('checkpoint-tier').options[1].defaultSelected = true
choices('classification-level',levelChoices)
choices('rule-tier',tierChoices)
choices('skill-tier',tierChoices)
$('skill-tier').options[1].defaultSelected = true
$('classification-level').options[2].defaultSelected = true
$('rule-tier').options[1].defaultSelected = true
$('checkpoint-tier').onchange = () => { $('checkpoint-oa').hidden = value('checkpoint-tier') !== 'G2_STRICT_SOD' }
$('classification-strategy').onchange = () => {
  $('classification-replacement').disabled = value('classification-strategy') !== 'placeholder'
}

$('connector-mode').onchange = $('connector-type').onchange = () => {
  const mcp = value('connector-type') === 'mcp'
  if (mcp) $('connector-mode').value = 'mock'
  $('connector-mode').disabled = mcp
  for (const label of document.querySelectorAll('.mcp-only')) label.hidden = !mcp
  const im = $('connector-type').selectedOptions[0]?.dataset.im === 'true'
  $('connector-scope').closest('label').hidden = mcp
  for (const name of ['app','corp','endpoint']) $('connector-' + name).closest('label').hidden = mcp || im
  for (const label of $('connector-editor').querySelectorAll('[data-im-type]')) {
    const input = label.querySelector('input')
    label.hidden = value('connector-mode') !== 'live' || label.dataset.imType !== value('connector-type')
    input.required = !label.hidden
    if (label.hidden) input.value = ''
  }
}
function renderMcp(card,c) {
  const config = c.config_safe
  card.append(element('small','允许工具 · ' + (config.allowed_tools.join(' / ') || '无，禁止调度')),
    line('最高密级',levelBadge(config.max_data_level),badge(modeLabel(config.transport_mode),'neutral')))
}

function clearGovernance() {
  for (const name of ['boundary-result','boundary-list','boundary-checkpoints','boundary-mcp','checkpoint-summary',
    'rule-list','boundary-rules','classification-list','event-list','event-count',
    'checkpoint-list','checkpoint-room','checkpoint-room-filter','boundary-access']) $(name).replaceChildren()
  $('boundary-management').hidden = $('boundary-rule-panel').hidden = $('checkpoint-rules').hidden = true
  $('event-action').value = $('event-channel').value = ''
  editClassification()
  editRule()
  $('checkpoint-oa-required').checked = false
  $('checkpoint-tier').onchange()
  $('boundary-save').disabled = $('checkpoint-editor').disabled = true
  $('boundary-ref').value = $('boundary-fields').value = ''
  $('boundary-scope').value = 'connector'
  $('boundary-in').value = $('boundary-out').value = 'L2_INTERNAL'
  $('boundary-block').checked = true
  for (const node of document.querySelectorAll('#checkpoint-editor input,#checkpoint-evidence,#boundary-text,#mcp-tools'))
    node.value = node.defaultValue
}

function policyForm() {
  return { scope_type:value('boundary-scope'),scope_ref:value('boundary-ref'),max_inbound_level:value('boundary-in'),
    max_outbound_level:value('boundary-out'),redaction_fields:splitFields('boundary-fields'),
    block_on_violation:$('boundary-block').checked }
}
function editPolicy(p) {
  $('boundary-scope').value = p.scope_type
  $('boundary-ref').value = p.scope_ref
  $('boundary-in').value = p.max_inbound_level
  $('boundary-out').value = p.max_outbound_level
  $('boundary-fields').value = p.redaction_fields.join(', ')
  $('boundary-block').checked = p.block_on_violation
  show('boundary-result','')
}
async function loadBoundaries(background = false) {
  const [boundaries,points,channels] = await Promise.all(['data-boundaries','checkpoints','connectors']
    .map(view => request(studioPath(view),undefined,{ background })))
  const { policies,can_manage } = boundaries.data
  $('boundary-save').disabled = !can_manage
  show('boundary-access',can_manage ? policies.length + ' 条已保存' : '仅可试算，保存需治理权限')
  show('boundary-list',policies.length ? '' : '尚未保存自定义策略。未分类数值和业务文本默认按 L3 机密处理。')
  for (const p of policies) {
    const scope = [...$('boundary-scope').options].find(option => option.value === p.scope_type)
    const button = element('button',scope.textContent + ' / ' + p.scope_ref)
    button.type = 'button'
    button.title = '载入策略 · 额外脱敏字段 ' + (p.redaction_fields.join('、') || '无')
    button.append(badge('入 ' + p.max_inbound_level.slice(0,2),p.max_inbound_level.slice(0,2)),
      badge('出 ' + p.max_outbound_level.slice(0,2),p.max_outbound_level.slice(0,2)),
      element('small',p.block_on_violation ? '越级阻断' : '仅脱敏'))
    if (p.redaction_fields.length) button.append(element('small','脱敏 · ' + p.redaction_fields.join('、')))
    button.onclick = () => editPolicy(p)
    $('boundary-list').append(button)
  }
  const connectors = channels.data.connectors.filter(c => c.connector_type === 'mcp')
  const mcp = $('boundary-mcp')
  mcp.replaceChildren()
  for (const c of connectors) {
    const card = element('div','')
    card.className = 'studio-card'
    card.append(element('strong','MCP · ' + c.display_name),badge(healthLabels[c.health_status],'neutral'))
    renderMcp(card,c)
    mcp.append(card)
  }
  renderCheckpoints(points.data,true)
  $('boundary-management').hidden = $('boundary-rule-panel').hidden = !can_manage
  if (can_manage) await Promise.all([loadClassifications(),loadEvents(),loadRules(true)])
}
bind('nav-data-boundaries',async () => { tab('data-boundaries'); await loadBoundaries() })
bind('boundary-save',async () => {
  requireFields('boundary-ref')
  const { data } = await request(studioPath('data-boundaries'),policyForm(),{ method:'PUT' })
  editPolicy(data)
  await loadBoundaries(true)
  return '已更新 ' + data.scope_ref
})
for (const key of ['boundary-editor','boundary-text']) $(key).oninput = () => show('boundary-result','')
function previewInput(text,withheld) {
  let payload
  try { payload = JSON.parse(text) } catch { return { text } }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { text }
  // Never submit a reserved secret_* amount. Its omission must not turn a
  // mixed preview into an L1 pass. The server still validates the entire request.
  function checkFields(container,depth) {
    if (depth > 64) throw validationError('invalid_depth')
    for (const [key,item] of Object.entries(container)) {
      const name = key.normalize('NFKC')
      if (/^secret_/i.test(name) && typeof item === 'number') {
        withheld.push(key)
        delete container[key]
      } else if (/凭据|凭证|令牌|私钥|密码|密钥|口令|secret|token|password|passwd|credential|authorization|cookie|api[_. -]*key/i.test(name)) {
        throw validationError('secret_field_forbidden')
      } else if (item && typeof item === 'object') checkFields(item,depth + 1)
    }
  }
  checkFields(payload,0)
  return withheld.length ? { payload,explicit_level:'L3_CONFIDENTIAL' } : { payload }
}
async function previewBoundary(text,policy) {
  const withheld = []
  const input = previewInput(text,withheld)
  const { data } = await request(studioPath('data-boundaries') + '/preview',{
    ...input,...policy,record_event:true })
  const decision = { allow:withheld.length ? '移除保留字段后放行' : '放行',redact_only:'脱敏后放行',block:'超出上限 · 阻断' }[data.decision]
  const projection = data.recipient_preview
  const visible = input.payload ? JSON.stringify(projection.payload,null,2) : projection.text
  $('boundary-result').replaceChildren(line('原始密级命中',...data.matched_levels.map(level => levelBadge(level))),
    line('出站判定',badge(decision,data.blocked ? 'blocked' : 'ready')),
    element('small','脱敏后对方可见内容' + (data.blocked ? '（仅预览）' : '')),element('p',visible || '无'))
  if (withheld.length) $('boundary-result').append(element('small',
    '已在本地隔离保留字段 ' + withheld.join('、') + '，数值未提交。请勿在预览器中输入凭据。'))
  if (!$('boundary-management').hidden) await loadEvents()
  return decision
}
bind('boundary-preview',() => {
  requireFields('boundary-text')
  const { scope_type,scope_ref,...policy } = policyForm()
  return previewBoundary(value('boundary-text'),policy)
})

const classificationsPath = studioPath('data-boundaries/classifications')
const rulesPath = studioPath('checkpoint-rules')

function registry(id,label,headings,rows,empty) {
  const container = $(id)
  if (!rows.length) return container.replaceChildren(element('p',empty))
  const table = element('table','')
  table.setAttribute('aria-label',label)
  const head = table.createTHead().insertRow(), body = table.createTBody()
  for (const title of headings) {
    const cell = element('th',title)
    cell.scope = 'col'
    head.append(cell)
  }
  for (const cells of rows) {
    const row = body.insertRow()
    for (const cell of cells) row.insertCell().append(cell || '—')
  }
  container.replaceChildren(table)
}

function registryActions(edit,remove) {
  const actions = element('div','')
  actions.className = 'registry-actions'
  const button = element('button','编辑')
  button.type = 'button'
  button.onclick = edit
  actions.append(button,control('删除',null,remove))
  return actions
}

function editClassification(row) {
  $('classification-pattern').value = row?.field_pattern ?? ''
  $('classification-mode').value = row?.match_mode ?? 'exact'
  $('classification-level').value = row?.data_level ?? 'L3_CONFIDENTIAL'
  $('classification-strategy').value = row?.redaction_strategy ?? 'mask'
  $('classification-replacement').value = row?.replacement_text ?? ''
  $('classification-description').value = row?.description ?? ''
  $('classification-strategy').onchange()
  $('classification-pattern').disabled = $('classification-mode').disabled = !!row
  if (row) $('classification-level').focus()
}
async function loadClassifications() {
  const { data } = await request(classificationsPath,undefined,{ background:true })
  const match = { exact:'精确匹配',prefix:'前缀匹配',regex:'正则表达式' }
  const strategy = { allow:'允许',remove:'移除',placeholder:'替换文本',mask:'遮盖' }
  const rows = data.classifications.map(r => [
    r.field_pattern,match[r.match_mode],levelBadge(r.data_level),strategy[r.redaction_strategy],r.replacement_text,r.description,
    registryActions(() => editClassification(r),async () => {
      await request(classificationsPath + '/' + encodeURIComponent(r.classification_id),undefined,{ method:'DELETE' })
      editClassification()
      await loadClassifications()
    })])
  registry('classification-list','字段级密级标签',['字段模式','匹配方式','密级','策略','替换文本','说明','操作'],rows,'暂无字段标签')
}
$('classification-reset').onclick = () => editClassification()
bind('classification-save',async () => {
  requireFields('classification-pattern')
  if (value('classification-strategy') === 'placeholder') requireFields('classification-replacement')
  await request(classificationsPath,{ field_pattern:value('classification-pattern'),match_mode:value('classification-mode'),
    data_level:value('classification-level'),redaction_strategy:value('classification-strategy'),
    replacement_text:$('classification-replacement').disabled ? '' : value('classification-replacement'),
    description:value('classification-description') })
  editClassification()
  await loadClassifications()
})

async function loadEvents(background = true) {
  const filters = new URLSearchParams()
  if (value('event-action')) filters.set('action_taken',value('event-action'))
  if (value('event-channel')) filters.set('channel_type',value('event-channel'))
  const { data } = await request(studioPath('data-boundaries/events?') + filters,undefined,{ background })
  const styles = { blocked:'blocked',redacted:'warning',passed:'ready' }
  const rows = data.events.map(r => [new Date(r.created_at).toLocaleString(),r.event_id,channelLabel(r.channel_type),
    badge(boundaryActionLabel(r.action_taken),styles[r.action_taken]),levelBadge(r.detected_level),levelBadge(r.max_allowed_level),
    r.redacted_fields.join('、'),r.preview_excerpt])
  show('event-count','显示 ' + rows.length + ' 条 · 最新在前')
  registry('event-list','边界拦截与脱敏事件',['时间','事件标识','通道','动作','检测密级','上限','脱敏字段','安全摘要'],
    rows,'暂无符合条件的事件')
}
bind('event-filter',() => loadEvents(false))

function editRule(row) {
  $('rule-action').value = row?.action_type ?? ''
  $('rule-scope').value = row?.channel_scope ?? '*'
  $('rule-tier').value = row?.risk_tier ?? 'G1_LIGHT_CONFIRM'
  $('rule-oa').checked = row?.require_oa_approval ?? false
  $('rule-description').value = row?.description ?? ''
  $('rule-action').disabled = $('rule-scope').disabled = !!row
  if (row) $('rule-tier').focus()
}
async function loadRules(compact = false) {
  const { data } = await request(rulesPath,undefined,{ background:true })
  const headers = ['动作类型','通道','风险等级','OA 审批']
  if (!compact) headers.push('说明','操作')
  const rows = data.rules.map(r => {
    const scope = r.channel_scope === '*' ? '全部通道（*）' : channelLabel(r.channel_scope)
    const cells = [actionLabel(r.action_type),scope,tierBadge(r.risk_tier),r.require_oa_approval ? '需要' : '无需']
    if (!compact) cells.push(r.description,registryActions(() => editRule(r),async () => {
      await request(rulesPath + '/' + encodeURIComponent(r.rule_id),undefined,{ method:'DELETE' })
      editRule()
      await loadRules()
    }))
    return cells
  })
  registry(compact ? 'boundary-rules' : 'rule-list','确认点规则',headers,rows,'暂无规则，未登记动作默认按 G1 轻确认处理')
}
$('rule-reset').onclick = () => editRule()
bind('rule-save',async () => {
  requireFields('rule-action')
  await request(rulesPath,{ action_type:value('rule-action'),channel_scope:value('rule-scope') || '*',
    risk_tier:value('rule-tier'),require_oa_approval:$('rule-oa').checked,description:value('rule-description') })
  editRule()
  await loadRules()
})
bind('manage-rules',async () => {
  await openCheckpoints()
  $('checkpoint-rules').scrollIntoView({ block:'center' })
})

// Only format projections the server has already redacted, never the original request.
function redactedSummary(payload) {
  if (payload == null) return ''
  if (Array.isArray(payload)) return payload.map(redactedSummary).filter(Boolean).join('、')
  if (typeof payload !== 'object') return typeof payload === 'boolean' ? (payload ? '是' : '否') : String(payload)
  return Object.entries(payload).map(([name,value]) => {
    const detail = redactedSummary(value)
    return detail && name + '：' + detail
  }).filter(Boolean).join('　')
}

function renderCheckpoints(data,compact = false) {
  const list = $(compact ? 'boundary-checkpoints' : 'checkpoint-list')
  const points = compact ? data.checkpoints.slice(0,3) : data.checkpoints
  list.replaceChildren()
  if (!points.length) list.append(element('p','暂无符合条件的确认点'))
  if (!compact) {
    $('checkpoint-editor').disabled = !data.can_create
    show('checkpoint-summary',points.length + ' 项 · ' + points.filter(p => p.status === 'pending').length + ' 项待确认')
  }
  for (const p of points) {
    const card = element('div',''), tier = p.risk_tier
    card.className = 'studio-card checkpoint'
    card.dataset.checkpoint = p.checkpoint_id
    const evidence = p.evidence_payload
    const step = p.action_type.startsWith('workflow_node:') && evidence.run_id && evidence.node_id &&
      Object.hasOwn(evidence,'output_preview') && Object.hasOwn(levelChoices,evidence.max_data_level)
    const budget = p.action_type.startsWith('workflow_budget:') && evidence.node_run_id &&
      [evidence.monthly_budget_fen,evidence.spent_month_fen,evidence.step_cost_fen,evidence.overage_fen].every(Number.isInteger)
    card.append(element('strong',budget ? '预算超额审批' : step ? '流程确认' : actionLabel(p.action_type)),tierBadge(tier),
      badge(checkpointStates[p.status],p.status === 'pending' ? 'warning' : 'neutral'))
    const strict = tier === 'G2_STRICT_SOD'
    const oaBlocked = strict && !['approved','not_required'].includes(p.oa_approval_status)
    if (strict) card.append(oaBlocked ? badge('OA 未批准（禁止放行）','blocked') :
      p.oa_approval_status === 'approved' ? badge('OA 已批准','ready') : badge('无需 OA','neutral'))
    card.append(element('p',p.reason_summary + ' · ' + p.requested_by))
    if (step) card.append(element('small','第 ' + evidence.step_order + ' 步 · Skill ' + evidence.skill_key +
      ' · ' + levelChoices[evidence.max_data_level]))
    if (budget) card.append(element('div','月预算 ' + money(evidence.monthly_budget_fen) + ' · 已用 ' +
      money(evidence.spent_month_fen) + ' · 本步 ' + money(evidence.step_cost_fen)),
      badge('超出 ' + money(evidence.overage_fen),'blocked'))
    else {
      const preview = step ? evidence.output_preview : evidence.recipient_preview?.payload
      const summary = redactedSummary(preview) || evidence.recipient_preview?.text ||
        (evidence.redacted_fields?.length ? '已移除 ' + evidence.redacted_fields.length + ' 个敏感字段' : '无敏感外发载荷')
      card.append(element('div','脱敏证据 · ' + summary))
    }
    card.append(element('small','不可逆影响 · ' + (p.irreversible_impact || '未说明') + '　回滚 · ' + (p.rollback_hint || '未说明')))
    if (p.status === 'pending') {
      if (oaBlocked) {
        const guide = element('small','模拟 OA 签批需由发起人 U01 触发。' +
          (actor === 'U01' ? '请前往报价审批，依次模拟销售、财务签批。' : '请切换为 U01，在报价审批中模拟销售、财务签批。'))
        const link = control('前往 04 报价审批',null,() => openQuoteApproval(p))
        guide.append(link)
        card.append(guide)
      }
      if (strict && p.requested_by === actor) card.append(element('small','申请人不能自批，请另一位审批人处理。'))
      else if (strict ? data.can_approve : data.can_confirm) {
        const actions = element('div',''), note = element('input','')
        actions.className = 'row'
        note.placeholder = '裁决意见（可选）'
        note.setAttribute('aria-label','裁决意见')
        note.className = 'grow'
        actions.append(note)
        for (const [decision,label] of [['approve','通过'],['reject','驳回']]) {
          const key = (compact ? 'quick-' : 'checkpoint-') + decision + '-' + tier
          const button = control(label,key,async () => {
            await request(studioPath('checkpoints') + '/' + p.checkpoint_id + '/decide',
              { decision,decision_note:note.value.trim() })
            await refreshGovernance(compact)
          })
          button.disabled = decision === 'approve' && oaBlocked
          actions.append(button)
        }
        card.append(actions)
      } else card.append(element('small',employee() ? '请由有确认权限的人员处理。' : 'Agent 不可代签，请切换到真人审批人。'))
    } else if (p.decided_by) card.append(element('small','裁决人 · ' + p.decided_by + '　' + (p.decision_note || '')))
    list.append(card)
  }
}

async function loadCheckpoints(background = false) {
  const roomOptions = Object.fromEntries(available.map(r => [r.room_id,r.business_no]))
  choices('checkpoint-room',roomOptions,'不关联房间')
  choices('checkpoint-room-filter',roomOptions,'全部房间')
  const filters = new URLSearchParams()
  for (const [name,key] of [['status','status'],['risk_tier','risk'],['room_id','room-filter']]) {
    const filter = value('checkpoint-' + key)
    if (filter) filters.set(name,filter)
  }
  const { data } = await request(studioPath('checkpoints') + '?' + filters,undefined,{ background })
  renderCheckpoints(data)
  $('checkpoint-rules').hidden = !data.can_approve
  if (data.can_approve && !$('checkpoints').hidden) await loadRules()
}
async function refreshGovernance(compact) {
  await (compact ? loadBoundaries(true) : loadCheckpoints(true))
  if (employee()) renderInbox((await request('/v1/internal/inbox/needs-you',undefined,{ background:true })).data)
}
function resetCheckpointFilters(status = '') {
  $('checkpoint-status').value = status
  $('checkpoint-risk').value = $('checkpoint-room-filter').value = ''
}
async function openCheckpoints(status) {
  tab('checkpoints')
  resetCheckpointFilters(status)
  await loadCheckpoints()
}
for (const key of ['nav-checkpoints','boundary-all']) bind(key,() => openCheckpoints())
bind('checkpoint-filter',() => loadCheckpoints())
bind('checkpoint-create',async () => {
  requireFields('checkpoint-action','checkpoint-reason')
  let evidence_payload
  try { evidence_payload = JSON.parse(value('checkpoint-evidence') || '{}') }
  catch { throw validationError('invalid_json','证据需为有效的 JSON 对象') }
  if (!evidence_payload || typeof evidence_payload !== 'object' || Array.isArray(evidence_payload))
    throw validationError('invalid_object','证据需为有效的 JSON 对象')
  if (!$('checkpoint-oa').hidden && !$('checkpoint-oa-version').validity.valid) throw validationError('invalid_oa_reference')
  const oa = $('checkpoint-oa').hidden ? {} : {
    require_oa_approval:$('checkpoint-oa-required').checked,
    oa_business_no:value('checkpoint-oa-business') || undefined,
    oa_version_no:value('checkpoint-oa-version') ? Number(value('checkpoint-oa-version')) : undefined,
    oa_instance_ref:value('checkpoint-oa-instance') || undefined }
  const { data } = await request(studioPath('checkpoints'),{ risk_tier:value('checkpoint-tier'),
    action_type:value('checkpoint-action'),reason_summary:value('checkpoint-reason'),evidence_payload,...oa,
    room_id:value('checkpoint-room') || null,irreversible_impact:value('checkpoint-impact'),rollback_hint:value('checkpoint-rollback') })
  resetCheckpointFilters()
  for (const node of $('checkpoint-editor').querySelectorAll('input,textarea')) node.value = node.defaultValue
  $('checkpoint-oa-required').checked = false
  await refreshGovernance(false)
  return checkpointStates[data.status]
})

let selectedWorkflowId, workflow, workflowRun, canManageWorkflows = false
let workflowHistory = []
const workflowRunPath = ref => studioPath('workflow-runs/') + encodeURIComponent(ref)
const workflowPaused = item => ['waiting_checkpoint','paused_budget'].includes(item?.status)
const budgetGate = item => item?.status === 'paused_budget' || item?.error_code === 'AGENT_BUDGET_EXCEEDED'
const runLabels = { running:'运行中',waiting_checkpoint:'等待人工确认',completed:'已完成',
  paused_budget:'等待预算审批',rejected:'已驳回',blocked:'越级阻断',failed:'运行失败' }

function clearWorkflows() {
  workflow = workflowRun = undefined
  workflowHistory = []
  canManageWorkflows = false
  closeNodeEditor()
  $('skill-registry').hidden = $('skill-editor').disabled = $('workflow-version').hidden = true
  $('skill-list').replaceChildren()
  show('skill-count','')
  resetSkillEditor()
  $('workflow-content').hidden = $('workflow-checkpoint').hidden = $('workflow-run').disabled = true
  $('workflow-progress').value = 0
  for (const key of ['notice','ready-count','checks','templates','select','version','run-state','pipeline','history'])
    $('workflow-' + key).replaceChildren()
}

function resetSkillEditor() {
  $('skill-form').open = false
  for (const input of $('skill-editor').querySelectorAll('input')) input.value = input.defaultValue
  $('skill-level').value = 'L2_INTERNAL'
  $('skill-tier').value = 'G1_LIGHT_CONFIRM'
}

function renderSkills(skills) {
  $('skill-registry').hidden = !canManageWorkflows
  if (!canManageWorkflows) return
  show('skill-count',skills.length + ' 项 · ' + skills.filter(s => s.status === 'active').length + ' 项已启用')
  registry('skill-list','Skill 技能注册表',['代码','名称','分类','允许工具','最高密级','默认确认','状态'],
    skills.map(s => [
      element('code',s.skill_code),s.name,s.category,s.allowed_tools.join('、') || '无',
      badge(levelChoices[s.max_data_level],s.max_data_level.slice(0,2)),
      badge(tierChoices[s.default_checkpoint_level],s.default_checkpoint_level.slice(0,2)),
      s.status === 'active' ? badge('已启用','ready') : badge('已停用','neutral')
    ]),'暂无技能。可注册企业 Skill，或初始化行业模板。')
}

$('skill-form').ontoggle = () => { $('skill-editor').disabled = !canManageWorkflows || !$('skill-form').open }
bind('skill-create',async () => {
  const skill_code = value('skill-code'), name = value('skill-name')
  if (!skill_code || !name) throw validationError('missing_skill','请填写技能代码和名称')
  const { data } = await request(studioPath('skills'),{ skill_code,name,category:value('skill-category') || 'general',
    allowed_tools:splitFields('skill-tools'),allowed_connector_types:splitFields('skill-connectors'),
    max_data_level:value('skill-level'),default_checkpoint_level:value('skill-tier') })
  resetSkillEditor()
  const { data:catalog } = await request(studioPath('skills'),undefined,{ background:true })
  renderSkills(catalog.skills)
  return data.name
})

function renderReadiness(data,template) {
  const { ready_count,total_count,items,simulation_notice } = data
  show('workflow-notice',simulation_notice)
  $('workflow-progress').max = total_count
  $('workflow-progress').value = ready_count
  show('workflow-ready-count',ready_count + '/' + total_count + ' 已就绪')
  $('room-setup').hidden = items.some(item => item.key === 'room' && item.ready)
  $('workflow-checks').replaceChildren()
  for (const item of items) {
    const setup = !item.ready && item.action_view === 'workflows' && canManageWorkflows && template
    const button = element('button','','workflow-check-' + item.key)
    button.type = 'button'
    button.className = item.ready ? 'ready' : 'warning'
    button.title = setup ? '一键初始化 · ' + template.display_name :
      [item.status_text,item.ready ? '' : item.fix_hint,item.action_label].filter(Boolean).join(' · ')
    button.append(element('span',(item.ready ? '✓ ' : '○ ') + item.label),
      element('small',setup ? button.title : (item.ready ? item.status_text : item.action_label) + ' →'))
    button.onclick = () => {
      if (setup) return perform('一键初始化',() => applyTemplate(template))
      if (item.action_view === 'workflows') {
        if (workflow) $('workflow-select').focus()
        else $('workflow-templates').scrollIntoView({ block:'center' })
      } else if (panels.includes(item.action_view)) $('nav-' + item.action_view).click()
    }
    $('workflow-checks').append(button)
  }
}

async function applyTemplate(template) {
  const path = studioPath('workflow-templates/') + encodeURIComponent(template.template_key) + '/apply'
  const { data } = await request(path,{})
  await loadWorkflows(data.workflow.workflow_id,true)
  return template.display_name + (data.idempotent_reused ? ' · 已复用现有配置' : ' · 已初始化')
}

function renderTemplates(templates,workflows) {
  $('workflow-templates').replaceChildren()
  for (const t of templates) {
    const key = t.template_key, card = element('div','','workflow-template-' + key)
    const applied = workflows.find(w => w.workflow_key === key)
    const selected = applied && applied.workflow_id === selectedWorkflowId
    card.className = 'studio-card' + (selected ? ' selected' : '')
    const apply = control('一键初始化','workflow-apply-' + key,() => applyTemplate(t))
    apply.disabled = !canManageWorkflows
    const actions = line((applied?.nodes ?? t.nodes).length + ' 个节点')
    if (applied) actions.append(badge('v' + applied.version_no,'neutral'),badge(selected ? '当前流程' : '已初始化','ready'))
    actions.append(apply)
    card.append(element('strong',t.display_name),badge(t.industry_tag,'agent'),element('p',t.description),actions)
    $('workflow-templates').append(card)
  }
}

function closeNodeEditor() {
  $('workflow-editor').hidden = true
  $('workflow-edit').hidden = !workflow || !canManageWorkflows
  $('workflow-run').hidden = false
  $('workflow-node-list').replaceChildren()
  $('workflow-add-step').onclick = $('workflow-save').onclick = null
  show('workflow-edit-title','')
}
$('workflow-cancel').onclick = closeNodeEditor

// Keep the draft, its starting revision and its catalog local to this editing session.
bind('workflow-edit',async () => {
  const source = workflow
  const [registry,roster,channels] = await Promise.all(['skills','agents','connectors']
    .map(async view => (await request(studioPath(view))).data))
  const skills = registry.skills.filter(s => s.status === 'active')
  const agents = roster.agents.filter(a => a.status === 'active')
  const draft = source.nodes.map(n => ({ ...n }))
  const list = $('workflow-node-list')

  function bindings(row,node,key) {
    const fields = element('div','')
    fields.className = 'fields'
    function select(label,name) {
      const field = element('label',label), input = element('select','',key(name))
      field.append(input)
      fields.append(field)
      return input
    }
    const skill = select('已注册技能','skill'), bot = select('执行 Bot','agent')
    const channel = select('连接器','connector'), tool = select('允许工具','tool')
    const limits = element('small','')
    skill.append(...skills.map(s => option(s.name + ' · ' + s.skill_code,s.skill_code)))
    bot.append(...agents.map(a => option(a.display_name,a.agent_id)))
    if (skills.some(s => s.skill_code === node.skill_key)) skill.value = node.skill_key
    if (agents.some(a => a.agent_id === node.assigned_agent_id)) bot.value = node.assigned_agent_id
    bot.onchange = () => {
      node.assigned_agent_id = bot.value
      node.assigned_role = agents.find(a => a.agent_id === bot.value)?.role_title
    }
    skill.onchange = () => {
      const selected = skills.find(s => s.skill_code === skill.value)
      node.skill_key = selected.skill_code
      node.max_data_level = selected.max_data_level
      node.checkpoint_tier = selected.default_checkpoint_level
      limits.textContent = levelChoices[node.max_data_level] + ' · ' + tierChoices[node.checkpoint_tier]
      const types = selected.allowed_connector_types
      const compatible = channels.connectors.filter(c => !types.length || types.includes(c.connector_type))
      channel.replaceChildren(...compatible.map(c => option(c.display_name,c.connector_id)))
      if (compatible.some(c => c.connector_id === node.connector_id)) channel.value = node.connector_id
      if (!compatible.length) channel.append(option('请先添加匹配的连接器',''))
      channel.onchange = () => {
        node.connector_id = channel.value
        const allowed = compatible.find(c => c.connector_id === channel.value)?.config_safe.allowed_tools
        const tools = selected.allowed_tools.filter(t => !allowed || allowed.includes(t))
        tool.replaceChildren(...tools.map(t => option(t,t)))
        if (tools.includes(node.tool_name)) tool.value = node.tool_name
        if (!tools.length) tool.append(option(selected.allowed_tools.length ? '无匹配的授权工具' : '无需工具',''))
        tool.disabled = !tools.length
        node.tool_name = tool.value
      }
      channel.onchange()
    }
    tool.onchange = () => { node.tool_name = tool.value }
    bot.onchange()
    skill.onchange()
    row.append(fields,limits)
  }

  function draw(focusIndex) {
    list.replaceChildren()
    draft.forEach((node,index) => {
      const key = name => 'workflow-node-' + name + '-' + (index + 1)
      const row = element('li',''), title = element('input','',key('title'))
      const label = element('label','第 ' + (index + 1) + ' 步 · 步骤标题')
      label.className = 'grow'
      title.value = node.title
      title.required = true
      title.oninput = () => { node.title = title.value }
      label.append(title)
      const controls = element('div','')
      controls.className = 'row'
      controls.append(label)
      function move(text,name,offset,disabled) {
        const button = element('button',text,key(name))
        button.type = 'button'
        button.disabled = disabled
        button.onclick = () => {
          draft.splice(index,1)
          if (offset) draft.splice(index + offset,0,node)
          draw(Math.min(index + offset,draft.length - 1))
        }
        controls.append(button)
      }
      move('上移','up',-1,index === 0)
      move('下移','down',1,index === draft.length - 1)
      move('移除','remove',0,draft.length === 1)
      row.append(controls)
      if (node.node_id) row.append(element('small',[node.skill_key,node.agent_name,node.connector_name,
        node.tool_name,levelChoices[node.max_data_level],tierChoices[node.checkpoint_tier]].filter(Boolean).join(' · ')))
      else bindings(row,node,key)
      list.append(row)
      if (index === focusIndex) title.focus()
    })
  }
  $('workflow-add-step').onclick = () => {
    const previous = draft.at(-1)
    draft.push({ node_key:'step-' + id(),title:'',skill_key:previous?.skill_key,
      assigned_agent_id:previous?.assigned_agent_id,connector_id:previous?.connector_id,estimated_cost_fen:100 })
    draw(draft.length - 1)
  }
  bind('workflow-save',async () => {
    const nodes = draft.map((node,index) => {
      const { node_key,skill_key,assigned_agent_id,assigned_role,connector_id,tool_name,
        max_data_level,checkpoint_tier,estimated_cost_fen } = node
      const title = node.title.trim()
      if (!title) throw validationError('invalid_nodes')
      if (!node.node_id) {
        if (!assigned_agent_id || !connector_id) throw validationError('invalid_nodes')
        if (!tool_name && skills.find(s => s.skill_code === skill_key).allowed_tools.length)
          throw validationError('TOOL_NOT_BOUND_TO_SKILL')
      }
      return { node_key,title,step_order:index + 1,skill_key,assigned_agent_id,assigned_role,connector_id,
        tool_name,max_data_level,checkpoint_tier,estimated_cost_fen }
    })
    const { data } = await request(studioPath('workflows/') + encodeURIComponent(source.workflow_id) + '/nodes',
      { nodes,version_no:source.version_no },{ method:'PUT' })
    await loadWorkflows(source.workflow_id,true)
    return 'v' + source.version_no + ' → v' + data.version_no + ' · ' + nodes.length + ' 个节点'
  })
  $('workflow-edit').hidden = $('workflow-run').hidden = true
  $('workflow-editor').hidden = false
  $('workflow-add-step').disabled = !skills.length || !agents.length
  show('workflow-edit-title',source.display_name + ' · 编辑 v' + source.version_no)
  draw()
  return !skills.length || !agents.length ? '请先启用技能和执行 Bot，再添加步骤' : '已载入当前版本'
})

function renderRunHistory(run) {
  const list = $('workflow-history')
  const expanded = new Set([...list.querySelectorAll('details[open]')].map(card => card.dataset.run))
  if (run) workflowHistory = [run,...workflowHistory.filter(r => r.run_id !== run.run_id)]
  list.replaceChildren()
  if (!workflowHistory.length) return
  list.append(element('h2','运行记录'))
  for (const item of workflowHistory) {
    const card = element('details',''), heading = element('summary','节点执行日志')
    card.className = 'studio-card'
    card.dataset.run = item.run_id
    card.open = expanded.has(item.run_id)
    heading.append(badge('锁定 v' + item.workflow_version_no,'neutral'),badge(runLabels[item.status],
      workflowPaused(item) ? 'warning' : item.status === 'completed' ? 'ready' : 'neutral'))
    if (item.node_runs.some(budgetGate)) heading.append(badge('预算超额 G1 拦截','blocked'))
    heading.append(element('time',new Date(item.started_at).toLocaleString('zh-CN') + ' · ' + item.started_by))
    card.append(heading)
    for (const result of item.node_runs) {
      const node = item.nodes_snapshot_json?.find(n => n.node_id === result.node_id)
      const log = element('div','')
      log.className = 'workflow-log'
      const title = line('第 ' + result.step_order + ' 步 · ' + (node?.title || result.skill_code),
        badge(modeLabel(result.execution_mode),'neutral'))
      if (budgetGate(result)) title.append(badge('预算超额 G1 拦截','blocked'))
      else title.append(badge(result.status === 'succeeded' ? '已执行' : runLabels[result.status],
        result.status === 'succeeded' ? 'ready' : 'neutral'))
      const fields = element('dl','')
      const ms = Number(result.duration_ms)
      const duration = ms >= 1000 ? (ms / 1000).toFixed(2) + ' 秒' : ms > 0 ? ms + ' ms' : '未执行'
      for (const [label,detail] of [
        ['Agent',node?.agent_name || result.agent_id],['Skill',result.skill_code],
        ['连接器 / 工具',[node?.connector_name || result.connector_id,result.tool_name].filter(Boolean).join(' / ')],
        ['数据边界',boundaryActionLabel(result.boundary_action)],['耗时',duration],['费用',money(result.cost_fen_delta)]
      ]) {
        const pair = element('div','')
        pair.append(element('dt',label),element('dd',detail || '—'))
        fields.append(pair)
      }
      const input = result.input_redacted_json, output = result.output_redacted_json
      const inputText = input == null ? '无查看权限' : redactedSummary(input) || '未附加业务字段'
      const outputText = output == null ? '无查看权限' : redactedSummary(output.result) ||
        (output.processed === true ? '处理完成，无需传递业务字段' : '未产生可传递的结果')
      const boundary = ['识别密级 ' + levelChoices[result.data_level_detected],
        node && '节点上限 ' + levelChoices[node.max_data_level]].filter(Boolean).join('　')
      log.append(title,fields,element('pre',boundary + '\n脱敏输入 · ' + inputText + '\n脱敏输出 · ' + outputText))
      card.append(log)
    }
    list.append(card)
  }
}

function renderPipeline(run) {
  workflowRun = run
  const waiting = workflowPaused(run)
  const locked = waiting || run?.status === 'running'
  const unavailable = !workflow ? '请先初始化行业模板' : workflow.status === 'archived' ? '已归档，请选择其他流程' :
    workflow.status === 'draft' ? '草稿，请先启用流程' : !workflow.nodes.length ? '请先配置流程节点' : ''
  $('workflow-checkpoint').hidden = !waiting
  $('workflow-version').hidden = !workflow
  show('workflow-version',workflow ? 'v' + workflow.version_no : '')
  $('workflow-run').disabled = !!unavailable || !canManageWorkflows || locked
  const revised = run && run.workflow_version_no !== workflow.version_no
  const summary = locked ? '锁定 v' + run.workflow_version_no + ' · ' + runLabels[run.status] :
    unavailable || (revised ? '流程已更新，待执行' : run ? runLabels[run.status] : '待执行')
  show('workflow-run-state',summary + (canManageWorkflows ? '' : ' · 只读，需管理员或复核人运行'))
  $('workflow-pipeline').replaceChildren()
  const nodes = locked && run.nodes_snapshot_json?.length ? run.nodes_snapshot_json : workflow?.nodes
  for (const node of nodes || []) {
    const result = run?.node_runs.find(r => r.node_id === node.node_id)
    const state = result?.status || 'pending'
    const status = state === 'pending' ? '待执行' : state === 'succeeded' ?
      (result.checkpoint_status === 'approved' ? '已人工通过' : '已自动通过') : runLabels[state]
    const card = element('li','','workflow-step-' + node.step_order)
    card.className = 'studio-card'
    card.dataset.state = state
    const title = element('strong',node.title)
    title.prepend(element('span',String(node.step_order).padStart(2,'0')))
    const level = node.max_data_level, tier = result?.checkpoint_tier ?? node.checkpoint_tier
    const channel = channelNames[node.connector_type] || node.connector_type
    const connector = element('small',node.connector_name || '未绑定连接器')
    if (channel) connector.prepend(badge(channel,''))
    const badges = element('div','')
    badges.className = 'row'
    badges.append(badge(levelChoices[level],level.slice(0,2)),badge(tierChoices[tier],tier.slice(0,2)))
    if (result?.boundary_decision === 'redact') badges.append(badge('已脱敏','neutral'))
    if (budgetGate(result)) badges.append(badge('预算超额 G1 拦截','blocked'))
    card.append(title,element('small',[node.agent_name || '未指定 Bot',node.assigned_role].filter(Boolean).join(' / ')),
      element('code','Skill · ' + node.skill_key),connector,badges,element('div',status))
    $('workflow-pipeline').append(card)
  }
  renderRunHistory(run)
}

async function loadWorkflows(preferred = selectedWorkflowId, background = false) {
  if (!employee()) return show('workflow-notice','请切换到员工视角查看流程。')
  const get = async path => (await request(path,undefined,{ background })).data
  const [catalog,library,readiness] = await Promise.all(
    ['workflows','workflow-templates','onboarding/readiness'].map(view => get(studioPath(view))))
  const selected = catalog.workflows.find(w => w.workflow_id === preferred) || catalog.workflows[0]
  const [history,registryData] = await Promise.all([
    selected?.latest_run && get(studioPath('workflow-runs?workflow_id=') + encodeURIComponent(selected.workflow_id)),
    catalog.can_manage && get(studioPath('skills'))
  ])
  workflowHistory = history?.runs || []
  workflow = selected
  selectedWorkflowId = selected?.workflow_id
  canManageWorkflows = catalog.can_manage
  closeNodeEditor()
  $('workflow-select').replaceChildren(...catalog.workflows.map(w => option(w.display_name,w.workflow_id)))
  $('workflow-select').hidden = !selected
  $('workflow-select').value = selectedWorkflowId || ''
  renderReadiness(readiness,library.templates[0])
  renderTemplates(library.templates,catalog.workflows)
  renderPipeline(workflowHistory[0])
  renderSkills(registryData?.skills)
  $('workflow-content').hidden = false
  return { templates:library.templates,workflows:catalog.workflows }
}

bind('nav-workflows',async () => {
  tab('workflows')
  await loadWorkflows()
})
$('workflow-select').onchange = () => perform('切换流程',async () => {
  try { await loadWorkflows(value('workflow-select')) }
  finally { $('workflow-select').value = selectedWorkflowId }
})
bind('workflow-run',async () => {
  const { data } = await request(studioPath('workflows/') + encodeURIComponent(selectedWorkflowId) + '/runs',{})
  renderPipeline(data)
  resetCheckpointFilters(workflowPaused(data) ? 'pending' : '')
  await refreshGovernance(false)
  return workflow.display_name + ' · ' + runLabels[data.status]
})
bind('workflow-checkpoint',async () => {
  const pending = workflowRun.node_runs.find(workflowPaused)
  await openCheckpoints('pending')
  const card = [...$('checkpoint-list').children].find(node => node.dataset.checkpoint === pending?.checkpoint_id)
  if (card) requestAnimationFrame(() => {
    card.scrollIntoView({ block:'center' })
    card.querySelector('input')?.focus()
  })
})

function highlight(target) {
  const panel = $(target)
  panel.classList.add('demo-highlight')
  panel.scrollIntoView({ block:panel.offsetHeight > innerHeight * 0.75 ? 'start' : 'center' })
  setTimeout(() => panel.classList.remove('demo-highlight'),2000)
}
$('setup-directory').onclick = $('room-directory').onclick = () => tab('directory')
$('setup-room').onclick = $('directory-room').onclick = () => tab('room')
bind('room-done',async () => {
  tab('workflows')
  await loadWorkflows()
  highlight('workflow-readiness')
  return $('workflow-ready-count').textContent
})
bind('demo-install',async () => {
  tab('workflows')
  const catalog = await loadWorkflows()
  if (!catalog) return highlight('workflow-notice')
  const byKey = new Map(catalog.workflows.map(w => [w.workflow_key,w]))
  const installed = catalog.templates.map(t => byKey.get(t.template_key)).find(w => w?.status === 'active' && w.nodes.length)
  const available = catalog.templates.find(t => !byKey.has(t.template_key) || byKey.get(t.template_key).status === 'active')
  let detail
  if (installed) {
    if (selectedWorkflowId !== installed.workflow_id) await loadWorkflows(installed.workflow_id)
    detail = installed.display_name + ' · 已复用现有配置'
  } else if (canManageWorkflows && available) detail = await applyTemplate(available)
  else if (!available) detail = '当前行业方案均未启用，请先启用流程。'
  else detail = '请由管理员或目录复核人初始化行业模板'
  highlight('workflow-templates')
  return detail
})
bind('demo-boundary',async () => {
  tab('data-boundaries')
  await loadBoundaries()
  // Run a fixed example without saving a policy or forwarding user input.
  $('boundary-text').value = '采购单价 980 元'
  $('boundary-out').value = 'L2_INTERNAL'
  $('boundary-block').checked = true
  const decision = await previewBoundary(value('boundary-text'),{ max_outbound_level:value('boundary-out'),block_on_violation:true })
  $('boundary-result').prepend(element('small','演示样例 · 采购单价，出站上限 L2'))
  highlight('boundary-demo')
  return decision
})
bind('demo-review',async () => {
  await openCheckpoints('pending')
  highlight('checkpoint-list')
  if (!$('checkpoint-list').querySelector('.checkpoint')) return '暂无待确认事项，请在流程编排中点击「运行流程」。'
})
$('demo-audit').onclick = () => {
  tab('audit')
  highlight('audit-panel')
}
bind('demo-export',async () => {
  tab('connectors')
  $('connector-wizard').open = false
  const detail = await loadStudio('connectors')
  highlight($('bundle-panel').hidden ? 'connector-grid' : 'bundle-panel')
  return detail
})

switchSession()
setTimeout(pollRoom,5000)
