import { randomUUID } from 'node:crypto'
import { hasRole } from './auth.mjs'
import { digest, fail, field } from './common.mjs'
import { idempotent } from './idempotency.mjs'
import { insertCheckpoint,isAgent } from './checkpoints.mjs'
import { effectiveTier, oaLink, oaRequirement, readCheckpoint, resolveCheckpointRule, tiers } from './checkpoint_rules.mjs'
import { assertCompliantConnectorType, cnIm, connectorReadiness, createCnImAdapter, liveRouteBinding } from './cn_im_adapters.mjs'
import { auditBoundary, denied, loadClassifications, previewBoundary, recordBoundaryEvent, scopedPolicies } from './data_boundary.mjs'
import { channels, mcpTool, object, policy, rejectSecrets, safeConfig } from './unified_connectors.mjs'

export const canManageStudio = ctx => !isAgent(ctx) &&
  hasRole(ctx,'platform_admin','tenant_admin','directory_admin','directory_approver')

export const studioRoutes = [
  ['GET',/^\/v1\/internal\/agents$/,'listAgents'],
  ['POST',/^\/v1\/internal\/agents$/,'createAgent'],
  ['PATCH',/^\/v1\/internal\/agents\/([^/]+)$/,'updateAgent'],
  ['POST',/^\/v1\/internal\/agents\/([^/]+)\/(?:heartbeat|test)$/,'heartbeatAgent'],
  ['GET',/^\/v1\/internal\/connectors$/,'listConnectors'],
  ['GET',/^\/v1\/internal\/connectors\/readiness$/,'connectorReadiness'],
  ['POST',/^\/v1\/internal\/connectors$/,'createConnector'],
  ['PATCH',/^\/v1\/internal\/connectors\/([^/]+)$/,'updateConnector'],
  ['POST',/^\/v1\/internal\/connectors\/([^/]+)\/test$/,'testConnector'],
  ['POST',/^\/v1\/internal\/connectors\/([^/]+)\/dispatch$/,'dispatchConnector']
]

function required(value) {
  if (!field(value) || !value.trim()) fail(400,'invalid_field')
  return value.trim()
}

export function agentResponse(row) {
  return { ...row,monthly_budget_fen:Number(row.monthly_budget_fen),spent_month_fen:Number(row.spent_month_fen) }
}

export function checkReporting(rows, id, parent) {
  const parents = new Map(rows.map(r => [r.agent_id,r.reports_to_agent_id]))
  const seen = new Set([id])
  while (parent != null) {
    if (seen.has(parent)) fail(400,'circular_reporting_line')
    if (!parents.has(parent)) fail(404,'agent_not_found')
    seen.add(parent)
    parent = parents.get(parent)
  }
}

function roster(rows) {
  const agents = rows.map(agentResponse), org_tree = []
  const nodes = new Map(agents.map(a => [a.agent_id,{ ...a,children:[] }]))
  const summary = { total:agents.length,active:0,paused:0,terminated:0,total_monthly_budget_fen:0 }
  for (const node of nodes.values()) {
    const parent = nodes.get(node.reports_to_agent_id)
    if (parent) parent.children.push(node)
    else org_tree.push(node)
    summary[node.status]++
    summary.total_monthly_budget_fen += node.monthly_budget_fen
  }
  return { agents,org_tree,summary }
}

export async function saveAgent(c, ctx, current) {
  const { tenant_id,body,person_id } = ctx
  const id = current?.agent_id ?? randomUUID()
  const data = { reports_to_agent_id:null,system_prompt:'',monthly_budget_fen:0,permission_profile:{},
    status:'active',...(current && agentResponse(current)),...body }
  const { adapter_type,system_prompt,reports_to_agent_id,permission_profile,status } = data
  const budget = data.monthly_budget_fen
  if (!Number.isSafeInteger(budget) || budget < 0) fail(400,'invalid_budget')
  if (!['codex','claude_code','openclaw','paperclip_http','mock_cli'].includes(adapter_type)) fail(400,'invalid_adapter')
  if (!['active','paused','terminated'].includes(status)) fail(400,'invalid_status')
  if (typeof system_prompt !== 'string') fail(400,'invalid_prompt')
  if (reports_to_agent_id !== null) {
    required(reports_to_agent_id)
    const { rows } = await c.query('SELECT agent_id,reports_to_agent_id FROM pcx.enterprise_agent WHERE tenant_id=$1',[tenant_id])
    checkReporting(rows,id,reports_to_agent_id)
  }
  const values = [tenant_id,id,required(data.display_name),required(data.role_title),reports_to_agent_id,
    adapter_type,system_prompt,budget,object(permission_profile),status]
  const result = current ? await c.query(`UPDATE pcx.enterprise_agent SET display_name=$3,role_title=$4,
    reports_to_agent_id=$5,adapter_type=$6,system_prompt=$7,monthly_budget_fen=$8,permission_profile=$9,
    status=$10,updated_at=now() WHERE tenant_id=$1 AND agent_id=$2 RETURNING *`,values) :
    await c.query(`INSERT INTO pcx.enterprise_agent(tenant_id,agent_id,display_name,role_title,reports_to_agent_id,
      adapter_type,system_prompt,monthly_budget_fen,permission_profile,status,agent_key,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING *`,
    [...values,required(body.agent_key),person_id])
  if (!result.rowCount) fail(409,'agent_key_conflict')
  return agentResponse(result.rows[0])
}

export async function saveConnector(c, ctx, current) {
  const { tenant_id,body,person_id } = ctx
  const { display_name,mode,config_safe,redaction_policy } = { mode:'mock',config_safe:{},...current,...body }
  const type = assertCompliantConnectorType(body.connector_type ?? current?.connector_type)
  if (current && type !== current.connector_type) fail(400,'invalid_connector_type')
  if (!['live','mock'].includes(mode) || (type === 'mcp' && mode !== 'mock')) fail(400,'invalid_mode')
  const values = [tenant_id,current?.connector_id ?? randomUUID(),required(display_name),mode,
    safeConfig(config_safe,type),policy(redaction_policy),mode === 'mock' ? 'mock_ready' : 'disconnected']
  const result = current ? await c.query(`UPDATE pcx.channel_connector SET display_name=$3,mode=$4,
    config_safe=$5,redaction_policy=$6,health_status=$7,last_checked_at=NULL,updated_at=now()
    WHERE tenant_id=$1 AND connector_id=$2 RETURNING *`,values) :
    await c.query(`INSERT INTO pcx.channel_connector(tenant_id,connector_id,display_name,mode,config_safe,
      redaction_policy,health_status,connector_key,connector_type,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING *`,
    [...values,required(body.connector_key),body.connector_type,person_id])
  if (!result.rowCount) fail(409,'connector_key_conflict')
  return result.rows[0]
}

async function dispatchGate(c, ctx, connector, { input,policies,preview,tool }) {
  const { tenant_id,body } = ctx
  const { room_id = null,checkpoint_id } = body
  const { connector_id,connector_type,connector_key } = connector
  const defaultAction = 'connector_dispatch:' + connector_type
  const action_type = required(body.action_type ?? defaultAction)
  const rule = await resolveCheckpointRule(c,tenant_id,action_type,[connector_key,connector_type])
  // A custom action must still honor an explicit channel rule.
  if (cnIm.has(connector_type) && action_type !== defaultAction) {
    const base = await resolveCheckpointRule(c,tenant_id,defaultAction,[connector_key,connector_type])
    if (base.matched) {
      rule.risk_tier = effectiveTier(rule.risk_tier,base)
      rule.require_oa_approval ||= base.require_oa_approval
    }
  }
  const link = oaLink(body)
  const risk_tier = link.require_oa_approval || rule.require_oa_approval ? 'G2_STRICT_SOD' :
    effectiveTier(body.risk_tier ?? rule.risk_tier,rule)
  if (risk_tier === 'G0_AUTO') return
  const require_oa_approval = oaRequirement(link,rule,risk_tier)
  // Bind intercepted requests to the connector and reviewed content. A later
  // change to the payload or to its recipient projection requires a new review.
  const dispatch_digest = digest([connector_id,connector.mode,connector.config_safe,tool,body.payload,
    preview.recipient_preview,liveRouteBinding(connector)])
  if (field(checkpoint_id)) {
    const approved = await readCheckpoint(c,tenant_id,checkpoint_id)
    const binding = approved?.evidence_payload.dispatch_digest
    const sameLink = !link.oa_ref || Object.entries(link.oa_ref).every(([name,value]) =>
      value === undefined || approved?.oa_ref?.[name] === value)
    if (approved?.status === 'approved' && approved.action_type === action_type && approved.room_id === room_id &&
        tiers.indexOf(approved.risk_tier) >= tiers.indexOf(risk_tier) && binding === dispatch_digest &&
        sameLink && (approved.risk_tier !== 'G2_STRICT_SOD' || approved.oa_approval_status === 'approved' ||
          (!require_oa_approval && approved.oa_approval_status === 'not_required'))) return
  }
  const evidence = previewBoundary({ ...input,forStorage:true },policies)
  const checkpoint = await insertCheckpoint(c,ctx,{ room_id,risk_tier,action_type,require_oa_approval,oa_ref:link.oa_ref,
    reason_summary:'请核对发送通道、接收范围和脱敏后的内容。',irreversible_impact:'接收方可保留副本。',
    evidence:{ connector_id,connector_type,dispatch_digest,detected_level:preview.detected_level,
      recipient_preview:evidence.recipient_preview,redacted_fields:evidence.redacted_fields,decision:preview.decision } })
  await auditBoundary(c,ctx,connector_id,'CHECKPOINT_REQUIRED',{ checkpoint_id:checkpoint.checkpoint_id,risk_tier })
  return { status:409,headers:{},body:{ code:'CHECKPOINT_REQUIRED',checkpoint_id:checkpoint.checkpoint_id,
    checkpoint,risk_tier,require_oa_approval,dispatched:false,dispatch_calls:0,trace_id:ctx.trace_id } }
}

async function mutate(c, ctx, current, cnOptions) {
  const { tenant_id,resource,route } = ctx
  if (route === 'heartbeatAgent') {
    const { rows:[row] } = await c.query(`UPDATE pcx.enterprise_agent SET last_heartbeat_at=now(),updated_at=now()
      WHERE tenant_id=$1 AND agent_id=$2 RETURNING agent_id,adapter_type,status,spent_month_fen,last_heartbeat_at AS heartbeat_at`,
    [tenant_id,resource])
    return { ...row,spent_month_fen:Number(row.spent_month_fen),healthy:row.status === 'active',
      simulated:true,detail:'simulated_adapter_heartbeat' }
  }
  if (route.endsWith('Agent')) return saveAgent(c,ctx,current)
  if (route === 'createConnector' || route === 'updateConnector') return saveConnector(c,ctx,current)
  const { connector_id,connector_type,mode } = current
  const im = cnIm.get(connector_type)
  const adapter = im && cnOptions ? createCnImAdapter(connector_type,cnOptions) : channels.get(connector_type)
  const identity = { connector_id,connector_type,mode }
  if (route === 'testConnector') {
    const health = await adapter.testHealth(current)
    const { rows:[row] } = await c.query(`UPDATE pcx.channel_connector SET health_status=$3,last_checked_at=now(),
      updated_at=now() WHERE tenant_id=$1 AND connector_id=$2 RETURNING last_checked_at`,
    [tenant_id,resource,health.health_status])
    return { ...identity,...health,...row }
  }
  const { payload,room_id = null,explicit_level } = ctx.body
  if (!Array.isArray(payload)) object(payload)
  const refs = [connector_id,current.connector_key,connector_type]
  const scopes = refs.map(ref => ['connector',ref])
  if (room_id !== null) {
    if (!field(room_id)) fail(400,'invalid_room_id')
    const room = await c.query('SELECT 1 FROM pcx.room WHERE tenant_id=$1 AND room_id=$2',[tenant_id,room_id])
    if (!room.rowCount) fail(404,'room_not_found')
    scopes.push(['room',room_id])
  }
  const classifications = await loadClassifications(c,tenant_id)
  let tool,content = payload
  if (connector_type === 'mcp') {
    if (Array.isArray(payload)) fail(400,'invalid_mcp_payload')
    try { tool = mcpTool(current,payload,ctx.body) }
    catch (error) {
      if (error.code !== 'MCP_TOOL_FORBIDDEN') throw error
      const preview = previewBoundary({ payload,classifications,explicit_level })
      await recordBoundaryEvent(c,ctx,{ preview,room_id,connector_id,channel_type:connector_type,
        policies:{ max_outbound_level:current.config_safe.max_data_level },action_taken:'blocked' })
      return denied(c,ctx,connector_id,error.code)
    }
    // The allowlisted tool is routing metadata. Only its arguments are content.
    const { tool:ignored,tool_name,...args } = payload
    content = args
    scopes.push(...refs.map(ref => ['mcp',ref]),['mcp',tool])
  }
  const policies = await scopedPolicies(c,tenant_id,scopes)
  // The IM ceiling always masks data. A blocking scoped policy can refuse
  // delivery altogether, even with an approved checkpoint.
  policies.push({ redaction_fields:policy(current.redaction_policy).strip_fields,
    max_outbound_level:tool ? current.config_safe.max_data_level : im?.default_max_data_level ?? 'L4_SECRET_ISOLATED',
    block_on_violation:!!tool && policies.some(p => p.block_on_violation) })
  const input = { payload:content,classifications,explicit_level }
  const preview = previewBoundary(input,policies)
  const event = { preview,policies,room_id,connector_id,channel_type:connector_type }
  if (preview.blocked) {
    await recordBoundaryEvent(c,ctx,event)
    return denied(c,ctx,connector_id,'DATA_BOUNDARY_BLOCKED',{ ...preview,dispatched:false,dispatch_calls:0 })
  }
  const held = await dispatchGate(c,ctx,current,{ input,policies,preview,tool })
  await recordBoundaryEvent(c,ctx,{ ...event,action_taken:held ? 'blocked' : undefined })
  if (held) return held
  const receipt = await adapter.dispatch(current,preview.redacted_payload,ctx.key,tool)
  return { ...identity,simulated:mode === 'mock',dispatched:receipt.accepted,
    dispatch_calls:['missing_env_credentials','read_only','invalid_recipient'].includes(receipt.reason) ? 0 : 1,
    redacted_fields:preview.redacted_fields,
    detected_level:preview.detected_level,exceeds_limit:preview.exceeds_limit,decision:preview.decision,
    payload_sent:receipt.accepted ? preview.redacted_payload : null,receipt }
}

export async function studioRequest(c, ctx, cnOptions) {
  const { route,tenant_id,resource,body } = ctx
  const can_manage = canManageStudio(ctx)
  if (route === 'connectorReadiness') {
    const { rows } = await c.query('SELECT connector_type,mode FROM pcx.channel_connector WHERE tenant_id=$1',[tenant_id])
    return { status:200,body:connectorReadiness(rows,cnOptions,tenant_id) }
  }
  if (route === 'listAgents') {
    const { rows } = await c.query('SELECT * FROM pcx.enterprise_agent WHERE tenant_id=$1 ORDER BY created_at,agent_id',[tenant_id])
    return { status:200,body:{ ...roster(rows),can_manage } }
  }
  if (route === 'listConnectors') {
    const { rows } = await c.query('SELECT * FROM pcx.channel_connector WHERE tenant_id=$1 ORDER BY created_at,connector_id',[tenant_id])
    return { status:200,body:{ connectors:rows,supported_types:[...channels.keys()],can_manage } }
  }
  const create = route.startsWith('create')
  let current
  if (!create) {
    const agentRoute = route.endsWith('Agent')
    const sql = agentRoute ? 'SELECT * FROM pcx.enterprise_agent WHERE tenant_id=$1 AND agent_id=$2' :
      'SELECT * FROM pcx.channel_connector WHERE tenant_id=$1 AND connector_id=$2'
    current = (await c.query(sql,[tenant_id,resource])).rows[0]
    if (!current) fail(404,agentRoute ? 'agent_not_found' : 'connector_not_found')
  }
  if (!can_manage) fail(403,'management_required')
  if (route === 'dispatchConnector') {
    const { payload,...options } = body
    rejectSecrets(options)
    rejectSecrets(payload,{ redactText:true })
  } else rejectSecrets(body)
  if (ctx.key) rejectSecrets(ctx.key)
  const run = async () => {
    const result = await mutate(c,ctx,current,cnOptions)
    if (result.status === 403 || result.status === 409) return result
    const outcome = result.status ?? result.health_status ?? (result.receipt.accepted ? 'accepted' : 'disconnected')
    await c.query(`INSERT INTO pcx.audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,[tenant_id,randomUUID(),ctx.actor,route,result.agent_id ?? result.connector_id,
      outcome,JSON.stringify({ trace_id:ctx.trace_id })])
    return { status:create ? 201 : 200,headers:{},body:result }
  }
  if (route === 'dispatchConnector' || create) {
    const { idempotency_key,...input } = body
    ctx.key = required(ctx.key ?? idempotency_key ?? (create ? digest(input) : undefined))
    return idempotent(c,{ ...ctx,body:input },run)
  }
  return run()
}
