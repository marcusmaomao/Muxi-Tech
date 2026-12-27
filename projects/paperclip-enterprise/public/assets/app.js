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
const panels = ['directory','room','tasks','quote','register','audit']
function tab(name) {
  for (const item of panels) {
    $(['audit','register'].includes(item) ? item + '-panel' : item).hidden = item !== name
    $('nav-' + item).setAttribute('aria-current', String(item === name))
  }
}
for (const name of panels) $('nav-' + name).onclick = () => tab(name)
tab('directory')

let bearer, tenant, actor, seq = 0, lastStatus
let manifest, diff, plan, room, task, assignee, preview, receipt, drop = false
const rooms = new Map(), frozenTags = new Map()
const action = 'register_quote'
const employee = () => value('role') === 'employee'
const now = () => new Date().toISOString()
const id = () => crypto.randomUUID()
const path = (no, v) => '/v1/cases/' + encodeURIComponent(no) + '/versions/' + v
const current = () => path(value('business'),Number(value('version')))
const lookup = () => path(value('lookup'),Number(value('lookup-version')))
const reapprove = () => '需新建 V' + ((receipt?.data.version_no || Number(value('version'))) + 1) + ' 重新审批'

async function request(url, body, { auth = bearer, etag, idem } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (auth) headers.Authorization = 'Bearer ' + auth
  if (body && url.startsWith('/v1/')) headers['Idempotency-Key'] = idem || id()
  if (etag) headers['If-Match'] = etag
  const res = await fetch(url, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) })
  const data = await res.json()
  lastStatus = res.status
  if (!res.ok) throw Object.assign(new Error(data.code + ' · ' + data.reason), { code: data.code })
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
  rooms.clear()
  frozenTags.clear()
  manifest = diff = plan = room = task = assignee = undefined
  drop = false
  show('fault','注入下一次登记丢回执故障 (dropNextResponse)')
  clearQuote()
  for (const name of ['members','task-result','history','directory-result','ledger','trace-result','telemetry','actor'])
    show(name,'')
  $('amount').disabled = false
  tab('directory')
}
function switchSession() {
  return perform('切换身份',async () => {
    if (tenant !== value('tenant')) reset()
    tenant = value('tenant')
    actor = employee() ? 'U01' : 'worker-1'
    bearer = null
    bearer = await session(value('role'),actor)
    show('actor',employee() ? 'U01 · 申请与审批演练，禁止登记' : 'worker-1 · 受控登记与对账')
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
  const op = await request(plans,{ business_no,project_ref:'P-09',instruction:'核对报价',bridge:'none' },{ auth })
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
})
async function readRoom() {
  const auth = await as('U04')
  await reloadPlan(auth)
  room = await request('/v1/rooms/' + plan.data.plan_id,undefined,{ auth })
  rooms.set(plan.business,room.data.room_ref)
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
switchSession()
