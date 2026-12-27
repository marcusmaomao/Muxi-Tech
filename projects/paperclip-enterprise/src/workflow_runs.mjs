import { randomUUID } from 'node:crypto'
import { digest,fail,field } from './common.mjs'
import { auditBoundary,dataLevel,denied,inboundPolicies,loadClassifications,previewBoundary,recordBoundaryEvent,scopedPolicies } from './data_boundary.mjs'
import { effectiveTier,oaLink,oaRequirement,resolveCheckpointRule,tiers } from './checkpoint_rules.mjs'
import { executionBoundary } from './prd_targets.mjs'
import { object,policy,rejectSecrets } from './unified_connectors.mjs'
import { validateSkillBinding } from './skills.mjs'

export const historyPrefix = '@history/'
const simulation = { simulated:true,simulated_only:true,execution_boundary:executionBoundary,dispatch_calls:0 }

export async function readRuns(c, ctx, id = null, canGovern = false, workflow = null) {
  // A status-only reader must not recover room evidence through any projection.
  const { rows } = await c.query(`SELECT r.run_id,r.workflow_id,r.tenant_id,r.room_id,r.status,r.current_step_order,
      r.workflow_version_id,r.workflow_version_no,r.nodes_snapshot_json,
      r.started_by,r.started_at,r.completed_at,r.updated_at,w.workflow_key,w.display_name,
      (SELECT coalesce(jsonb_agg((CASE WHEN r.room_id IS NULL OR r.started_by=$3 OR $4::boolean
          THEN to_jsonb(n) ELSE to_jsonb(n) - ARRAY['output_preview','input_redacted_json','output_redacted_json'] END)
          || jsonb_build_object('checkpoint_status',h.status,'checkpoint_tier',h.risk_tier)
          ORDER BY n.step_order),'[]'::jsonb)
        FROM pcx.workflow_node_run n LEFT JOIN pcx.human_checkpoint h
          ON h.tenant_id=n.tenant_id AND h.checkpoint_id=n.checkpoint_id
        WHERE n.tenant_id=r.tenant_id AND n.run_id=r.run_id) AS node_runs
    FROM pcx.workflow_run r JOIN pcx.business_workflow w USING (tenant_id,workflow_id)
    WHERE r.tenant_id=$1 AND ($2::text IS NULL OR r.run_id=$2) AND ($5::text IS NULL OR r.workflow_id=$5)
    ORDER BY r.started_at DESC,r.run_id`,[ctx.tenant_id,id,ctx.person_id,canGovern,workflow])
  return rows.map(row => ({ ...row,...simulation }))
}

function binding(node) {
  return { execution_mode:'controlled_mock',agent_id:node.assigned_agent_id ?? node.agent_id ?? null,
    skill_code:node.skill_code ?? node.skill_key,connector_id:node.connector_id ?? null,tool_name:node.tool_name ?? '' }
}

// Routing stays in the log envelope. Only business content flows into the next
// node. No connector adapter, agent process or external transport is involved.
export function executeControlledMock(node,input) {
  const route = binding(node)
  return { ...route,receipt_id:digest([route,input]),output:{ processed:true,result:input },
    cost_fen_delta:Number(node.estimated_cost_fen ?? 100) }
}

function nodeScopes(node, room) {
  const scopes = [['skill',node.skill_key]]
  if (room) scopes.push(['room',room])
  if (node.assigned_agent_id) scopes.push(['agent',node.assigned_agent_id],['agent',node.agent_key])
  if (node.connector_id) {
    const refs = [node.connector_id,node.connector_key,node.connector_type]
    scopes.push(...refs.map(ref => ['connector',ref]))
    if (node.connector_type === 'mcp') {
      scopes.push(...refs.map(ref => ['mcp',ref]),['mcp',node.skill_key])
      if (node.tool_name) scopes.push(['mcp',node.tool_name])
    }
  }
  return scopes
}

function evaluateNode(node, payload, policies, priorLevel, { classifications,explicit_level } = {}) {
  const block_on_violation = !policies.length || policies.some(p => p.block_on_violation)
  const limits = [...policies,{ max_outbound_level:node.max_data_level,block_on_violation,
    redaction_fields:node.connector_id ? policy(node.redaction_policy).strip_fields : [] }]
  if (node.connector_level || node.connector_type === 'mcp')
    limits.push({ max_outbound_level:node.connector_level ?? node.mcp_level,block_on_violation })
  const preview = previewBoundary({ payload,classifications,explicit_level,forStorage:true },limits,priorLevel)
  const blocked = preview.blocked || preview.detected_level === 'L4_SECRET_ISOLATED'
  const result = { output_preview:preview.redacted_payload,data_level_detected:preview.detected_level,
    boundary_decision:blocked ? 'block' : preview.decision === 'allow' ? 'allow' : 'redact' }
  return { preview,limits,result }
}

export function previewNode(node, payload, policies, priorLevel, options) {
  return evaluateNode(node,payload,policies,priorLevel,options).result
}

async function checkBoundary(c,ctx,run,node,payload,policies,priorLevel,classifications) {
  const { preview,limits,result } = evaluateNode(node,payload,policies,priorLevel,
    { classifications,explicit_level:run.explicit_level ?? undefined })
  if (result.boundary_decision !== 'allow') await recordBoundaryEvent(c,ctx,{ preview,policies:limits,
    channel_type:node.connector_type ?? 'workflow',room_id:run.room_id,connector_id:node.connector_id,
    action_taken:result.boundary_decision === 'block' ? 'blocked' : 'redacted' })
  return result
}

async function pause(c,ctx,run,node,step,rule,approvals,budget) {
  const { workflow_id,workflow_key,run_id,room_id,started_by } = run
  const { node_id,node_key,step_order,skill_key,max_data_level,title } = node
  const tier = budget ? 'G1_LIGHT_CONFIRM' : node.checkpoint_tier
  const evidence = { workflow_id,workflow_key,run_id,node_id,node_key,step_order,skill_key,max_data_level,
    node_run_id:step.node_run_id,output_preview:step.input_redacted_json,data_level_detected:step.data_level_detected,
    boundary_decision:step.boundary_action,simulated:true,approvals,...budget }
  const checkpoint = randomUUID()
  const link = run.oa_ref ?? { require_oa_approval:false,oa_ref:null }
  const review = tier === 'G2_STRICT_SOD' ? '请由发起人以外的复核人独立核对' : '请核对'
  const reason = budget ? '预算超额审批：' + title :
    '流程暂停在第 ' + step_order + ' 步「' + title + '」。' + review + '脱敏预览和数据范围后再放行。'
  await c.query(`INSERT INTO pcx.human_checkpoint
    (tenant_id,checkpoint_id,room_id,risk_tier,action_type,reason_summary,evidence_payload,
      irreversible_impact,rollback_hint,requested_by,status,created_at,updated_at,require_oa_approval,oa_ref)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',statement_timestamp(),statement_timestamp(),$11,$12)`,
  [ctx.tenant_id,checkpoint,room_id,tier,(budget ? 'workflow_budget:' : 'workflow_node:') + node_key,reason,evidence,
    '通过后将继续模拟后续步骤，不会向外部系统写入数据。','如需修改，请驳回本次运行，核对后重新发起。',started_by,
    !budget && oaRequirement(link,rule,tier),budget ? null : link.oa_ref])
  await auditBoundary(c,{ ...ctx,route:'createCheckpoint' },checkpoint,'pending',{ run_id,node_id,risk_tier:tier })
  return checkpoint
}

async function setRunStatus(c, ctx, run, status, step, payload) {
  const { rows:[summary] } = await c.query(`UPDATE pcx.workflow_run SET status=$3,current_step_order=$4,
    input_payload=$5,completed_at=CASE WHEN $3 NOT IN ('waiting_checkpoint','paused_budget') THEN statement_timestamp() END,
    updated_at=statement_timestamp() WHERE tenant_id=$1 AND run_id=$2
    RETURNING run_id,workflow_id,workflow_version_id,workflow_version_no,status,current_step_order,completed_at`,
  [ctx.tenant_id,run.run_id,status,step,payload])
  await auditBoundary(c,ctx,run.run_id,status,{ workflow_id:run.workflow_id,step_order:step })
  return { ...summary,...simulation }
}

async function saveStep(c,ctx,run,node,step) {
  const { node_run_id,status,checkpoint_id,output_preview,data_level_detected,boundary_action,
    execution_mode,agent_id,skill_code,connector_id,tool_name,input_redacted_json,output_redacted_json,
    cost_fen_delta,duration_ms,error_code } = step
  const saved = await c.query(`INSERT INTO pcx.workflow_node_run AS n
    (tenant_id,node_run_id,run_id,node_id,step_order,status,checkpoint_id,output_preview,data_level_detected,
      boundary_decision,boundary_action,execution_mode,agent_id,skill_code,connector_id,tool_name,input_redacted_json,
      output_redacted_json,cost_fen_delta,duration_ms,error_code,started_at,finished_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,statement_timestamp(),
      CASE WHEN $6 IN ('succeeded','blocked') THEN statement_timestamp() END)
    ON CONFLICT (tenant_id,node_run_id) DO UPDATE SET
      execution_mode=excluded.execution_mode,agent_id=excluded.agent_id,skill_code=excluded.skill_code,
      connector_id=excluded.connector_id,tool_name=excluded.tool_name,
      status=excluded.status,checkpoint_id=excluded.checkpoint_id,output_preview=excluded.output_preview,
      data_level_detected=excluded.data_level_detected,boundary_decision=excluded.boundary_decision,
      boundary_action=excluded.boundary_action,input_redacted_json=excluded.input_redacted_json,
      output_redacted_json=excluded.output_redacted_json,cost_fen_delta=excluded.cost_fen_delta,
      duration_ms=excluded.duration_ms,error_code=excluded.error_code,finished_at=excluded.finished_at
    WHERE n.status IN ('waiting_checkpoint','paused_budget','pending','running')`,
  [ctx.tenant_id,node_run_id,run.run_id,node.node_id,node.step_order,status,checkpoint_id,output_preview,
    data_level_detected,boundary_action,execution_mode,agent_id,skill_code,connector_id,tool_name,
    input_redacted_json,output_redacted_json,cost_fen_delta,duration_ms,error_code])
  if (!saved.rowCount) fail(409,'workflow_checkpoint_conflict')
  if (agent_id && cost_fen_delta) await c.query(`UPDATE pcx.enterprise_agent
    SET spent_month_fen=spent_month_fen+$3,updated_at=clock_timestamp() WHERE tenant_id=$1 AND agent_id=$2`,
  [ctx.tenant_id,agent_id,cost_fen_delta])
  await auditBoundary(c,{ ...ctx,route:'runWorkflowNode' },node_run_id,status,{
    run_id:run.run_id,node_id:node.node_id,checkpoint_id,execution_mode,agent_id,skill_code,connector_id,
    tool_name,data_level_detected,boundary_decision:boundary_action,cost_fen_delta,duration_ms,error_code,
    receipt_id:step.receipt_id })
}

async function overBudget(c,tenant,node) {
  if (!node.assigned_agent_id) return
  const { rows:[agent] } = await c.query(`SELECT agent_id,monthly_budget_fen,spent_month_fen
    FROM pcx.enterprise_agent WHERE tenant_id=$1 AND agent_id=$2 FOR UPDATE`,[tenant,node.assigned_agent_id])
  if (!agent) fail(404,'agent_not_found')
  const monthly_budget_fen = Number(agent.monthly_budget_fen), spent_month_fen = Number(agent.spent_month_fen)
  const step_cost_fen = Number(node.estimated_cost_fen ?? 100)
  const overage_fen = spent_month_fen + step_cost_fen - monthly_budget_fen
  if (monthly_budget_fen > 0 && overage_fen > 0)
    return { agent_id:agent.agent_id,monthly_budget_fen,spent_month_fen,step_cost_fen,overage_fen }
}

// Definitions are pinned. Live permissions, ceilings, checkpoint rules and
// spending must still be checked each time the node is about to execute.
async function executeStep(c,ctx,run,node,payload,priorLevel,classifications,previous,approvals = {}) {
  const { tenant_id } = ctx
  const routing = binding(node)
  const { rows:[skill] } = await c.query(`SELECT s.status,s.skill_code,s.allowed_tools,s.allowed_connector_types,
      to_jsonb(ch) AS connector
    FROM pcx.skill_registry s LEFT JOIN pcx.channel_connector ch ON ch.tenant_id=s.tenant_id AND ch.connector_id=$3
    WHERE s.tenant_id=$1 AND s.skill_code=$2`,[tenant_id,routing.skill_code,routing.connector_id])
  const connector = skill?.connector
  validateSkillBinding(node,skill,connector)
  node = { ...node,skill_key:routing.skill_code,assigned_agent_id:routing.agent_id,
    redaction_policy:connector?.redaction_policy,connector_level:connector?.config_safe.max_data_level }
  const policies = await scopedPolicies(c,tenant_id,nodeScopes(node,run.room_id))
  const input = await checkBoundary(c,ctx,run,node,payload,[...policies,...inboundPolicies(policies)],priorLevel,classifications)
  const step = { ...routing,node_run_id:previous?.node_run_id ?? randomUUID(),checkpoint_id:previous?.checkpoint_id ?? null,
    data_level_detected:input.data_level_detected,input_redacted_json:input.output_preview,output_preview:input.output_preview,
    boundary_action:input.boundary_decision === 'allow' ? previous?.boundary_action ?? 'allow' : input.boundary_decision,
    cost_fen_delta:0,duration_ms:0,output_redacted_json:{},error_code:null }
  if (step.boundary_action === 'block') return { ...step,status:'blocked',error_code:'DATA_BOUNDARY_BLOCKED' }

  const budget = await overBudget(c,tenant_id,node)
  if (budget && !approvals.budget_checkpoint_id) {
    step.checkpoint_id = await pause(c,ctx,run,node,step,null,approvals,budget)
    return { ...step,status:'paused_budget',error_code:'AGENT_BUDGET_EXCEEDED' }
  }
  const rule = await resolveCheckpointRule(c,tenant_id,'workflow_node:' + node.node_key,
    [node.connector_key,node.connector_type ?? 'workflow'].filter(Boolean))
  node.checkpoint_tier = effectiveTier(node.checkpoint_tier,rule)
  if (node.checkpoint_tier !== 'G0_AUTO' && tiers.indexOf(approvals.review_tier) < tiers.indexOf(node.checkpoint_tier)) {
    step.checkpoint_id = await pause(c,ctx,run,node,step,rule,approvals)
    return { ...step,status:'waiting_checkpoint' }
  }

  const start = performance.now()
  const { output:generated,cost_fen_delta,receipt_id } = executeControlledMock(node,step.input_redacted_json)
  const output = await checkBoundary(c,ctx,run,node,generated,policies,step.data_level_detected,classifications)
  step.duration_ms = Math.max(1,Math.ceil(performance.now() - start))
  step.output_redacted_json = output.output_preview
  // A tenant can remove the whole result or replace it with a mask. Only an
  // object can serve as another step's input, never the unfiltered original.
  const result = output.output_preview.result
  step.output_preview = result && typeof result === 'object' ? result : {}
  step.data_level_detected = output.data_level_detected
  if (output.boundary_decision !== 'allow') step.boundary_action = output.boundary_decision
  if (step.boundary_action === 'block') return { ...step,status:'blocked',error_code:'DATA_BOUNDARY_BLOCKED' }
  return { ...step,status:'succeeded',cost_fen_delta,receipt_id }
}

async function advance(c,ctx,run,payload,previous,approvals) {
  const nodes = run.nodes_snapshot_json.filter(n => n.step_order >= run.current_step_order)
  if (!nodes.length) fail(409,'workflow_has_no_nodes')
  if (previous && nodes[0].node_id !== previous.node_id) fail(409,'workflow_checkpoint_conflict')
  const classifications = await loadClassifications(c,ctx.tenant_id)
  let priorLevel = previous?.data_level_detected
  for (const node of nodes) {
    const step = await executeStep(c,ctx,run,node,payload,priorLevel,classifications,previous,approvals)
    await saveStep(c,ctx,run,node,step)
    payload = step.output_preview
    if (step.status !== 'succeeded') return setRunStatus(c,ctx,run,step.status,node.step_order,payload)
    priorLevel = step.data_level_detected
    // A decision is scoped to the current node_run_id, even for identical steps.
    previous = approvals = undefined
  }
  return setRunStatus(c,ctx,run,'completed',nodes.at(-1).step_order,payload)
}

export async function startRun(c, ctx, workflow) {
  const { tenant_id,person_id,body } = ctx
  const { room_id = null,input_payload = {} } = body
  if (room_id !== null) {
    if (!field(room_id)) fail(400,'invalid_room_id')
    const room = await c.query('SELECT 1 FROM pcx.room WHERE tenant_id=$1 AND room_id=$2',[tenant_id,room_id])
    if (!room.rowCount) fail(404,'room_not_found')
  }
  if (workflow.status !== 'active') fail(409,'workflow_not_active')
  object(input_payload)
  const link = oaLink(body)
  const level = body.explicit_level === undefined ? null : dataLevel(body.explicit_level)
  // Never persist unfiltered input, including when a run pauses or is blocked.
  const { rows:[run] } = await c.query(`INSERT INTO pcx.workflow_run
    (tenant_id,run_id,workflow_id,room_id,status,started_by,started_at,oa_ref,explicit_level,
     workflow_version_id,workflow_version_no,nodes_snapshot_json)
    SELECT tenant_id,$2,workflow_id,$4,'running',$5,statement_timestamp(),$6,$7,id,version_no,nodes_snapshot_json
    FROM pcx.workflow_version WHERE tenant_id=$1 AND workflow_id=$3 AND version_no=$8 RETURNING *`,
  [tenant_id,randomUUID(),workflow.workflow_id,room_id,person_id,link.require_oa_approval || link.oa_ref ? link : null,
    level,workflow.version_no])
  if (!run) fail(409,'workflow_version_missing')
  await advance(c,ctx,{ ...run,workflow_key:workflow.workflow_key },input_payload)
  const [saved] = await readRuns(c,ctx,run.run_id)
  return { status:201,body:saved }
}

async function lockRun(c,tenant,id) {
  const { rows:[run] } = await c.query(`SELECT r.*,w.workflow_key FROM pcx.workflow_run r
    JOIN pcx.business_workflow w USING (tenant_id,workflow_id)
    WHERE r.tenant_id=$1 AND r.run_id=$2 FOR UPDATE OF r`,[tenant,id])
  if (!run) fail(404,'workflow_run_not_found')
  return run
}

export async function advanceRun(c,ctx,canManage) {
  const run = await lockRun(c,ctx.tenant_id,ctx.resource)
  if (!canManage) return denied(c,ctx,ctx.resource,'management_required')
  rejectSecrets(ctx.body)
  // Pending decisions are owned by /decide. Retries cannot create a second
  // checkpoint, override the input or re-charge a finished step.
  if (run.status === 'running') {
    const { rows:[current] } = await c.query(`SELECT * FROM pcx.workflow_node_run
      WHERE tenant_id=$1 AND run_id=$2 AND step_order=$3`,[ctx.tenant_id,run.run_id,run.current_step_order])
    if (!current || ['pending','running'].includes(current.status)) await advance(c,ctx,run,run.input_payload,current)
  }
  const [saved] = await readRuns(c,ctx,run.run_id,true)
  return { status:200,body:saved }
}

// Only a server-linked checkpoint can release a node. If both gates apply,
// carry the first decision on the second checkpoint in the same transaction.
export async function resumeWorkflow(c, ctx, checkpoint) {
  const { tenant_id } = ctx
  const { rows:[step] } = await c.query(`SELECT * FROM pcx.workflow_node_run
    WHERE tenant_id=$1 AND checkpoint_id=$2 AND status IN ('waiting_checkpoint','paused_budget') FOR UPDATE`,
  [tenant_id,checkpoint.checkpoint_id])
  if (!step) return
  const run = await lockRun(c,tenant_id,step.run_id)
  if (run.status !== step.status || run.current_step_order !== step.step_order) fail(409,'workflow_checkpoint_conflict')
  if (checkpoint.status === 'rejected') {
    await c.query(`UPDATE pcx.workflow_node_run SET status='rejected',finished_at=statement_timestamp()
      WHERE tenant_id=$1 AND node_run_id=$2`,[tenant_id,step.node_run_id])
    await auditBoundary(c,ctx,step.node_run_id,'rejected',{ run_id:run.run_id,checkpoint_id:checkpoint.checkpoint_id })
    return setRunStatus(c,ctx,run,'rejected',step.step_order,step.input_redacted_json)
  }
  const evidence = checkpoint.evidence_payload
  const approvals = { ...evidence.approvals }
  if (step.status === 'paused_budget') {
    if (evidence.node_run_id !== step.node_run_id || evidence.run_id !== run.run_id)
      fail(409,'workflow_checkpoint_conflict')
    approvals.budget_checkpoint_id = checkpoint.checkpoint_id
    await auditBoundary(c,{ ...ctx,route:'workflowBudgetOverride' },step.node_run_id,'approved',
      { run_id:run.run_id,agent_id:step.agent_id,checkpoint_id:checkpoint.checkpoint_id,overage_fen:evidence.overage_fen })
  } else approvals.review_tier = checkpoint.risk_tier
  return advance(c,ctx,run,step.input_redacted_json,step,approvals)
}
