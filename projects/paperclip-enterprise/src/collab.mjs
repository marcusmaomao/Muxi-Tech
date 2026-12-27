import { auditBoundary, denied, inboundPolicies, previewBoundary, scopedPolicies } from './data_boundary.mjs'
import { rejectSecrets } from './unified_connectors.mjs'
import { randomUUID } from 'node:crypto'
import { fail } from './common.mjs'
import { roomRoster } from './rooms.mjs'

const kinds = ['discussion','dispatch','approval','receipt']
const channels = ['internal','feishu_internal','feishu_external_guest']
const text = v => typeof v === 'string' && v.trim().length > 0 && !v.includes('\0') && v.isWellFormed()
const strings = v => Array.isArray(v) && v.every(text)
const sender = ctx => ctx.kind === 'employee' ? ['human',ctx.person_id] : ['agent',ctx.worker_id]

function human(rows, id) {
  return (rows[0].owner_active && rows[0].owner_id === id) ||
    rows.some(r => r.agent_id === null && r.member_owner === id && r.effective && r.consent === 'accepted')
}

export async function authorize(client, ctx, resource = ctx.resource) {
  const rows = await roomRoster(client, { tenant_id: ctx.tenant_id, resource })
  if (!rows.length) fail(404, 'room_not_found')
  const allowed = ctx.kind === 'employee' ? human(rows,ctx.person_id) :
    rows.some(r => r.agent_id === ctx.worker_id && r.effective && r.consent === 'accepted')
  if (!allowed) fail(403, 'room_membership_required')
  return rows
}

const columns = `message_id,room_id,kind,sender_type,sender_ref,thread_root_id,mentions,body,
  client_msg_id,source_channel,meta,created_at`

// The timeline is append-only. Message kinds are labels and never execute commands.
async function insertMessage(client, tenant, room, actor, message) {
  const { kind = 'discussion', body, mentions = [], thread_root_id, client_msg_id,
    source_channel = 'internal', meta = {} } = message
  const { rows: [created] } = await client.query(`INSERT INTO pcx.room_message
    (tenant_id,message_id,room_id,kind,sender_type,sender_ref,thread_root_id,mentions,body,client_msg_id,source_channel,meta)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (tenant_id,room_id,client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING
    RETURNING ${columns}`, [tenant,randomUUID(),room,kind,...actor,thread_root_id,JSON.stringify(mentions),
    body,client_msg_id,source_channel,meta])
  if (created) return { status: 201, body: created }
  const { rows: [original] } = await client.query(`SELECT ${columns} FROM pcx.room_message
    WHERE tenant_id=$1 AND room_id=$2 AND client_msg_id=$3`, [tenant,room,client_msg_id])
  return { status: 200, body: original }
}

export function recordReceiptMessage(client, tenant, room, message) {
  return insertMessage(client,tenant,room,['system','system'],{ ...message, kind: 'receipt' })
}

export async function postMessage(client, ctx) {
  const [room] = await authorize(client,ctx)
  if (room.closed_at) fail(409, 'room_closed')
  const { body, kind = 'discussion', mentions = [], thread_root_id, client_msg_id,
    source_channel = 'internal', meta = {} } = ctx.body
  if (!text(body) || !kinds.includes(kind) || !strings(mentions) || !channels.includes(source_channel) ||
      !meta || typeof meta !== 'object' || Array.isArray(meta) ||
      (client_msg_id !== undefined && !text(client_msg_id))) fail(422, 'invalid_message')
  if (thread_root_id !== undefined && (!text(thread_root_id) || !(await client.query(
    'SELECT 1 FROM pcx.room_message WHERE tenant_id=$1 AND room_id=$2 AND message_id=$3',
    [ctx.tenant_id,ctx.resource,thread_root_id])).rowCount)) fail(422, 'invalid_thread_root_id')
  rejectSecrets(ctx.body,{ redactText:true })
  rejectSecrets({ mentions,client_msg_id })
  const scopes = [['room',ctx.resource]]
  if (ctx.kind === 'worker') scopes.push(['agent',ctx.worker_id])
  const policies = await scopedPolicies(client,ctx.tenant_id,scopes)
  const preview = previewBoundary({ text:body,payload:meta },inboundPolicies(policies))
  if (preview.blocked) return denied(client,ctx,ctx.resource,'DATA_BOUNDARY_BLOCKED',preview)
  const sanitize = policies.length > 0 || preview.detected_level === 'L4_SECRET_ISOLATED'
  const message = sanitize ? { ...ctx.body,body:preview.redacted_text,meta:preview.redacted_payload } : ctx.body
  if (sanitize) await auditBoundary(client,ctx,ctx.resource,preview.decision,{ detected_level:preview.detected_level })
  const refs = new Set(mentions)
  for (const match of message.body.matchAll(/@([A-Za-z0-9_.-]+)/g)) refs.add(match[1])
  return insertMessage(client,ctx.tenant_id,ctx.resource,sender(ctx),{ ...message, mentions: [...refs] })
}

export async function listMessages(client, ctx, params) {
  await authorize(client,ctx)
  const kind = params.get('kind'), root = params.get('thread_root_id')
  if ((kind !== null && !kinds.includes(kind)) || (root !== null && !text(root))) fail(422, 'invalid_filter')
  const { rows: messages } = await client.query(`SELECT ${columns} FROM pcx.room_message
    WHERE tenant_id=$1 AND room_id=$2 AND ($3::text IS NULL OR kind=$3)
      AND ($4::text IS NULL OR thread_root_id=$4) ORDER BY created_at,message_id`,
  [ctx.tenant_id,ctx.resource,kind,root])
  return { status: 200, body: { room_id: ctx.resource, messages } }
}

export async function askQuestion(client, ctx) {
  const rows = await authorize(client,ctx)
  if (rows[0].closed_at !== null) fail(409, 'room_closed')
  const { target_person_id, prompt, options = [], task_id } = ctx.body
  if (!text(target_person_id) || !human(rows,target_person_id)) fail(422, 'invalid_target_person_id')
  if (!text(prompt) || !strings(options)) fail(422, 'invalid_question')
  if (task_id !== undefined && (!text(task_id) || !(await client.query(
    'SELECT 1 FROM pcx.task WHERE tenant_id=$1 AND room_id=$2 AND task_ref=$3',
    [ctx.tenant_id,ctx.resource,task_id])).rowCount)) fail(422, 'invalid_task_id')
  const question_id = randomUUID()
  const { rows: [question] } = await client.query(`INSERT INTO pcx.human_question
    (tenant_id,question_id,room_id,task_id,asked_by_type,asked_by_ref,target_person_id,prompt,options)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
  [ctx.tenant_id,question_id,ctx.resource,task_id,...sender(ctx),target_person_id,prompt,JSON.stringify(options)])
  const message = await insertMessage(client,ctx.tenant_id,ctx.resource,sender(ctx),{
    body: prompt, mentions: [target_person_id], meta: { question_id, task_id: task_id ?? null }
  })
  return { status: 201, body: { ...question, message_id: message.body.message_id } }
}

export async function answerQuestion(client, ctx) {
  const { tenant_id, resource: question_id, person_id, body: { answer_text } } = ctx
  const { rows: [question] } = await client.query(`SELECT * FROM pcx.human_question
    WHERE tenant_id=$1 AND question_id=$2 FOR UPDATE`, [tenant_id,question_id])
  if (!question) fail(404, 'question_not_found')
  if (question.target_person_id !== person_id) fail(403, 'target_required')
  await authorize(client,ctx,question.room_id)
  if (!text(answer_text)) fail(422, 'invalid_answer_text')
  if (question.status !== 'open') fail(409, 'question_already_answered')
  const { rows: [updated] } = await client.query(`UPDATE pcx.human_question SET status='answered',
    answer_text=$3,answered_by_person_id=$4,answered_at=clock_timestamp()
    WHERE tenant_id=$1 AND question_id=$2 RETURNING *`, [tenant_id,question_id,answer_text,person_id])
  await insertMessage(client,tenant_id,question.room_id,sender(ctx),{
    body: answer_text, meta: { question_id, answer: true }
  })
  return { status: 200, body: updated }
}

export async function needsYou(client, { tenant_id, person_id }) {
  const { rows: open_questions } = await client.query(`SELECT * FROM pcx.human_question
    WHERE tenant_id=$1 AND target_person_id=$2 AND status='open' ORDER BY created_at,question_id`,
  [tenant_id,person_id])
  const { rows: pending_seat_consents } = await client.query(`SELECT s.*,p.business_no FROM pcx.plan_seat s
    JOIN pcx.room_plan p ON p.tenant_id=s.tenant_id AND p.plan_id=s.plan_id
    WHERE s.tenant_id=$1 AND s.owner_id=$2 AND s.selected AND s.decision='pending' AND p.state='inviting'
      AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp()) ORDER BY p.created_at,s.seat_id`,
  [tenant_id,person_id])
  const { rows:checkpoints } = await client.query(`SELECT checkpoint_id,risk_tier,status,created_at FROM pcx.human_checkpoint
    WHERE tenant_id=$1 AND status='pending' ORDER BY created_at,checkpoint_id`,[tenant_id])
  const items = [...open_questions,...pending_seat_consents,...checkpoints]
  return { status:200,body:{ person_id,open_questions,pending_seat_consents,checkpoints,items,total:items.length } }
}

export async function whiteboard(client,ctx) {
  const [room] = await authorize(client,ctx)
  const ids = [ctx.tenant_id,ctx.resource]
  if (ctx.route === 'getWhiteboard') {
    const { rows: items } = await client.query(`SELECT * FROM pcx.room_whiteboard
      WHERE tenant_id=$1 AND room_id=$2 ORDER BY archived,updated_at DESC,item_key`,ids)
    return { status:200, body:{ room_id:ctx.resource,items } }
  }
  if (room.closed_at) fail(409,'room_closed')
  const { title,status,owner_user_id,evidence_ref,unblocks,archived = false } = ctx.body
  if (!text(ctx.item_key) || !text(title) || !['in_progress','blocked','ready','milestone'].includes(status) ||
      typeof archived !== 'boolean' || [owner_user_id,evidence_ref,unblocks].some(v => v != null && !text(v)))
    fail(422,'invalid_whiteboard_item')
  const { rows:[item] } = await client.query(`INSERT INTO pcx.room_whiteboard
    (tenant_id,room_id,item_key,title,status,owner_user_id,evidence_ref,unblocks,archived,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (tenant_id,room_id,item_key) DO UPDATE SET title=excluded.title,status=excluded.status,
      owner_user_id=excluded.owner_user_id,evidence_ref=excluded.evidence_ref,unblocks=excluded.unblocks,
      archived=excluded.archived,updated_by=excluded.updated_by,updated_at=clock_timestamp() RETURNING *`,
  [...ids,ctx.item_key,title,status,owner_user_id,evidence_ref,unblocks,archived,ctx.person_id])
  return { status:200, body:item }
}
