import { auditBoundary, denied, inboundPolicies, loadClassifications, previewBoundary,
  recordBoundaryEvent, scopedPolicies } from './data_boundary.mjs'
import { rejectSecrets } from './unified_connectors.mjs'
import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'
import { hasRole } from './auth.mjs'
import { authorize } from './collab.mjs'

const isOpenId = id => typeof id === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(id)
const sorted = members => [...new Set(members)].sort()
const ok = body => ({ status: 200, body })

export function createMockFeishuBridge({ allow_sensitive_internal_outbound = false, botAppId, botOpenId } = {}) {
  const chats = new Map(), outbox = []
  let failure
  function chat(id) {
    if (!chats.has(id)) throw new Error('chat_not_found')
    return chats.get(id)
  }
  function setChatMembers(id, members) { chat(id).members = sorted(members) }
  function addMembers(id, members) { setChatMembers(id,[...chat(id).members,...members]) }
  return {
    allow_sensitive_internal_outbound, botAppId, botOpenId,
    async createChat({ name, owner_id, members, group_scope }) {
      if (failure) {
        const reason = failure
        failure = null
        throw new Error(reason)
      }
      const chat_id = randomUUID()
      chats.set(chat_id,{ chat_id, name, owner_id, group_scope, members: sorted([owner_id,...members]) })
      return { chat_id, members: [...chat(chat_id).members] }
    },
    setPullMessages(id, items) { chat(id).items = structuredClone(items) },
    pullMessages(id) {
      return structuredClone(chat(id).items ?? [
        { message_id:id + '-1',sender_ref:'售前',text:'报价已更新，折扣后的价格等待财务审批。' },
        { message_id:id + '-2',sender_ref:'销售',text:'合同付款条款已确认，请核对周五交付计划。' }
      ])
    },
    addMembers, setChatMembers, injectDriftMembers: addMembers,
    removeMembers(id, members) { setChatMembers(id,chat(id).members.filter(m => !members.includes(m))) },
    listMembers(id) { return [...chat(id).members] },
    async sendMessage(chat_id, payload) {
      chat(chat_id)
      const message_id = randomUUID()
      outbox.push({ chat_id, message_id, payload: structuredClone(payload) })
      return { message_id }
    },
    failNextCreateChat(reason = 'create_chat_failed') { failure = reason },
    listChats: () => structuredClone([...chats.values()]),
    getOutbox: () => structuredClone(outbox)
  }
}

export function createLiveFeishuBridge({ fetch: fetchImpl = globalThis.fetch, allow_sensitive_internal_outbound = false,
  pcx = false } = {}) {
  const base = (!pcx && process.env.FEISHU_API_BASE) || 'https://open.feishu.cn'
  const appId = () => pcx ? process.env.PCX_FEISHU_APP_ID : process.env.FEISHU_APP_ID
  const appSecret = () => pcx ? process.env.PCX_FEISHU_APP_SECRET : process.env.FEISHU_APP_SECRET
  const tokens = new Set()
  async function api(path, body, bearer) {
    let response, text
    try {
      response = await fetchImpl(base + '/open-apis/' + path, {
        method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10000), redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
        body: JSON.stringify(body)
      })
      text = await response.text()
    } catch { throw new Error('Feishu request failed') }
    let result
    try { result = JSON.parse(text) } catch {
      if (response.ok) throw new Error('Invalid Feishu response')
    }
    if (typeof result?.tenant_access_token === 'string' && result.tenant_access_token)
      tokens.add(result.tenant_access_token)
    const code = result?.code
    const hasCode = Number.isSafeInteger(code) || (typeof code === 'string' && /^-?\d+$/.test(code))
    if (response.ok && !hasCode) throw new Error('Invalid Feishu response')
    if (!response.ok || code !== 0) {
      // Never persist raw error pages or echoed credentials.
      let msg = typeof result?.msg === 'string' ? result.msg : ''
      const secrets = [bearer,appSecret(),appId(),...tokens].filter(Boolean)
      for (const value of secrets.sort((a,b) => b.length - a.length)) msg = msg.replaceAll(value,'[redacted]')
      if (/authorization|app_secret|tenant_access_token/i.test(msg)) msg = '[redacted]'
      msg = msg.replaceAll('\0','').slice(0,200).toWellFormed()
      const reason = hasCode ? ' (code=' + code + ')' : ''
      throw new Error('Feishu HTTP ' + response.status + reason + (msg ? ': ' + msg : ''))
    }
    return result
  }
  async function im(path, body) {
    const app_id = appId(), app_secret = appSecret()
    if (!app_id || !app_secret) throw new Error('Missing FEISHU_APP_ID or FEISHU_APP_SECRET')
    const auth = await api('auth/v3/tenant_access_token/internal',{ app_id, app_secret })
    if (!auth.tenant_access_token) throw new Error('Feishu authentication failed')
    return (await api('im/v1/' + path,body,auth.tenant_access_token)).data
  }
  const membersPath = id => 'chats/' + encodeURIComponent(id) + '/members?member_id_type=open_id'
  return {
    live: true, allow_sensitive_internal_outbound,
    get botAppId() { return appId() },
    get botOpenId() { return process.env.FEISHU_BOT_OPEN_ID },
    async pullMessages(id) {
      const data = await im('messages?container_id_type=chat&container_id=' + encodeURIComponent(id) + '&page_size=20')
      if (!Array.isArray(data?.items)) throw new Error('Invalid Feishu response')
      return data.items
    },
    async createChat({ name, owner_id, members, group_scope }) {
      const owner = isOpenId(owner_id) ? owner_id : process.env.FEISHU_OWNER_OPEN_ID
      const users = members.filter(id => isOpenId(id) && id !== owner)
      const body = { name, external: group_scope === 'external_customer' }
      if (isOpenId(owner)) body.owner_id = owner
      if (users.length) body.user_id_list = users
      const { chat_id } = await im('chats?user_id_type=open_id',body)
      return { chat_id }
    },
    async addMembers(id, members) {
      const id_list = members.filter(isOpenId)
      if (id_list.length) await im(membersPath(id),{ id_list })
    },
    async listMembers(id) {
      const members = []
      let page = ''
      do {
        const data = await im(membersPath(id) + page)
        for (const item of data.items) members.push(item.member_id)
        if (data.has_more && !data.page_token) throw new Error('Incomplete Feishu membership')
        page = data.has_more ? '&page_token=' + encodeURIComponent(data.page_token) : ''
      } while (page)
      return sorted(members)
    },
    sendMessage: (receive_id, payload) => im('messages?receive_id_type=chat_id',{
      receive_id, msg_type: 'text', content: JSON.stringify({ text: payload.text })
    })
  }
}

export function groupScope(scope = 'internal') {
  if (!['internal','external_customer'].includes(scope)) fail(422,'invalid_group_scope')
  return scope
}

// The tenant write lock also serializes retries, membership checks and sends.
export async function syncBridge(client, feishu, room, members, scope, existing, repair = true) {
  const { tenant_id, room_id, owner_id, business_no } = room
  let expected = sorted([owner_id,...members]), chatOwner = owner_id
  if (feishu.live) {
    const { rows } = await client.query(`SELECT user_id,feishu_open_id FROM pcx.feishu_user_mapping
      WHERE tenant_id=$1 AND user_id=ANY($2::text[])`,[tenant_id,expected])
    const mappings = new Map(rows.map(r => [r.user_id,r.feishu_open_id]))
    chatOwner = mappings.get(owner_id) ?? (isOpenId(owner_id) ? owner_id : process.env.FEISHU_OWNER_OPEN_ID)
    expected = sorted([chatOwner,...members.map(id => mappings.get(id) ?? id)].filter(isOpenId))
  }
  let chat = existing?.chat_id ?? null, observed = [], error = null, status = 'failed'
  if (!chat) {
    try {
      const created = await feishu.createChat({ name: business_no, owner_id:chatOwner, members: expected, group_scope: scope })
      if (!field(created.chat_id)) throw new Error('Missing Feishu chat ID')
      chat = created.chat_id
    } catch (err) {
      return persist('failed',String(err.message || err))
    }
    await persist('unsynced',null)
  }
  let failure = 'member_read_failed'
  try {
    observed = sorted(await feishu.listMembers(chat))
    const missing = expected.filter(m => !observed.includes(m))
    if (repair && missing.length && observed.every(m => expected.includes(m))) {
      failure = 'member_add_failed'
      await feishu.addMembers(chat,missing)
      failure = 'member_read_failed'
      observed = sorted(await feishu.listMembers(chat))
    }
    if (observed.some(m => !expected.includes(m))) {
      status = 'drifted_paused'
      error = 'unauthorized_member_drift'
    } else if (observed.length !== expected.length) error = 'missing_members'
    else status = 'synced'
  } catch (err) {
    status = 'drifted_paused'
    error = failure + ': ' + String(err.message || err)
  }
  return persist(status,error)

  async function persist(status,error) {
    const { rows: [bridge] } = await client.query(`INSERT INTO pcx.feishu_group_bridge
      (bridge_id,tenant_id,room_id,owner_person_id,group_scope,chat_id,expected_members,observed_members,
        sync_status,push_paused,last_error)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (tenant_id,room_id) DO UPDATE SET group_scope=excluded.group_scope,chat_id=excluded.chat_id,
        expected_members=excluded.expected_members,observed_members=excluded.observed_members,
        sync_status=excluded.sync_status,push_paused=excluded.push_paused,last_error=excluded.last_error,
        updated_at=clock_timestamp() RETURNING *`, [randomUUID(),tenant_id,room_id,owner_id,scope,chat,
      JSON.stringify(expected),JSON.stringify(observed),status,status !== 'synced',error])
    return bridge
  }
}

const sensitive = /^(?:cost_fen|cost|margin|margin_rate|gross_margin|internal_margin|profit|oa_instance|oa_instance_ref|internal_cost)$/i
function redact(value, removed, parent) {
  if (Array.isArray(value)) return value.map(item => redact(item,removed,parent))
  if (value && typeof value === 'object') {
    const entries = []
    for (const [name,item] of Object.entries(value)) {
      if (sensitive.test(name)) removed.add(name)
      else entries.push([name,redact(item,removed,name)])
    }
    return Object.fromEntries(entries)
  }
  if (typeof value === 'string' && /cost_fen|oa_instance|毛利率|margin|internal_cost|profit/i.test(value)) {
    if (parent) removed.add(parent)
    return '[已脱敏]'
  }
  return value
}

export function outboundContent(scope, content, config = {}, removed = new Set()) {
  if (scope === 'internal' && config.allow_sensitive_internal_outbound === true) return content
  return { ...redact(content,removed), redacted:true }
}

async function outbound(client, feishu, bridge, data) {
  const { message_kind,text } = data
  if (!field(message_kind) || typeof text !== 'string' || !text.trim()) fail(422,'invalid_message')
  const { tenant_id, room_id, chat_id, push_paused, sync_status } = bridge
  let status = 'failed', attempts = 0, code = 'bridge_not_synced'
  if (push_paused || sync_status === 'drifted_paused') {
    status = 'paused_drift'
    code = 'bridge_push_paused'
  } else if (sync_status === 'synced' && chat_id) {
    attempts++
    try {
      await feishu.sendMessage(chat_id,data)
      status = 'sent'
    } catch { code = 'bridge_send_failed' }
  }
  const { rows: [outbox] } = await client.query(`INSERT INTO pcx.feishu_outbox
    (outbox_id,tenant_id,room_id,chat_id,message_kind,payload_redacted,status,attempts,sent_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $7='sent' THEN clock_timestamp() END) RETURNING *`,
  [randomUUID(),tenant_id,room_id,chat_id,data.message_kind,data,status,attempts])
  return status === 'sent' ? { status: 201, body: outbox } :
    { status: attempts ? 502 : 409, body: { code, outbox } }
}

async function ingest(client, bridge, body) {
  const { room_id, tenant_id } = bridge
  const { external_event_id, sender_open_id, sender_name, company_label = '', mentions = [] } = body
  const button = body.event_type === 'card_action' || body.button_action != null
  const text = body.text || (button ? '飞书卡片操作' : '')
  if (body.chat_id !== undefined && body.chat_id !== bridge.chat_id) fail(404,'chat_not_found')
  if (![external_event_id,sender_open_id].every(field) || !Array.isArray(mentions) || !mentions.every(field) ||
      typeof text !== 'string' || !text.trim() || text.includes('\0') || !text.isWellFormed())
    fail(422,'invalid_feishu_event')
  const { rows: [original] } = await client.query('SELECT * FROM pcx.room_message WHERE tenant_id=$1 AND external_event_id=$2',
    [tenant_id,external_event_id])
  const pending = await client.query('SELECT 1 FROM pcx.external_guest WHERE tenant_id=$1 AND pending_posts @> $2::jsonb',
    [tenant_id,JSON.stringify([{ external_event_id }])])
  if (original || pending.rowCount) return ok({ deduplicated: true, ingested: false, vote_created: false,
    message: original?.room_id === room_id ? original : null })

  let guest
  if (bridge.group_scope === 'external_customer') {
    if ((sender_name !== undefined && !field(sender_name)) ||
        (company_label !== '' && !field(company_label))) fail(422,'invalid_guest')
    const ids = [tenant_id,room_id,sender_open_id]
    const { rows: [known] } = await client.query(`SELECT * FROM pcx.external_guest
      WHERE tenant_id=$1 AND room_id=$2 AND feishu_open_id=$3`,ids)
    if (known?.approval_status === 'blocked') fail(403,'guest_blocked')
    if (known || body.is_external_guest === true) {
      const posts = known?.approval_status === 'approved' ? [] : [{ external_event_id, text, mentions }]
      const result = await client.query(`INSERT INTO pcx.external_guest AS g
        (tenant_id,room_id,feishu_open_id,guest_id,display_name,company_label,post_count,pending_posts)
        VALUES ($1,$2,$3,$4,$5,$6,1,$7)
        ON CONFLICT (tenant_id,room_id,feishu_open_id) DO UPDATE SET
          post_count=g.post_count+1,pending_posts=g.pending_posts || excluded.pending_posts RETURNING *`,
      [...ids,randomUUID(),sender_name || sender_open_id,company_label,JSON.stringify(posts)])
      guest = result.rows[0]
      if (posts.length) return { status: 202, body: { status: 'pending_first_post', guest,
        timeline_ingested: false, vote_created: false } }
    }
  }
  const hint = !guest && !button && (text.includes('@机器人') ||
    mentions.some(m => m === 'bot' || m === '机器人' || m.includes('@机器人')))
  const meta = { dispatch_hint: hint, vote_created: false, guest_id: guest?.guest_id, company_label: guest?.company_label }
  const { rows: [message] } = await client.query(`INSERT INTO pcx.room_message
    (tenant_id,room_id,message_id,external_event_id,kind,sender_type,sender_ref,body,mentions,source_channel,meta)
    VALUES ($1,$2,$3,$4,'discussion','human',$5,$6,$7,$8,$9) RETURNING *`,
  [tenant_id,room_id,randomUUID(),external_event_id,guest ? 'guest:' + sender_open_id : sender_open_id,text,
    JSON.stringify(mentions),guest ? 'feishu_external_guest' : 'feishu_internal',meta])
  return { status: 201, body: { ingested: true, timeline_ingested: true, vote_created: false, message } }
}

export async function bridgeRequest(client, ctx, feishu) {
  const { tenant_id, route, body } = ctx
  const inbound = route === 'feishuEvent'
  const room_id = inbound ? body.room_id : ctx.resource
  if (!field(room_id)) fail(422,'invalid_room_id')
  const ids = [tenant_id,room_id]
  const rows = inbound || (route === 'outboundFeishuBridge' && ctx.kind === 'worker')
    ? (await client.query('SELECT * FROM pcx.room WHERE tenant_id=$1 AND room_id=$2',ids)).rows
    : await authorize(client,ctx)
  const room = rows[0]
  if (!room) fail(404,'room_not_found')
  if (body && room.closed_at) fail(409,'room_closed')
  const { rows: [bridge] } = await client.query(
    'SELECT * FROM pcx.feishu_group_bridge WHERE tenant_id=$1 AND room_id=$2',ids)
  if (route === 'getFeishuBridge') {
    const { rows: guests } = await client.query(
      'SELECT * FROM pcx.external_guest WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at',ids)
    const { rows: outbox } = await client.query(
      'SELECT * FROM pcx.feishu_outbox WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at DESC',ids)
    return ok({ room_id, bridge: bridge ?? null, guests, outbox })
  }
  if (route === 'retryFeishuBridge' || route === 'reconcileFeishuBridge') {
    const retry = route === 'retryFeishuBridge'
    if (!retry && !bridge?.chat_id) fail(409,'bridge_not_synced')
    const scope = groupScope(retry && body.group_scope !== undefined ? body.group_scope : bridge?.group_scope)
    if (bridge?.chat_id && scope !== bridge.group_scope) fail(409,'group_scope_locked')
    const members = rows.filter(r => r.effective && r.consent === 'accepted').map(r => r.agent_id ?? r.member_owner)
    const updated = await syncBridge(client,feishu,room,members,scope,bridge,retry)
    if (updated.sync_status === 'failed') return { status: 502, body: updated }
    const unexpected_members = updated.observed_members.filter(m => !updated.expected_members.includes(m))
    return ok(retry ? updated : { ...updated, drifted: unexpected_members.length > 0, unexpected_members })
  }
  if (!bridge) fail(404,'bridge_not_found')
  if (inbound || route === 'outboundFeishuBridge' || route === 'pullFeishuBridge') {
    const policies = await scopedPolicies(client,tenant_id,[['room',room_id],['connector','feishu'],
      ['connector',bridge.bridge_id],['connector',bridge.chat_id]])
    if (route === 'pullFeishuBridge') return pullMessages(client,feishu,bridge,ctx,inboundPolicies(policies))
    const { text = '',payload,...meta } = body
    if (!inbound && (!field(meta.message_kind) || !/^[a-z][a-z0-9_-]*$/i.test(meta.message_kind)))
      fail(422,'invalid_message')
    rejectSecrets(meta)
    rejectSecrets(payload,{ redactText:true })
    if (typeof text !== 'string') fail(422,'invalid_message')
    // Ordinary incoming discussion stays readable on rooms without an inbound
    // policy. A sender cannot apply that exception to an outbound message.
    const explicit_level = inbound ? unconfiguredInboundLevel(policies) : body.explicit_level
    const classifications = await loadClassifications(client,tenant_id)
    const preview = previewBoundary({ text,payload,explicit_level,classifications },inbound ? inboundPolicies(policies) : policies)
    let data
    if (!inbound) {
      // The bridge may impose stricter stripping than the tenant registry.
      // Both the event and any refusal must reflect the final projection.
      const content = { message_kind:meta.message_kind,text:preview.redacted_text,payload:preview.redacted_payload ?? {} }
      const removed = new Set()
      data = outboundContent(bridge.group_scope,content,feishu,removed)
      if (removed.size) {
        if (!preview.blocked) preview.decision = 'redact_only'
        preview.redacted_fields = [...new Set([...preview.redacted_fields,...removed])].sort()
        preview.redacted_text = data.text
        preview.redacted_payload = data.payload
        preview.recipient_preview = { text:data.text,payload:data.payload }
      }
      const paused = bridge.push_paused || bridge.sync_status !== 'synced' || !bridge.chat_id
      await recordBoundaryEvent(client,ctx,{ preview,policies,room_id,channel_type:'feishu',
        connector_id:bridge.bridge_id,action_taken:paused ? 'blocked' : undefined })
    }
    if (preview.blocked) return denied(client,ctx,room_id,'DATA_BOUNDARY_BLOCKED',preview)
    if (policies.length || !inbound) await auditBoundary(client,ctx,room_id,preview.decision,
      { detected_level:preview.detected_level })
    if (inbound) return ingest(client,bridge,{ ...body,text:preview.redacted_text })
    return outbound(client,feishu,bridge,data)
  }
  if (route !== 'approveGuest') fail(404,'route_not_found')
  const { action = 'approve' } = body
  if (!['approve','block'].includes(action)) fail(422,'invalid_guest_action')
  const { rows: [guest] } = await client.query(`UPDATE pcx.external_guest SET approval_status=$4,approved_by_person_id=$5
    WHERE tenant_id=$1 AND room_id=$2 AND guest_id=$3 RETURNING *`,
  [tenant_id,room_id,ctx.guest_id,action === 'approve' ? 'approved' : 'blocked',ctx.person_id])
  if (!guest) fail(404,'guest_not_found')
  return ok(guest)
}

export async function userMappings(client,ctx) {
  const { tenant_id,person_id } = ctx
  if (ctx.route === 'getMappings') {
    const { rows:mappings } = await client.query(
      'SELECT * FROM pcx.feishu_user_mapping WHERE tenant_id=$1 ORDER BY user_id',[tenant_id])
    return ok({ mappings })
  }
  if (!hasRole(ctx,'directory_admin','directory_approver','tenant_admin','room_owner')) {
    const owned = await client.query(`SELECT 1 FROM pcx.room r JOIN pcx.room_plan p
      ON p.tenant_id=r.tenant_id AND p.plan_id=r.room_id JOIN pcx.project_member m
      ON m.tenant_id=r.tenant_id AND m.project_ref=p.project_ref AND m.person_id=r.owner_id
      WHERE r.tenant_id=$1 AND r.owner_id=$2 AND r.closed_at IS NULL AND m.active LIMIT 1`,[tenant_id,person_id])
    if (!owned.rowCount) fail(403,'forbidden')
  }
  const { user_id,feishu_open_id,display_name } = ctx.body
  if (!field(user_id) || /\s/.test(user_id) || (display_name != null && !field(display_name)))
    fail(400,'invalid_mapping')
  if (!isOpenId(feishu_open_id)) fail(400,'invalid_feishu_open_id')
  try {
    const { rows:[mapping] } = await client.query(`INSERT INTO pcx.feishu_user_mapping
      (tenant_id,user_id,feishu_open_id,display_name,updated_by) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (tenant_id,user_id) DO UPDATE SET feishu_open_id=excluded.feishu_open_id,
        display_name=excluded.display_name,updated_by=excluded.updated_by,updated_at=clock_timestamp() RETURNING *`,
    [tenant_id,user_id,feishu_open_id,display_name,person_id])
    return ok(mapping)
  } catch (err) {
    if (err.code === '23505') fail(409,'feishu_open_id_in_use')
    throw err
  }
}

const unconfiguredInboundLevel = policies => policies.length ? undefined : 'L1_PUBLIC'

function pulledText(item) {
  const content = item.body?.content ?? item.text ?? item.content ?? item.body
  if (typeof content !== 'string') return ''
  try {
    const parsed = JSON.parse(content)
    if (typeof parsed?.text === 'string') return parsed.text
    if (typeof parsed === 'string') return parsed
  } catch { /* Plain text is also accepted. */ }
  return content
}

async function quoteWatch(client,tenant,room) {
  const { rows } = await client.query(`SELECT message_id,sender_ref,body,created_at FROM pcx.room_message
    WHERE tenant_id=$1 AND room_id=$2 AND source_channel='feishu_internal'
    ORDER BY created_at DESC,message_id LIMIT 100`,[tenant,room])
  const items = []
  for (const { body,...message } of rows) {
    const matches = body.toLowerCase().match(/报价|价格|交付|审批|合同|毛利|折扣|付款|quote|price|delivery|approval|contract/g)
    if (matches) items.push({ ...message,excerpt:[...body].slice(0,160).join(''),matched_keywords:sorted(matches) })
  }
  return { matched_count:items.length,keywords:sorted(items.flatMap(i => i.matched_keywords)),items,read_only:true }
}

export function senderType(sender, feishu = {}) {
  const bots = [feishu.botAppId,feishu.botOpenId,feishu.app_id,feishu.bot_open_id].filter(field)
  return sender?.sender_type === 'app' || [sender?.id,sender?.open_id,sender?.app_id].some(id => bots.includes(id))
    ? 'agent' : 'human'
}

async function pullMessages(client,feishu,{ tenant_id,room_id,chat_id,group_scope },ctx,policies) {
  if (!chat_id) fail(409,'bridge_not_synced')
  if (group_scope !== 'internal') fail(403,'internal_group_required')
  let items
  try { items = await feishu.pullMessages(chat_id) }
  catch (err) { fail(502,'feishu_pull_failed',feishu.live ? err.message : 'Feishu pull failed') }
  const batch = []
  for (const item of items) {
    if (!item || item.deleted || (item.msg_type && item.msg_type !== 'text')) continue
    const id = item.message_id
    const sender = [item.sender?.id,item.sender?.open_id,item.sender?.app_id,
      item.sender_ref,item.sender_open_id,item.sender_id].find(field)
    const body = pulledText(item)
    if (!field(id) || !field(sender) || !body.trim() || body.includes('\0') || !body.isWellFormed()) continue
    const preview = previewBoundary({ text:body,explicit_level:unconfiguredInboundLevel(policies) },policies)
    if (preview.blocked) return denied(client,ctx,room_id,'DATA_BOUNDARY_BLOCKED',preview)
    batch.push({ item,id,sender,body:preview.redacted_text })
  }
  let inserted_count = 0, pulled_count = 0
  for (const { item,id,sender,body } of batch) {
    const time = item.create_time ? new Date(Number(item.create_time)) : null
    const result = await client.query(`INSERT INTO pcx.room_message
      (tenant_id,room_id,message_id,external_event_id,kind,source_channel,sender_type,sender_ref,body,meta,created_at)
      VALUES ($1,$2,$3,$4,'discussion','feishu_internal',$9,$5,$6,$7,coalesce($8::timestamptz,clock_timestamp()))
      ON CONFLICT (tenant_id,external_event_id) WHERE external_event_id IS NOT NULL DO NOTHING`,
    [tenant_id,room_id,randomUUID(),id,sender,body,{ source:'feishu_inbound',pulled:true,feishu_message_id:id,
      feishu_sender_type:item.sender?.sender_type ?? null },
      Number.isFinite(time?.getTime()) ? time : null,senderType(item.sender,feishu)])
    pulled_count++
    inserted_count += result.rowCount
  }
  return ok({ room_id,chat_id,pulled_count,inserted_count,deduplicated_count:pulled_count-inserted_count,
    quote_watch_summary:await quoteWatch(client,tenant_id,room_id) })
}
