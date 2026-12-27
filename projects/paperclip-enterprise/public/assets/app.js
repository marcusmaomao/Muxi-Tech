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
  $('demo-guide').open = !mobile.matches || !$('collab').hidden
}
mobile.addEventListener('change',resizeWorkbench)
resizeWorkbench()
function tab(name) {
  navigation(false)
  $('demo-guide').hidden = !['collab','workflows','data-boundaries','checkpoints','connectors'].includes(name)
  $('demo-guide').open = !mobile.matches || name === 'collab'
  document.querySelector('main').classList.toggle('studio',['agents','connectors','workflows','data-boundaries','checkpoints'].includes(name))
  rightTab(name === 'collab' ? 'permissions' : 'receipts')
  for (const item of panels) {
    $(panelIds[item] || item).hidden = item !== name
    $('nav-' + item).setAttribute('aria-current', String(item === name))
  }
}
for (const name of panels) $('nav-' + name).onclick = () => tab(name)
tab('collab')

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

async function request(url, body, { auth = bearer, etag, idem, scope, background, method } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (scope) headers['x-feishu-group-scope'] = scope
  if (auth) headers.Authorization = 'Bearer ' + auth
  if (body && url.startsWith('/v1/')) headers['Idempotency-Key'] = idem || id()
  if (etag) headers['If-Match'] = etag
  const res = await fetch(url, { method: method ?? (body ? 'POST' : 'GET'), headers, body: JSON.stringify(body) })
  const data = await res.json()
  if (!background) lastStatus = res.status
  if (!res.ok) {
    const workflowRequest = url.startsWith('/v1/internal/workflow') || url === '/v1/internal/onboarding/readiness'
    const message = workflowRequest ? workflowError(data.code) : [data.code,data.reason].filter(Boolean).join(' · ')
    throw Object.assign(new Error(message),{ code:data.code,checkpoint_id:data.checkpoint_id })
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
    const hint = ['draft_changed','snapshot_changed','already_frozen'].includes(error.code) ? reapprove() :
      ({ SELF_APPROVAL_FORBIDDEN:'申请人不能自批，请另一位审批人处理',AGENT_APPROVAL_FORBIDDEN:'请切换到真人审批人',
        CHECKPOINT_REQUIRED:'未分发，已创建人工确认点。请前往人工确认点核对。',OA_APPROVAL_REQUIRED:'关联 OA 审批尚未通过，确认点仍待处理',
        DATA_BOUNDARY_BLOCKED:'出站内容超过策略上限，已阻断',secret_field_forbidden:'请移除凭据与密钥字段',
        MCP_TOOL_FORBIDDEN:'请先将该工具加入白名单',skill_code_conflict:'技能代码已存在，请更换代码。',
        invalid_skill_allowlist:'请核对工具名称和连接器类型，多个值用逗号分隔。' })[error.code]
    message = [lastStatus || '请求失败',error.message,hint].filter(Boolean).join(' · ')
    $('status').dataset.error = 'true'
    if (!error.code) console.error(error)
  } finally {
    show('status',message)
    $('history').prepend(element('div',message))
    if ($('history').children.length > 8) $('history').lastChild.remove()
    form.inert = false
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
      if (names.includes(name) && !ready) throw Object.assign(new Error(reason),{ code:'missing_step' })
    return work()
  })
}
async function session(kind, person) {
  const result = await request('/workbench/session',{ tenant_id:tenant,kind,actor:person },{ auth:null })
  return result.data.bearer
}
// Named demo participants use their own bearer for each scoped action.
async function as(person) {
  if (!employee()) throw Object.assign(new Error('请切换到普通员工视角'),{ code:'perspective' })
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
  tab('collab')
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
  return Number(whole + fraction.padEnd(2,'0'))
}
bind('preview',async () => {
  await request('/workbench/draft',{ ...identity(),room_id:value('room-id'),applicant:value('applicant'),
    sales_id:value('sales-id'),finance_id:value('finance-id') || null,price_fen:fen('price'),cost_fen:fen('cost'),
    valid_until:value('until') ? new Date(value('until')).toISOString() : '' })
  preview = await request(current() + '/preview')
  const p = preview.data
  const bps = Math.round(10000 * (p.price_fen - p.cost_fen) / p.price_fen)
  show('margin','毛利率 ' + bps/100 + '% · ' + bps + ' bps · required_roles ' + p.required_roles.join(' + ') +
    '\npreview_digest ' + p.preview_digest + '\nETag ' + preview.etag)
})
async function refresh() {
  const url = lookup()
  receipt = undefined
  show('receipt','暂无当前版本回执')
  receipt = await request(url + '/receipt')
  receipt.url = url
  const r = receipt.data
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
  show('receipt','请刷新当前版本回执')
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
  const rejected = ['approve','conditional','pending'].includes(data.decision) ? '' : '拒止，未计票 · '
  return rejected + data.decision + ' · ' + state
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
const money = n => n === null ? '未定价' : '¥' + BigInt(n)/100n + '.' + String(BigInt(n)%100n).padStart(2,'0')
async function costs() {
  const { data } = await request('/v1/internal/cost-ledger')
  $('ledger').replaceChildren()
  for (const [name,total] of Object.entries(data.totals_by_category)) {
    const row = element('div',name + ' · ' + total.count + ' 笔')
    row.append(element('span',money(total.rmb_fen),'total-' + name))
    $('ledger').append(row)
  }
  for (const item of data.items)
    $('ledger').append(element('div',[item.category,money(item.rmb_fen),item.trace_id].join(' · ')))
}
$('category').onchange = () => {
  $('amount').disabled = value('category') === 'unpriced'
  if ($('amount').disabled) $('amount').value = ''
}
bind('costs',costs)
bind('add-cost',async () => {
  const category = value('category'), amount = category === 'unpriced' ? null : $('amount').valueAsNumber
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
    badge(m.kind,m.kind),element('span',m.sender_ref),element('p',m.body))
  if (m.meta.question_id && !m.meta.answer) {
    row.className += ' question'
    row.dataset.question = m.meta.question_id
    row.append(element('small','向 ' + m.mentions.join('、') + ' 提问'))
    const q = questions.find(q => q.question_id === m.meta.question_id)
    if (q) {
      const input = element('input','','answer')
      input.placeholder = '输入你的回答'
      row.append(input,control('提交回答','answer-submit',() => updateRoom(
        '/v1/internal/questions/' + q.question_id + '/answer',{ answer_text:input.value })))
    }
  }
  $('timeline').append(row)
}

function renderBridge({ bridge, guests, outbox }) {
  if (!bridge) return show('bridge-status','此房间未启用飞书')
  const { group_scope, sync_status, push_paused, last_error } = bridge
  $('bridge-status').append(badge(sync_status,sync_status),element('span',group_scope),
    element('div',push_paused ? '推送暂停 · ' + last_error : '推送正常'))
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
    $('guests').append(element('div',guest.display_name + ' · ' + guest.approval_status))
    if (guest.approval_status === 'pending_first_post') $('guests').append(control('批准访客','approve-guest',
      () => updateRoom(roomPath() + '/guests/' + guest.guest_id + '/approve',{})))
  }
  if (outbox.length) show('delivery',outbox[0].status + ' · ' + JSON.stringify(outbox[0].payload_redacted))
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
  if (!text) return '请先填写内容'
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
    dot.title = '飞书 · ' + state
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
  if (!key || !title) return '请填写条目编号和标题'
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
  const money = fen => '¥' + (fen / 100).toFixed(2)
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
  $('quota-budget').value = room?.monthly_budget_fen ?? 0
  $('quota-tokens').value = room?.token_limit ?? 0
  $('quota-cost').value = $('quota-cost').dataset.saved = String(room?.used_cost_fen ?? 0)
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
    const row = line(device.display_name,badge(device.cli_adapter,''))
    if (device.status === 'online') {
      const option = element('option',device.display_name + ' · ' + device.cli_adapter)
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
      element('small',run.cli_adapter + ' · ' + run.output_excerpt))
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
      node.append(input,control('标记已执行 / 提交成果','tool-consume',() =>
        changeExecution(url + '/consume',{ deliverable_summary:input.value })))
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
const editedUsage = name => value(name) === $(name).dataset.saved ? undefined : Number(value(name))
bind('quota-save',() => changeExecution(budgetPath,{ room_id:selectedRoom.room_id,
  monthly_budget_fen:Number(value('quota-budget')),used_cost_fen:editedUsage('quota-cost'),
  token_limit:Number(value('quota-tokens')),used_tokens:editedUsage('quota-used'),
  warn_threshold_pct:Number(value('quota-warn')),hard_cap_enabled:$('quota-cap').checked },'PUT'))
bind('device-create',() => changeExecution(devicePath,{ display_name:value('device-name'),cli_adapter:value('device-adapter') }))
bind('run-create',() => changeExecution(executionPath('execution-runs'),{ device_id:value('run-device'),
  prompt_summary:value('run-prompt'),estimated_cost_fen:Number(value('run-cost')),estimated_tokens:Number(value('run-tokens')) }))
bind('file-create',() => changeExecution(executionPath('file-grants'),{ file_name:value('file-name'),
  path_scope:value('file-path'),access_level:value('file-access'),granted_to_principal:value('file-principal') }))
bind('tool-create',() => changeExecution(executionPath('tool-grants'),{ tool_name:value('tool-name'),
  action_scope:value('tool-scope'),target_principal:value('tool-principal') }))


const channelNames = { dingtalk:'钉钉',dingtalk_webhook:'钉钉群机器人',feishu:'飞书',wecom:'企业微信',
  wecom_webhook:'企业微信群机器人',wechat_kf:'微信客服',wechat_service_account:'微信服务号 / 公众号',
  paperclip:'Paperclip',oa:'OA',ledger:'台账',cli_bridge:'CLI 桥接',mcp:'MCP 连接器' }
const agentStates = { active:'运行中',paused:'已暂停',terminated:'已停用' }
const healthLabels = { mock_ready:'模拟就绪',connected:'已连接',disconnected:'未连接',degraded:'降级' }
const studioPath = view => '/v1/internal/' + view
const budgetLabel = fen => money(fen) + ' · ' + fen + ' 分'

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
  show('agent-summary',summary.active + ' / ' + summary.total + ' 运行中　月预算 ' + budgetLabel(summary.total_monthly_budget_fen))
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
    const card = element('div','')
    card.className = 'studio-card'
    card.append(element('strong',a.display_name),badge(a.adapter_type,'agent'),
      badge(agentStates[a.status],a.status === 'active' ? 'ready' : 'warning'),
      element('p',a.agent_key + ' · ' + a.role_title + '　汇报给 ' + (names.get(a.reports_to_agent_id) ?? '无（顶层）')),
      element('div','月预算 ' + budgetLabel(a.monthly_budget_fen) + '　已用 ' + budgetLabel(a.spent_month_fen)))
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
    if (can_manage) card.append(controls)
    $('agent-list').append(card)
  }
}

bind('agent-create',async () => {
  const agent = await studioChange('agents','',{
    agent_key:value('agent-key'),display_name:value('agent-name'),role_title:value('agent-role'),
    reports_to_agent_id:value('agent-parent') || null,adapter_type:value('agent-adapter'),
    system_prompt:value('agent-prompt'),monthly_budget_fen:$('agent-budget').valueAsNumber,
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
      const state = badge(entry.readiness,entry.readiness === 'missing_env_credentials' ? 'warning' : 'ready')
      state.title = '已登记 ' + entry.configured_count + ' · 实时 ' + entry.live_count + ' · 模拟 ' + entry.mock_count
      row.append(platform,element('span',entry.compliance_mode),levelBadge(entry.default_max_data_level),state)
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
  card.append(element('strong',c.display_name),badge(live ? '实时' : '模拟',''),
    badge(healthLabels[c.health_status],live ? 'warning' : 'ready'),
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
  catch { throw Object.assign(new Error('请粘贴有效的方案包 JSON'),{ code:'invalid_json' }) }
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
    if (!destination) throw Object.assign(new Error('请填写' + input.closest('label').textContent),{ code:'missing_destination' })
    if (input.name === 'agent_id' && (!/^[1-9]\d*$/.test(destination) || !Number.isSafeInteger(Number(destination))))
      throw Object.assign(new Error('企业微信应用编号须为安全范围内的正整数'),{ code:'invalid_agent_id' })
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
        throw Object.assign(new Error('请输入无凭据、无参数的端点地址'),{ code:'invalid_endpoint' })
      }
    }
    if (input) config_safe[key] = input
  }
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
const levelBadge = level => badge(level,level.slice(0,2))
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
    line('最高密级',levelBadge(config.max_data_level),badge(config.transport_mode,'neutral')))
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
  show('boundary-list',policies.length ? '' : '暂无策略，可先试算再保存。')
  for (const p of policies) {
    const button = element('button',p.scope_type + ' / ' + p.scope_ref)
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
  const { data } = await request(studioPath('data-boundaries'),policyForm(),{ method:'PUT' })
  editPolicy(data)
  await loadBoundaries(true)
  return '已更新 ' + data.scope_ref
})
for (const key of ['boundary-editor','boundary-text']) $(key).oninput = () => show('boundary-result','')
async function previewBoundary(text,policy) {
  const { data } = await request(studioPath('data-boundaries') + '/preview',{
    text,...policy,record_event:true })
  const decision = { allow:'放行',redact_only:'脱敏后放行',block:'超出上限 · 阻断' }[data.decision]
  $('boundary-result').replaceChildren(line('原始密级命中',...data.matched_levels.map(levelBadge)),
    line('出站判定',badge(decision,data.blocked ? 'blocked' : 'ready')),
    element('small','脱敏后对方可见内容' + (data.blocked ? '（仅预览）' : '')),element('p',data.recipient_preview.text || '无'))
  if (!$('boundary-management').hidden) await loadEvents()
  return decision
}
bind('boundary-preview',() => {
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
  const rows = data.classifications.map(r => [
    r.field_pattern,r.match_mode,levelBadge(r.data_level),r.redaction_strategy,r.replacement_text,r.description,
    registryActions(() => editClassification(r),async () => {
      await request(classificationsPath + '/' + encodeURIComponent(r.classification_id),undefined,{ method:'DELETE' })
      editClassification()
      await loadClassifications()
    })])
  registry('classification-list','字段级密级标签',['字段模式','匹配方式','密级','策略','替换文本','说明','操作'],rows,'暂无字段标签')
}
$('classification-reset').onclick = () => editClassification()
bind('classification-save',async () => {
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
  const rows = data.events.map(r => [new Date(r.created_at).toLocaleString(),r.event_id,r.channel_type,
    badge(r.action_taken,styles[r.action_taken]),levelBadge(r.detected_level),levelBadge(r.max_allowed_level),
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
    const cells = [r.action_type,r.channel_scope,badge(r.risk_tier,r.risk_tier.slice(0,2)),r.require_oa_approval ? '需要' : '无需']
    if (!compact) cells.push(r.description,registryActions(() => editRule(r),async () => {
      await request(rulesPath + '/' + encodeURIComponent(r.rule_id),undefined,{ method:'DELETE' })
      editRule()
      await loadRules()
    }))
    return cells
  })
  registry(compact ? 'boundary-rules' : 'rule-list','确认点规则',headers,rows,'暂无规则，未登记动作默认按 G1_LIGHT_CONFIRM 处理')
}
$('rule-reset').onclick = () => editRule()
bind('rule-save',async () => {
  await request(rulesPath,{ action_type:value('rule-action'),channel_scope:value('rule-scope') || '*',
    risk_tier:value('rule-tier'),require_oa_approval:$('rule-oa').checked,description:value('rule-description') })
  editRule()
  await loadRules()
})
bind('manage-rules',async () => {
  await openCheckpoints()
  $('checkpoint-rules').scrollIntoView({ block:'center' })
})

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
    const budget = p.action_type.startsWith('workflow_budget:') && evidence.node_run_id
    card.append(element('strong',budget ? '预算超额审批' : step ? '流程确认' : p.action_type),badge(tier,tier.slice(0,2)),
      badge(checkpointStates[p.status],p.status === 'pending' ? 'warning' : 'neutral'))
    const strict = tier === 'G2_STRICT_SOD'
    const oaBlocked = strict && !['approved','not_required'].includes(p.oa_approval_status)
    if (strict) card.append(oaBlocked ? badge('OA 未批准（禁止放行）','blocked') :
      p.oa_approval_status === 'approved' ? badge('OA 已批准','ready') : badge('无需 OA','neutral'))
    card.append(element('p',p.reason_summary + ' · ' + p.requested_by))
    if (step) card.append(element('small','第 ' + evidence.step_order + ' 步 · Skill ' + evidence.skill_key +
      ' · ' + levelChoices[evidence.max_data_level]))
    if (budget) card.append(element('div','月预算 ' + evidence.monthly_budget_fen + ' 分 · 已用 ' +
      evidence.spent_month_fen + ' 分 · 本步 ' + evidence.step_cost_fen + ' 分'),
      badge('超出 ' + evidence.overage_fen + ' 分','blocked'))
    else card.append(element('div','脱敏证据 · ' + JSON.stringify(step ? evidence.output_preview : evidence.recipient_preview?.payload ?? {})))
    card.append(element('small','不可逆影响 · ' + (p.irreversible_impact || '未说明') + '　回滚 · ' + (p.rollback_hint || '未说明')))
    if (p.status === 'pending') {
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
  let evidence_payload
  try { evidence_payload = JSON.parse(value('checkpoint-evidence') || '{}') }
  catch { throw Object.assign(new Error('证据需为有效的 JSON 对象'),{ code:'invalid_json' }) }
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

function workflowError(code) {
  const messages = {
    template_agent_conflict:'模板标识已被其他助手使用，请在助手管理中核对执行适配器。',
    template_connector_conflict:'模板标识已被其他通道使用，请在统一连接器中核对类型和模拟模式。',
    template_workflow_conflict:'已有同名流程绑定了其他助手或通道。已保留原流程，请先核对配置。',
    management_required:'请切换到管理员或目录复核人视角后再试。',
    SKILL_NOT_REGISTERED:'请先在技能注册表中登记并启用流程所需的技能。',
    TOOL_NOT_BOUND_TO_SKILL:'请核对技能和连接器的工具白名单及允许的通道类型。',
    workflow_has_no_nodes:'请先为流程配置节点。',
    workflow_not_active:'该流程当前无法运行，请选择已启用的流程。'
  }
  return messages[code] || '暂时无法加载流程，请刷新页面后重试。'
}

function clearWorkflows() {
  workflow = workflowRun = undefined
  workflowHistory = []
  canManageWorkflows = false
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
  if (!skill_code || !name) throw Object.assign(new Error('请填写技能代码和名称'),{ code:'missing_skill' })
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
    const actions = line(t.nodes.length + ' 个节点')
    if (applied) actions.append(badge('v' + applied.version_no,'neutral'),badge(selected ? '当前流程' : '已初始化','ready'))
    actions.append(apply)
    card.append(element('strong',t.display_name),badge(t.industry_tag,'agent'),element('p',t.description),actions)
    $('workflow-templates').append(card)
  }
}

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
        element('code',result.execution_mode))
      if (budgetGate(result)) title.append(badge('预算超额 G1 拦截','blocked'))
      else title.append(badge(result.status === 'succeeded' ? '已执行' : runLabels[result.status],
        result.status === 'succeeded' ? 'ready' : 'neutral'))
      const fields = element('dl','')
      for (const [label,detail] of [
        ['Agent',node?.agent_name || result.agent_id],['Skill',result.skill_code],
        ['连接器 / 工具',[node?.connector_name || result.connector_id,result.tool_name].filter(Boolean).join(' / ')],
        ['数据边界',result.boundary_action],['耗时',result.duration_ms + ' ms'],['费用',result.cost_fen_delta + ' 分']
      ]) {
        const pair = element('div','')
        pair.append(element('dt',label),element('dd',detail || '—'))
        fields.append(pair)
      }
      const output = result.output_redacted_json
      log.append(title,fields,element('pre','脱敏输出 · ' + (output ? JSON.stringify(output) : '无查看权限')))
      card.append(log)
    }
    list.append(card)
  }
}

function renderPipeline(run) {
  workflowRun = run
  const waiting = workflowPaused(run)
  const unavailable = !workflow ? '请先初始化行业模板' : workflow.status === 'archived' ? '已归档，请选择其他流程' :
    workflow.status === 'draft' ? '草稿，请先启用流程' : !workflow.nodes.length ? '请先配置流程节点' : ''
  $('workflow-checkpoint').hidden = !waiting
  $('workflow-version').hidden = !workflow
  show('workflow-version',workflow ? 'v' + workflow.version_no : '')
  $('workflow-run').disabled = !!unavailable || !canManageWorkflows || waiting || run?.status === 'running'
  const revised = run && run.workflow_version_no !== workflow.version_no
  const summary = waiting ? '锁定 v' + run.workflow_version_no + ' · ' + runLabels[run.status] :
    unavailable || (revised ? '流程已更新，待执行' : run ? runLabels[run.status] : '待执行')
  show('workflow-run-state',summary + (canManageWorkflows ? '' : ' · 只读，需管理员或复核人运行'))
  $('workflow-pipeline').replaceChildren()
  const nodes = waiting && run.nodes_snapshot_json?.length ? run.nodes_snapshot_json : workflow?.nodes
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
  $('workflow-select').replaceChildren(...catalog.workflows.map(w => option(w.display_name,w.workflow_id)))
  $('workflow-select').hidden = !selected
  $('workflow-select').value = selectedWorkflowId || ''
  renderReadiness(readiness,library.templates[0])
  renderTemplates(library.templates,catalog.workflows)
  renderPipeline(workflowHistory[0])
  renderSkills(registryData?.skills)
  $('workflow-content').hidden = false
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
bind('demo-install',async () => {
  tab('workflows')
  await loadWorkflows()
  highlight(employee() ? 'workflow-templates' : 'workflow-notice')
})
bind('demo-boundary',async () => {
  tab('data-boundaries')
  await loadBoundaries()
  // Run a fixed example without saving a policy or forwarding user input.
  const decision = await previewBoundary('采购单价 980 元',{ max_outbound_level:'L2_INTERNAL',block_on_violation:true })
  $('boundary-result').prepend(element('small','演示样例 · 采购单价，出站上限 L2'))
  highlight('boundary-demo')
  return decision
})
bind('demo-review',async () => {
  await openCheckpoints('pending')
  highlight('checkpoint-list')
})
bind('demo-export',async () => {
  tab('connectors')
  $('connector-wizard').open = false
  const detail = await loadStudio('connectors')
  highlight($('bundle-panel').hidden ? 'connector-grid' : 'bundle-panel')
  return detail
})

switchSession()
setTimeout(pollRoom,5000)
