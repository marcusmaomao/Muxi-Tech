import { canonical, digest, fail, field } from './common.mjs'
import { recordOperation } from './directory.mjs'
import { withTenantTx } from './db/pool.mjs'

const identity = q => [q.tenant_id, q.business_no, q.version_no, q.action]
const where = '(tenant_id,business_no,version_no,action)=($1,$2,$3,$4)'
export const tag = (hash, state) => '"' + digest([hash,state]) + '"'
const version = `SELECT c.*,s.state,s.oa_request_no,s.oa_instance_ref,s.cancel_pending,
  c.expires_at<=clock_timestamp() AS expired,
  EXISTS (SELECT 1 FROM pcx.case_version n WHERE n.tenant_id=c.tenant_id AND n.business_no=c.business_no
    AND n.action=c.action AND n.version_no>c.version_no) AS superseded
  FROM pcx.case_version c JOIN pcx.approval_state s USING (tenant_id,business_no,version_no,action)`

export function preview(q) {
  const { business_no, version_no, customer_ref, recipient_ref, tax_basis, currency,
    attachment_versions, policy_version, valid_until } = q
  const price = BigInt(q.price_fen), cost = BigInt(q.cost_fen)
  if (![business_no,customer_ref,recipient_ref,policy_version,...attachment_versions].every(v => field(v) && v.trim()) ||
      new Set(attachment_versions).size !== attachment_versions.length) fail(422, 'invalid_draft')
  const required_roles = ['sales_lead']
  if ((price - cost) * 100n < price * 18n || q.finance_id !== null) required_roles.push('finance')
  const fields = { business_no, version_no, customer_ref, recipient_ref, tax_basis, currency,
    attachment_versions, policy_version, valid_until, required_roles, price_fen: Number(price), cost_fen: Number(cost) }
  const preview_digest = digest([q.tenant_id,q.action,q.room_id,q.applicant,q.sales_id,q.finance_id,fields])
  return { ...fields, preview_digest }
}

// A directory identity must also occupy a live human seat. Legacy rooms have no plan.
export async function authorized(client, q, person, role = null) {
  const result = await client.query(`SELECT 1 FROM pcx.room_member m
    JOIN pcx.room r USING (tenant_id,room_id) JOIN pcx.person p USING (tenant_id,person_id)
    LEFT JOIN pcx.room_plan rp ON rp.tenant_id=m.tenant_id AND rp.plan_id=m.room_id
    WHERE m.room_id=$1 AND m.person_id=$2 AND p.active AND m.consent='accepted'
      AND r.closed_at IS NULL AND r.suspended_at IS NULL AND (r.business_no IS NULL OR r.business_no=$4)
      AND (rp.plan_id IS NULL OR (rp.state='ready' AND EXISTS (
        SELECT 1 FROM pcx.plan_seat s JOIN pcx.project_member pm ON pm.tenant_id=s.tenant_id
          AND pm.project_ref=rp.project_ref AND pm.person_id=m.person_id AND pm.active
        WHERE s.plan_id=m.room_id AND s.seat_id=m.seat_id AND s.selected
          AND s.decision='accepted' AND s.expires_at>clock_timestamp())))
      AND NOT EXISTS (SELECT 1 FROM pcx.agent_binding WHERE agent_id=$2 OR pc_agent_ref=$2)
      AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM pcx.assignment WHERE person_id=$2 AND role_code=$3
        AND valid_from<=clock_timestamp() AND (valid_to IS NULL OR valid_to>clock_timestamp())))`,
  [q.room_id,person,role,q.business_no])
  return result.rowCount > 0
}

export async function checkRoute(client, q, finance) {
  if (q.sales_id === q.applicant || !await authorized(client,q,q.sales_id,'sales_lead') ||
      (finance && (!q.finance_id || [q.applicant,q.sales_id].includes(q.finance_id) ||
        !await authorized(client,q,q.finance_id,'finance')))) fail(422, 'invalid_approvers')
}

async function invalidate(client, q) {
  await client.query(`UPDATE pcx.approval SET invalidated_at=clock_timestamp()
    WHERE ${where} AND invalidated_at IS NULL`, identity(q))
}

export async function quote(client, ctx) {
  const { tenant_id, business_no, version_no, route, body, person_id } = ctx
  const ids = [tenant_id,business_no,version_no,'register_quote']
  const draft = route === 'previewCase' || route === 'freeze'
  const sql = draft ? `SELECT d.*,s.state,d.valid_until<=clock_timestamp() AS expired
    FROM pcx.quote_draft d LEFT JOIN pcx.approval_state s USING (tenant_id,business_no,version_no,action)
    WHERE ${where} ${body ? 'FOR UPDATE OF d' : ''}` : version + ' WHERE ' + where
  const { rows: [q] } = await client.query(sql, ids)
  if (!q) fail(404, 'quote_not_found')
  if (person_id !== q.applicant || !await authorized(client,q,person_id)) fail(403, 'applicant_required')
  const view = draft && preview(q)
  const hash = draft ? view.preview_digest : q.packet_hash
  const ETag = tag(hash,q.state ?? 'DRAFT')
  if (!body) return { status: 200, headers: { ETag }, body: view }
  if (ctx.match !== ETag) fail(412, 'stale_etag')
  if (q.expired || q.superseded) fail(409, 'quote_unavailable')
  let next
  if (route === 'freeze') {
    if (q.frozen_at || q.state) fail(409, 'already_frozen')
    if (Object.entries(body).some(([k,v]) => k !== 'action' && canonical(view[k]) !== canonical(v)))
      fail(412, 'draft_changed')
    if ((await client.query('SELECT 1 FROM pcx.case_version WHERE business_no=$1 AND version_no>=$2',
      [business_no,version_no])).rowCount) fail(409, 'version_conflict')
    await checkRoute(client,q,view.required_roles.length === 2)
    await client.query(`UPDATE pcx.quote_draft SET frozen_at=now() WHERE ${where}`, ids)
    await client.query(`INSERT INTO pcx.case_version
      (tenant_id,business_no,version_no,action,room_id,applicant,sales_id,finance_id,price_fen,cost_fen,
       packet_hash,object_ref,policy_version,expires_at)
      SELECT tenant_id,business_no,version_no,action,room_id,applicant,sales_id,finance_id,price_fen,cost_fen,
        $5,'quote/'||$5,policy_version,valid_until FROM pcx.quote_draft WHERE ${where}`, [...ids,hash])
    await client.query(`INSERT INTO pcx.approval_state(tenant_id,business_no,version_no,action)
      VALUES ($1,$2,$3,$4)`, ids)
    next = 'FROZEN'
  } else {
    if (body.snapshot_digest !== hash) fail(412, 'snapshot_changed')
    if (route === 'submitApproval') {
      if (q.state !== 'FROZEN') fail(409, 'already_submitted')
      await checkRoute(client,q,q.finance_id !== null)
      await client.query(`UPDATE pcx.approval_state SET state='SUBMITTED',oa_request_no=$5
        WHERE ${where}`, [...ids,'OA-REQ-' + digest(ids)])
      await client.query(`INSERT INTO pcx.outbox(tenant_id,business_no,version_no,action,command)
        VALUES ($1,$2,$3,$4,'create_approval')`, ids)
      next = 'SUBMITTED'
    } else {
      if (!['SUBMITTED','APPROVED'].includes(q.state) ||
          (await client.query(`SELECT 1 FROM pcx.effect WHERE ${where}`, ids)).rowCount)
        fail(409, 'cannot_cancel')
      await invalidate(client,q)
      await client.query(`UPDATE pcx.approval_state SET state='CANCELLED',cancel_pending=true
        WHERE ${where}`, ids)
      next = 'CANCELLED'
    }
  }
  const result = await recordOperation(client,ctx,'quote/' + hash,'succeeded',next,{ business_no,version_no })
  result.headers.ETag = tag(hash,next)
  return result
}

async function audit(client, tenant, actor, operation, ref, outcome, evidence) {
  await client.query(`INSERT INTO pcx.audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
    VALUES ($1,gen_random_uuid()::text,$2,$3,$4,$5,$6)`, [tenant,actor,operation,ref,outcome,JSON.stringify(evidence)])
}

export async function rejectSignature(client, ctx) {
  await audit(client,ctx.tenant_id,ctx.actor,ctx.route,ctx.body.event_id,'invalid_signature',{ trace_id: ctx.trace_id })
  return { status: 401, body: { code: 'invalid_signature', reason: 'Invalid OA signature',
    trace_id: ctx.trace_id, retryable: false } }
}

export async function enqueueEvent(client, ctx) {
  const { tenant_id, body } = ctx
  const { event_id, instance_ref, evidence_ref, received_at } = body
  const added = await client.query(`INSERT INTO pcx.inbox(tenant_id,source,event_id,payload_hash,received_at)
    VALUES ($1,'oa',$2,$3,$4) ON CONFLICT DO NOTHING`, [tenant_id,event_id,digest(body),received_at])
  if (added.rowCount) await client.query(`INSERT INTO pcx.oa_event_buffer(tenant_id,event_id,instance_ref,evidence_ref)
    VALUES ($1,$2,$3,$4)`, [tenant_id,event_id,instance_ref,evidence_ref])
  return recordOperation(client,ctx,event_id,'succeeded',added.rowCount ? 'enqueued' : 'duplicate',{ evidence_ref })
}

async function transition(client, q, state, reason = null) {
  if (state !== 'APPROVED') await invalidate(client,q)
  await client.query(`UPDATE pcx.approval_state SET state=$5,return_reason=$6 WHERE ${where}`,
    [...identity(q),state,reason])
  await audit(client,q.tenant_id,'worker:oa','approval',q.packet_hash,state,{ reason })
  q.state = state
}

async function applyNode(client, q, event, nodes) {
  const matches = nodes.filter(n => n.event_id === event.event_id)
  const node = matches[0] ?? {}
  const { person_id, role_code, verdict, actor_type } = node
  const expected = role_code === 'sales_lead' ? q.sales_id : role_code === 'finance' ? q.finance_id : null
  let reason
  if (matches.length !== 1 || !['approve','reject','conditional'].includes(verdict)) reason = 'invalid_node'
  else if (person_id === q.applicant) reason = 'self_approval'
  else if (!['human','employee','person'].includes(actor_type)) reason = 'non_human'
  else if (!expected || person_id !== expected || !await authorized(client,q,person_id,role_code))
    reason = 'unauthorized_signer'
  else {
    const vote = await client.query(`INSERT INTO pcx.vote
      (tenant_id,business_no,version_no,action,person_id,role_code,verdict,event_id,decided_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()) ON CONFLICT DO NOTHING`,
    [...identity(q),person_id,role_code,verdict,event.event_id])
    // A verified withdrawal of support must still block registration when
    // this role already voted and the other signer has not decided yet.
    if (!vote.rowCount && verdict === 'approve') reason = 'duplicate_vote'
  }
  if (reason) return audit(client,q.tenant_id,'worker:oa','rejectVote',q.packet_hash,reason,
    { event_id: event.event_id, evidence_ref: event.evidence_ref, person_id, role_code })
  if (verdict !== 'approve') return transition(client,q,'RETURNED',verdict)
  const votes = await client.query(`SELECT role_code,person_id FROM pcx.vote WHERE ${where} AND verdict='approve'`,identity(q))
  const required = [['sales_lead',q.sales_id]]
  if (q.finance_id) required.push(['finance',q.finance_id])
  for (const [role,person] of required) {
    if (!votes.rows.some(v => v.role_code === role && v.person_id === person) ||
        !await authorized(client,q,person,role)) return
  }
  await transition(client,q,await expired(client,q) ? 'EXPIRED' : 'APPROVED')
}

async function expired(client, q) {
  return (await client.query(`SELECT 1 FROM pcx.case_version WHERE ${where}
    AND expires_at<=clock_timestamp()`,identity(q))).rowCount > 0
}

async function drain(client, q, oa) {
  const { rows } = await client.query(`SELECT * FROM pcx.oa_event_buffer
    WHERE instance_ref=$1 AND processed_at IS NULL ORDER BY arrival`, [q.oa_instance_ref])
  if (!rows.length) return
  const nodes = q.state === 'SUBMITTED' && !q.superseded && !q.expired
    ? await oa.getApprovalNodes(q.oa_instance_ref) : []
  for (const event of rows) {
    if (q.state === 'SUBMITTED' && !q.superseded) {
      if (await expired(client,q)) await transition(client,q,'EXPIRED')
      else await applyNode(client,q,event,nodes)
    }
    await client.query('UPDATE pcx.oa_event_buffer SET processed_at=clock_timestamp() WHERE event_id=$1',
      [event.event_id])
  }
}

// Serialize dispatchers separately. Callback intake must be able to commit
// while OA is still returning the result of createApproval.
async function dispatchCreates(client, tenantId, oa) {
  await client.query('SELECT pg_advisory_xact_lock(709004,hashtext($1))',[tenantId])
  const commands = await client.query(`${version}
    JOIN pcx.outbox o USING (tenant_id,business_no,version_no,action)
    WHERE o.command='create_approval' AND o.sent_at IS NULL AND s.oa_request_no IS NOT NULL`)
  const replies = new Map()
  for (const q of commands.rows) {
    await client.query(`UPDATE pcx.outbox SET attempts=attempts+1 WHERE ${where} AND command='create_approval'`,
      identity(q))
    try {
      let sheet = await oa.findByRequestNo(q.oa_request_no)
      if (!sheet && q.state === 'SUBMITTED' && !q.superseded && !q.expired)
        sheet = await oa.createApproval(q.oa_request_no,{ packet_hash: q.packet_hash,
          price_fen: Number(q.price_fen), cost_fen: Number(q.cost_fen),
          sales_id: q.sales_id, finance_id: q.finance_id })
      if (sheet && (sheet.request_no !== q.oa_request_no || sheet.packet_hash !== q.packet_hash ||
          !field(sheet.instance_ref))) fail(503,'oa_mismatch')
      if (!sheet && q.state === 'SUBMITTED' && !q.superseded && !q.expired) fail(503,'missing_sheet')
      replies.set(q.oa_request_no,sheet)
    } catch {
      await audit(client,tenantId,'worker:oa','createApproval',q.oa_request_no,'retry',{})
    }
  }
  return replies
}

async function link(client, q, sheet) {
  const ids = identity(q)
  if (sheet) {
    q.oa_instance_ref = sheet.instance_ref
    await client.query(`INSERT INTO pcx.approval
      (tenant_id,business_no,version_no,action,packet_hash,oa_ref,invalidated_at)
      VALUES ($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN clock_timestamp() END)`,
    [...ids,q.packet_hash,sheet.instance_ref,q.state !== 'SUBMITTED' || q.superseded])
    await client.query(`UPDATE pcx.approval_state SET oa_instance_ref=$5 WHERE ${where}`,[...ids,sheet.instance_ref])
  }
  await client.query(`UPDATE pcx.outbox SET sent_at=clock_timestamp() WHERE ${where} AND command='create_approval'`,ids)
}

// Called after commit and by retry/expiration sweeps. Re-read the state after
// dispatch because cancellation, expiration or a newer version may have won.
export async function runApprovalWorker(pool, tenantId, oa, instance = null) {
  return withTenantTx(pool,{ tenantId, roleKind: 'job' },async client => {
    const replies = instance ? new Map() : await dispatchCreates(client,tenantId,oa)
    await client.query('SELECT pg_advisory_xact_lock(709002,hashtext($1))',[tenantId])
    const pending = await client.query(`${version}
      WHERE ($1::text IS NULL OR s.oa_instance_ref=$1) AND (
        s.oa_request_no=ANY($2::text[]) OR s.cancel_pending OR
        (s.state IN ('FROZEN','SUBMITTED','APPROVED') AND c.expires_at<=clock_timestamp()) OR
        EXISTS (SELECT 1 FROM pcx.oa_event_buffer b WHERE b.instance_ref=s.oa_instance_ref AND b.processed_at IS NULL))`,
    [instance,[...replies.keys()]])
    for (const q of pending.rows) {
      if (q.expired && !q.superseded && ['FROZEN','SUBMITTED','APPROVED'].includes(q.state)) await transition(client,q,'EXPIRED')
      if (replies.has(q.oa_request_no)) await link(client,q,replies.get(q.oa_request_no))
      if (q.cancel_pending && (q.oa_instance_ref || replies.has(q.oa_request_no))) {
        if (q.oa_instance_ref) await oa.cancelApproval(q.oa_instance_ref)
        await client.query(`UPDATE pcx.approval_state SET cancel_pending=false WHERE ${where}`,identity(q))
      }
      if (q.oa_instance_ref) await drain(client,q,oa)
    }
  })
}
