import { randomUUID } from 'node:crypto'
import { agentResponse,saveAgent,saveConnector } from './agent_studio.mjs'
import { hasRole } from './auth.mjs'
import { canGovern,isAgent,tiers } from './checkpoints.mjs'
import { fail,field } from './common.mjs'
import { auditBoundary,dataLevel,denied } from './data_boundary.mjs'
import { object,rejectSecrets } from './unified_connectors.mjs'
import { advanceRun,historyPrefix,readRuns,startRun } from './workflow_runs.mjs'
import { seedSkills,skillRequest,skillRoutes,validateSkillBinding } from './skills.mjs'

export const workflowRoutes = [
  ...skillRoutes,
  ['GET',/^\/v1\/internal\/workflows$/,'listWorkflows'],
  ['POST',/^\/v1\/internal\/workflows$/,'createWorkflow'],
  ['GET',/^\/v1\/internal\/workflows\/([^/]+)$/,'getWorkflow'],
  ['GET',/^\/v1\/internal\/workflows\/([^/]+)\/versions$/,'listWorkflowVersions'],
  ['PATCH',/^\/v1\/internal\/workflows\/([^/]+)$/,'updateWorkflow'],
  ['PUT',/^\/v1\/internal\/workflows\/([^/]+)\/nodes$/,'replaceWorkflowNodes'],
  ['POST',/^\/v1\/internal\/workflows\/([^/]+)\/runs$/,'startWorkflowRun'],
  ['GET',/^\/v1\/internal\/workflow-runs$/,'listWorkflowRuns'],
  ['GET',/^\/v1\/internal\/workflow-runs\/([^/]+)$/,'getWorkflowRun'],
  ['POST',/^\/v1\/internal\/workflow-runs\/([^/]+)\/advance$/,'advanceWorkflowRun'],
  ['GET',/^\/v1\/internal\/workflow-templates$/,'listWorkflowTemplates'],
  ['POST',/^\/v1\/internal\/workflow-templates\/([^/]+)\/apply$/,'applyWorkflowTemplate']
]

function blueprint(template_key,display_name,industry_tag,description,agent,connector,steps) {
  const [agent_key,name,role_title] = agent
  const [connector_key,connector_type,channel,config_safe] = connector
  return { template_key,display_name,industry_tag,description,
    agents:[{ agent_key,display_name:name,role_title,adapter_type:'mock_cli' }],
    connectors:[{ connector_key,connector_type,display_name:channel,config_safe,mode:'mock' }],
    nodes:steps.map(([node_key,title,skill_key,max_data_level,checkpoint_tier = 'G0_AUTO'],index) =>
      ({ node_key,title,skill_key,max_data_level,checkpoint_tier,step_order:index + 1,
        tool_name:config_safe.allowed_tools?.includes(skill_key) ? skill_key : '',
        agent_key,assigned_role:role_title,connector_key })) }
}

export const workflowTemplates = [
  blueprint('sales_quote_approval','销售报价与底价审批流','销售管理',
    '从飞书采集报价，核验毛利并脱敏底价，交由财务独立复核。',
    ['sales_followup','销售跟单 Bot','销售跟单'],['sales_feishu','feishu','飞书报价群',{ group_scope_policy:'internal' }],[
      ['collect','报价采集','quote_collect','L3_CONFIDENTIAL'],
      ['margin','毛利底价核验','quote_margin_check','L3_CONFIDENTIAL'],
      ['finance','财务复核确认','finance_review','L2_INTERNAL','G2_STRICT_SOD']
    ]),
  blueprint('external_customer_group_watch','外部客户群报价跟单流','客户服务',
    '只读拉取钉钉客户群消息，提炼客户意图，回复前由人工确认。',
    ['customer_followup','客服跟单 Bot','客户服务'],['customer_dingtalk','dingtalk','钉钉客户群',
      { group_scope_policy:'external_customer',read_only:true }],[
      ['pull','外群只读拉取','group_read','L2_INTERNAL'],
      ['intent','客户意图提炼','extract_intent','L2_INTERNAL'],
      ['reply','对外回复轻确认','reply_review','L1_PUBLIC','G1_LIGHT_CONFIRM']
    ]),
  blueprint('datacenter_solution_review','机房与机柜高密供电方案评审流','数据中心',
    '检索 MCP 知识库，核查高密配电冗余，验收方案交付物。',
    ['architecture_review','架构评审 Bot','架构评审'],['power_docs','mcp','MCP 供电知识库',
      { allowed_tools:['power.search'],max_data_level:'L2_INTERNAL',transport_mode:'stdio_disabled' }],[
      ['search','机柜供电参数检索','power.search','L2_INTERNAL'],
      ['redundancy','高密配电冗余核查','redundancy_check','L2_INTERNAL'],
      ['accept','方案交付物验收确认','solution_acceptance','L2_INTERNAL','G1_LIGHT_CONFIRM']
    ])
]

function required(value) {
  if (!field(value) || !value.trim()) fail(400,'invalid_field')
  return value.trim()
}

export function validateNodes(nodes,skills) {
  if (!Array.isArray(nodes)) fail(400,'invalid_nodes')
  const keys = new Set(), orders = new Set()
  return nodes.map((input,index) => {
    object(input)
    const skill_key = required(input.skill_code ?? input.skill_key)
    if (input.skill_key !== undefined && required(input.skill_key) !== skill_key) fail(400,'ambiguous_skill')
    const skill = skills?.get(skill_key)
    const { step_order = index + 1,assigned_role = '',connector_id = null,tool_name = '',
      checkpoint_tier = skill?.default_checkpoint_level,max_data_level = skill?.max_data_level } = input
    const assigned_agent_id = input.assigned_agent_id ?? input.agent_id ?? null
    if (input.agent_id != null && assigned_agent_id !== input.agent_id) fail(400,'ambiguous_agent')
    const estimated_cost_fen = input.estimated_cost_fen ?? 100
    if (!Number.isSafeInteger(estimated_cost_fen) || estimated_cost_fen < 0) fail(400,'invalid_estimated_cost')
    const node_key = required(input.node_key)
    if (node_key.startsWith(historyPrefix)) fail(400,'reserved_node_key')
    if (!Number.isInteger(step_order) || step_order < 1 || step_order > 2147483647 ||
        orders.has(step_order) || keys.has(node_key)) fail(400,'invalid_node_order_or_key')
    keys.add(node_key)
    orders.add(step_order)
    const title = required(input.title)
    if (skills && !skill) fail(422,'SKILL_NOT_REGISTERED')
    if (!tiers.includes(checkpoint_tier)) fail(400,'invalid_checkpoint_tier')
    return { node_key,step_order,title,skill_key,skill_code:skill_key,
      tool_name:tool_name === '' ? '' : required(tool_name),estimated_cost_fen,
      assigned_role:assigned_role === '' ? '' : required(assigned_role),
      assigned_agent_id:assigned_agent_id === null ? null : required(assigned_agent_id),
      connector_id:connector_id === null ? null : required(connector_id),
      max_data_level:dataLevel(max_data_level),checkpoint_tier }
  }).sort((a,b) => a.step_order - b.step_order)
}

const ok = body => ({ status:200,body })

async function loadNodes(c, tenant, workflow = null) {
  const { rows } = await c.query(`SELECT n.*,n.skill_key AS skill_code,a.display_name AS agent_name,a.agent_key,
      ch.display_name AS connector_name,ch.connector_key,ch.connector_type
    FROM pcx.workflow_node n
    LEFT JOIN pcx.enterprise_agent a ON a.tenant_id=n.tenant_id AND a.agent_id=n.assigned_agent_id
    LEFT JOIN pcx.channel_connector ch ON ch.tenant_id=n.tenant_id AND ch.connector_id=n.connector_id
    WHERE n.tenant_id=$1 AND ($2::text IS NULL OR n.workflow_id=$2) AND NOT starts_with(n.node_key,$3)
    ORDER BY n.workflow_id,n.step_order`,[tenant,workflow,historyPrefix])
  return rows.map(n => ({ ...n,estimated_cost_fen:Number(n.estimated_cost_fen) }))
}

async function listWorkflows(c, tenant, can_manage) {
  const { rows:workflows } = await c.query(`SELECT w.*,to_jsonb(latest) AS latest_run
    FROM pcx.business_workflow w LEFT JOIN LATERAL (
      SELECT run_id,status,current_step_order,started_by,started_at,completed_at,workflow_version_no FROM pcx.workflow_run
      WHERE tenant_id=w.tenant_id AND workflow_id=w.workflow_id ORDER BY started_at DESC,run_id LIMIT 1
    ) latest ON true WHERE w.tenant_id=$1 ORDER BY w.updated_at DESC,w.workflow_id`,[tenant])
  const nodes = Map.groupBy(await loadNodes(c,tenant),node => node.workflow_id)
  return ok({ can_manage,workflows:workflows.map(w => ({ ...w,nodes:nodes.get(w.workflow_id) ?? [] })) })
}

// A paused snapshot can still reference a step without a node_run FK. Keep
// those rows too, freeing the live key and order slots for the new definition.
async function retireNodes(c, tenant, workflow, nodes) {
  await c.query(`DELETE FROM pcx.workflow_node n WHERE tenant_id=$1 AND workflow_id=$2
    AND NOT EXISTS (SELECT 1 FROM pcx.workflow_node_run r WHERE r.tenant_id=n.tenant_id AND r.node_id=n.node_id)
    AND NOT EXISTS (SELECT 1 FROM pcx.workflow_run r WHERE r.tenant_id=n.tenant_id AND r.workflow_id=n.workflow_id
      AND r.status IN ('running','waiting_checkpoint','paused_budget')
      AND r.nodes_snapshot_json @> jsonb_build_array(jsonb_build_object('node_id',n.node_id)))`,
  [tenant,workflow])
  const { rows } = await c.query(`SELECT node_id,node_key,step_order FROM pcx.workflow_node
    WHERE tenant_id=$1 AND workflow_id=$2`,[tenant,workflow])
  const requested = new Set(nodes.map(n => n.step_order))
  const occupied = new Set(rows.map(n => n.step_order))
  let slot = 2147483647
  for (const n of rows) {
    const historical = n.node_key.startsWith(historyPrefix)
    if (historical && !requested.has(n.step_order)) continue
    while (requested.has(slot) || occupied.has(slot)) slot--
    const key = historical ? n.node_key : historyPrefix + n.node_id + '/' + n.node_key
    await c.query(`UPDATE pcx.workflow_node SET node_key=$3,step_order=$4,updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND node_id=$2`,[tenant,n.node_id,key,slot--])
  }
}

async function replaceNodes(c, tenant, workflow, input, versioned) {
  if (!Array.isArray(input)) fail(400,'invalid_nodes')
  const codes = input.map(n => required(object(n).skill_code ?? n.skill_key))
  const skills = await c.query(`SELECT * FROM pcx.skill_registry WHERE tenant_id=$1
    AND skill_code=ANY($2::text[]) AND status='active'`,[tenant,codes])
  const registry = new Map(skills.rows.map(skill => [skill.skill_code,skill]))
  const nodes = validateNodes(input,registry)
  const agents = [...new Set(nodes.map(n => n.assigned_agent_id).filter(Boolean))]
  const refs = await c.query('SELECT 1 FROM pcx.enterprise_agent WHERE tenant_id=$1 AND agent_id=ANY($2::text[])',
    [tenant,agents])
  if (refs.rowCount !== agents.length) fail(404,'agent_not_found')
  const { rows } = await c.query(`SELECT connector_id,connector_type,config_safe FROM pcx.channel_connector
    WHERE tenant_id=$1 AND connector_id=ANY($2::text[])`,[tenant,nodes.map(n => n.connector_id).filter(Boolean)])
  const connectors = new Map(rows.map(row => [row.connector_id,row]))
  for (const n of nodes) {
    if (n.connector_id && !connectors.has(n.connector_id)) fail(404,'connector_not_found')
    validateSkillBinding(n,registry.get(n.skill_key),connectors.get(n.connector_id))
  }
  // Preserve R9's conflict when a blind replacement would drop a forthcoming
  // independent review. An editor can explicitly target the current revision.
  if (!versioned && !nodes.some(n => n.checkpoint_tier === 'G2_STRICT_SOD')) {
    const pending = await c.query(`SELECT 1 FROM pcx.workflow_run r,
      jsonb_array_elements(r.nodes_snapshot_json) step
      WHERE r.tenant_id=$1 AND r.workflow_id=$2 AND r.status='waiting_checkpoint'
        AND (step->>'step_order')::int > r.current_step_order AND step->>'checkpoint_tier'='G2_STRICT_SOD'
      LIMIT 1`,[tenant,workflow])
    if (pending.rowCount) fail(409,'workflow_nodes_in_use')
  }
  await retireNodes(c,tenant,workflow,nodes)
  for (const n of nodes) {
    await c.query(`INSERT INTO pcx.workflow_node
      (tenant_id,workflow_id,node_id,step_order,node_key,title,assigned_agent_id,assigned_role,
        skill_key,connector_id,max_data_level,checkpoint_tier,tool_name,estimated_cost_fen)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [tenant,workflow,randomUUID(),n.step_order,n.node_key,n.title,n.assigned_agent_id,n.assigned_role,
      n.skill_key,n.connector_id,n.max_data_level,n.checkpoint_tier,n.tool_name,n.estimated_cost_fen])
  }
}

async function saveWorkflow(c, ctx, current) {
  const { body,tenant_id,person_id } = ctx
  if (current && body.version_no !== undefined && body.version_no !== current.version_no)
    fail(409,'workflow_version_conflict')
  const { display_name,industry_tag = 'general',description = '',status = 'active' } = { ...current,...body }
  if (typeof description !== 'string' || !['draft','active','archived'].includes(status)) fail(400,'invalid_workflow')
  const values = [tenant_id,current?.workflow_id ?? randomUUID(),required(display_name),required(industry_tag),description,status]
  const { rows:[workflow] } = current ? await c.query(`UPDATE pcx.business_workflow
    SET display_name=$3,industry_tag=$4,description=$5,status=$6,version_no=version_no+1,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND workflow_id=$2 RETURNING *`,values) :
    await c.query(`INSERT INTO pcx.business_workflow
      (tenant_id,workflow_id,display_name,industry_tag,description,status,workflow_key,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
    [...values,required(body.workflow_key),person_id])
  if (!workflow) fail(409,'workflow_key_conflict')
  if (body.nodes !== undefined) await replaceNodes(c,tenant_id,workflow.workflow_id,body.nodes,body.version_no !== undefined)
  const nodes = await loadNodes(c,tenant_id,workflow.workflow_id)
  await c.query(`INSERT INTO pcx.workflow_version (tenant_id,id,workflow_id,version_no,nodes_snapshot_json,published_by)
    VALUES ($1,$2,$3,$4,$5,$6)`,[tenant_id,randomUUID(),workflow.workflow_id,workflow.version_no,JSON.stringify(nodes),person_id])
  await auditBoundary(c,ctx,workflow.workflow_id,current ? 'updated' : 'created',
    { node_count:nodes.length,version_no:workflow.version_no })
  return { ...workflow,nodes }
}

// The same tenant write lock covers resource lookup, creation and node binding.
// Reapplying a template must never reset a tenant's edits to an existing workflow.
async function applyTemplate(c, ctx, template) {
  const { tenant_id } = ctx
  const { template_key,agents:[agent],connectors:[connector] } = template
  const { rows:[existingAgent] } = await c.query(
    'SELECT * FROM pcx.enterprise_agent WHERE tenant_id=$1 AND agent_key=$2',[tenant_id,agent.agent_key])
  const { rows:[existingConnector] } = await c.query(
    'SELECT * FROM pcx.channel_connector WHERE tenant_id=$1 AND connector_key=$2',[tenant_id,connector.connector_key])
  const { rows:[existing] } = await c.query(
    'SELECT * FROM pcx.business_workflow WHERE tenant_id=$1 AND workflow_key=$2',[tenant_id,template_key])
  if (existingAgent && existingAgent.adapter_type !== 'mock_cli') fail(409,'template_agent_conflict')
  if (existingConnector && (existingConnector.mode !== 'mock' || existingConnector.connector_type !== connector.connector_type))
    fail(409,'template_connector_conflict')
  const currentNodes = existing ? await loadNodes(c,tenant_id,existing.workflow_id) : []
  if (currentNodes.some(n => n.assigned_agent_id !== existingAgent?.agent_id || n.connector_id !== existingConnector?.connector_id))
    fail(409,'template_workflow_conflict')
  const bot = existingAgent ?? await saveAgent(c,{ ...ctx,body:agent })
  const channel = existingConnector ?? await saveConnector(c,{ ...ctx,body:connector })
  await seedSkills(c,ctx,workflowTemplates)
  const workflow = currentNodes.length ? { ...existing,nodes:currentNodes } :
    await saveWorkflow(c,{ ...ctx,route:existing ? 'replaceWorkflowNodes' : 'createWorkflow',body:{
      ...template,...existing,workflow_key:template_key,nodes:template.nodes.map(n =>
        ({ ...n,assigned_agent_id:bot.agent_id,connector_id:channel.connector_id }))
    } },existing)
  const { nodes } = workflow
  const created_counts = { workflows:existing ? 0 : 1,nodes:currentNodes.length ? 0 : nodes.length,
    agents:existingAgent ? 0 : 1,connectors:existingConnector ? 0 : 1 }
  const idempotent_reused = Object.values(created_counts).every(count => !count)
  await auditBoundary(c,ctx,workflow.workflow_id,idempotent_reused ? 'reused' : 'applied',{ template_key,created_counts })
  return { status:idempotent_reused ? 200 : 201,body:{ template_key,idempotent_reused,workflow,
    nodes,agents:[agentResponse(bot)],connectors:[channel],created_counts } }
}

export async function workflowRequest(c, ctx, params = new URLSearchParams()) {
  const { route,resource,tenant_id,body } = ctx
  if ([body?.tenant_id,...params.getAll('tenant_id')].some(v => v !== undefined && v !== tenant_id))
    fail(404,'resource_not_found')
  const can_manage = !isAgent(ctx) && hasRole(ctx,'platform_admin','tenant_admin','directory_admin','directory_approver')
  if (skillRoutes.some(([,,name]) => name === route)) return skillRequest(c,ctx,params,can_manage)
  if (route === 'listWorkflowTemplates') return ok({ templates:workflowTemplates,can_manage })
  if (route === 'listWorkflows') return listWorkflows(c,tenant_id,can_manage)
  if (route === 'listWorkflowRuns') return ok({ runs:await readRuns(c,ctx,null,canGovern(ctx),params.get('workflow_id')) })
  if (route === 'advanceWorkflowRun') return advanceRun(c,ctx,can_manage)
  if (route === 'getWorkflowRun') {
    const [run] = await readRuns(c,ctx,resource,canGovern(ctx))
    if (!run) fail(404,'workflow_run_not_found')
    return ok(run)
  }
  let current, template
  if (route === 'applyWorkflowTemplate') {
    template = workflowTemplates.find(t => t.template_key === resource)
    if (!template) fail(404,'template_not_found')
  } else if (route !== 'createWorkflow') {
    current = (await c.query('SELECT * FROM pcx.business_workflow WHERE tenant_id=$1 AND workflow_id=$2',
      [tenant_id,resource])).rows[0]
    if (!current) fail(404,'workflow_not_found')
    if (route === 'getWorkflow') {
      const { rows:recent_runs } = await c.query(`SELECT run_id,status,current_step_order,started_by,started_at,completed_at,workflow_version_no
        FROM pcx.workflow_run WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY started_at DESC,run_id LIMIT 10`,
      [tenant_id,resource])
      return ok({ ...current,nodes:await loadNodes(c,tenant_id,resource),recent_runs,can_manage })
    }
  }
  if (!can_manage) return denied(c,ctx,current?.workflow_id ?? 'workflow','management_required')
  if (route === 'listWorkflowVersions') {
    const { rows:versions } = await c.query(`SELECT * FROM pcx.workflow_version
      WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY version_no DESC`,[tenant_id,resource])
    return ok({ versions })
  }
  rejectSecrets(body)
  if (ctx.key) rejectSecrets(ctx.key)
  if (template) return applyTemplate(c,ctx,template)
  if (route === 'startWorkflowRun') return startRun(c,ctx,current)
  if (route === 'replaceWorkflowNodes') {
    if (!Array.isArray(body.nodes)) fail(400,'invalid_nodes')
    return ok(await saveWorkflow(c,{ ...ctx,body:{ nodes:body.nodes,version_no:body.version_no } },current))
  }
  return { status:current ? 200 : 201,body:await saveWorkflow(c,ctx,current) }
}
