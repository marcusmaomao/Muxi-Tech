import { randomUUID } from 'node:crypto'
import { hasRole } from './auth.mjs'
import { digest, fail, field } from './common.mjs'
import { withLockedTenant } from './db/pool.mjs'
import { recordOperation } from './directory.mjs'
import { checkIdempotency, saveResponse } from './idempotency.mjs'
import { authorized, checkRoute, preview, tag } from './quotes.mjs'

const ids = ctx => [ctx.tenant_id,ctx.business_no,ctx.version_no,'register_quote']
const where = '(tenant_id,business_no,version_no,action)=($1,$2,$3,$4)'
const states = { SUBMITTED: 'PENDING', CANCELLED: 'REVOKED' }

async function load(client, ctx) {
  const { rows: [q] } = await client.query(`SELECT d.*,c.packet_hash,c.expires_at<=clock_timestamp() AS expired,
    (d.price_fen,d.cost_fen,d.room_id,d.applicant,d.sales_id,d.finance_id,d.policy_version,d.valid_until)
      IS NOT DISTINCT FROM (c.price_fen,c.cost_fen,c.room_id,c.applicant,c.sales_id,c.finance_id,c.policy_version,c.expires_at)
      AS unchanged,
    EXISTS (SELECT 1 FROM pcx.case_version n WHERE n.business_no=c.business_no AND n.action=c.action
      AND n.version_no>c.version_no) AS superseded,
    s.state,s.oa_request_no,s.oa_instance_ref,s.cancel_pending,a.invalidated_at,a.oa_ref,a.packet_hash AS approved_hash,
    e.state AS effect,e.receipt_ref,m.state AS receipt_state,m.write_locked,m.registration_id,m.verified_at,
    m.evidence_refs,m.etag,m.revision,m.trace_id
    FROM pcx.case_version c JOIN pcx.quote_draft d USING (tenant_id,business_no,version_no,action)
    JOIN pcx.approval_state s USING (tenant_id,business_no,version_no,action)
    LEFT JOIN pcx.approval a USING (tenant_id,business_no,version_no,action)
    LEFT JOIN pcx.effect e USING (tenant_id,business_no,version_no,action)
    LEFT JOIN pcx.action_receipt_meta m USING (tenant_id,business_no,version_no,action)
    WHERE ${where} AND d.frozen_at IS NOT NULL`, ids(ctx))
  if (!q) fail(404,'quote_not_found')
  q.etag ??= tag(q.packet_hash,q.state)
  if (['registerQuote','reconcile'].includes(ctx.route)) {
    if (ctx.match !== q.etag) fail(412,'stale_etag')
    if (ctx.body.snapshot_digest !== q.packet_hash) fail(412,'snapshot_changed')
    if (!q.unchanged || preview(q).preview_digest !== q.packet_hash) fail(412,'draft_changed')
  }
  return q
}

async function activeRoomReader(client, room, person) {
  if (await authorized(client,room,person)) return true
  // Owners can manage a room without occupying a seat.
  const owner = await client.query(`SELECT 1 FROM pcx.room r
    LEFT JOIN pcx.room_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.room_id
    WHERE r.room_id=$1 AND r.owner_id=$2 AND r.closed_at IS NULL AND r.suspended_at IS NULL
      AND (r.business_no IS NULL OR r.business_no=$3)
      AND (p.plan_id IS NULL OR (p.state='ready' AND EXISTS (
        SELECT 1 FROM pcx.project_member m WHERE m.tenant_id=p.tenant_id
          AND m.project_ref=p.project_ref AND m.person_id=r.owner_id AND m.active)))`,
  [room.room_id,person,room.business_no])
  return owner.rowCount > 0
}

export async function readReceipt(client, ctx) {
  const q = await load(client,ctx)
  if (ctx.kind === 'employee' && !hasRole(ctx,'auditor','tenant_admin') &&
      ![q.applicant,q.sales_id,q.finance_id].includes(ctx.person_id) &&
      !await activeRoomReader(client,q,ctx.person_id)) fail(403,'forbidden')
  const { business_no, version_no, action, registration_id, verified_at } = q
  return { status: 200, headers: { ETag: q.etag }, body: { business_no,version_no,action,
    state: q.receipt_state ?? states[q.state] ?? q.state, snapshot_digest: q.packet_hash,
    oa_instance: q.oa_instance_ref, registration_id, verified_at, evidence_refs: q.evidence_refs ?? [] } }
}

async function verifyApproval(client, q, oa) {
  if (q.state !== 'APPROVED' || q.invalidated_at || q.cancel_pending || q.expired || q.superseded ||
      !field(q.oa_instance_ref) || q.oa_ref !== q.oa_instance_ref || q.approved_hash !== q.packet_hash)
    fail(409,'approval_unavailable')
  const sheet = await oa.findByRequestNo(q.oa_request_no)
  if (!sheet || sheet.cancelled || sheet.revoked || sheet.invalidated_at ||
      [sheet.state,sheet.status].some(v => v != null && String(v).toUpperCase() !== 'APPROVED') ||
      sheet.instance_ref !== q.oa_ref || sheet.request_no !== q.oa_request_no ||
      sheet.packet_hash !== q.packet_hash || sheet.price_fen !== Number(q.price_fen) ||
      sheet.cost_fen !== Number(q.cost_fen) || sheet.sales_id !== q.sales_id || sheet.finance_id !== q.finance_id)
    fail(409,'oa_mismatch')
  const nodes = await oa.getApprovalNodes(q.oa_ref)
  const { rows: votes } = await client.query(`SELECT event_id,person_id,role_code FROM pcx.vote
    WHERE ${where} AND verdict='approve'`,ids(q))
  if (nodes.length !== votes.length || votes.length !== (q.finance_id ? 2 : 1) ||
      !votes.every(v => nodes.some(n => n.event_id === v.event_id && n.person_id === v.person_id &&
        n.role_code === v.role_code && n.verdict === 'approve' && ['human','employee','person'].includes(n.actor_type))))
    fail(409,'oa_votes_changed')
  if (!await authorized(client,q,q.applicant)) fail(409,'applicant_unavailable')
  await checkRoute(client,q,q.finance_id !== null)
}

function expected(q) {
  const { tenant_id, business_no, version_no, action } = q
  return { tenant_id,business_no,version_no,action, price_fen: Number(q.price_fen),
    cost_fen: Number(q.cost_fen), customer_name: q.customer_ref, snapshot_digest: q.packet_hash }
}

async function inspect(ledger, q, reconciling) {
  const record = expected(q)
  try {
    let found, ref = q.receipt_ref
    if (reconciling) {
      found = await ledger.lookupByBusinessKey(...ids(q))
      if (!found) return { state: 'UNKNOWN' }
      ref ??= found.registration_id
    } else {
      ref = (await ledger.registerQuote(record)).registration_id
    }
    const matches = row => row?.registration_id === ref &&
      Object.entries(record).every(([k,v]) => row[k] === v)
    if (!field(ref) || !ref.trim() || (found && !matches(found)) || !matches(await ledger.readback(ref)))
      return { state: 'CORRECTION_REQUIRED' }
    return { state: 'VERIFIED', ref, evidence: ['ledger/' + digest([ref,record])] }
  } catch {
    return { state: 'UNKNOWN' }
  }
}

async function finish(client, ctx, q, ledger) {
  const reconciling = ctx.route === 'reconcile'
  const { state, ref = null, evidence = [] } = await inspect(ledger,q,reconciling)
  const verified = state === 'VERIFIED', correction = state === 'CORRECTION_REQUIRED'
  const effect = verified ? 'registered' : correction ? 'manual' : 'unknown'
  const ETag = tag(q.packet_hash,[state,q.revision+1])
  await client.query(`UPDATE pcx.effect SET state=$5,receipt_ref=$6 WHERE ${where}`, [...ids(q),effect,ref])
  await client.query(`UPDATE pcx.outbox SET attempts=attempts+$5,
    sent_at=CASE WHEN $6 THEN COALESCE(sent_at,now()) ELSE sent_at END
    WHERE ${where} AND command='register_quote'`, [...ids(q),reconciling ? 0 : 1,verified])
  await client.query(`UPDATE pcx.action_receipt_meta SET state=$5,write_locked=NOT $6,
    registration_id=$7,verified_at=CASE WHEN $6 THEN COALESCE(verified_at,now()) END,
    evidence_refs=$8,correction_ref=$9,reconcile_attempts=reconcile_attempts+$10,
    revision=revision+1,etag=$11,updated_at=now() WHERE ${where}`,
  [...ids(q),state,verified,ref,evidence,correction ? 'correction/' + ctx.trace_id : null,reconciling ? 1 : 0,ETag])
  const result = await recordOperation(client,ctx,'quote/' + q.packet_hash,verified ? 'succeeded' : 'manual',
    state,{ receipt_trace: q.trace_id, evidence_refs: evidence })
  result.headers.ETag = ETag
  return result
}

export async function registerQuote(pool, ctx, { oa, ledger }) {
  return withLockedTenant(pool,{ tenantId: ctx.tenant_id, roleKind: 'job' },async run => {
    const prepared = await run(async client => {
      const request = await checkIdempotency(client,ctx)
      if (request.cached) return request
      const q = await load(client,ctx)
      if (q.effect === 'registered' || q.receipt_state === 'VERIFIED') fail(409,'already_registered')
      if (q.effect || q.write_locked || q.receipt_state === 'UNKNOWN') fail(409,'write_locked_unknown')
      await verifyApproval(client,q,oa)
      try {
        await client.query(`INSERT INTO pcx.effect(tenant_id,business_no,version_no,action,state)
          VALUES ($1,$2,$3,$4,'pending')`,ids(q))
      } catch (error) {
        if (error.code === '23514') fail(409,'intent_rejected')
        throw error
      }
      const { rows: [meta] } = await client.query(`INSERT INTO pcx.action_receipt_meta AS m
        (tenant_id,business_no,version_no,action,state,write_locked,trace_id,etag)
        VALUES ($1,$2,$3,$4,'DISPATCHING',true,$5,$6)
        ON CONFLICT (tenant_id,business_no,version_no,action) DO UPDATE SET
          state='DISPATCHING',write_locked=true,trace_id=$5,etag=$6,revision=m.revision+1,updated_at=now()
        RETURNING revision,trace_id`,[...ids(q),ctx.trace_id,tag(q.packet_hash,'DISPATCHING')])
      await client.query(`INSERT INTO pcx.audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
        VALUES ($1,$2,$3,'registerQuote',$4,'DISPATCHING',$5)`,
      [q.tenant_id,randomUUID(),ctx.actor,'quote/' + q.packet_hash,JSON.stringify({ trace_id: ctx.trace_id })])
      return { request, quote: { ...q,...meta } }
    })
    // A crash after this commit leaves a locked intent recoverable only by lookup.
    if (prepared.cached) return prepared.cached
    return run(async client => {
      const result = await finish(client,ctx,prepared.quote,ledger)
      return saveResponse(client,prepared.request,result)
    })
  })
}

export async function reconcile(client, ctx, ledger) {
  const q = await load(client,ctx)
  if (!q.effect || !q.receipt_state || !field(q.oa_instance_ref)) fail(409,'no_registration_intent')
  return finish(client,ctx,q,ledger)
}

export async function notify(client, ctx, ledger) {
  const q = await load(client,ctx)
  if (q.receipt_state !== 'VERIFIED' || q.effect !== 'registered') fail(409,'receipt_unverified')
  let sent = true
  try {
    await ledger.notify({ registration_id: q.registration_id, trace_id: ctx.trace_id })
  } catch {
    sent = false
  }
  await client.query(`UPDATE pcx.action_receipt_meta SET notification_count=notification_count+1,
    updated_at=now() WHERE ${where}`,ids(q))
  return recordOperation(client,ctx,'quote/' + q.packet_hash,sent ? 'succeeded' : 'failed',
    sent ? 'notified' : 'notification_failed',{ receipt_trace: q.trace_id })
}

export async function auditTrace(client, ctx) {
  // Only export generated identifiers and outcome codes. Evidence can contain arbitrary user input.
  const { rows } = await client.query(`WITH log AS (
      SELECT event_id,occurred_at,operation,outcome,actor_ref,object_ref,
        CASE WHEN evidence_ref IS JSON OBJECT THEN evidence_ref::json END AS evidence FROM pcx.audit_log
    ), linked AS (
      SELECT COALESCE(evidence->>'receipt_trace',evidence->>'trace_id') AS root FROM log
      WHERE evidence->>'trace_id'=$1
    )
    SELECT event_id,occurred_at,operation,outcome,actor_ref=$2 AS own,object_ref,evidence->>'trace_id' AS trace_id,
      COALESCE(evidence->>'receipt_trace',evidence->>'trace_id') AS receipt_trace FROM log
    WHERE COALESCE(evidence->>'receipt_trace',evidence->>'trace_id') IN (SELECT root FROM linked)
    ORDER BY occurred_at,event_id`,[ctx.resource,ctx.actor])
  if (!rows.length) return {}
  const link = rows.find(row => row.trace_id === ctx.resource)
  const events = rows.map(({ own,object_ref,...event }) => event)
  // Only signed, buffered OA events can identify an approval instance.
  if (link.operation === 'enqueueEvent' && link.outcome === 'enqueued') {
    const { rows: [event] } = await client.query('SELECT instance_ref FROM pcx.oa_event_buffer WHERE event_id=$1',
      [link.object_ref])
    link.instance_ref = event?.instance_ref
  }
  const { rows: operations } = await client.query(`SELECT operation_id,trace_id,status FROM pcx.operation
    WHERE trace_id=ANY($1::text[]) ORDER BY created_at`,[events.map(e => e.trace_id)])
  const { rows: receipts } = await client.query(`SELECT trace_id,version_no,action,state,write_locked,
    verified_at,reconcile_attempts,notification_count,revision FROM pcx.action_receipt_meta WHERE trace_id=$1`,
  [events[0].receipt_trace])
  const result = { status: 200, body: { trace_id: ctx.resource, events,operations,receipts,redacted: true } }
  return { result,link }
}

export async function checkTraceAccess(client, ctx, link) {
  if (link.own || hasRole(ctx,'auditor','tenant_admin')) return
  // Resolve child traces through the registration root. Only interpret object references
  // for the operations that generated them, never as arbitrary user-supplied room IDs.
  const { rows: [room] } = await client.query(`SELECT d.room_id,d.business_no
    FROM pcx.action_receipt_meta m JOIN pcx.quote_draft d USING (tenant_id,business_no,version_no,action)
    WHERE m.trace_id=$1
    UNION ALL
    SELECT room_id,business_no FROM pcx.case_version
    WHERE $2 IN ('freeze','submitApproval','cancelApproval') AND object_ref=$3
    UNION ALL
    SELECT room_id,business_no FROM pcx.approval_state JOIN pcx.case_version
      USING (tenant_id,business_no,version_no,action) WHERE oa_instance_ref=$4
    UNION ALL
    SELECT room_id,business_no FROM pcx.room
    WHERE $2 IN ('proposeRoom','confirmPlan','decideSeat') AND room_id=$3
    UNION ALL
    SELECT room_id,business_no FROM pcx.task JOIN pcx.room USING (tenant_id,room_id)
    WHERE $2 IN ('dispatch','handoff') AND task_ref=$3`,
  [link.receipt_trace,link.operation,link.object_ref,link.instance_ref])
  if (!room || !await activeRoomReader(client,room,ctx.person_id)) fail(403,'forbidden')
}

const categories = ['reported','estimated','unpriced','subscription','actual_paid']
const optional = ['business_no','task_id','agent_id','org_unit_id','subscription_batch_id']
const costFields = ['entry_id','trace_id',...optional,'category','currency','amount_fen','rmb_fen','is_retry','contract_version']
const validRef = v => field(v) && v.trim().length > 0
const money = v => Number.isSafeInteger(v) && v >= 0

function costItem(row) {
  for (const k of ['amount_fen','rmb_fen']) if (row[k] !== null) row[k] = Number(row[k])
  return row
}

export async function addCost(client, ctx) {
  const data = { entry_id: randomUUID(),contract_version: 'v1',...ctx.body }
  const amounts = [data.amount_fen,data.rmb_fen]
  if (Object.keys(data).some(k => !costFields.includes(k)) ||
      ![data.entry_id,data.trace_id,data.contract_version].every(validRef) ||
      optional.some(k => data[k] != null && !validRef(data[k])) ||
      !categories.includes(data.category) || data.currency !== 'CNY' || typeof data.is_retry !== 'boolean' ||
      !(data.category === 'unpriced' ? amounts.every(v => v === null) : amounts.every(money)))
    fail(422,'invalid_cost')
  const { rows: [row] } = await client.query(`INSERT INTO pcx.cost_ledger(tenant_id,${costFields.join(',')})
    VALUES ($1,${costFields.map((_,i) => '$' + (i+2)).join(',')}) ON CONFLICT DO NOTHING
    RETURNING ${costFields.join(',')},created_at`,[ctx.tenant_id,...costFields.map(k => data[k])])
  if (!row) fail(409,'duplicate_cost')
  return { status: 201, body: costItem(row) }
}

export async function listCosts(client, params) {
  const filters = ['trace_id','business_no']
  for (const [k,v] of params) if (!filters.includes(k) || !validRef(v) || params.getAll(k).length > 1)
    fail(422,'invalid_filter')
  const { rows } = await client.query(`SELECT ${costFields.join(',')},created_at FROM pcx.cost_ledger
    WHERE ($1::text IS NULL OR trace_id=$1) AND ($2::text IS NULL OR business_no=$2)
    ORDER BY created_at,entry_id`,filters.map(k => params.get(k)))
  const totals_by_category = Object.fromEntries(categories.map(k =>
    [k,{ count: 0,rmb_fen: k === 'unpriced' ? null : 0n }]))
  let retry_count = 0, retry_rmb_fen = 0n
  for (const row of rows) {
    const total = totals_by_category[row.category]
    total.count++
    if (row.rmb_fen !== null) total.rmb_fen += BigInt(row.rmb_fen)
    if (row.is_retry) {
      retry_count++
      if (row.rmb_fen !== null) retry_rmb_fen += BigInt(row.rmb_fen)
    }
  }
  const exact = n => n > Number.MAX_SAFE_INTEGER ? String(n) : Number(n)
  for (const total of Object.values(totals_by_category)) if (total.rmb_fen !== null) total.rmb_fen = exact(total.rmb_fen)
  return { status: 200, body: { items: rows.map(costItem),totals_by_category,retry_count,retry_rmb_fen: exact(retry_rmb_fen) } }
}
