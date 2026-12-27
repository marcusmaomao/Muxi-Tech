import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'
import { authorize } from './collab.mjs'

const sorted = members => [...new Set(members)].sort()
const ok = body => ({ status: 200, body })

export function createMockFeishuBridge() {
  const chats = new Map(), outbox = []
  let failure
  function chat(id) {
    if (!chats.has(id)) throw new Error('chat_not_found')
    return chats.get(id)
  }
  function setChatMembers(id, members) { chat(id).members = sorted(members) }
  function addMembers(id, members) { setChatMembers(id,[...chat(id).members,...members]) }
  return {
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

export function createLiveFeishuBridge({ fetch: fetchImpl = globalThis.fetch } = {}) {
  const base = process.env.FEISHU_API_BASE || 'https://open.feishu.cn'
  const isOpenId = id => typeof id === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(id)
  const tokens = new Set()
  async function api(path, body, bearer) {
    const response = await fetchImpl(base + '/open-apis/' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
      body: JSON.stringify(body)
    })
    const text = await response.text()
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
      const secrets = [bearer,process.env.FEISHU_APP_SECRET,...tokens].filter(Boolean)
      for (const value of secrets.sort((a,b) => b.length - a.length)) msg = msg.replaceAll(value,'[redacted]')
      if (/authorization|app_secret|tenant_access_token/i.test(msg)) msg = '[redacted]'
      msg = msg.replaceAll('\0','').slice(0,200).toWellFormed()
      const reason = hasCode ? ' (code=' + code + ')' : ''
      throw new Error('Feishu HTTP ' + response.status + reason + (msg ? ': ' + msg : ''))
    }
    return result
  }
  async function im(path, body) {
    const { FEISHU_APP_ID: app_id, FEISHU_APP_SECRET: app_secret } = process.env
    if (!app_id || !app_secret) throw new Error('Missing FEISHU_APP_ID or FEISHU_APP_SECRET')
    const auth = await api('auth/v3/tenant_access_token/internal',{ app_id, app_secret })
    if (!auth.tenant_access_token) throw new Error('Feishu authentication failed')
    return (await api('im/v1/' + path,body,auth.tenant_access_token)).data
  }
  const membersPath = id => 'chats/' + encodeURIComponent(id) + '/members?member_id_type=open_id'
  return {
    async createChat({ name, owner_id, members, group_scope }) {
      const owner = isOpenId(owner_id) ? owner_id : process.env.FEISHU_OWNER_OPEN_ID
      const users = members.filter(id => isOpenId(id) && id !== owner)
      const body = { name, external: group_scope === 'external_customer' }
      if (isOpenId(owner)) body.owner_id = owner
      if (users.length) body.user_id_list = users
      const { chat_id } = await im('chats?user_id_type=open_id',body)
      return { chat_id }
    },
    addMembers: (id, members) => im(membersPath(id),{ id_list: members }),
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
  const expected = sorted([owner_id,...members])
  let chat = existing?.chat_id ?? null, observed = [], error = null, status = 'failed'
  if (!chat) {
    try {
      const created = await feishu.createChat({ name: business_no, owner_id, members: expected, group_scope: scope })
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
function redact(value) {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([name]) => !sensitive.test(name)).map(([name,v]) => [name,redact(v)]))
  if (typeof value === 'string' && /cost_fen|oa_instance|毛利率|margin|internal_cost|profit/i.test(value))
    return '[已脱敏]'
  return value
}

async function outbound(client, feishu, bridge, { message_kind, text, payload = {} }) {
  if (!field(message_kind) || typeof text !== 'string' || !text.trim()) fail(422,'invalid_message')
  const { tenant_id, room_id, chat_id, group_scope, push_paused, sync_status } = bridge
  const content = { message_kind, text, payload }
  const data = group_scope === 'external_customer' ? { ...redact(content), redacted: true } : content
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
  if (inbound) return ingest(client,bridge,body)
  if (route === 'outboundFeishuBridge') return outbound(client,feishu,bridge,body)
  if (route !== 'approveGuest') fail(404,'route_not_found')
  const { action = 'approve' } = body
  if (!['approve','block'].includes(action)) fail(422,'invalid_guest_action')
  const { rows: [guest] } = await client.query(`UPDATE pcx.external_guest SET approval_status=$4,approved_by_person_id=$5
    WHERE tenant_id=$1 AND room_id=$2 AND guest_id=$3 RETURNING *`,
  [tenant_id,room_id,ctx.guest_id,action === 'approve' ? 'approved' : 'blocked',ctx.person_id])
  if (!guest) fail(404,'guest_not_found')
  return ok(guest)
}
