import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'
import { auditBoundary, boundaryOptions, dataLevel, denied, loadClassifications, previewBoundary, recordBoundaryEvent, scopedPolicies } from './data_boundary.mjs'
import { canGovern, checkpointRequest } from './checkpoints.mjs'
import { rejectSecrets } from './unified_connectors.mjs'
import { registryRequest, registryRoutes } from './governance_registry.mjs'

export const governanceRoutes = [
  ...registryRoutes,
  ['GET',/^\/v1\/internal\/data-boundaries$/,'listBoundaries'],
  ['PUT',/^\/v1\/internal\/data-boundaries$/,'putBoundary'],
  ['POST',/^\/v1\/internal\/data-boundaries\/preview$/,'previewBoundary'],
  ['GET',/^\/v1\/internal\/checkpoints$/,'listCheckpoints'],
  ['POST',/^\/v1\/internal\/checkpoints$/,'createCheckpoint'],
  ['POST',/^\/v1\/internal\/checkpoints\/([^/]+)\/decide$/,'decideCheckpoint']
]

const scopes = ['room','connector','agent','skill','mcp']
const validRef = ref => field(ref) && ref.trim() === ref
const ok = body => ({ status:200,body })

export async function governanceRequest(c, ctx, params) {
  const { route,tenant_id,body } = ctx
  if (registryRoutes.some(([,,name]) => route === name)) return registryRequest(c,ctx,params)
  if (route.endsWith('Checkpoint') || route === 'listCheckpoints') return checkpointRequest(c,ctx,params)
  const can_manage = canGovern(ctx)
  if (route === 'listBoundaries') {
    const type = params.get('scope_type'), ref = params.get('scope_ref')
    if ((type !== null && !scopes.includes(type)) || (ref !== null && !validRef(ref))) fail(400,'invalid_scope')
    const { rows:policies } = await c.query(`SELECT * FROM pcx.data_boundary_policy WHERE tenant_id=$1
      AND ($2::text IS NULL OR scope_type=$2) AND ($3::text IS NULL OR scope_ref=$3)
      ORDER BY scope_type,scope_ref`,[tenant_id,type,ref])
    return ok({ policies,can_manage })
  }
  const { scope_type,scope_ref } = body
  const scoped = scope_type !== undefined || scope_ref !== undefined
  if ((scoped || route === 'putBoundary') && (!scopes.includes(scope_type) || !validRef(scope_ref)))
    fail(400,'invalid_scope')
  if (route === 'putBoundary') {
    if (!can_manage) return denied(c,ctx,'policy','management_required')
    rejectSecrets(body)
    const { redaction_fields,block_on_violation } = boundaryOptions(body)
    const { rows:[row] } = await c.query(`INSERT INTO pcx.data_boundary_policy
      (tenant_id,policy_id,scope_type,scope_ref,max_inbound_level,max_outbound_level,redaction_fields,block_on_violation,updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,scope_type,scope_ref) DO UPDATE SET
      max_inbound_level=excluded.max_inbound_level,max_outbound_level=excluded.max_outbound_level,
      redaction_fields=excluded.redaction_fields,block_on_violation=excluded.block_on_violation,
      updated_by=excluded.updated_by,updated_at=clock_timestamp() RETURNING *`,
    [tenant_id,randomUUID(),scope_type,scope_ref,dataLevel(body.max_inbound_level),dataLevel(body.max_outbound_level),
      JSON.stringify(redaction_fields),block_on_violation,ctx.person_id])
    await auditBoundary(c,ctx,row.policy_id,'saved')
    return ok(row)
  }

  rejectSecrets(body,{ redactText:true })
  const { text,payload,enforce = false,mode = 'preview',record_event = false,channel_type = 'internal',
    room_id = scope_type === 'room' ? scope_ref : null,connector_id = scope_type === 'connector' ? scope_ref : null } = body
  if ((text === undefined && payload === undefined) || (text !== undefined && typeof text !== 'string') ||
      (payload !== undefined && (!payload || typeof payload !== 'object')) ||
      typeof record_event !== 'boolean' || !validRef(channel_type) ||
      [room_id,connector_id].some(id => id !== null && !validRef(id)) || typeof enforce !== 'boolean' || !['preview','enforce'].includes(mode)) fail(400,'invalid_preview')
  rejectSecrets({ room_id,connector_id,channel_type })
  const [policy] = scoped ? await scopedPolicies(c,tenant_id,[[scope_type,scope_ref]]) : [boundaryOptions(body)]
  if (!policy) fail(404,'policy_not_found')
  const preview = previewBoundary({ text,payload,explicit_level:body.explicit_level,
    classifications:await loadClassifications(c,tenant_id) },policy)
  if (record_event || enforce || mode === 'enforce' || preview.decision !== 'allow')
    await recordBoundaryEvent(c,ctx,{ preview,policies:policy,room_id,connector_id,channel_type })
  const ref = policy.policy_id ?? 'preview'
  if (preview.blocked && (enforce || mode === 'enforce')) return denied(c,ctx,ref,'DATA_BOUNDARY_BLOCKED',preview)
  await auditBoundary(c,ctx,ref,preview.decision,{ detected_level:preview.detected_level })
  return ok(preview)
}
