import { randomUUID } from 'node:crypto'
import { fail, field } from './common.mjs'
import { hasRole } from './auth.mjs'
import { authorize } from './collab.mjs'

export const executionBoundary = 'simulated_cli_adapter_no_host_shell'
const simulated = row => ({ ...row, simulated_only:true, execution_boundary:executionBoundary })
const ok = body => ({ status:200,body })

function required(value) {
  if (!field(value) || !value.trim()) fail(422,'invalid_field')
  return value.trim()
}

function amount(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail(422,'invalid_amount')
  return value
}

function choice(value, allowed) {
  if (!allowed.includes(value)) fail(422,'invalid_choice')
  return value
}

async function audit(client, ctx, ref, outcome, evidence = {}) {
  await client.query(`INSERT INTO pcx.audit_log(tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,[ctx.tenant_id,randomUUID(),ctx.actor,ctx.route,ref,outcome,
    JSON.stringify({ trace_id:ctx.trace_id,...evidence })])
}

async function saved(client, ctx, row, status = 200) {
  const ref = row.grant_id ?? row.tool_grant_id ?? row.quota_id ?? row.run_id ?? row.device_id
  await audit(client,ctx,ref,row.acceptance_status ?? row.status,{
    room_id:row.room_id,device_id:row.device_id,retry_of_run_id:row.retry_of_run_id
  })
  return { status,body:row }
}

function quotaStatus(q) {
  const limits = [[q.used_cost_fen,q.monthly_budget_fen],[q.used_tokens,q.token_limit]].filter(([,max]) => max > 0)
  if (limits.some(([used,max]) => used >= max)) return 'exceeded'
  return limits.some(([used,max]) => BigInt(used)*100n >= BigInt(max)*BigInt(q.warn_threshold_pct))
    ? 'warning' : 'normal'
}

function quotaRecord(row) {
  const q = { ...row }
  for (const key of ['monthly_budget_fen','used_cost_fen','token_limit','used_tokens']) q[key] = amount(Number(q[key]))
  q.status = quotaStatus(q)
  return q
}

async function budgets(client, ctx, params) {
  const { tenant_id,person_id,body } = ctx
  const scope = body ? body.room_id ?? null : params.get('room_id')
  const room = scope === null ? null : required(scope)
  const admin = hasRole(ctx,'finance','tenant_admin','directory_admin')
  if (room !== null) {
    const [record] = await authorize(client,ctx,room)
    if (body && !admin && record.owner_id !== person_id) fail(403,'room_owner_required')
  } else if (body && !admin) fail(403,'budget_admin_required')
  if (!body) {
    const { rows } = await client.query(`SELECT * FROM pcx.tenant_budget_quota
      WHERE tenant_id=$1 AND ($2::text IS NULL OR room_id IS NULL OR room_id=$2) ORDER BY room_id NULLS FIRST`,
    [tenant_id,room])
    return ok({ quotas:rows.map(quotaRecord) })
  }
  const { rows:[existing] } = await client.query(`SELECT * FROM pcx.tenant_budget_quota
    WHERE tenant_id=$1 AND room_id IS NOT DISTINCT FROM $2 FOR UPDATE`,[tenant_id,room])
  const { monthly_budget_fen,token_limit,used_cost_fen = Number(existing?.used_cost_fen ?? 0),
    used_tokens = Number(existing?.used_tokens ?? 0),warn_threshold_pct = existing?.warn_threshold_pct ?? 80,
    hard_cap_enabled = existing?.hard_cap_enabled ?? true } = body
  if (typeof hard_cap_enabled !== 'boolean' || amount(warn_threshold_pct) < 1 || warn_threshold_pct > 100)
    fail(422,'invalid_quota')
  const values = [monthly_budget_fen,token_limit,used_cost_fen,used_tokens].map(amount)
  const status = quotaStatus({ monthly_budget_fen,token_limit,used_cost_fen,used_tokens,warn_threshold_pct })
  const conflict = room === null ? '(tenant_id) WHERE room_id IS NULL' : '(tenant_id,room_id) WHERE room_id IS NOT NULL'
  const { rows:[row] } = await client.query(`INSERT INTO pcx.tenant_budget_quota
    (tenant_id,room_id,monthly_budget_fen,token_limit,used_cost_fen,used_tokens,warn_threshold_pct,hard_cap_enabled,status,updated_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT ${conflict} DO UPDATE SET
      monthly_budget_fen=$3,token_limit=$4,used_cost_fen=$5,used_tokens=$6,warn_threshold_pct=$7,
      hard_cap_enabled=$8,status=$9,updated_by=$10,updated_at=clock_timestamp() RETURNING *`,
  [tenant_id,room,...values,warn_threshold_pct,hard_cap_enabled,status,person_id])
  return saved(client,ctx,quotaRecord(row))
}

// The tenant write lock also serializes creation of a previously absent quota.
// Check both scopes before charging either. A denial is a committed audit-only result.
export async function checkBudget(client, ctx, estimates, charge = false) {
  const { estimated_cost_fen = 0,estimated_tokens = 0 } = estimates
  const cost = amount(estimated_cost_fen), tokens = amount(estimated_tokens)
  const { rows } = await client.query(`SELECT * FROM pcx.tenant_budget_quota
    WHERE tenant_id=$1 AND (room_id IS NULL OR room_id=$2) ORDER BY room_id NULLS FIRST FOR UPDATE`,
  [ctx.tenant_id,ctx.resource])
  const quotas = rows.map(quotaRecord)
  for (const q of quotas) {
    if (q.hard_cap_enabled && (q.status === 'exceeded' ||
        (q.monthly_budget_fen && cost > q.monthly_budget_fen - q.used_cost_fen) ||
        (q.token_limit && tokens > q.token_limit - q.used_tokens))) {
      const code = 'BUDGET_QUOTA_EXCEEDED'
      await audit(client,ctx,q.quota_id,code,{ room_id:ctx.resource,estimated_cost_fen:cost,estimated_tokens:tokens })
      return { status:402,body:{ code,reason:'Budget or token quota exceeded',trace_id:ctx.trace_id,retryable:false } }
    }
  }
  if (charge) for (const q of quotas) {
    q.used_cost_fen = amount(q.used_cost_fen + cost)
    q.used_tokens = amount(q.used_tokens + tokens)
    await client.query(`UPDATE pcx.tenant_budget_quota SET used_cost_fen=$2,used_tokens=$3,status=$4,
      updated_by=$5,updated_at=clock_timestamp() WHERE quota_id=$1`,
    [q.quota_id,q.used_cost_fen,q.used_tokens,quotaStatus(q),ctx.person_id])
  }
}

function virtualPath(value, file = false) {
  const path = required(value)
  if (/^[~/]|[\\:%\x00-\x1f]/.test(path) || (file && path.includes('/'))) fail(422,'invalid_path')
  const parts = path.split('/').filter(p => p && p !== '.')
  if (!parts.length || parts.some(p => p === '..' || p !== p.trim())) fail(422,'invalid_path')
  return parts.join('/')
}

async function files(client, ctx) {
  const { tenant_id,resource,body,person_id,item } = ctx
  const ids = [tenant_id,resource]
  if (!body) return ok({ grants:(await client.query(`SELECT * FROM pcx.room_file_grant
    WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at DESC`,ids)).rows })
  if (!item) {
    const { rows:[row] } = await client.query(`INSERT INTO pcx.room_file_grant
      (tenant_id,room_id,file_name,path_scope,access_level,granted_to_principal,granted_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[...ids,virtualPath(body.file_name,true),virtualPath(body.path_scope),
      choice(body.access_level,['read','write']),required(body.granted_to_principal),person_id])
    return saved(client,ctx,row,201)
  }
  const { rows:[row] } = await client.query(`UPDATE pcx.room_file_grant SET status='revoked',revoked_by=$4,
    revoked_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND room_id=$2 AND grant_id=$3 AND status='active' RETURNING *`,[...ids,item,person_id])
  if (!row) {
    const grant = await client.query('SELECT 1 FROM pcx.room_file_grant WHERE tenant_id=$1 AND room_id=$2 AND grant_id=$3',
      [...ids,item])
    if (!grant.rowCount) fail(404,'grant_not_found')
    fail(409,'already_revoked')
  }
  return saved(client,ctx,row)
}

async function devices(client, ctx) {
  const { tenant_id,person_id,resource,body,route } = ctx
  if (!body) return ok(simulated({ devices:(await client.query(`SELECT * FROM pcx.agent_executor_device
    WHERE tenant_id=$1 ORDER BY created_at DESC`,[tenant_id])).rows.map(simulated) }))
  if (route === 'registerDevice') {
    const { device_id = randomUUID(),display_name,cli_adapter } = body
    if (!field(device_id) || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(device_id)) fail(422,'invalid_device_id')
    const { rows:[row] } = await client.query(`INSERT INTO pcx.agent_executor_device
      (tenant_id,device_id,owner_person_id,display_name,cli_adapter) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT DO NOTHING RETURNING *`,[tenant_id,device_id,person_id,required(display_name),
      choice(cli_adapter,['codex','claude_code','openclaw','mock_cli'])])
    if (!row) fail(409,'device_exists')
    return saved(client,ctx,simulated(row),201)
  }
  const { rows:[device] } = await client.query(`SELECT * FROM pcx.agent_executor_device
    WHERE tenant_id=$1 AND device_id=$2 FOR UPDATE`,[tenant_id,resource])
  if (!device) fail(404,'device_not_found')
  if (device.owner_person_id !== person_id && !hasRole(ctx,'tenant_admin')) fail(403,'device_owner_required')
  if (device.status === 'revoked') fail(409,'device_revoked')
  const revoke = route === 'revokeDevice'
  const changes = revoke ? "status='revoked',revoked_by=$3,revoked_at=clock_timestamp()" :
    "status='online',last_heartbeat_at=clock_timestamp()"
  const { rows:[row] } = await client.query(`UPDATE pcx.agent_executor_device SET ${changes},updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND device_id=$2 RETURNING *`,revoke ? [tenant_id,resource,person_id] : [tenant_id,resource])
  return saved(client,ctx,simulated(row))
}

function runRecord(row) {
  return simulated({ ...row,estimated_cost_fen:Number(row.estimated_cost_fen),estimated_tokens:Number(row.estimated_tokens) })
}

async function runs(client, ctx) {
  const { tenant_id,resource,person_id,item,route,body } = ctx
  const ids = [tenant_id,resource]
  if (!body && !item) {
    const { rows } = await client.query(`SELECT * FROM pcx.agent_execution_run
      WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at DESC`,ids)
    return ok(simulated({ runs:rows.map(runRecord) }))
  }
  let source = body
  if (item) {
    const { rows:[run] } = await client.query(`SELECT * FROM pcx.agent_execution_run
      WHERE tenant_id=$1 AND room_id=$2 AND run_id=$3`,[...ids,item])
    if (!run) fail(404,'run_not_found')
    if (!body) return ok(runRecord(run))
    if (route === 'stopRun') {
      if (!['queued','running'].includes(run.status)) fail(409,'run_not_active')
      const { rows:[row] } = await client.query(`UPDATE pcx.agent_execution_run SET status='stopped',
        output_excerpt=output_excerpt || ' · 模拟执行已停止',finished_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE tenant_id=$1 AND room_id=$2 AND run_id=$3 RETURNING *`,[...ids,item])
      return saved(client,ctx,runRecord(row))
    }
    source = runRecord(run)
  }
  const { device_id,prompt_summary,estimated_cost_fen = 0,estimated_tokens = 0 } = source
  const { rows:[device] } = await client.query(`SELECT * FROM pcx.agent_executor_device
    WHERE tenant_id=$1 AND device_id=$2 FOR UPDATE`,[tenant_id,required(device_id)])
  if (!device) fail(404,'device_not_found')
  if (device.status !== 'online') fail(409,'device_unavailable')
  const summary = required(prompt_summary)
  const denied = await checkBudget(client,ctx,source,true)
  if (denied) return denied
  // Simulation only. The prompt is metadata and never reaches a process or device.
  const { rows:[row] } = await client.query(`INSERT INTO pcx.agent_execution_run
    (tenant_id,room_id,device_id,cli_adapter,prompt_summary,status,progress_pct,output_excerpt,
     estimated_cost_fen,estimated_tokens,retry_of_run_id,requested_by,started_at)
    VALUES ($1,$2,$3,$4,$5,'running',$6,$7,$8,$9,$10,$11,clock_timestamp()) RETURNING *`,
  [...ids,device.device_id,device.cli_adapter,summary,item ? 50 : 35,item ? '模拟重试中' : '模拟执行中',
    estimated_cost_fen,estimated_tokens,item,person_id])
  return saved(client,ctx,runRecord(row),201)
}

async function tools(client, ctx) {
  const { tenant_id,resource,item,body,person_id,route } = ctx
  const ids = [tenant_id,resource]
  if (!body) return ok({ grants:(await client.query(`SELECT * FROM pcx.room_tool_grant
    WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at DESC`,ids)).rows })
  if (!item) {
    const { rows:[row] } = await client.query(`INSERT INTO pcx.room_tool_grant
      (tenant_id,room_id,tool_name,action_scope,target_principal,requested_by)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,[...ids,required(body.tool_name),required(body.action_scope),
      required(body.target_principal),person_id])
    return saved(client,ctx,row,201)
  }
  const { rows:[grant] } = await client.query(`SELECT * FROM pcx.room_tool_grant
    WHERE tenant_id=$1 AND room_id=$2 AND tool_grant_id=$3 FOR UPDATE`,[...ids,item])
  if (!grant) fail(404,'tool_grant_not_found')
  let changes, values
  if (route === 'decideTool') {
    if (grant.status !== 'pending') fail(409,'tool_already_decided')
    const decision = body.decision ?? body.status
    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : decision
    changes = 'status=$4,decided_by=$5,decided_at=clock_timestamp()'
    values = [choice(status,['approved','rejected']),person_id]
  } else if (route === 'consumeTool') {
    if (grant.status !== 'approved') fail(409,'approved_grant_required')
    changes = "status='consumed',consumed_at=clock_timestamp(),deliverable_summary=$4,acceptance_status='pending'"
    values = [required(body.deliverable_summary)]
  } else {
    if (grant.status !== 'consumed' || grant.acceptance_status !== 'pending') fail(409,'pending_deliverable_required')
    changes = 'acceptance_status=$4,accepted_by=$5,accepted_at=clock_timestamp()'
    values = [choice(body.acceptance_status ?? body.decision,['accepted','rejected']),person_id]
  }
  const { rows:[row] } = await client.query(`UPDATE pcx.room_tool_grant SET ${changes},updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND room_id=$2 AND tool_grant_id=$3 RETURNING *`,[...ids,item,...values])
  return saved(client,ctx,row)
}

export const prdRoutes = [
  ['GET',/^\/v1\/budget-quotas$/,'listBudget',budgets],
  ['PUT',/^\/v1\/budget-quotas$/,'updateBudget',budgets],
  ['GET',/^\/v1\/executor-devices$/,'listDevice',devices],
  ['POST',/^\/v1\/executor-devices$/,'registerDevice',devices],
  ['POST',/^\/v1\/executor-devices\/([^/]+)\/heartbeat$/,'heartbeatDevice',devices],
  ['POST',/^\/v1\/executor-devices\/([^/]+)\/revoke$/,'revokeDevice',devices],
  ['GET',/^\/v1\/rooms\/([^/]+)\/file-grants$/,'listFile',files],
  ['POST',/^\/v1\/rooms\/([^/]+)\/file-grants$/,'grantFile',files],
  ['POST',/^\/v1\/rooms\/([^/]+)\/file-grants\/([^/]+)\/revoke$/,'revokeFile',files],
  ['GET',/^\/v1\/rooms\/([^/]+)\/execution-runs$/,'listRun',runs],
  ['POST',/^\/v1\/rooms\/([^/]+)\/execution-runs$/,'startRun',runs],
  ['GET',/^\/v1\/rooms\/([^/]+)\/execution-runs\/([^/]+)$/,'getRun',runs],
  ['POST',/^\/v1\/rooms\/([^/]+)\/execution-runs\/([^/]+)\/stop$/,'stopRun',runs],
  ['POST',/^\/v1\/rooms\/([^/]+)\/execution-runs\/([^/]+)\/retry$/,'retryRun',runs],
  ['GET',/^\/v1\/rooms\/([^/]+)\/tool-grants$/,'listTool',tools],
  ['POST',/^\/v1\/rooms\/([^/]+)\/tool-grants$/,'requestTool',tools],
  ['POST',/^\/v1\/rooms\/([^/]+)\/tool-grants\/([^/]+)\/decision$/,'decideTool',tools],
  ['POST',/^\/v1\/rooms\/([^/]+)\/tool-grants\/([^/]+)\/consume$/,'consumeTool',tools],
  ['POST',/^\/v1\/rooms\/([^/]+)\/tool-grants\/([^/]+)\/accept$/,'acceptTool',tools]
]

export async function prdRequest(handler, client, ctx, params) {
  if (handler === budgets || handler === devices) return handler(client,ctx,params)
  const [room] = await authorize(client,ctx)
  if (ctx.body && room.closed_at) fail(409,'room_closed')
  if (ctx.item && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ctx.item)) fail(404,'item_not_found')
  return handler(client,ctx)
}
