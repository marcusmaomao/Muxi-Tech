import { randomUUID } from 'node:crypto'
import { hasRole } from './auth.mjs'
import { digest, fail } from './common.mjs'
import { preflight, snapshot } from './preflight.mjs'

const etag = data => '"' + digest(data) + '"'
const today = () => new Date().toISOString().slice(0, 10)
const read = (body, tag) => ({ status: 200, headers: { ETag: tag }, body })

function operation({ operation_id, trace_id, status, resource_ref }) {
  return { operation_id, read_path: '/v1/operations/' + operation_id, trace_id, status, resource_ref }
}

export async function getOperation(client, ctx) {
  const { rows: [row] } = await client.query(`SELECT * FROM pcx.operation WHERE operation_id=$1
    AND (visibility_scope='tenant' OR (visibility_scope='actor' AND actor_ref=$2))`, [ctx.resource, ctx.actor])
  if (!row) fail(404, 'operation_not_found')
  return read(operation(row), etag(operation(row)))
}

export async function write(client, ctx) {
  let ref, outcome = 'succeeded'
  if (ctx.route === 'previewDirectory') ref = await preview(client, ctx)
  else if (ctx.route === 'publishDirectory') ref = await publish(client, ctx)
  else {
    outcome = await suspend(client, ctx)
    ref = 'suspension/' + outcome + '/' + digest(ctx.body)
  }
  return recordOperation(client, ctx, ref, 'succeeded', outcome,
    { review_ref: ctx.body.review_ref, event_id: ctx.body.event_id })
}

export async function recordOperation(client, ctx, ref, status, outcome, evidence) {
  const { tenant_id, actor, trace_id, route } = ctx
  const id = randomUUID()
  const { rows: [row] } = await client.query(`INSERT INTO pcx.operation
    (tenant_id,operation_id,trace_id,status,resource_ref,actor_ref)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [tenant_id, id, trace_id, status, ref, actor])
  await client.query(`INSERT INTO pcx.audit_log
    (tenant_id,event_id,actor_ref,operation,object_ref,outcome,evidence_ref)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [tenant_id, id, actor, route, ref, outcome,
    JSON.stringify({ trace_id, ...evidence })])
  return { status: 202, headers: { 'Content-Type': 'application/json' }, body: operation(row) }
}

async function preview(client, { tenant_id, person_id, body }) {
  const { manifest_ref, source, source_version, mode } = body
  if (/^[a-z][a-z0-9+.-]*:|^[/\\]|[\s\\]/i.test(manifest_ref)) fail(422, 'invalid_manifest_ref')
  const { rows: [manifest] } = await client.query(
    'SELECT content,sha256 FROM pcx.registered_manifest WHERE manifest_ref=$1', [manifest_ref])
  if (!manifest || digest(manifest.content) !== manifest.sha256) fail(422, 'invalid_manifest')
  const { issues, summary, diff } = preflight(manifest.content, tenant_id, source, await snapshot(client), today())
  const id = randomUUID()
  summary.diff_digest = digest({ id, body, sha256: manifest.sha256, diff, issues })
  await client.query(`INSERT INTO pcx.directory_import_batch
    (tenant_id,batch_id,source,source_version,mode,manifest_ref,manifest_payload,initiator_person_id,
     status,etag,publishable,summary,diff,issues,requires_independent_approval)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [tenant_id, id, source, source_version, mode, manifest_ref, JSON.stringify(manifest.content), person_id,
      issues.length ? 'blocked' : 'ready', etag(summary), !issues.length, summary, diff,
      JSON.stringify(issues), summary.privilege_increases > 0])
  return id
}

async function batch(client, id, lock = false) {
  const { rows: [row] } = await client.query(
    'SELECT * FROM pcx.directory_import_batch WHERE batch_id=$1' + (lock ? ' FOR UPDATE' : ''), [id])
  if (!row) fail(404, 'batch_not_found')
  return row
}

export function requireDirectoryRole(ctx, route) {
  if (hasRole(ctx,'directory_admin','tenant_admin')) return
  if (route === 'publishDirectory' && hasRole(ctx,'admin','directory_approver','approver')) return
  fail(403,'forbidden')
}

export async function getDiff(client, ctx) {
  const { batch_id, source_version, summary, issues, etag } = await batch(client, ctx.resource)
  requireDirectoryRole(ctx,ctx.route)
  const blocking_errors = [...new Set(issues.map(i => JSON.stringify(i)))].slice(0, 100)
  return read({ batch_id, source_version, ...summary, blocking_errors }, etag)
}

async function publish(client, ctx) {
  const { person_id, tenant_id, body, resource } = ctx
  const b = await batch(client, resource, true)
  if (ctx.match !== b.etag) fail(412, 'stale_etag')
  if (b.status === 'published') fail(409, 'already_published')
  if (!b.publishable) fail(422, 'blocked_batch')
  if (body.diff_digest !== b.summary.diff_digest) fail(412, 'stale_digest')
  if (b.requires_independent_approval && person_id === b.initiator_person_id)
    fail(403, 'independent_approval_required')
  if (b.diff.day !== today() || b.diff.baseline !== digest(await snapshot(client))) fail(409, 'directory_changed')
  const { rows: [previous] } = await client.query(`SELECT source_version FROM pcx.directory_import_batch
    WHERE source=$1 AND status='published' ORDER BY published_at DESC LIMIT 1`, [b.source])
  if (previous && previous.source_version.localeCompare(b.source_version, 'en', { numeric: true }) >= 0)
    fail(409, 'stale_source_version')

  // A single statement lets PostgreSQL check parent FKs after all units exist.
  await client.query(`INSERT INTO pcx.org_unit (tenant_id,unit_id,parent_id,name)
    SELECT $1,id,parent,name FROM jsonb_to_recordset($2) AS u(id text,parent text,name text)
    ON CONFLICT (tenant_id,unit_id) DO UPDATE SET parent_id=excluded.parent_id,name=excluded.name`,
    [tenant_id, JSON.stringify(b.diff.units)])
  await client.query(`INSERT INTO pcx.person (tenant_id,person_id,issuer,subject,active)
    SELECT $1,id,issuer,subject,active FROM jsonb_to_recordset($2) AS p(id text,issuer text,subject text,active boolean)
    ON CONFLICT (tenant_id,person_id) DO UPDATE SET active=pcx.person.active AND excluded.active`,
    [tenant_id, JSON.stringify(b.diff.people)])
  const selected = new Set(b.diff.jobs)
  const grants = b.manifest_payload.assignment.filter(a => selected.has(a.external_id))
  await client.query(`INSERT INTO pcx.assignment (tenant_id,person_id,unit_id,role_code,valid_from,valid_to)
    SELECT $1,person_id,unit_id,role_code,valid_from::date::timestamp AT TIME ZONE 'UTC',
      (nullif(valid_to,'')::date + 1)::timestamp AT TIME ZONE 'UTC'
    FROM jsonb_to_recordset($2) AS a(person_id text,unit_id text,role_code text,valid_from text,valid_to text)
    ON CONFLICT (tenant_id,person_id,unit_id,role_code,valid_from) DO UPDATE SET valid_to=excluded.valid_to`,
    [tenant_id, JSON.stringify(grants)])
  await client.query(`UPDATE pcx.directory_import_batch SET status='published',publishable=false,
    published_by=$1,published_at=clock_timestamp(),updated_at=clock_timestamp(),etag=$2 WHERE batch_id=$3`,
    [person_id, etag([b.etag, person_id, body]), resource])
  return resource
}

async function suspend(client, { tenant_id, body }) {
  const { external_id, effective_at, event_id, source } = body
  const person = await client.query('SELECT 1 FROM pcx.person WHERE person_id=$1', [external_id])
  if (!person.rowCount) fail(404, 'person_not_found')
  const version = event_id.match(/^(?:[a-z_]+-?)?(\d{1,19})$/i)?.[1]
  const order = version && BigInt(version) <= 9223372036854775807n ? version : '-1'
  const result = await client.query(`INSERT INTO pcx.suspension_version AS old
    (tenant_id,person_id,source_version,occurred_at,event_order,reason,status)
    VALUES ($1,$2,$3,$4,$5,$6,'suspended')
    ON CONFLICT (tenant_id,person_id) DO UPDATE SET source_version=excluded.source_version,
      occurred_at=excluded.occurred_at,event_order=excluded.event_order,reason=excluded.reason,updated_at=now()
    WHERE excluded.occurred_at >= old.occurred_at AND (excluded.event_order=-1 OR old.event_order=-1 OR excluded.event_order >= old.event_order)
      AND (excluded.occurred_at,excluded.event_order) > (old.occurred_at,old.event_order)`,
    [tenant_id, external_id, event_id, effective_at, order, source])
  if (!result.rowCount) return 'ignored'
  await client.query('UPDATE pcx.person SET active=false WHERE person_id=$1', [external_id])
  return 'applied'
}
