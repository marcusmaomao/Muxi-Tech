import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'

export const levels = ['L1_PUBLIC','L2_INTERNAL','L3_CONFIDENTIAL','L4_SECRET_ISOLATED']
const rules = [
  [1,'internal',/内部评审|内部群|审批单|会议纪要|员工工号|internal[\s_-]*note|draft[\s_-]*review/i],
  [2,'pricing',/采购单价|进价|结算价|底价|成本|毛利|折扣底线|返点|内部价|cost[\s_-]*fen|internal[\s_-]*cost|margin[\s_-]*rate|floor[\s_-]*price|oa[\s_-]*instance|(?:gross|internal)[\s_-]*margin|\b(?:margin|profit|cost)\b/i],
  [3,'credential',/凭据|凭证|令牌|私钥|密码|密钥|口令|bearer|\bsk-|secret|api[\s_.-]*key|token|password|passwd|passphrase|pwd|access[\s_.-]*key|private[\s_.-]*key|audit[\s_.-]*private|credential|authorization|cookie/i]
]
const maskedPart = /^\[已脱敏:L[1-4]\](?: \[已脱敏:L[1-4]\])*$/u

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

export function classificationMatcher(pattern, mode = 'exact') {
  if (!field(pattern) || !pattern.trim()) fail(400,'invalid_field_pattern')
  if (mode === 'exact') return name => name === pattern
  if (mode === 'prefix') return name => name.startsWith(pattern)
  if (mode !== 'regex') fail(400,'invalid_match_mode')
  // Allow ordinary field regexes, but bound backtracking before a tenant rule
  // is used on every key. Ignore escaped literals and character classes when
  // counting variable-length repetitions and alternative branches.
  const syntax = pattern.replace(/\\(?:[pP]\{[^}]*\}|.)|\[(?:\\.|[^\]\\])*\]/gu,'_').replaceAll('(?:','(')
  if (/\\(?:[1-9]|k<)/u.test(pattern) || /\(\?|\)[+*?{]/u.test(syntax) ||
      (syntax.match(/[+*?]|\{\d+,/gu)?.length ?? 0) > 2 || (syntax.match(/\|/gu)?.length ?? 0) > 4)
    fail(400,'invalid_field_pattern')
  let regex
  try { regex = new RegExp(pattern,'u') } catch { fail(400,'invalid_field_pattern') }
  return name => field(name) && regex.test(name)
}

export async function loadClassifications(c, tenantId) {
  const { rows } = await c.query('SELECT * FROM pcx.data_classification WHERE tenant_id=$1 ORDER BY field_pattern,match_mode',
    [tenantId])
  return rows
}

function registry(classifications) {
  // Exact names win over prefixes, the longest matching prefix wins, and
  // overlapping regular expressions use the most restrictive level.
  const order = { exact:0,prefix:1,regex:2 }
  return classifications.map(({ field_pattern,match_mode = 'exact',data_level,redaction_strategy = 'mask',replacement_text }) =>
    ({ match:classificationMatcher(field_pattern,match_mode),level:dataLevel(data_level),
      priority:order[match_mode],length:match_mode === 'prefix' ? field_pattern.length : 0,
      strategy:redaction_strategy,replacement:replacement_text }))
    .sort((a,b) => a.priority - b.priority || b.length - a.length || levels.indexOf(b.level) - levels.indexOf(a.level))
}

function ceiling(policies) {
  return policies.reduce((max,p) => Math.min(max,levels.indexOf(p.max_outbound_level ?? levels[1])),levels.length - 1)
}

// Inspect original values even inside removed subtrees. An explicit field
// declaration applies to its value, never to unrelated keys nested within it.
export function previewBoundary({ text = '',payload = null,classifications = [],explicit_level,
  reportInlineFields = true,forStorage = false }, policy = {}, priorLevel = levels[0]) {
  const policies = (Array.isArray(policy) ? policy : [policy]).map(boundaryOptions)
  // Permission to deliver an unmasked value does not grant permission to
  // retain it in a checkpoint or simulated workflow's history.
  const entries = registry(classifications), max = forStorage ? 0 : ceiling(policies)
  const strip = new Set(policies.flatMap(p => p.redaction_fields))
  const hits = new Set(), matches = new Set(), removed = new Set()
  let redacted = false
  if (explicit_level !== undefined && explicit_level !== levels[0])
    mark(levels.indexOf(dataLevel(explicit_level)),'explicit_level')
  function mark(rank,rule) {
    if (rank > 0) hits.add(levels[rank])
    matches.add(rule)
  }
  function marker(rank) {
    redacted = true
    return '[已脱敏:L' + (rank + 1) + ']'
  }
  // Workflow continuations retain the classification, never the removed values.
  if (priorLevel !== levels[0]) mark(levels.indexOf(dataLevel(priorLevel)),'prior_classification')
  function classify(value, key = false) {
    const ranks = []
    const normalized = value.normalize('NFKC')
    for (const [index,rule,pattern] of rules) {
      if (!pattern.test(normalized) && !(key && index === 3 && secretField(value))) continue
      ranks.push(index)
      mark(index,rule)
    }
    return ranks
  }
  function fallback(declared,name) {
    if (declared === levels[0]) return
    const rank = declared ? levels.indexOf(declared) : 2
    mark(rank,declared ? 'explicit_level' : 'unclassified')
    if (name) removed.add(name)
    return rank
  }
  function mask(value,declared,name) {
    // An amount can contain thousands separators. Newlines and punctuation after
    // a credential label cannot be trusted to delimit the credential itself.
    const parts = value.split(/([。；;]|(?<!\d)[,，]|[,，](?!\d))/u)
    const output = []
    let isolated = false
    for (const [i,part] of parts.entries()) {
      const ranks = classify(part)
      if (ranks.length && name && reportInlineFields) removed.add(name)
      const priorMask = priorLevel !== levels[0] && maskedPart.test(part)
      if (!ranks.length && !priorMask && i % 2 === 0 && part.trim()) {
        const rank = fallback(declared,name)
        if (rank) ranks.push(rank)
      }
      if (!isolated) output.push(ranks.length ? ranks.map(marker).join(' ') : part)
      if (ranks.includes(3)) isolated = true
    }
    return output.join('')
  }
  function clean(value, depth = 0, declared = explicit_level, parent) {
    if (depth > 64) fail(400,'invalid_depth')
    if (typeof value === 'string') return mask(value,declared,parent)
    if (typeof value === 'number') {
      const rank = fallback(declared,parent)
      return rank ? marker(rank) : value
    }
    if (Array.isArray(value)) return value.map(item => clean(item,depth + 1,declared,parent))
    if (!value || typeof value !== 'object') return value
    const output = []
    for (const [name,item] of Object.entries(value)) {
      const entry = entries.find(row => row.match(name))
      const sensitive = (!entry || secretField(name)) && classify(name,true).length > 0
      const filtered = strip.has(name.toLowerCase())
      const rank = entry && levels.indexOf(entry.level)
      if (entry) mark(rank,'classification')
      // A known field has its own level. Still inspect its contents for
      // independent pricing and credential hits before applying the strategy.
      const sanitized = clean(item,depth + 1,entry || sensitive ? levels[0] : explicit_level,name)
      if (filtered) matches.add('redaction_field')
      if (sensitive || filtered || entry?.strategy === 'remove') {
        removed.add(name)
        redacted = true
      } else if (entry && (entry.strategy !== 'allow' || rank > max || rank === 3)) {
        removed.add(name)
        redacted = true
        output.push([name,entry.strategy === 'placeholder' && entry.replacement ? entry.replacement : marker(rank)])
      } else output.push([name,sanitized])
    }
    return Object.fromEntries(output)
  }
  const redacted_text = mask(text,explicit_level), redacted_payload = clean(payload)
  const matched_levels = hits.size ? levels.filter(level => hits.has(level)) : [levels[0]]
  const detected_level = matched_levels.at(-1)
  const violations = policies.filter(p => levels.indexOf(detected_level) > levels.indexOf(p.max_outbound_level))
  const blocked = violations.some(p => p.block_on_violation)
  return { detected_level,matched_levels,matched_rules:[...matches].sort(),
    exceeds_limit:violations.length > 0,allowed:!blocked,blocked,
    decision:blocked ? 'block' : redacted ? 'redact_only' : 'allow',
    redacted_text,redacted_payload,redacted_fields:[...removed].sort(),
    recipient_preview:{ text:redacted_text,payload:redacted_payload } }
}

export async function recordBoundaryEvent(c, ctx, { preview,policies = {},room_id = null,connector_id = null,
  channel_type = 'internal',action_taken }) {
  const { detected_level,decision,redacted_fields = [],recipient_preview } = preview
  const max = ceiling(Array.isArray(policies) ? policies : [policies])
  const action = action_taken ?? (decision === 'block' ? 'blocked' : decision === 'redact_only' ? 'redacted' : 'passed')
  // Only accept the recipient projection. Even a field explicitly allowed
  // for a high-clearance recipient must not put private values in the ledger.
  const excerpt = JSON.stringify(recipient_preview ?? {},(_,value) => {
    if (detected_level === levels[0]) return value
    if (typeof value === 'number') return '[已脱敏]'
    if (typeof value === 'string' && value && !maskedPart.test(value)) return '[已脱敏]'
    return value
  })
  const { rows:[row] } = await c.query('INSERT INTO pcx.outbound_boundary_event ' +
    '(tenant_id,event_id,room_id,connector_id,channel_type,detected_level,max_allowed_level,action_taken,' +
    'redacted_fields,preview_excerpt,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
  [ctx.tenant_id,randomUUID(),room_id,connector_id,channel_type,detected_level,levels[max],action,
    JSON.stringify(redacted_fields),[...excerpt].slice(0,240).join(''),ctx.person_id ?? ctx.actor])
  return row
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
