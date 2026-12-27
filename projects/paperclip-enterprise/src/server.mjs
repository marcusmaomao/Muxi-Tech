import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runtimePool, verifyRuntime, withTenantTx } from './db/pool.mjs'
import { authenticate } from './auth.mjs'
import { canonical, fail, field, validDay } from './common.mjs'
import { idempotent } from './idempotency.mjs'
import { getOperation, getDiff, write } from './directory.mjs'
import { mockAdapters } from './adapters.mjs'
import { readRoom, readPlan, writePlan } from './rooms.mjs'
import { dispatchOrder, handoff, getTask } from './tasks.mjs'
import { quote, enqueueEvent, rejectSignature, runApprovalWorker } from './quotes.mjs'

const quoteRoutes = ['previewCase','freeze','submitApproval','cancelApproval','enqueueEvent']
const taskRoutes = ['dispatch','handoff','getTask']
const roomWrites = ['proposeRoom','confirmPlan','decideSeat']
const spec = JSON.parse(readFileSync(new URL('../contracts/openapi.json', import.meta.url)))
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods).filter(([, op]) =>
    ['previewDirectory','publishDirectory','getDiff','suspend','getOperation','getPlan','getRoom',
      ...taskRoutes,...roomWrites,...quoteRoutes].includes(op.operationId)
  ).map(([method, op]) => ({
    method: method.toUpperCase(), op, pattern: new RegExp('^' + path.replace(/\{[^}]+\}/g, '([^/]+)') + '$')
  })))

function timestamp(s) {
  return validDay(s.slice(0, 10)) &&
    /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(s.slice(10)) &&
    Number.isFinite(Date.parse(s))
}

async function input(req, op) {
  const task = taskRoutes.includes(op.operationId), room = roomWrites.includes(op.operationId)
  const limit = task || quoteRoutes.includes(op.operationId) ? 1048576 : room ? 262144 : 32768
  const chunks = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > limit) fail(422, 'body_too_large')
    chunks.push(part)
  }
  if (!size) {
    if (op.requestBody) fail(422, 'missing_body')
    return
  }
  let body
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    fail(task || room || quoteRoutes.includes(op.operationId) ? 422 : 400, 'invalid_json')
  }
  if (!op.requestBody || !body || typeof body !== 'object' || Array.isArray(body)) fail(422, 'invalid_body')
  const ref = op.requestBody.content['application/json'].schema.$ref
  const schema = spec.components.schemas[ref.split('/').at(-1)]
  if (Object.keys(body).length !== schema.required.length) fail(422, 'invalid_body')
  for (const name of schema.required) {
    const rule = schema.properties[name], value = body[name]
    if (!validInput(rule, value)) fail(422, 'invalid_' + name)
  }
  return body
}

function validInput(rule, value) {
  if (rule.type === 'object') return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === rule.required.length &&
    rule.required.every(name => validInput(rule.properties[name], value[name]))
  if (rule.type === 'array') return Array.isArray(value) && value.length >= rule.minItems &&
    value.length <= rule.maxItems && new Set(value).size === value.length &&
    value.every(item => validInput(rule.items, item))
  if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0')) return false
  return (!rule.maxLength || [...value].length <= rule.maxLength) &&
    (!rule.enum || rule.enum.includes(value)) && (rule.format !== 'date-time' || timestamp(value))
}

async function dispatch(req, pool, secret, trace_id, adapters) {
  const path = req.url.split('?')[0]
  if (req.method === 'GET' && path === '/healthz') {
    await input(req, {})
    await verifyRuntime(pool)
    return { status: 200, body: { status: 'ok', db: 'ok' } }
  }
  const route = routes.find(r => r.method === req.method && r.pattern.test(path))
  if (!route) fail(404, 'route_not_found')
  const { op, pattern } = route
  const auth = authenticate(req.headers.authorization, secret)
  if (!op.security.some(s => Object.hasOwn(s, auth.kind))) fail(403, 'forbidden')
  const isQuote = quoteRoutes.includes(op.operationId)
  let [,id,number] = pattern.exec(path)
  if (number) {
    try { id = decodeURIComponent(id) } catch { fail(422,'invalid_id') }
    if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) fail(422,'invalid_version')
    if (Number(number) > 2147483647) fail(404,'quote_not_found')
  }
  if (id && !field(id)) fail(422, 'invalid_id')
  const body = await input(req, op)
  for (const p of op.parameters) {
    if (p.in === 'header' && !field(req.headers[p.name.toLowerCase()])) fail(422, 'missing_or_invalid_header', p.name)
  }
  const ctx = { ...auth, trace_id, body, route: op.operationId, resource: id || body?.external_id || '',
    key: req.headers['idempotency-key'], match: id && body ? req.headers['if-match'] : undefined }
  if (number) Object.assign(ctx,{ business_no: id, version_no: Number(number), resource: JSON.stringify([id,number]) })
  const app = isQuote || req.method === 'GET' || ctx.route === 'dispatch' || roomWrites.includes(ctx.route)
  const roleKind = auth.kind === 'worker' ? 'job' : app ? 'app' : 'dir'
  const result = await withTenantTx(pool, { tenantId: auth.tenant_id, roleKind }, async client => {
    // Serialize directory, room and task writes per tenant, including preflight snapshots and revocation.
    if (body) await client.query('SELECT pg_advisory_xact_lock(709002,hashtext($1))', [auth.tenant_id])
    if (auth.kind === 'employee') {
      const active = await client.query('SELECT 1 FROM pcx.person WHERE person_id=$1 AND active', [auth.person_id])
      if (!active.rowCount) fail(403, 'inactive_employee')
    }
    if (ctx.route === 'enqueueEvent') {
      if (!await adapters.oa.verifyWebhookSignature(body,req.headers['x-oa-signature']))
        return rejectSignature(client,ctx)
      return idempotent(client,ctx,() => enqueueEvent(client,ctx))
    }
    if (ctx.route === 'previewCase') return quote(client,ctx)
    if (isQuote) return idempotent(client,ctx,() => quote(client,ctx))
    if (ctx.route === 'getTask') return getTask(client, ctx)
    if (ctx.route === 'dispatch') return idempotent(client, ctx, () => dispatchOrder(client, ctx))
    if (ctx.route === 'handoff') return idempotent(client, ctx, () => handoff(client, ctx))
    if (ctx.route === 'getRoom') return readRoom(client, ctx)
    if (ctx.route === 'getPlan') return readPlan(client, ctx)
    if (roomWrites.includes(ctx.route)) return idempotent(client, ctx, () => writePlan(client, ctx, adapters.paperclip))
    if (ctx.route === 'getOperation') return getOperation(client, ctx)
    if (ctx.route === 'getDiff') return getDiff(client, ctx)
    return idempotent(client, ctx, () => write(client, ctx))
  })
  if (result.status === 202 && ['submitApproval','cancelApproval','enqueueEvent'].includes(ctx.route)) {
    // The intent is committed. A failed delivery stays pending for the next sweep.
    try { await runApprovalWorker(pool,auth.tenant_id,adapters.oa,body.instance_ref) }
    catch (error) { console.error('OA delivery pending', trace_id, error.code) }
  }
  return result
}

export function createService(pool, secret, adapters = mockAdapters()) {
  return createServer(async (req, res) => {
    const trace_id = randomUUID()
    let result
    try {
      result = await dispatch(req, pool, secret, trace_id, adapters)
    } catch (error) {
      const status = error.status || 503
      const code = error.status ? error.code : 'dependency_unavailable'
      const reason = error.status ? error.message : 'Database unavailable'
      result = { status, body: { code, reason, trace_id, retryable: status === 503 } }
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json', ...result.headers })
    res.end(canonical(result.body))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = runtimePool()
  await verifyRuntime(pool)
  createService(pool).listen(Number(process.env.PORT || 3000))
}
