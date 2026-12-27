import { resumeWorkflow } from './workflow_runs.mjs'
import { authorize } from './collab.mjs'
import { hasRole } from './auth.mjs'
import { randomUUID } from 'node:crypto'
import { auditBoundary, denied, previewBoundary, scopedPolicies } from './data_boundary.mjs'
import { object, rejectSecrets } from './unified_connectors.mjs'
import { fail, field } from './common.mjs'

export const tiers = ['G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD']
export const isAgent = ctx => ctx.kind === 'worker' || ctx.kind === 'agent' || ctx.principalType === 'agent' ||
  ctx.principal_type === 'agent' || ctx.isAgent === true || ctx.is_agent === true || ctx.roles?.includes('agent')
export const canGovern = ctx => !isAgent(ctx) &&
  hasRole(ctx,'platform_admin','tenant_admin','directory_admin','directory_approver','approver')

export function initialStatus(tier) {
  if (!tiers.includes(tier)) fail(400,'invalid_risk_tier')
  return tier === 'G0_AUTO' ? 'auto_passed' : 'pending'
}

export function authorizeDecision(ctx, row) {
  if (row.status !== 'pending') fail(409,'checkpoint_already_decided')
  if (isAgent(ctx)) fail(403,'AGENT_APPROVAL_FORBIDDEN')
  if (row.risk_tier === 'G2_STRICT_SOD' && ctx.person_id === row.requested_by)
    fail(403,'SELF_APPROVAL_FORBIDDEN')
  if (!(row.risk_tier === 'G1_LIGHT_CONFIRM' ? canConfirm(ctx) : canGovern(ctx)))
    fail(403,'confirmation_required')
}

function required(value) {
  if (!field(value) || !value.trim()) fail(400,'invalid_field')
  return value.trim()
}

const canCreate = ctx => canGovern(ctx) || hasRole(ctx,'employee','finance','confirmer')
const canConfirm = ctx => !isAgent(ctx) && (canGovern(ctx) || hasRole(ctx,'confirmer','finance'))

async function createCheckpoint(c, ctx) {
  const { tenant_id,body,person_id } = ctx
  const { room_id = null,risk_tier,action_type,reason_summary,evidence_payload = {},
    irreversible_impact = '',rollback_hint = '' } = body
  if (room_id !== null) {
    const room = await c.query('SELECT 1 FROM pcx.room WHERE tenant_id=$1 AND room_id=$2',[tenant_id,required(room_id)])
    if (!room.rowCount || room_id.trim() !== room_id) fail(404,'room_not_found')
    if (!canGovern(ctx)) {
      try { await authorize(c,ctx,room_id) }
      catch (error) {
        if (![403,404].includes(error.status)) throw error
        return denied(c,ctx,room_id,'room_membership_required')
      }
    }
  }
  if (!canCreate(ctx)) return denied(c,ctx,'checkpoint','checkpoint_creation_forbidden')
  rejectSecrets(body,{ redactText:true })
  rejectSecrets({ action_type,reason_summary,irreversible_impact,rollback_hint })
  if (typeof irreversible_impact !== 'string' || typeof rollback_hint !== 'string') fail(400,'invalid_impact')
  const status = initialStatus(risk_tier)
  const policies = room_id ? await scopedPolicies(c,tenant_id,[['room',room_id]]) : []
  const preview = previewBoundary({ payload:object(evidence_payload) },policies)
  const evidence = { ...preview.redacted_payload,recipient_preview:preview.recipient_preview,
    detected_level:preview.detected_level,redacted_fields:preview.redacted_fields,decision:preview.decision }
  const { rows:[row] } = await c.query(`INSERT INTO pcx.human_checkpoint
    (tenant_id,checkpoint_id,room_id,risk_tier,action_type,reason_summary,evidence_payload,irreversible_impact,
      rollback_hint,requested_by,requested_by_type,status,decided_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,CASE WHEN $12='auto_passed' THEN now() END) RETURNING *`,
  [tenant_id,randomUUID(),room_id,risk_tier,required(action_type),required(reason_summary),evidence,
    irreversible_impact,rollback_hint,person_id,isAgent(ctx) ? 'agent' : 'human',status])
  await auditBoundary(c,ctx,row.checkpoint_id,status,{ risk_tier })
  return { status:201,body:row }
}

export async function checkpointRequest(c, ctx, params) {
  const { tenant_id,resource,body,route } = ctx
  if (route === 'createCheckpoint') return createCheckpoint(c,ctx)
  if (route === 'listCheckpoints') {
    const status = params.get('status'), tier = params.get('risk_tier'), room = params.get('room_id')
    if ((status !== null && !['pending','approved','rejected','auto_passed','expired'].includes(status)) ||
        (tier !== null && !tiers.includes(tier)) || (room !== null && !field(room))) fail(400,'invalid_filter')
    const { rows:checkpoints } = await c.query(`SELECT * FROM pcx.human_checkpoint WHERE tenant_id=$1
      AND ($2::text IS NULL OR status=$2) AND ($3::text IS NULL OR risk_tier=$3) AND ($4::text IS NULL OR room_id=$4)
      ORDER BY created_at DESC,checkpoint_id`,[tenant_id,status,tier,room])
    const can_approve = canGovern(ctx), can_confirm = canConfirm(ctx)
    const visible = checkpoints.filter(row => !row.room_id || can_approve ||
      (row.risk_tier === 'G1_LIGHT_CONFIRM' && can_confirm) || row.requested_by === ctx.person_id)
    return { status:200,body:{ checkpoints:visible,can_create:canCreate(ctx),can_confirm,can_approve } }
  }
  // The server holds the tenant write lock. Job roles can SELECT but cannot SELECT FOR UPDATE.
  const { rows:[current] } = await c.query('SELECT * FROM pcx.human_checkpoint WHERE tenant_id=$1 AND checkpoint_id=$2',
    [tenant_id,resource])
  if (!current) fail(404,'checkpoint_not_found')
  try { authorizeDecision(ctx,current) }
  catch (error) {
    if (error.status === 403) return denied(c,ctx,resource,error.code)
    throw error
  }
  rejectSecrets(body)
  const { decision,decision_note = '' } = body
  if (!['approve','reject'].includes(decision) || typeof decision_note !== 'string') fail(400,'invalid_decision')
  const { rows:[row] } = await c.query(`UPDATE pcx.human_checkpoint SET status=$3,decided_by=$4,decision_note=$5,
    decided_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND checkpoint_id=$2 AND status='pending' RETURNING *`,
  [tenant_id,resource,decision === 'approve' ? 'approved' : 'rejected',ctx.person_id,decision_note])
  if (!row) fail(409,'checkpoint_already_decided')
  await auditBoundary(c,ctx,resource,row.status,{ risk_tier:row.risk_tier })
  const workflow_run = await resumeWorkflow(c,ctx,row)
  return { status:200,body:workflow_run ? { ...row,workflow_run } : row }
}
