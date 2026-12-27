import { checkBudget } from './prd_targets.mjs'
import { randomUUID } from 'node:crypto'
import { digest, fail } from './common.mjs'
import { recordReceiptMessage } from './collab.mjs'
import { recordOperation } from './directory.mjs'
import { roomProjection, roomRoster } from './rooms.mjs'

function validateGraph(tasks) {
  const graph = new Map(tasks.map(t => [t.key, t.needs]))
  if (graph.size !== tasks.length) fail(422, 'duplicate_task_key')
  const visiting = new Set(), done = new Set()
  function visit(key) {
    if (!graph.has(key)) fail(422, 'unknown_dependency')
    if (visiting.has(key)) fail(422, 'cyclic_dependencies')
    if (done.has(key)) return
    visiting.add(key)
    for (const dependency of graph.get(key)) visit(dependency)
    visiting.delete(key)
    done.add(key)
  }
  for (const key of graph.keys()) visit(key)
}

function requireSeat(rows, agent) {
  const seat = rows.find(r => r.agent_id === agent)
  if (!seat?.effective || seat.consent !== 'accepted' || !seat.scopes.includes('technical.read'))
    fail(403, 'agent_read_grant_required')
}

// All task, room and directory writes share the tenant transaction lock in server.mjs.
async function capacity(client, room, count) {
  const result = await client.query(`SELECT 1 FROM pcx.task
    WHERE room_id=$1 AND state IN ('active','draft') LIMIT 3`, [room])
  if (result.rowCount + count > 3) fail(409, 'room_concurrency_limit')
}

export async function dispatchOrder(client, ctx) {
  const { tenant_id, resource, body: { business_no, version_no, tasks } } = ctx
  const rows = await roomRoster(client, ctx)
  const room = rows[0]
  if (!room) fail(404, 'room_not_found')
  if (room.owner_id !== ctx.person_id || !room.owner_active) fail(403, 'room_owner_required')
  if (room.closed_at) fail(409, 'room_closed')
  const current = roomProjection(rows)
  if (ctx.match !== current.headers.ETag) fail(412, 'stale_etag')
  if (room.business_no !== business_no) fail(422, 'business_mismatch')
  validateGraph(tasks)
  for (const task of tasks) {
    requireSeat(rows, task.agent_ref)
    if (task.input_refs.some(ref => /-v[0-9]+$/.test(ref) && !ref.endsWith('-v' + version_no)))
      fail(422, 'input_version_mismatch')
  }
  if (current.body.state !== 'ACTIVE') fail(409, 'room_not_ready')
  const denied = await checkBudget(client,ctx,ctx.body)
  if (denied) return denied
  await capacity(client, resource, tasks.length)

  const order = randomUUID()
  const refs = tasks.map((_, i) => i ? order + '.' + (i + 1) : order)
  for (const [i, task] of tasks.entries()) {
    await client.query(`INSERT INTO pcx.task
      (tenant_id,task_ref,room_id,order_ref,task_key,version_no,input_refs,assignee_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenant_id,refs[i],resource,order,task.key,version_no,task.input_refs,task.agent_ref])
  }
  for (const task of tasks) if (task.needs.length) {
    await client.query(`INSERT INTO pcx.task_need(tenant_id,order_ref,task_key,needs_key)
      SELECT $1,$2,$3,unnest($4::text[])`, [tenant_id,order,task.key,task.needs])
  }
  const assignments = tasks.map(({ key, agent_ref }, i) => ({ task_ref: refs[i], key, agent_ref }))
  await recordReceiptMessage(client,tenant_id,resource,{
    client_msg_id: 'receipt:work-order:' + (ctx.key || order),
    mentions: [...new Set(tasks.map(t => t.agent_ref))],
    body: `Dispatched ${business_no} v${version_no}: ` + tasks.map(t => t.key + ' → @' + t.agent_ref).join(', '),
    meta: { order_ref: order, business_no, version_no, tasks: assignments }
  })
  return recordOperation(client, ctx, order, 'succeeded', 'dispatched',
    { room_id: resource, business_no, version_no, refs })
}

const tag = task => '"' + digest([task.task_ref, task.revision]) + '"'

async function load(client, ctx) {
  const { rows: [task] } = await client.query(`SELECT t.*,d.evidence_refs
    FROM pcx.task t LEFT JOIN pcx.delegation d ON d.tenant_id=t.tenant_id
      AND d.task_ref=t.task_ref AND d.claim_epoch=t.claim_epoch AND d.to_agent=t.assignee_ref
    WHERE t.task_ref=$1 AND t.tenant_id=$2`, [ctx.resource,ctx.tenant_id])
  if (!task) fail(404, 'task_not_found')
  const seats = await roomRoster(client, { tenant_id: ctx.tenant_id, resource: task.room_id })
  requireSeat(seats, ctx.worker_id)
  if (seats[0].closed_at || roomProjection(seats).body.state !== 'ACTIVE') fail(409, 'room_not_ready')
  return { task, seats }
}

export async function getTask(client, ctx) {
  const { task } = await load(client, ctx)
  if (task.assignee_ref !== ctx.worker_id) fail(403, 'assignee_required')
  return { status: 200, headers: { ETag: tag(task) }, body: {
    task_ref: task.task_ref, assignee_ref: task.assignee_ref, state: task.state,
    version_no: Number(task.version_no), claim_epoch: Number(task.claim_epoch),
    visible_evidence: task.evidence_refs ?? []
  } }
}

// Offline citations identify a source document, or a versioned input supplied by the dispatcher.
function sourced(ref, task) {
  return /^(source|citation):[\p{L}\p{N}][\p{L}\p{N}._/#-]*$/u.test(ref) ||
    (task.input_refs.includes(ref) && /^[\w.-]+-v\d+$/.test(ref) && ref.endsWith('-v' + task.version_no))
}

export async function handoff(client, ctx) {
  const { task, seats } = await load(client, ctx)
  const { tenant_id, resource, body } = ctx
  const { claim_epoch, receiver_binding, grant_ref, pending, evidence_refs } = body
  if (ctx.match !== tag(task)) fail(412, 'stale_etag')
  if (task.state === 'manual') fail(409, 'manual_required')
  if (claim_epoch !== Number(task.claim_epoch)) fail(409, 'claim_lost')
  if (task.assignee_ref !== ctx.worker_id) fail(403, 'assignee_required')
  const blocked = await client.query(`SELECT 1 FROM pcx.task_need n JOIN pcx.task p
    ON (p.tenant_id,p.order_ref,p.task_key)=(n.tenant_id,n.order_ref,n.needs_key)
    WHERE n.order_ref=$1 AND n.task_key=$2 AND p.state<>'handed_off'`, [task.order_ref,task.task_key])
  if (blocked.rowCount) fail(409, 'dependencies_pending')
  requireSeat(seats, receiver_binding)
  const prior = await client.query('SELECT 1 FROM pcx.delegation WHERE task_ref=$1 AND from_agent=$2',
    [resource,receiver_binding])
  if (receiver_binding === task.assignee_ref || prior.rowCount) fail(409, 'delegation_cycle')
  if (claim_epoch >= 3) fail(409, 'hop_limit')

  const valid = evidence_refs.every(ref => sourced(ref, task))
  const failures = task.failures + (valid ? 0 : 1)
  const state = valid ? 'handed_off' : failures === 4 ? 'manual' : 'draft'
  if (task.state === 'handed_off' && state === 'draft') await capacity(client, task.room_id, 1)
  const updated = await client.query(`UPDATE pcx.task SET state=$2, failures=$3, revision=revision+1,
    assignee_ref=CASE WHEN $4 THEN $5 ELSE assignee_ref END,
    claim_epoch=claim_epoch+CASE WHEN $4 THEN 1 ELSE 0 END,
    lease_until=CASE WHEN $4 THEN clock_timestamp()+interval '5 minutes' ELSE lease_until END
    WHERE task_ref=$1 AND claim_epoch=$6 AND assignee_ref=$7 AND revision=$8 AND lease_until>clock_timestamp()`,
  [resource,state,failures,valid,receiver_binding,claim_epoch,ctx.worker_id,task.revision])
  if (!updated.rowCount) fail(409, 'claim_lost')
  if (valid) {
    await client.query(`INSERT INTO pcx.delegation
      (tenant_id,delegation_id,room_id,task_ref,from_agent,to_agent,claim_epoch,lease_until,
       claim_digest,handoff_at,grant_ref,pending,evidence_refs)
      SELECT tenant_id,$2,room_id,task_ref,$3,assignee_ref,claim_epoch,lease_until,
        $4,clock_timestamp(),$5,$6,$7 FROM pcx.task WHERE task_ref=$1`,
    [resource,randomUUID(),ctx.worker_id,digest([tenant_id,resource,receiver_binding,claim_epoch+1]),
      grant_ref,pending,evidence_refs])
  }
  const status = valid ? 'succeeded' : state === 'manual' ? 'manual' : 'failed'
  if (valid || state === 'manual') await recordReceiptMessage(client,tenant_id,task.room_id,{
    client_msg_id: 'receipt:handoff:' + resource + ':' + claim_epoch + ':' + (ctx.key || status),
    mentions: valid ? [receiver_binding] : [seats[0].owner_id],
    body: valid ? `Handed off ${task.task_key} from ${ctx.worker_id} to @${receiver_binding}` :
      `Escalated ${task.task_key} to @${seats[0].owner_id} for manual review`,
    meta: { task_ref: resource, claim_epoch, from_agent: ctx.worker_id, receiver_binding, status, failures }
  })
  return recordOperation(client, ctx, resource, status, state,
    { claim_epoch, receiver_binding, failures, evidence_digest: digest(evidence_refs) })
}
