import { dataLevel, levels, previewBoundary, secretField } from './data_boundary.mjs'
import { digest, fail, field } from './common.mjs'
import { cnIm,createCnImAdapter } from './cn_im_adapters.mjs'

const mandatory = ['cost_fen','internal_cost','margin_rate','oa_instance']
const references = new Set(['agent_key','reports_to_agent_key','connector_key','workflow_key','node_key',
  'skill_key','idempotency_key','template_key','item_key'])

function credentialName(name) {
  if (references.has(name)) return false
  const normalized = name.normalize('NFKC').replace(/[^a-z0-9]/gi,'')
  return secretField(name) || /(?:^|[^a-z0-9])key$/i.test(name) || /[a-z]Key$/.test(name) ||
    /(?:^key|(?:app|api|sign|client|public|private|encryption|webhook|auth)key|webhook(?:url|sign)?|signature|^sign)$/i.test(normalized)
}

const inlineCredential = /(?:key|sign(?:ature)?|webhook(?:_?url)?)["']?\s*[:=]|https?:\/\/[^/\s]+@|\/cgi-bin\/webhook\/send\?/i

export function rejectSecrets(value, { redactText = false } = {}, depth = 0) {
  if (depth > 64) fail(400,'invalid_depth')
  if (typeof value === 'string' && (!value.isWellFormed() || value.includes('\0'))) fail(400,'invalid_text')
  if (typeof value === 'string' && !levels.includes(value) &&
      (inlineCredential.test(value.normalize('NFKC')) || (!redactText && secretField(value))))
    fail(400,'secret_field_forbidden')
  if (!value || typeof value !== 'object') return
  for (const [name,item] of Object.entries(value)) {
    if (credentialName(name)) fail(400,'secret_field_forbidden')
    if (!field(name)) fail(400,'invalid_field')
    rejectSecrets(item,{ redactText },depth + 1)
  }
}

export function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400,'invalid_object')
  return value
}

export function safeConfig(config, type) {
  rejectSecrets(object(config))
  if (type === 'mcp') {
    const { allowed_tools = [],max_data_level = 'L2_INTERNAL',transport_mode = 'stdio_disabled' } = config
    if (Object.keys(config).some(k => !['allowed_tools','max_data_level','transport_mode'].includes(k)))
      fail(400,'invalid_mcp_config')
    if (!Array.isArray(allowed_tools) || !allowed_tools.every(t => field(t) && /^[a-zA-Z0-9_.-]+$/.test(t)))
      fail(400,'invalid_allowed_tools')
    if (!['stdio_disabled','http_mock'].includes(transport_mode)) fail(400,'invalid_transport_mode')
    return { allowed_tools:[...new Set(allowed_tools)],max_data_level:dataLevel(max_data_level),transport_mode }
  }
  if (config.endpoint_url !== undefined) {
    if (typeof config.endpoint_url !== 'string') fail(400,'invalid_endpoint')
    let url
    try { url = new URL(config.endpoint_url) } catch { fail(400,'invalid_endpoint') }
    if (url.username || url.password || url.search || url.hash) fail(400,'secret_field_forbidden')
    if (!['http:','https:'].includes(url.protocol)) fail(400,'invalid_endpoint')
  }
  if (cnIm.has(type)) {
    // Provider identity and endpoints are deployment settings. Only retain
    // routing and policy metadata supplied by the tenant.
    const allowed = ['group_scope_policy','read_only','allowed_tools','max_data_level',
      'group_id','chat_id','touser','agent_id','external_userid','open_kfid','open_id']
    if (config.read_only !== undefined && typeof config.read_only !== 'boolean') fail(400,'invalid_read_only')
    return Object.fromEntries(Object.entries(config).filter(([name]) => allowed.includes(name)))
  }
  return config
}

export function policy(input = {}) {
  const { strip_fields = [] } = object(input)
  if (!Array.isArray(strip_fields) || !strip_fields.every(s => field(s) && s.trim())) fail(400,'invalid_strip_fields')
  return { strip_fields:[...new Set([...mandatory,...strip_fields.map(s => s.trim().toLowerCase())])] }
}

export function redact(payload, input) {
  rejectSecrets(payload,{ redactText:true })
  // The legacy helper reports stripped keys separately from inline text masks.
  const { redacted_payload,redacted_fields } = previewBoundary({ payload,reportInlineFields:false },{
    redaction_fields:policy(input).strip_fields,block_on_violation:false
  })
  return { payload_sent:redacted_payload,redacted_fields }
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
    return { accepted:true,channel:this.type,receipt_id:digest([connector.connector_id,message,idempotencyKey]) }
  }
}

export function mcpTool(connector, payload, request = {}) {
  const tools = [request.tool,request.tool_name,payload.tool,payload.tool_name].filter(t => t !== undefined)
  const [tool] = tools
  const config = safeConfig(connector.config_safe,'mcp')
  if (!field(tool) || !config.allowed_tools.includes(tool) || tools.some(t => t !== tool))
    fail(403,'MCP_TOOL_FORBIDDEN')
  return tool
}

class McpAdapter extends ChannelAdapter {
  constructor() { super('mcp') }

  dispatch(connector, payload, key, selected) {
    const tool = mcpTool(connector,payload,{ tool:selected })
    // Studio supplies the selected tool separately after tenant classification.
    // Direct calls still apply mandatory redaction and reject credentials.
    rejectSecrets(payload,{ redactText:true })
    const content = selected === undefined ? redact(payload,connector.redaction_policy).payload_sent : payload
    return { ...super.dispatch(connector,{ tool,payload:content },key),tool }
  }
}

export const channels = new Map([
  ...[...cnIm.keys()].map(type => [type,createCnImAdapter(type)]),
  ...['paperclip','oa','ledger','cli_bridge'].map(type => [type,new ChannelAdapter(type)]),
  ['mcp',new McpAdapter()]
])
