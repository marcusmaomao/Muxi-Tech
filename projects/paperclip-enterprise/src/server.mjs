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

const roomWrites = ['proposeRoom','confirmPlan','decideSeat']
const spec = JSON.parse(readFileSync(new URL('../contracts/openapi.json', import.meta.url)))
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods).filter(([, op]) =>
    ['previewDirectory','publishDirectory','getDiff','suspend','getOperation','getPlan','getRoom',...roomWrites].includes(op.operationId)
  ).map(([method, op]) => ({
    method: method.toUpperCase(), op, pattern: new RegExp('^' + path.replace(/\{[^}]+\}/, '([^/]+)') + '$')
  })))

function timestamp(s) {
  return validDay(s.slice(0, 10)) &&
    /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(s.slice(10)) &&
    Number.isFinite(Date.parse(s))
}

async function input(req, op) {
  const chunks = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > (roomWrites.includes(op.operationId) ? 262144 : 32768)) fail(422, 'body_too_large')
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
    fail(roomWrites.includes(op.operationId) ? 422 : 400, 'invalid_json')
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
  const id = pattern.exec(path)[1]
  if (id && !field(id)) fail(422, 'invalid_id')
  const body = await input(req, op)
  for (const p of op.parameters) {
    if (p.in === 'header' && !field(req.headers[p.name.toLowerCase()])) fail(422, 'missing_or_invalid_header', p.name)
  }
  const ctx = { ...auth, trace_id, body, route: op.operationId, resource: id || body?.external_id || '',
    key: req.headers['idempotency-key'], match: id && body ? req.headers['if-match'] : undefined }
  const roleKind = auth.kind === 'worker' ? 'job' : (req.method === 'GET' || roomWrites.includes(ctx.route)) ? 'app' : 'dir'
  return withTenantTx(pool, { tenantId: auth.tenant_id, roleKind }, async client => {
    // Serialize directory and room writes per tenant, including preflight snapshots and revocation.
    if (body) await client.query('SELECT pg_advisory_xact_lock(709002,hashtext($1))', [auth.tenant_id])
    if (auth.kind === 'employee') {
      const active = await client.query('SELECT 1 FROM pcx.person WHERE person_id=$1 AND active', [auth.person_id])
      if (!active.rowCount) fail(403, 'inactive_employee')
    }
    if (ctx.route === 'getRoom') return readRoom(client, ctx)
    if (ctx.route === 'getPlan') return readPlan(client, ctx)
    if (roomWrites.includes(ctx.route)) return idempotent(client, ctx, () => writePlan(client, ctx, adapters.paperclip))
    if (ctx.route === 'getOperation') return getOperation(client, ctx)
    if (ctx.route === 'getDiff') return getDiff(client, ctx)
    return idempotent(client, ctx, () => write(client, ctx))
  })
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
