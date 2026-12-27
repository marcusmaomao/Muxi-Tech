import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'

export const levels = ['L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED']
const rules = [
  [1,'internal',/内部评审|内部群|审批单|会议纪要|员工工号|internal[\s_-]*note|draft[\s_-]*review/i],
  [2,'pricing',/成本|毛利|底价|进价|返点|内部价|cost[\s_-]*fen|internal[\s_-]*cost|margin[\s_-]*rate|floor[\s_-]*price|oa[\s_-]*instance|(?:gross|internal)[\s_-]*margin|\b(?:margin|profit|cost)\b/i],
  [3,'credential',/凭据|凭证|令牌|私钥|密码|密钥|口令|bearer|\bsk-|secret|api[\s_.-]*key|token|password|passwd|passphrase|pwd|access[\s_.-]*key|private[\s_.-]*key|audit[\s_.-]*private|credential|authorization|cookie/i]
]

export function secretField(name) {
  const normalized = name.normalize('NFKC')
  return rules[2][2].test(normalized) || rules[2][2].test(normalized.replace(/[^a-z]/gi,''))
}

export function dataLevel(level) {
  if (!levels.includes(level)) fail(400,'invalid_data_level')
  return level
}

export function boundaryOptions({ max_outbound_level = 'L2_INTERNAL',redaction_fields = [],block_on_violation = true }) {
  if (!Array.isArray(redaction_fields) || !redaction_fields.every(key => field(key) && key.trim()))
    fail(400,'invalid_redaction_fields')
  if (typeof block_on_violation !== 'boolean') fail(400,'invalid_block_on_violation')
  return { max_outbound_level:dataLevel(max_outbound_level),block_on_violation,
    redaction_fields:[...new Set(redaction_fields.map(key => key.trim().toLowerCase()))] }
}

// Inspect the original values even inside removed subtrees. Only fixed rule names enter diagnostics.
export function previewBoundary({ text = '',payload = null }, policy = {}, priorLevel = levels[0]) {
  const policies = (Array.isArray(policy) ? policy : [policy]).map(boundaryOptions)
  const strip = new Set(policies.flatMap(p => p.redaction_fields))
  const hits = new Set(), matches = new Set(), removed = new Set()
  // Workflow continuations retain the classification, never the removed values.
  if (priorLevel !== levels[0]) {
    hits.add(dataLevel(priorLevel))
    matches.add('prior_classification')
  }
  function classify(value, key = false) {
    const ranks = []
    const normalized = value.normalize('NFKC')
    for (const [index,rule,pattern] of rules) {
      if (!pattern.test(normalized) && !(key && index === 3 && secretField(value))) continue
      ranks.push(index)
      hits.add(levels[index])
      matches.add(rule)
    }
    return ranks
  }
  function mask(value) {
    // An amount can contain thousands separators. Newlines and punctuation after
    // a credential label cannot be trusted to delimit the credential itself.
    const parts = value.split(/([。；;]|(?<!\d)[,，]|[,，](?!\d))/u)
    const output = []
    let isolated = false
    for (const part of parts) {
      const ranks = classify(part)
      if (!isolated) output.push(ranks.length ? ranks.map(i => '[已脱敏:L' + (i + 1) + ']').join(' ') : part)
      if (ranks.includes(3)) isolated = true
    }
    return output.join('')
  }
  function clean(value, depth = 0) {
    if (depth > 64) fail(400,'invalid_depth')
    if (typeof value === 'string') return mask(value)
    if (Array.isArray(value)) return value.map(item => clean(item,depth + 1))
    if (!value || typeof value !== 'object') return value
    const entries = []
    for (const [name,item] of Object.entries(value)) {
      const sensitive = classify(name,true).length > 0, filtered = strip.has(name.toLowerCase())
      const sanitized = clean(item,depth + 1)
      if (filtered) matches.add('redaction_field')
      if (sensitive || filtered) removed.add(name)
      else entries.push([name,sanitized])
    }
    return Object.fromEntries(entries)
  }
  const redacted_text = mask(text), redacted_payload = clean(payload)
  const matched_levels = hits.size ? levels.filter(level => hits.has(level)) : [levels[0]]
  const detected_level = matched_levels.at(-1)
  const violations = policies.filter(p => levels.indexOf(detected_level) > levels.indexOf(p.max_outbound_level))
  const blocked = violations.some(p => p.block_on_violation)
  return { detected_level,matched_levels,matched_rules:[...matches].sort(),
    exceeds_limit:violations.length > 0,allowed:!blocked,blocked,
    decision:blocked ? 'block' : matches.size ? 'redact_only' : 'allow',
    redacted_text,redacted_payload,redacted_fields:[...removed].sort(),
    recipient_preview:{ text:redacted_text,payload:redacted_payload } }
}

export async function scopedPolicies(c, tenant, scopes) {
  const { rows } = await c.query('SELECT * FROM pcx.data_boundary_policy WHERE tenant_id=$1 AND ' +
    '(scope_type,scope_ref) IN (SELECT * FROM unnest($2::text[],$3::text[]))',
  [tenant,scopes.map(([type]) => type),scopes.map(([,ref]) => ref)])
  return rows
}

export async function auditBoundary(c, ctx, ref, outcome, evidence = {}) {
  await c.query('INSERT INTO pcx.audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7)',[ctx.tenant_id,randomUUID(),ctx.actor,ctx.route,ref,outcome,
    JSON.stringify({ trace_id:ctx.trace_id,...evidence })])
}

// Return a refusal so its audit row commits in the same tenant transaction.
export async function denied(c, ctx, ref, code, preview) {
  await auditBoundary(c,ctx,ref,code,{ detected_level:preview?.detected_level })
  return { status:403,headers:{},body:{ code,reason:code.replaceAll('_',' '),trace_id:ctx.trace_id,
    retryable:false,...preview } }
}

export function inboundPolicies(policies) {
  return policies.map(p => ({ ...p,max_outbound_level:p.max_inbound_level }))
}
