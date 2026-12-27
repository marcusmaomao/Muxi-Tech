import { randomUUID } from 'node:crypto'
import { digest, fail, field } from './common.mjs'
import { syncBridge } from './feishu_bridge.mjs'
import { recordOperation } from './directory.mjs'

// Frozen quote template. The instruction is descriptive, never an authority for adding members.
const roles = ['sales_lead','review','finance']
const visibility = ['technical.read','draft.write']
const subject = seat => seat.agent_id ?? seat.owner_id
const tag = data => '"' + digest(data) + '"'
const read = (body, ETag = tag(body)) => ({ status: 200, headers: { ETag }, body })

async function roster(client, project, owner) {
  const { rows } = await client.query(`SELECT DISTINCT p.person_id,a.role_code,p.pc_user_ref,b.agent_id,b.pc_agent_ref
    FROM pcx.project_member m JOIN pcx.person p USING (tenant_id,person_id)
    JOIN pcx.assignment a USING (tenant_id,person_id) JOIN pcx.org_unit u USING (tenant_id,unit_id)
    LEFT JOIN pcx.agent_binding b ON b.tenant_id=p.tenant_id AND b.owner_id=p.person_id AND b.active
    WHERE m.project_ref=$1 AND m.active AND p.active AND a.valid_from<=now()
      AND (a.valid_to IS NULL OR a.valid_to>now())`, [project])
  if (!rows.some(r => r.person_id === owner && r.role_code === 'propose')) fail(403, 'project_permission_required')
  const candidates = new Map()
  for (const r of rows) {
    const applicant = r.person_id === owner
    if (applicant ? r.role_code !== 'propose' : !roles.includes(r.role_code)) continue
    if (!applicant) candidates.set(JSON.stringify([r.role_code,r.person_id]), {
      owner_id: r.person_id, role_code: r.role_code, agent_id: null, external: r.pc_user_ref ?? r.person_id
    })
    if (r.agent_id) candidates.set(JSON.stringify(['agent',r.agent_id]), {
      owner_id: r.person_id, role_code: 'assistant', agent_id: r.agent_id, external: r.pc_agent_ref
    })
  }
  return [...candidates.values()]
}

async function ensureAvailable(client, number) {
  const result = await client.query('SELECT 1 FROM pcx.room WHERE business_no=$1 AND closed_at IS NULL', [number])
  if (result.rowCount) fail(409, 'active_room_exists')
}

async function propose(client, ctx) {
  const { tenant_id, person_id, body: { project_ref, business_no, instruction, bridge } } = ctx
  if (business_no.trim() !== business_no) fail(422, 'invalid_business_no')
  const candidates = await roster(client, project_ref, person_id)
  await ensureAvailable(client, business_no)
  if (candidates.length > 100 || candidates.some(s => !field(subject(s)) || !field(s.owner_id)))
    fail(422, 'invalid_roster')
  let state = 'proposed'
  for (const role of roles) {
    const count = candidates.filter(s => s.role_code === role).length
    if (!count) fail(422, 'missing_' + role)
    if (count > 1) state = 'blocked'
  }
  const id = randomUUID()
  await client.query(`INSERT INTO pcx.room_plan
    (tenant_id,plan_id,project_ref,business_no,owner_id,scope_version,state,instruction,bridge,group_scope)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [tenant_id,id,project_ref,business_no,person_id,randomUUID(),state,instruction,bridge,ctx.group_scope ?? 'internal'])
  await client.query(`INSERT INTO pcx.plan_seat(tenant_id,plan_id,seat_id,owner_id,agent_id,role_code)
    SELECT $1,$2,gen_random_uuid()::text,owner_id,agent_id,role_code
    FROM jsonb_to_recordset($3) AS s(owner_id text,agent_id text,role_code text)`,
  [tenant_id,id,JSON.stringify(candidates)])
  return recordOperation(client, ctx, id, 'succeeded', state, { project_ref, business_no })
}

async function load(client, { resource: id, tenant_id }) {
  const { rows } = await client.query(`SELECT p.owner_id AS author,p.project_ref,p.business_no,p.scope_version,
    p.state,p.revision,p.bridge,p.group_scope,s.*,s.expires_at<=clock_timestamp() AS expired,
    EXISTS (SELECT 1 FROM pcx.project_member m JOIN pcx.assignment a USING (tenant_id,person_id)
      WHERE m.tenant_id=p.tenant_id AND m.project_ref=p.project_ref AND m.person_id=p.owner_id AND m.active
        AND a.role_code='propose' AND a.valid_from<=now() AND (a.valid_to IS NULL OR a.valid_to>now())) AS author_active
    FROM pcx.room_plan p JOIN pcx.plan_seat s USING (tenant_id,plan_id)
    WHERE p.plan_id=$1 AND p.tenant_id=$2 ORDER BY s.agent_id NULLS FIRST,s.role_code,s.seat_id`, [id,tenant_id])
  if (!rows.length) fail(404, 'plan_not_found')
  const plan = rows[0]
  const expired = rows.some(s => s.selected && s.expired)
  const state = expired && plan.state !== 'ready' ? 'expired' : plan.state
  return { plan, seats: rows, state, etag: tag([id,plan.revision,state]) }
}

export async function readPlan(client, ctx) {
  const { plan, seats, state, etag } = await load(client, ctx)
  const author = ctx.person_id === plan.author && plan.author_active
  const members = seats.map(s => {
    const visible = author || s.owner_id === ctx.person_id
    const ambiguous = !s.agent_id && seats.filter(x => x.role_code === s.role_code).length > 1
    const reason = s.selected ? (s.expired ? 'expired' : 'selected') : ambiguous ? 'select one' : 'candidate'
    return { seat_id: s.seat_id, kind: s.agent_id ? 'agent' : 'employee',
      subject_ref: visible ? subject(s) : 'hidden', owner_ref: visible ? s.owner_id : 'hidden',
      reason: s.role_code + ' ' + reason, visibility, expires_at: s.expires_at, decision: s.decision }
  })
  return read({ plan_id: plan.plan_id, scope_version: plan.scope_version, state, members }, etag)
}

function eligible(seat, candidates) {
  return candidates.find(c => c.owner_id === seat.owner_id && c.role_code === seat.role_code &&
    c.agent_id === seat.agent_id)
}

function validateSelection(chosen, candidates, author) {
  const people = chosen.filter(s => !s.agent_id)
  if (roles.some(role => people.filter(s => s.role_code === role).length !== 1)) fail(422, 'select_one_per_role')
  const owners = new Set([author,...people.map(s => s.owner_id)])
  if (owners.size !== people.length + 1 || new Set(chosen.map(subject)).size !== chosen.length)
    fail(422, 'independent_seats_required')
  for (const s of chosen) {
    const current = eligible(s, candidates)
    if (!current || !owners.has(s.owner_id) || !field(current.external)) fail(422, 'ineligible_seat')
    s.external = current.external
  }
  if (new Set(chosen.map(s => s.external)).size !== chosen.length) fail(422, 'duplicate_channel_identity')
}

async function advance(client, id, state) {
  await client.query('UPDATE pcx.room_plan SET state=$2,revision=revision+1 WHERE plan_id=$1', [id,state])
}

async function confirm(client, ctx, { plan, seats, state }, candidates) {
  if (ctx.person_id !== plan.author) fail(403, 'initiator_required')
  if (ctx.body.scope_version !== plan.scope_version) fail(412, 'stale_scope')
  if (plan.state === 'ready') fail(409, 'already_provisioned')
  if (state === 'inviting' && seats.filter(s => s.selected).every(s => eligible(s, candidates)))
    fail(409, 'already_inviting')
  const ids = ctx.body.seats
  const chosen = seats.filter(s => ids.includes(s.seat_id))
  if (chosen.length !== ids.length || chosen.some(s => s.expired && s.selected ||
      ['rejected','revoked'].includes(s.decision))) fail(422, 'invalid_selection')
  validateSelection(chosen, candidates, plan.author)
  // Changing the roster requires fresh consent. Retain prior refusals and expired invitations.
  await client.query(`UPDATE pcx.plan_seat SET selected=false,
    decision=CASE WHEN expires_at<=now() THEN 'revoked' ELSE decision END
    WHERE plan_id=$1 AND selected`, [ctx.resource])
  await client.query(`UPDATE pcx.plan_seat SET selected=true,decision='pending',decided_at=NULL,
    scopes='{}',spend_limit_fen=0,expires_at=now()+interval '24 hours'
    WHERE plan_id=$1 AND seat_id=ANY($2)`, [ctx.resource,ids])
  if (ctx.group_scope) await client.query('UPDATE pcx.room_plan SET group_scope=$2 WHERE plan_id=$1',
    [ctx.resource,ctx.group_scope])
  await advance(client, ctx.resource, 'inviting')
  return recordOperation(client, ctx, ctx.resource, 'succeeded', 'inviting', { seats: ids })
}

async function provision(client, ctx, plan, chosen, paperclip, evidence) {
  const id = plan.plan_id, channel = ctx.tenant_id + '/' + id
  const added = [], removed = [], expected = chosen.map(s => s.external)
  let stage = 'createPrivateChannel', index = 0
  try {
    await paperclip.createPrivateChannel(channel)
    stage = 'addMember'
    for (const member of expected) {
      if (await paperclip.addMember(channel, member, ++index)) added.push(member)
    }
    stage = 'listMembers'
    const actual = await paperclip.listMembers(channel)
    if (actual.length !== expected.length || expected.some(member => !actual.includes(member)))
      throw new Error('Membership mismatch')
    if (chosen.some(s => +s.expires_at <= Date.now())) {
      stage = 'expired'
      throw new Error('Consent expired')
    }
  } catch {
    for (const member of [...added].reverse()) {
      try {
        await paperclip.removeMember(channel, member)
        removed.push(member)
      } catch { /* Continue compensating the other additions. */ }
    }
    let remaining
    try {
      remaining = await paperclip.listMembers(channel)
    } catch { /* Unknown membership requires manual reconciliation. */ }
    const complete = remaining && added.every(member => !remaining.includes(member))
    const outcome = stage + '/' + (complete ? 'compensated' : 'manual')
    await advance(client, id, 'blocked')
    return recordOperation(client, ctx, id + '/' + outcome, complete ? 'failed' : 'manual', outcome,
      { ...evidence, channel, stage, index, failed_member: stage === 'addMember' ? expected[index-1] : undefined,
        added, removed, remaining })
  }
  await client.query(`INSERT INTO pcx.room
    (tenant_id,room_id,owner_id,channel_ref,business_no,scope_version,verified_at)
    VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp())`,
  [ctx.tenant_id,id,plan.author,channel,plan.business_no,plan.scope_version])
  await client.query(`INSERT INTO pcx.room_member
    (tenant_id,room_id,seat_id,person_id,agent_id,owner_id,consent,decided_by,decided_at,channel_member_ref)
    SELECT tenant_id,plan_id,seat_id,CASE WHEN agent_id IS NULL THEN owner_id END,
      agent_id,owner_id,'accepted',owner_id,decided_at,($2::jsonb)->>seat_id
    FROM pcx.plan_seat WHERE plan_id=$1 AND selected`,
  [id,Object.fromEntries(chosen.map(s => [s.seat_id,s.external]))])
  await advance(client, id, 'ready')
  if (plan.bridge === 'feishu') await syncBridge(client,ctx.feishu,{
    tenant_id: ctx.tenant_id, room_id: id, owner_id: plan.author, business_no: plan.business_no
  },chosen.map(subject),plan.group_scope)
  return recordOperation(client, ctx, id, 'succeeded', 'verified', { ...evidence, channel, added, expected })
}

async function decide(client, ctx, { plan, seats, state }, candidates, paperclip) {
  const { seat_id, choice, scopes, expires_at, spend_limit_fen } = ctx.body
  const chosen = seats.filter(s => s.selected)
  const seat = chosen.find(s => s.seat_id === seat_id)
  if (!seat) fail(422, 'not_invited')
  if (seat.owner_id !== ctx.person_id) fail(403, 'owner_required')
  const evidence = { seat_id, choice, scopes, expires_at, spend_limit_fen }
  if (choice !== 'accept' && scopes.length) fail(422, 'unexpected_scopes')
  if (choice === 'revoke') {
    if (seat.decision !== 'accepted') fail(409, 'not_accepted')
    if (state === 'ready') {
      await client.query("UPDATE pcx.room SET suspended_at=now() WHERE room_id=$1", [ctx.resource])
      const { rows: [member] } = await client.query(`UPDATE pcx.room_member SET consent='revoked',decided_at=now()
        WHERE room_id=$1 AND seat_id=$2 RETURNING channel_member_ref`, [ctx.resource,seat_id])
      await paperclip.removeMember(ctx.tenant_id + '/' + ctx.resource, member.channel_member_ref)
    }
  } else {
    if (state === 'expired') fail(422, 'invitation_expired')
    validateSelection(chosen, candidates, plan.author)
    const retry = state === 'blocked' && choice === 'accept' && chosen.every(s => s.decision === 'accepted')
    if (retry) {
      if (scopes.some(scope => !seat.scopes.includes(scope)) || spend_limit_fen > Number(seat.spend_limit_fen) ||
          Date.parse(expires_at) <= Date.now()) fail(422, 'invalid_retry')
      // Reconcile the persisted authorizations without extending their lifetime.
      return provision(client, ctx, plan, chosen, paperclip, evidence)
    }
    if (state !== 'inviting' || seat.decision !== 'pending') fail(409, 'not_pending')
    if (choice === 'accept' && (Date.parse(expires_at) <= Date.now() || Date.parse(expires_at) > +seat.expires_at ||
        scopes.some(scope => !visibility.includes(scope)))) fail(422, 'invalid_consent_scope')
  }
  seat.decision = { accept: 'accepted', reject: 'rejected', revoke: 'revoked' }[choice]
  if (choice === 'accept') seat.expires_at = new Date(expires_at)
  await client.query(`UPDATE pcx.plan_seat SET decision=$3,scopes=$4,spend_limit_fen=$5,
    expires_at=$6,decided_at=clock_timestamp() WHERE plan_id=$1 AND seat_id=$2`,
  [ctx.resource,seat_id,seat.decision,scopes,choice === 'accept' ? spend_limit_fen : 0,seat.expires_at])
  if (chosen.every(s => s.decision === 'accepted')) return provision(client, ctx, plan, chosen, paperclip, evidence)
  await advance(client, ctx.resource, state === 'ready' ? 'ready' : choice === 'accept' ? 'inviting' : 'blocked')
  return recordOperation(client, ctx, ctx.resource, 'succeeded', seat.decision, evidence)
}

export async function writePlan(client, ctx, paperclip) {
  if (ctx.route === 'proposeRoom') return propose(client, ctx)
  const current = await load(client, ctx)
  if (ctx.match !== current.etag) fail(412, 'stale_etag')
  const { plan } = current
  if (ctx.route === 'decideSeat' && ctx.body.choice === 'revoke')
    return decide(client, ctx, current, [], paperclip)
  const candidates = await roster(client, plan.project_ref, plan.author)
  await ensureAvailable(client, plan.business_no)
  if (ctx.route === 'confirmPlan') return confirm(client, ctx, current, candidates)
  return decide(client, ctx, current, candidates, paperclip)
}

export async function roomRoster(client, ctx) {
  const { rows } = await client.query(`SELECT r.*,m.owner_id AS member_owner,m.agent_id,m.consent,s.scopes,plan.state AS plan_state,
    EXISTS (SELECT 1 FROM pcx.project_member pm JOIN pcx.person owner USING (tenant_id,person_id)
      WHERE pm.tenant_id=r.tenant_id AND owner.active
      AND pm.project_ref=plan.project_ref AND pm.person_id=r.owner_id AND pm.active) AS owner_active,
    s.selected AND s.decision='accepted' AND p.active AND coalesce(b.active,m.agent_id IS NULL)
      AND s.expires_at>clock_timestamp() AND EXISTS (
      SELECT 1 FROM pcx.project_member pm WHERE pm.tenant_id=r.tenant_id
        AND pm.project_ref=plan.project_ref AND pm.person_id=m.owner_id AND pm.active) AS effective
    FROM pcx.room r JOIN pcx.room_member m USING (tenant_id,room_id)
    JOIN pcx.room_plan plan ON plan.tenant_id=r.tenant_id AND plan.plan_id=r.room_id
    JOIN pcx.person p ON p.tenant_id=m.tenant_id AND p.person_id=m.owner_id
    LEFT JOIN pcx.agent_binding b ON b.tenant_id=m.tenant_id AND b.agent_id=m.agent_id
    JOIN pcx.plan_seat s ON s.tenant_id=m.tenant_id AND s.plan_id=m.room_id AND s.seat_id=m.seat_id
    WHERE r.room_id=$1 AND r.tenant_id=$2 ORDER BY m.seat_id`, [ctx.resource,ctx.tenant_id])
  return rows
}

export function roomProjection(rows) {
  const room = rows[0]
  const active = rows.filter(r => r.effective && r.consent === 'accepted')
  return read({ room_ref: room.room_id, scope_version: room.scope_version, channel_ref: room.channel_ref,
    state: room.plan_state === 'ready' && room.verified_at && room.owner_active &&
      !room.suspended_at && active.length === rows.length ? 'ACTIVE' : 'SUSPENDED',
    subject_refs: active.map(r => r.agent_id ?? r.member_owner) })
}

export async function readRoom(client, ctx) {
  const rows = await roomRoster(client, ctx)
  const room = rows[0]
  if (!room || room.closed_at || (!(room.owner_active && room.owner_id === ctx.person_id) && !rows.some(r => r.member_owner === ctx.person_id &&
      r.effective && r.consent === 'accepted'))) fail(404, 'room_not_found')
  return roomProjection(rows)
}
