import { createHash,createHmac,timingSafeEqual } from 'node:crypto'
import { digest,fail,field } from './common.mjs'

const describe = (platform_label,compliance_mode,default_max_data_level,...required_env_vars) =>
  ({ platform_label,compliance_mode,default_max_data_level,required_env_vars })

export const cnIm = new Map([
  ['feishu',describe('飞书','官方应用','L2_INTERNAL','PCX_FEISHU_APP_ID','PCX_FEISHU_APP_SECRET')],
  ['dingtalk',describe('钉钉','官方应用','L2_INTERNAL','PCX_DINGTALK_APP_KEY','PCX_DINGTALK_APP_SECRET')],
  ['dingtalk_webhook',describe('钉钉','加签群机器人','L1_PUBLIC','PCX_DINGTALK_WEBHOOK_URL','PCX_DINGTALK_WEBHOOK_SIGN')],
  ['wecom',describe('企业微信','官方应用','L2_INTERNAL','PCX_WECOM_CORP_ID','PCX_WECOM_APP_SECRET')],
  ['wecom_webhook',describe('企业微信','群机器人 Webhook','L1_PUBLIC','PCX_WECOM_WEBHOOK_URL')],
  ['wechat_kf',describe('微信客服','官方客服合规','L1_PUBLIC','PCX_WECHAT_KF_CORP_ID','PCX_WECHAT_KF_SECRET')],
  ['wechat_service_account',describe('微信服务号 / 公众号','官方服务号合规','L1_PUBLIC','PCX_WECHAT_SA_APP_ID','PCX_WECHAT_SA_SECRET')]
])
const businessTools = new Map([
  ['paperclip',describe('Paperclip','受控模拟','L2_INTERNAL')],
  ['oa',describe('OA','受控模拟','L2_INTERNAL')],
  ['mcp',describe('MCP','工具白名单','L2_INTERNAL')],
  ['ledger',describe('账本','受控模拟','L2_INTERNAL')],
  ['cli_bridge',describe('CLI Bridge','禁用主机执行','L2_INTERNAL')]
])

export function assertCompliantConnectorType(type) {
  if (cnIm.has(type) || businessTools.has(type)) return type
  const name = typeof type === 'string' ? type.normalize('NFKC').replace(/[^\p{Letter}\p{Number}]/gu,'') : ''
  if (/wechat|weixin|itchat|webwx|wxhook|wxbot|personalwx|wxpersonal|微信/i.test(name))
    fail(400,'unofficial_wechat_hook_forbidden')
  fail(400,'invalid_connector_type')
}

function configured(type,{ liveEnabled = process.env.PCX_CN_IM_LIVE_ENABLED === 'true' } = {},tenantId) {
  const spec = cnIm.get(type)
  const owner = process.env.PCX_CN_IM_LIVE_TENANT
  if (owner && owner !== tenantId) return false
  if (liveEnabled !== true || !spec || !spec.required_env_vars.every(name => process.env[name]?.trim())) return false
  return !type.endsWith('_webhook') || webhookUrl(type) !== null
}

// Include the deployment's app identity or webhook target in the content
// binding so that repointing a channel invalidates outstanding approvals.
export function liveRouteBinding({ connector_type,mode }) {
  if (mode !== 'live' || !cnIm.has(connector_type)) return null
  const [route] = cnIm.get(connector_type).required_env_vars
  return digest([connector_type,process.env[route]])
}

export function connectorReadiness(connectors,options,tenantId) {
  function groupRows(group,definitions) {
    return [...definitions].map(([connector_type,spec]) => {
      const rows = connectors.filter(row => row.connector_type === connector_type)
      const live_count = rows.filter(row => row.mode === 'live').length
      const readiness = !live_count ? 'mock_ready' :
        configured(connector_type,options,tenantId) ? 'live_configured' : 'missing_env_credentials'
      return { connector_type,group,...spec,readiness,configured_count:rows.length,live_count,mock_count:rows.length - live_count }
    })
  }
  return { cn_im:groupRows('cn_im',cnIm),business_tools:groupRows('business_tools',businessTools) }
}

function matches(expected,provided) {
  if (typeof provided !== 'string' || Buffer.byteLength(provided) !== Buffer.byteLength(expected)) return false
  return timingSafeEqual(Buffer.from(expected),Buffer.from(provided))
}

export function signDingtalkWebhook(timestampMs,signKey) {
  return encodeURIComponent(createHmac('sha256',signKey).update(timestampMs + '\n' + signKey).digest('base64'))
}

export function verifyDingtalkSignature(timestampMs,signKey,signature) {
  if (!field(signKey) || !/^\d+$/.test(String(timestampMs))) return false
  const encoded = signDingtalkWebhook(timestampMs,signKey)
  // Callback query parsers can already have decoded the base64 value.
  return matches(encoded,signature) || matches(decodeURIComponent(encoded),signature)
}

function sortedSha1(...parts) {
  return createHash('sha1').update(parts.map(String).sort().join('')).digest('hex')
}

export function signWecomCallback(token,timestamp,nonce,encrypt) {
  return sortedSha1(token,timestamp,nonce,encrypt)
}

export function verifyWecomSignature(token,timestamp,nonce,signature,encrypt) {
  return field(token) && /^\d+$/.test(String(timestamp)) && field(nonce) && typeof encrypt === 'string' && !!encrypt &&
    matches(signWecomCallback(token,timestamp,nonce,encrypt),signature)
}

export function verifyWecomWebhookPayload(payload) {
  const kind = payload?.msgtype
  return ['text','markdown','markdown_v2'].includes(kind) &&
    typeof payload[kind]?.content === 'string' && !!payload[kind].content.trim()
}

export function signWechatOfficial(token,timestamp,nonce) {
  return sortedSha1(token,timestamp,nonce)
}

export function verifyWechatOfficialSignature(token,timestamp,nonce,signature) {
  return field(token) && /^\d+$/.test(String(timestamp)) && field(nonce) &&
    matches(signWechatOfficial(token,timestamp,nonce),signature)
}

// Only trusted server configuration may select a webhook. Neither redirects nor
// user-supplied endpoints may receive credentials.
function webhookUrl(type) {
  const ding = type === 'dingtalk_webhook'
  const url = URL.parse(ding ? process.env.PCX_DINGTALK_WEBHOOK_URL : process.env.PCX_WECOM_WEBHOOK_URL)
  const endpoint = ding ? 'https://oapi.dingtalk.com/robot/send' : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send'
  if (!url || url.username || url.password || url.hash || url.origin + url.pathname !== endpoint ||
      !url.searchParams.get(ding ? 'access_token' : 'key')?.trim()) return null
  return url
}

function webhook(type) {
  const url = webhookUrl(type)
  if (type === 'dingtalk_webhook') {
    const stamp = Date.now()
    url.searchParams.set('timestamp',String(stamp))
    url.searchParams.set('sign',decodeURIComponent(signDingtalkWebhook(stamp,process.env.PCX_DINGTALK_WEBHOOK_SIGN)))
  }
  return url.toString()
}

const recipientFields = {
  feishu:'chat_id',dingtalk:'group_id',wecom:'touser',wechat_kf:'external_userid',wechat_service_account:'open_id'
}
const identifier = value => field(value) && value.trim() === value

function validRecipient(type,config) {
  if (type.endsWith('_webhook')) return true
  if (!identifier(config[recipientFields[type]])) return false
  if (type === 'wechat_kf') return identifier(config.open_kfid)
  if (type === 'wecom') return ['string','number'].includes(typeof config.agent_id) &&
    /^[1-9]\d*$/.test(String(config.agent_id)) && Number.isSafeInteger(Number(config.agent_id))
  return true
}

async function sendLive(type,config,content,transport) {
  const env = process.env
  async function request(url,body,headers) {
    const response = await transport(url,{
      method:body ? 'POST' : 'GET',headers:{ 'Content-Type':'application/json',...headers },
      body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(10000)
    })
    if (!response.ok) throw new Error('provider_error')
    return response.json()
  }
  const text = { msgtype:'text',text:{ content } }
  if (type === 'wecom_webhook' || type === 'dingtalk_webhook') {
    if (!verifyWecomWebhookPayload(text)) return false
    return (await request(webhook(type),text)).errcode === 0
  }
  // Routing identifiers are pinned to the reviewed connector configuration,
  // never copied from message content or a caller-provided API base URL.
  const destination = config[recipientFields[type]]
  if (type === 'feishu') {
    const { createLiveFeishuBridge } = await import('./feishu_bridge.mjs')
    const bridge = createLiveFeishuBridge({ fetch:transport,pcx:true })
    return !!(await bridge.sendMessage(destination,{ text:content }))?.message_id
  }
  if (type === 'dingtalk') {
    const base = 'https://api.dingtalk.com/v1.0/'
    const auth = await request(base + 'oauth2/accessToken',{
      appKey:env.PCX_DINGTALK_APP_KEY,appSecret:env.PCX_DINGTALK_APP_SECRET
    })
    if (!auth.accessToken) return false
    const result = await request(base + 'robot/groupMessages/send',{
      robotCode:env.PCX_DINGTALK_APP_KEY,openConversationId:destination,msgKey:'sampleText',msgParam:JSON.stringify({ content })
    },{ 'x-acs-dingtalk-access-token':auth.accessToken })
    return !!result.processQueryKey
  }
  const service = type === 'wechat_service_account', kf = type === 'wechat_kf'
  const base = service ? 'https://api.weixin.qq.com/cgi-bin/' : 'https://qyapi.weixin.qq.com/cgi-bin/'
  const body = { ...text,touser:destination }
  if (kf) body.open_kfid = config.open_kfid
  else if (!service) body.agentid = Number(config.agent_id)
  const params = service ? { grant_type:'client_credential',appid:env.PCX_WECHAT_SA_APP_ID,secret:env.PCX_WECHAT_SA_SECRET } :
    kf ? { corpid:env.PCX_WECHAT_KF_CORP_ID,corpsecret:env.PCX_WECHAT_KF_SECRET } :
      { corpid:env.PCX_WECOM_CORP_ID,corpsecret:env.PCX_WECOM_APP_SECRET }
  const auth = await request(base + (service ? 'token?' : 'gettoken?') + new URLSearchParams(params))
  if (!auth.access_token) return false
  const path = service ? 'message/custom/send' : kf ? 'kf/send_msg' : 'message/send'
  const result = await request(base + path + '?access_token=' + encodeURIComponent(auth.access_token),body)
  return result.errcode === 0 && !result.invaliduser && !result.unlicenseduser
}

export function createCnImAdapter(type,options = {}) {
  if (!cnIm.has(assertCompliantConnectorType(type))) fail(400,'invalid_connector_type')
  return {
    type,
    testHealth({ mode,tenant_id }) {
      if (mode === 'mock') return { simulated:true,health_status:'mock_ready' }
      if (mode !== 'live' || !configured(type,options,tenant_id)) return { simulated:false,health_status:'disconnected',
        readiness:'missing_env_credentials',detail:'missing_env_credentials' }
      // Never send a test message or claim a successful delivery from configuration alone.
      return { simulated:false,health_status:'degraded',readiness:'live_configured',detail:'delivery_not_probed' }
    },
    envelope(connector,payload) {
      const { group_id,group_scope_policy = 'internal' } = connector.config_safe ?? {}
      const destination = group_id ?? payload.group_id ?? connector.connector_id
      const message = { channel:type,destination,group_scope_policy,payload }
      if (type === 'dingtalk') Object.assign(message,{ openConversationId:destination,msgKey:'sampleText',
        msgParam:{ content:typeof payload.text === 'string' ? payload.text : JSON.stringify(payload) } })
      return message
    },
    async dispatch(connector,payload,key) {
      if (connector.mode === 'mock') {
        const message = this.envelope(connector,payload)
        return { accepted:true,channel:type,receipt_id:digest([connector.connector_id,message,key]),
          group_id:message.destination,group_scope_policy:message.group_scope_policy }
      }
      if (connector.mode !== 'live' || !configured(type,options,connector.tenant_id))
        return { accepted:false,reason:'missing_env_credentials' }
      const config = connector.config_safe ?? {}
      if (config.read_only) return { accepted:false,reason:'read_only' }
      if (!validRecipient(type,config)) return { accepted:false,reason:'invalid_recipient' }
      const content = typeof payload.text === 'string' ? payload.text : JSON.stringify(payload)
      try {
        if (await sendLive(type,config,content,options.transport ?? globalThis.fetch))
          return { accepted:true,channel:type,receipt_id:digest([connector.connector_id,payload,key]) }
      } catch {
        // Provider errors may echo URLs, authorization headers, or credentials.
      }
      return { accepted:false,reason:'live_delivery_failed' }
    }
  }
}
