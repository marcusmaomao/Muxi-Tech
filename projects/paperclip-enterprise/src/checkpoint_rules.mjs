import { fail, field } from './common.mjs'
import { rejectSecrets } from './unified_connectors.mjs'

export const tiers = ['G0_AUTO','G1_LIGHT_CONFIRM','G2_STRICT_SOD']
export const defaultTier = 'G1_LIGHT_CONFIRM'

export async function resolveCheckpointRule(c, tenantId, actionType, channelScope) {
  // A connector can be addressed by its unique key or its channel type.
  const scopes = (Array.isArray(channelScope) ? channelScope : [channelScope]).filter(value => value && value !== '*')
  const { rows:[rule] } = await c.query(`SELECT risk_tier,require_oa_approval FROM pcx.checkpoint_rule
    WHERE tenant_id=$1 AND action_type=$2 AND (channel_scope=ANY($3::text[]) OR channel_scope='*')
    ORDER BY array_position($3::text[],channel_scope) NULLS LAST LIMIT 1`,[tenantId,actionType,scopes])
  return rule ? { ...rule,matched:true } : { risk_tier:defaultTier,require_oa_approval:false,matched:false }
}

export function effectiveTier(requested, rule) {
  if (!tiers.includes(requested)) fail(400,'invalid_risk_tier')
  return tiers[Math.max(tiers.indexOf(requested),tiers.indexOf(rule.risk_tier))]
}

// Keep identifiers separate from redacted evidence. Never accept an OA state from a caller.
export function oaLink(body) {
  const { require_oa_approval = false } = body
  if (typeof require_oa_approval !== 'boolean' ||
      (body.oa_ref != null && (typeof body.oa_ref !== 'object' || Array.isArray(body.oa_ref))))
    fail(400,'invalid_oa_reference')
  const sources = [body,body.oa_ref,body.evidence_payload,body.input_payload,body.payload]
    .filter(value => value && typeof value === 'object' && !Array.isArray(value))
  function reference(names, normalize = value => value) {
    const values = sources.flatMap(source => names.map(name => source[name])).filter(v => v != null).map(normalize)
    if (new Set(values).size > 1) fail(400,'conflicting_oa_reference')
    return values[0]
  }
  const oa_business_no = reference(['oa_business_no','business_no'])
  const oa_instance_ref = reference(['oa_instance_ref'])
  const oa_version_no = reference(oa_business_no ? ['oa_version_no','version_no'] : ['oa_version_no'],
    value => typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value)
  if ([oa_business_no,oa_instance_ref].some(v => v !== undefined && (!field(v) || v.trim() !== v)) ||
      (oa_version_no !== undefined && (!Number.isInteger(oa_version_no) || oa_version_no < 1 || oa_version_no > 2147483647)))
    fail(400,'invalid_oa_reference')
  const oa_ref = oa_business_no || oa_instance_ref || oa_version_no ? { oa_business_no,oa_version_no,oa_instance_ref } : null
  rejectSecrets(oa_ref)
  return { require_oa_approval,oa_ref }
}

export function oaRequirement(link, rule, tier) {
  return link.require_oa_approval || rule.require_oa_approval || (tier === 'G2_STRICT_SOD' && !!link.oa_ref)
}

// Resolve all supplied identifiers against the same approval. Without an explicit
// version, a newer submission must take precedence over an older approved quote.
export const checkpointSelect = `SELECT h.*,CASE
  WHEN h.risk_tier <> 'G2_STRICT_SOD' OR (NOT h.require_oa_approval AND h.oa_ref IS NULL) THEN 'not_required'
  WHEN h.oa_ref->>'oa_business_no' IS NULL AND h.oa_ref->>'oa_instance_ref' IS NULL THEN 'missing'
  ELSE coalesce((SELECT CASE WHEN upper(s.state)='APPROVED' AND NOT s.cancel_pending
      AND a.oa_ref=s.oa_instance_ref AND a.invalidated_at IS NULL AND v.expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM pcx.case_version newer WHERE newer.tenant_id=s.tenant_id
        AND newer.business_no=s.business_no AND newer.action=s.action AND newer.version_no>s.version_no)
      THEN 'approved' ELSE 'pending' END
    FROM pcx.approval_state s JOIN pcx.case_version v USING (tenant_id,business_no,version_no,action)
    LEFT JOIN pcx.approval a USING (tenant_id,business_no,version_no,action)
    WHERE s.tenant_id=h.tenant_id AND s.action='register_quote'
      AND (h.oa_ref->>'oa_business_no' IS NULL OR s.business_no=h.oa_ref->>'oa_business_no')
      AND (h.oa_ref->>'oa_version_no' IS NULL OR s.version_no::text=h.oa_ref->>'oa_version_no')
      AND (h.oa_ref->>'oa_instance_ref' IS NULL OR s.oa_instance_ref=h.oa_ref->>'oa_instance_ref')
    ORDER BY s.version_no DESC LIMIT 1),'missing')
  END AS oa_approval_status FROM pcx.human_checkpoint h WHERE h.tenant_id=$1`

export async function readCheckpoint(c, tenant, id) {
  const { rows:[row] } = await c.query(checkpointSelect + ' AND h.checkpoint_id=$2',[tenant,id])
  return row
}
