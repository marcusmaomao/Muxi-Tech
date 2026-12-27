import { randomUUID } from 'node:crypto'
import { saveAgent,saveConnector } from './agent_studio.mjs'
import { hasRole } from './auth.mjs'
import { canGovern,isAgent,tiers } from './checkpoints.mjs'
import { fail,field } from './common.mjs'
import { auditBoundary,dataLevel,denied } from './data_boundary.mjs'
import { object,rejectSecrets } from './unified_connectors.mjs'
import { historyPrefix,readRuns,startRun } from './workflow_runs.mjs'

export const workflowRoutes = [
  ['GET',/^\/v1\/internal\/workflows$/,'listWorkflows'],
  ['POST',/^\/v1\/internal\/workflows$/,'createWorkflow'],
  ['GET',/^\/v1\/internal\/workflows\/([^/]+)$/,'getWorkflow'],
  ['PATCH',/^\/v1\/internal\/workflows\/([^/]+)$/,'updateWorkflow'],
  ['PUT',/^\/v1\/internal\/workflows\/([^/]+)\/nodes$/,'replaceWorkflowNodes'],
  ['POST',/^\/v1\/internal\/workflows\/([^/]+)\/runs$/,'startWorkflowRun'],
  ['GET',/^\/v1\/internal\/workflow-runs$/,'listWorkflowRuns'],
  ['GET',/^\/v1\/internal\/workflow-runs\/([^/]+)$/,'getWorkflowRun'],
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

export function validateNodes(nodes) {
  if (!Array.isArray(nodes)) fail(400,'invalid_nodes')
  const keys = new Set(), orders = new Set()
  return nodes.map((input,index) => {
    const { step_order = index + 1,assigned_agent_id = null,assigned_role = '',connector_id = null,
      checkpoint_tier,max_data_level } = object(input)
    const node_key = required(input.node_key)
    if (node_key.startsWith(historyPrefix)) fail(400,'reserved_node_key')
    if (!Number.isInteger(step_order) || step_order < 1 || step_order > 2147483647 ||
        orders.has(step_order) || keys.has(node_key)) fail(400,'invalid_node_order_or_key')
    keys.add(node_key)
    orders.add(step_order)
    if (!tiers.includes(checkpoint_tier)) fail(400,'invalid_checkpoint_tier')
    return { node_key,step_order,title:required(input.title),skill_key:required(input.skill_key),
      assigned_role:assigned_role === '' ? '' : required(assigned_role),
      assigned_agent_id:assigned_agent_id === null ? null : required(assigned_agent_id),
      connector_id:connector_id === null ? null : required(connector_id),
      max_data_level:dataLevel(max_data_level),checkpoint_tier }
  }).sort((a,b) => a.step_order - b.step_order)
}

const ok = body => ({ status:200,body })

async function loadNodes(c, tenant, workflow = null) {
  const { rows } = await c.query(`SELECT n.*,a.display_name AS agent_name,
      ch.display_name AS connector_name,ch.connector_type
    FROM pcx.workflow_node n
    LEFT JOIN pcx.enterprise_agent a ON a.tenant_id=n.tenant_id AND a.agent_id=n.assigned_agent_id
    LEFT JOIN pcx.channel_connector ch ON ch.tenant_id=n.tenant_id AND ch.connector_id=n.connector_id
    WHERE n.tenant_id=$1 AND ($2::text IS NULL OR n.workflow_id=$2) AND NOT starts_with(n.node_key,$3)
    ORDER BY n.workflow_id,n.step_order`,[tenant,workflow,historyPrefix])
  return rows
}

async function listWorkflows(c, tenant, can_manage) {
  const { rows:workflows } = await c.query(`SELECT w.*,to_jsonb(latest) AS latest_run
    FROM pcx.business_workflow w LEFT JOIN LATERAL (
      SELECT run_id,status,current_step_order,started_by,started_at,completed_at FROM pcx.workflow_run
      WHERE tenant_id=w.tenant_id AND workflow_id=w.workflow_id ORDER BY started_at DESC,run_id LIMIT 1
    ) latest ON true WHERE w.tenant_id=$1 ORDER BY w.updated_at DESC,w.workflow_id`,[tenant])
  const nodes = Map.groupBy(await loadNodes(c,tenant),node => node.workflow_id)
  return ok({ can_manage,workflows:workflows.map(w => ({ ...w,nodes:nodes.get(w.workflow_id) ?? [] })) })
}

// The FK from a finished step must keep pointing at the node it executed.
// Retain only referenced rows. Namespacing their keys and moving them to unused
// order slots frees both unique constraints. The run itself records its order.
async function retireNodes(c, tenant, workflow, nodes) {
  await c.query(`DELETE FROM pcx.workflow_node n WHERE tenant_id=$1 AND workflow_id=$2
    AND NOT EXISTS (SELECT 1 FROM pcx.workflow_node_run r WHERE r.tenant_id=n.tenant_id AND r.node_id=n.node_id)`,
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

async function replaceNodes(c, tenant, workflow, input) {
  const nodes = validateNodes(input)
  const agents = [...new Set(nodes.map(n => n.assigned_agent_id).filter(Boolean))]
  const connectors = [...new Set(nodes.map(n => n.connector_id).filter(Boolean))]
  const { rows:[refs] } = await c.query(`SELECT
    (SELECT count(*)::int FROM pcx.enterprise_agent WHERE tenant_id=$1 AND agent_id=ANY($2::text[])) AS agents,
    (SELECT count(*)::int FROM pcx.channel_connector WHERE tenant_id=$1 AND connector_id=ANY($3::text[])) AS connectors,
    EXISTS(SELECT 1 FROM pcx.workflow_run WHERE tenant_id=$1 AND workflow_id=$4
      AND status IN ('running','waiting_checkpoint')) AS in_progress`,
  [tenant,agents,connectors,workflow])
  if (refs.agents !== agents.length) fail(404,'agent_not_found')
  if (refs.connectors !== connectors.length) fail(404,'connector_not_found')
  if (refs.in_progress) fail(409,'workflow_nodes_in_use')
  await retireNodes(c,tenant,workflow,nodes)
  for (const n of nodes) {
    await c.query(`INSERT INTO pcx.workflow_node
      (tenant_id,workflow_id,node_id,step_order,node_key,title,assigned_agent_id,assigned_role,
        skill_key,connector_id,max_data_level,checkpoint_tier)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [tenant,workflow,randomUUID(),n.step_order,n.node_key,n.title,n.assigned_agent_id,n.assigned_role,
      n.skill_key,n.connector_id,n.max_data_level,n.checkpoint_tier])
  }
}

async function saveWorkflow(c, ctx, current) {
  const { body,tenant_id,person_id } = ctx
  const { display_name,industry_tag = 'general',description = '',status = 'active' } = { ...current,...body }
  if (typeof description !== 'string' || !['draft','active','archived'].includes(status)) fail(400,'invalid_workflow')
  const values = [tenant_id,current?.workflow_id ?? randomUUID(),required(display_name),required(industry_tag),description,status]
  const { rows:[workflow] } = current ? await c.query(`UPDATE pcx.business_workflow
    SET display_name=$3,industry_tag=$4,description=$5,status=$6,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND workflow_id=$2 RETURNING *`,values) :
    await c.query(`INSERT INTO pcx.business_workflow
      (tenant_id,workflow_id,display_name,industry_tag,description,status,workflow_key,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
    [...values,required(body.workflow_key),person_id])
  if (!workflow) fail(409,'workflow_key_conflict')
  if (body.nodes !== undefined) await replaceNodes(c,tenant_id,workflow.workflow_id,body.nodes)
  const nodes = await loadNodes(c,tenant_id,workflow.workflow_id)
  await auditBoundary(c,ctx,workflow.workflow_id,current ? 'updated' : 'created',{ node_count:nodes.length })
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
    nodes,agents:[{ ...bot,monthly_budget_fen:Number(bot.monthly_budget_fen) }],connectors:[channel],created_counts } }
}

export async function workflowRequest(c, ctx) {
  const { route,resource,tenant_id,body } = ctx
  const can_manage = !isAgent(ctx) && hasRole(ctx,'platform_admin','tenant_admin','directory_admin','directory_approver')
  if (route === 'listWorkflowTemplates') return ok({ templates:workflowTemplates,can_manage })
  if (route === 'listWorkflows') return listWorkflows(c,tenant_id,can_manage)
  if (route === 'listWorkflowRuns') return ok({ runs:await readRuns(c,ctx,null,canGovern(ctx)) })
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
      const { rows:recent_runs } = await c.query(`SELECT run_id,status,current_step_order,started_by,started_at,completed_at
        FROM pcx.workflow_run WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY started_at DESC,run_id LIMIT 10`,
      [tenant_id,resource])
      return ok({ ...current,nodes:await loadNodes(c,tenant_id,resource),recent_runs,can_manage })
    }
  }
  if (!can_manage) return denied(c,ctx,current?.workflow_id ?? 'workflow','management_required')
  rejectSecrets(body)
  if (ctx.key) rejectSecrets(ctx.key)
  if (template) return applyTemplate(c,ctx,template)
  if (route === 'startWorkflowRun') return startRun(c,ctx,current)
  if (route === 'replaceWorkflowNodes') {
    if (!Array.isArray(body.nodes)) fail(400,'invalid_nodes')
    return ok(await saveWorkflow(c,{ ...ctx,body:{ nodes:body.nodes } },current))
  }
  return { status:current ? 200 : 201,body:await saveWorkflow(c,ctx,current) }
}
