import { randomUUID } from 'node:crypto'
import { fail, field, validDay } from './common.mjs'
import { auditBoundary, classificationMatcher, dataLevel, loadClassifications } from './data_boundary.mjs'
import { defaultTier, tiers } from './checkpoint_rules.mjs'
import { canGovern } from './checkpoints.mjs'
import { rejectSecrets } from './unified_connectors.mjs'

export const registryRoutes = [
  ['GET',/^\/v1\/internal\/data-boundaries\/classifications$/,'listClassifications'],
  ['POST',/^\/v1\/internal\/data-boundaries\/classifications$/,'saveClassification'],
  ['DELETE',/^\/v1\/internal\/data-boundaries\/classifications\/([^/]+)$/,'deleteClassification'],
  ['GET',/^\/v1\/internal\/data-boundaries\/events$/,'listBoundaryEvents'],
  ['GET',/^\/v1\/internal\/checkpoint-rules$/,'listCheckpointRules'],
  ['POST',/^\/v1\/internal\/checkpoint-rules$/,'saveCheckpointRule'],
  ['DELETE',/^\/v1\/internal\/checkpoint-rules\/([^/]+)$/,'deleteCheckpointRule']
]

const valid = value => field(value) && value.trim() === value

function timestamp(value) {
  if (value === null) return null
  if (!validDay(value.slice(0,10)) || !/^[0-9-]{10}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:[0-5]\d))?$/i.test(value) ||
      !Number.isFinite(Date.parse(value))) fail(400,'invalid_filter')
  return new Date(value)
}

async function events(c, tenant, params) {
  const room = params.get('room_id'), channel = params.get('channel_type'), action = params.get('action_taken')
  const from = timestamp(params.get('from')), to = timestamp(params.get('to'))
  const limit = params.get('limit') ?? '100'
  if ([room,channel].some(v => v !== null && !valid(v)) ||
      (action !== null && !['blocked','redacted','passed'].includes(action)) ||
      (from && to && from > to) || !/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 500) fail(400,'invalid_filter')
  const { rows } = await c.query(`SELECT * FROM pcx.outbound_boundary_event WHERE tenant_id=$1
    AND ($2::text IS NULL OR room_id=$2) AND ($3::text IS NULL OR channel_type=$3)
    AND ($4::text IS NULL OR action_taken=$4) AND ($5::timestamptz IS NULL OR created_at >= $5)
    AND ($6::timestamptz IS NULL OR created_at <= $6) ORDER BY created_at DESC,event_id LIMIT $7`,
  [tenant,room,channel,action,from,to,Number(limit)])
  return { events:rows }
}

async function saveClassification(c, ctx) {
  const { tenant_id,person_id,body } = ctx
  const { field_pattern,match_mode = 'exact',data_level,redaction_strategy = 'mask',
    replacement_text = '',description = '' } = body
  classificationMatcher(field_pattern,match_mode)
  if (!['allow','mask','remove','placeholder'].includes(redaction_strategy) || typeof replacement_text !== 'string')
    fail(400,'invalid_redaction_strategy')
  const { rows:[row] } = await c.query(`INSERT INTO pcx.data_classification
    (tenant_id,classification_id,field_pattern,match_mode,data_level,redaction_strategy,replacement_text,description,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,field_pattern,match_mode) DO UPDATE SET
    data_level=excluded.data_level,redaction_strategy=excluded.redaction_strategy,
    replacement_text=excluded.replacement_text,description=excluded.description,updated_at=clock_timestamp()
    RETURNING *`,[tenant_id,randomUUID(),field_pattern,match_mode,dataLevel(data_level),redaction_strategy,
    replacement_text,description,person_id])
  return row
}

async function saveRule(c, ctx) {
  const { tenant_id,person_id,body } = ctx
  const { action_type,channel_scope = '*',risk_tier,require_oa_approval = false,description = '' } = body
  if (!valid(action_type) || !valid(channel_scope) || !tiers.includes(risk_tier) ||
      typeof require_oa_approval !== 'boolean') fail(400,'invalid_checkpoint_rule')
  const { rows:[row] } = await c.query(`INSERT INTO pcx.checkpoint_rule
    (tenant_id,rule_id,action_type,channel_scope,risk_tier,require_oa_approval,description,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id,action_type,channel_scope) DO UPDATE SET
    risk_tier=excluded.risk_tier,require_oa_approval=excluded.require_oa_approval,
    description=excluded.description,updated_at=clock_timestamp() RETURNING *`,
  [tenant_id,randomUUID(),action_type,channel_scope,risk_tier,require_oa_approval,description,person_id])
  return row
}

export async function registryRequest(c, ctx, params) {
  const { route,tenant_id,resource,body } = ctx
  if ([body?.tenant_id,...params.getAll('tenant_id')].some(v => v !== undefined && v !== tenant_id))
    fail(404,'resource_not_found')
  if (!canGovern(ctx)) fail(403,'management_required')
  if (route === 'listClassifications')
    return { status:200,body:{ classifications:await loadClassifications(c,tenant_id) } }
  if (route === 'listBoundaryEvents') return { status:200,body:await events(c,tenant_id,params) }
  if (route === 'listCheckpointRules') {
    const { rows:rules } = await c.query('SELECT * FROM pcx.checkpoint_rule WHERE tenant_id=$1 ORDER BY action_type,channel_scope',
      [tenant_id])
    return { status:200,body:{ rules,default_unregistered_tier:defaultTier } }
  }

  const classification = route.endsWith('Classification')
  const [table,id] = classification ? ['data_classification','classification_id'] : ['checkpoint_rule','rule_id']
  if (route.startsWith('delete')) {
    const { rowCount } = await c.query(`DELETE FROM pcx.${table} WHERE tenant_id=$1 AND ${id}=$2`,[tenant_id,resource])
    if (!rowCount) fail(404,'resource_not_found')
    await auditBoundary(c,ctx,resource,'deleted')
    return { status:200,body:{ [id]:resource,deleted:true } }
  }
  rejectSecrets(body)
  if (body.description !== undefined && typeof body.description !== 'string') fail(400,'invalid_description')
  // Optional identifiers are references to an existing tenant row, never caller-assigned IDs.
  if (body[id] !== undefined) {
    const { rows:[current] } = await c.query(`SELECT * FROM pcx.${table} WHERE tenant_id=$1 AND ${id}=$2`,[tenant_id,body[id]])
    if (!current) fail(404,'resource_not_found')
    if (classification ? current.field_pattern !== body.field_pattern || current.match_mode !== (body.match_mode ?? 'exact') :
      current.action_type !== body.action_type || current.channel_scope !== (body.channel_scope ?? '*'))
      fail(409,'registry_identity_conflict')
  }
  const row = await (classification ? saveClassification : saveRule)(c,ctx)
  await auditBoundary(c,ctx,row[id],'saved')
  return { status:201,body:row }
}
