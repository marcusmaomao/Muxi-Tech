import { randomUUID } from 'node:crypto'
import { fail,field } from './common.mjs'
import { auditBoundary,previewBoundary,scopedPolicies } from './data_boundary.mjs'
import { executionBoundary } from './prd_targets.mjs'
import { object,policy } from './unified_connectors.mjs'

export const historyPrefix = '@history/'
const simulation = { simulated:true,simulated_only:true,execution_boundary:executionBoundary }

export async function readRuns(c, ctx, id = null, canGovern = false) {
  // Match room checkpoint visibility. A status-only reader must not be able
  // to recover the evidence through run history.
  const { rows } = await c.query(`SELECT r.run_id,r.workflow_id,r.tenant_id,r.room_id,r.status,r.current_step_order,
      r.started_by,r.started_at,r.completed_at,r.updated_at,w.workflow_key,w.display_name,
      (SELECT coalesce(jsonb_agg((CASE WHEN r.room_id IS NULL OR r.started_by=$3 OR $4::boolean
          THEN to_jsonb(n) ELSE to_jsonb(n) - 'output_preview' END) || jsonb_build_object('checkpoint_status',h.status)
          ORDER BY n.step_order),'[]'::jsonb)
        FROM pcx.workflow_node_run n LEFT JOIN pcx.human_checkpoint h
          ON h.tenant_id=n.tenant_id AND h.checkpoint_id=n.checkpoint_id
        WHERE n.tenant_id=r.tenant_id AND n.run_id=r.run_id) AS node_runs
    FROM pcx.workflow_run r JOIN pcx.business_workflow w USING (tenant_id,workflow_id)
    WHERE r.tenant_id=$1 AND ($2::text IS NULL OR r.run_id=$2) ORDER BY r.started_at DESC,r.run_id`,[ctx.tenant_id,id,ctx.person_id,canGovern])
  return rows.map(row => ({ ...row,...simulation }))
}

function nodeScopes(node, room) {
  const scopes = [['skill',node.skill_key]]
  if (room) scopes.push(['room',room])
  if (node.assigned_agent_id) scopes.push(['agent',node.assigned_agent_id],['agent',node.agent_key])
  if (node.connector_id) {
    const refs = [node.connector_id,node.connector_key,node.connector_type]
    scopes.push(...refs.map(ref => ['connector',ref]))
    if (node.connector_type === 'mcp') scopes.push(...refs.map(ref => ['mcp',ref]),['mcp',node.skill_key])
  }
  return scopes
}

// The simulated skill passes only a sanitized object to the next step. A prior
// classification still applies if a stricter scope is added while waiting.
export function previewNode(node, payload, policies, priorLevel) {
  const block_on_violation = !policies.length || policies.some(p => p.block_on_violation)
  const limits = [...policies,{ max_outbound_level:node.max_data_level,block_on_violation,
    redaction_fields:node.connector_id ? policy(node.redaction_policy).strip_fields : [] }]
  if (node.connector_type === 'mcp')
    limits.push({ max_outbound_level:node.mcp_level,block_on_violation })
  const preview = previewBoundary({ payload },limits,priorLevel)
  const blocked = preview.blocked || preview.detected_level === 'L4_SECRET_ISOLATED'
  return { output_preview:preview.redacted_payload,data_level_detected:preview.detected_level,
    boundary_decision:blocked ? 'block' : preview.decision === 'allow' ? 'allow' : 'redact' }
}

async function pause(c, ctx, run, node, result) {
  const { workflow_id,workflow_key,run_id,room_id,started_by } = run
  const { node_id,node_key,step_order,skill_key,max_data_level,checkpoint_tier,title } = node
  const evidence = { workflow_id,workflow_key,run_id,node_id,node_key,step_order,skill_key,max_data_level,
    ...result,simulated:true }
  const checkpoint = randomUUID()
  const review = checkpoint_tier === 'G2_STRICT_SOD' ? '请由发起人以外的复核人独立核对' : '请核对'
  await c.query(`INSERT INTO pcx.human_checkpoint
    (tenant_id,checkpoint_id,room_id,risk_tier,action_type,reason_summary,evidence_payload,
      irreversible_impact,rollback_hint,requested_by,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',statement_timestamp(),statement_timestamp())`,
  [ctx.tenant_id,checkpoint,room_id,checkpoint_tier,'workflow_node:' + node_key,
    '流程暂停在第 ' + step_order + ' 步「' + title + '」。' + review + '脱敏预览和数据范围后再放行。',evidence,
    '通过后将继续模拟后续步骤，不会向外部系统写入数据。','如需修改，请驳回本次运行，核对后重新发起。',started_by])
  await auditBoundary(c,{ ...ctx,route:'createCheckpoint' },checkpoint,'pending',{ run_id,node_id,risk_tier:checkpoint_tier })
  return checkpoint
}

async function setRunStatus(c, ctx, run, status, step, payload) {
  const { rows:[summary] } = await c.query(`UPDATE pcx.workflow_run SET status=$3,current_step_order=$4,
    input_payload=$5,completed_at=CASE WHEN $3 <> 'waiting_checkpoint' THEN statement_timestamp() END,updated_at=statement_timestamp()
    WHERE tenant_id=$1 AND run_id=$2 RETURNING run_id,workflow_id,status,current_step_order,completed_at`,
  [ctx.tenant_id,run.run_id,status,step,payload])
  await auditBoundary(c,ctx,run.run_id,status,{ workflow_id:run.workflow_id,step_order:step })
  return { ...summary,...simulation }
}

async function advance(c, ctx, run, payload, after = 0, priorLevel) {
  const { tenant_id } = ctx
  const { rows:nodes } = await c.query(`SELECT n.*,a.agent_key,ch.connector_key,ch.connector_type,
      ch.redaction_policy,ch.config_safe->>'max_data_level' AS mcp_level
    FROM pcx.workflow_node n
    LEFT JOIN pcx.enterprise_agent a ON a.tenant_id=n.tenant_id AND a.agent_id=n.assigned_agent_id
    LEFT JOIN pcx.channel_connector ch ON ch.tenant_id=n.tenant_id AND ch.connector_id=n.connector_id
    WHERE n.tenant_id=$1 AND n.workflow_id=$2 AND n.step_order>$3 AND NOT starts_with(n.node_key,$4)
    ORDER BY n.step_order`,[tenant_id,run.workflow_id,after,historyPrefix])
  if (!after && !nodes.length) fail(409,'workflow_has_no_nodes')
  for (const node of nodes) {
    const policies = await scopedPolicies(c,tenant_id,nodeScopes(node,run.room_id))
    const result = previewNode(node,payload,policies,priorLevel)
    const { data_level_detected,boundary_decision,output_preview } = result
    const status = boundary_decision === 'block' ? 'blocked' :
      node.checkpoint_tier === 'G0_AUTO' ? 'succeeded' : 'waiting_checkpoint'
    const checkpoint = status === 'waiting_checkpoint' ? await pause(c,ctx,run,node,result) : null
    const id = randomUUID()
    await c.query(`INSERT INTO pcx.workflow_node_run
      (tenant_id,node_run_id,run_id,node_id,step_order,status,checkpoint_id,output_preview,
        data_level_detected,boundary_decision,started_at,finished_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,statement_timestamp(),
        CASE WHEN $6 <> 'waiting_checkpoint' THEN statement_timestamp() END)`,
    [tenant_id,id,run.run_id,node.node_id,node.step_order,status,checkpoint,output_preview,
      data_level_detected,boundary_decision])
    await auditBoundary(c,{ ...ctx,route:'runWorkflowNode' },id,status,{
      run_id:run.run_id,node_id:node.node_id,checkpoint_id:checkpoint,data_level_detected,boundary_decision })
    if (status !== 'succeeded') return setRunStatus(c,ctx,run,status,node.step_order,output_preview)
    payload = output_preview
    priorLevel = data_level_detected
  }
  return setRunStatus(c,ctx,run,'completed',nodes.at(-1)?.step_order ?? after,payload)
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
  // Never persist unfiltered input, including when a run pauses or is blocked.
  const { rows:[run] } = await c.query(`INSERT INTO pcx.workflow_run
    (tenant_id,run_id,workflow_id,room_id,status,started_by,started_at)
    VALUES ($1,$2,$3,$4,'running',$5,statement_timestamp()) RETURNING *`,
  [tenant_id,randomUUID(),workflow.workflow_id,room_id,person_id])
  await advance(c,ctx,{ ...run,workflow_key:workflow.workflow_key },input_payload)
  const [saved] = await readRuns(c,ctx,run.run_id)
  return { status:201,body:saved }
}

// Called after the conditional checkpoint update, under the same tenant lock
// and transaction. An unrelated checkpoint has no authority over any run.
export async function resumeWorkflow(c, ctx, checkpoint) {
  const { tenant_id } = ctx
  const { rows:[link] } = await c.query(`UPDATE pcx.workflow_node_run SET status=$3,finished_at=statement_timestamp()
    WHERE tenant_id=$1 AND checkpoint_id=$2 AND status='waiting_checkpoint'
    RETURNING node_run_id,run_id,step_order,status,output_preview,data_level_detected`,
  [tenant_id,checkpoint.checkpoint_id,checkpoint.status === 'approved' ? 'succeeded' : 'rejected'])
  if (!link) return
  const { rows:[run] } = await c.query(`SELECT r.*,w.workflow_key FROM pcx.workflow_run r
    JOIN pcx.business_workflow w USING (tenant_id,workflow_id)
    WHERE r.tenant_id=$1 AND r.run_id=$2 AND r.status='waiting_checkpoint' AND r.current_step_order=$3`,
  [tenant_id,link.run_id,link.step_order])
  if (!run) fail(409,'workflow_checkpoint_conflict')
  await auditBoundary(c,ctx,link.node_run_id,link.status,{ run_id:run.run_id,checkpoint_id:checkpoint.checkpoint_id })
  if (link.status === 'rejected') return setRunStatus(c,ctx,run,'rejected',link.step_order,link.output_preview)
  return advance(c,ctx,run,link.output_preview,link.step_order,link.data_level_detected)
}
