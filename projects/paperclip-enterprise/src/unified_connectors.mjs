import { digest, fail, field } from './common.mjs'

const mandatory = ['cost_fen','internal_cost','margin_rate','oa_instance']
const sensitive = /secret|apikey|token|password|passwd|privatekey|credential|authorization|cookie/i

export function rejectSecrets(value, depth = 0) {
  if (depth > 64) fail(400,'invalid_depth')
  if (typeof value === 'string' && (!value.isWellFormed() || value.includes('\0'))) fail(400,'invalid_text')
  if (!value || typeof value !== 'object') return
  for (const [name,item] of Object.entries(value)) {
    if (sensitive.test(name.replace(/[^a-z]/gi,''))) fail(400,'secret_field_forbidden')
    if (!field(name)) fail(400,'invalid_field')
    rejectSecrets(item,depth + 1)
  }
}

export function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400,'invalid_object')
  return value
}

export function safeConfig(config) {
  object(config)
  if (config.endpoint_url !== undefined) {
    if (typeof config.endpoint_url !== 'string') fail(400,'invalid_endpoint')
    let url
    try { url = new URL(config.endpoint_url) } catch { fail(400,'invalid_endpoint') }
    if (url.username || url.password || url.search || url.hash) fail(400,'secret_field_forbidden')
    if (!['http:','https:'].includes(url.protocol)) fail(400,'invalid_endpoint')
  }
  return config
}

export function policy(input = {}) {
  const { strip_fields = [] } = object(input)
  if (!Array.isArray(strip_fields) || !strip_fields.every(s => field(s) && s.trim())) fail(400,'invalid_strip_fields')
  return { strip_fields:[...new Set([...mandatory,...strip_fields.map(s => s.trim().toLowerCase())])] }
}

export function redact(payload, input) {
  const strip = new Set(policy(input).strip_fields), removed = new Set()
  function clean(value) {
    if (Array.isArray(value)) return value.map(clean)
    if (!value || typeof value !== 'object') return value
    const entries = []
    for (const [name,item] of Object.entries(value)) {
      if (strip.has(name.toLowerCase())) removed.add(name)
      else entries.push([name,clean(item)])
    }
    return Object.fromEntries(entries)
  }
  return { payload_sent:clean(payload),redacted_fields:[...removed].sort() }
}

export class ChannelAdapter {
  constructor(type) { this.type = type }

  testHealth({ mode }) {
    // Live transports require a trusted deployment integration. Never fetch a user-supplied URL.
    return mode === 'mock' ? { simulated:true,health_status:'mock_ready' } :
      { simulated:false,health_status:'disconnected',detail:'live_transport_unavailable' }
  }

  envelope(connector, payload) {
    return { channel:this.type,destination:connector.connector_id,payload }
  }

  dispatch(connector, sanitizedPayload, idempotencyKey) {
    if (connector.mode !== 'mock') return { accepted:false,reason:'live_transport_unavailable' }
    const message = this.envelope(connector,sanitizedPayload)
    return { accepted:true,channel:this.type,receipt_id:digest([connector.connector_id,message,idempotencyKey]),
      ...this.routingReceipt(message) }
  }

  routingReceipt() {
    return {}
  }
}

class GroupBridge extends ChannelAdapter {
  envelope(connector, payload) {
    const { group_scope_policy = 'internal',group_id } = connector.config_safe ?? {}
    return { ...super.envelope(connector,payload),group_scope_policy,
      destination:group_id ?? payload.group_id ?? connector.connector_id }
  }

  routingReceipt({ destination,group_scope_policy }) {
    return { group_id:destination,group_scope_policy }
  }
}

class DingTalkBridge extends GroupBridge {
  constructor() { super('dingtalk') }

  envelope(connector, payload) {
    const group = super.envelope(connector,payload)
    return { ...group,openConversationId:group.destination,
      msgKey:'sampleText',msgParam:{ content:typeof payload.text === 'string' ? payload.text : JSON.stringify(payload) } }
  }
}

export const channels = new Map([
  ['dingtalk',new DingTalkBridge()],
  ...['feishu','wecom'].map(type => [type,new GroupBridge(type)]),
  ...['paperclip','oa','ledger','cli_bridge'].map(type => [type,new ChannelAdapter(type)])
])
