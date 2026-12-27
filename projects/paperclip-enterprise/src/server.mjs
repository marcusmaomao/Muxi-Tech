import { governanceRequest, governanceRoutes } from './governance.mjs'
import { canManageStudio, studioRequest, studioRoutes } from './agent_studio.mjs'
import { prdRequest, prdRoutes } from './prd_targets.mjs'
import { workflowRequest, workflowRoutes } from './workflows.mjs'
import { solutionBundleRequest, validateBundleImport } from './solution_bundle.mjs'
import { serveStatic, workbench, onboardingReadiness } from './workbench.mjs'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runtimePool, verifyRuntime, withTenantTx } from './db/pool.mjs'
import { authenticate, hasRole } from './auth.mjs'
import { canonical, fail, field, validDay } from './common.mjs'
import { idempotent } from './idempotency.mjs'
import { getOperation, getDiff, requireDirectoryRole, write } from './directory.mjs'
import { bridgeRequest, groupScope, userMappings } from './feishu_bridge.mjs'
import { mockAdapters } from './adapters.mjs'
import { readRoom, readPlan, writePlan } from './rooms.mjs'
import { postMessage, listMessages, askQuestion, answerQuestion, needsYou, whiteboard } from './collab.mjs'
import { dispatchOrder, handoff, getTask } from './tasks.mjs'
import { quote, enqueueEvent, rejectSignature, runApprovalWorker } from './quotes.mjs'
import { registerQuote, reconcile, readReceipt, notify, auditTrace, checkTraceAccess, addCost, listCosts } from './actions.mjs'

const actionRoutes = ['registerQuote','reconcile','readReceipt']
const quoteRoutes = ['previewCase','freeze','submitApproval','cancelApproval','enqueueEvent']
const taskRoutes = ['dispatch','handoff','getTask']
const roomWrites = ['proposeRoom','confirmPlan','decideSeat']
const spec = JSON.parse(readFileSync(new URL('../contracts/openapi.json', import.meta.url)))
const routes = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods).filter(([, op]) =>
    ['previewDirectory','publishDirectory','getDiff','suspend','getOperation','getPlan','getRoom',
      ...taskRoutes,...roomWrites,...quoteRoutes,...actionRoutes].includes(op.operationId)
  ).map(([method, op]) => ({
    method: method.toUpperCase(), op, pattern: new RegExp('^' + path.replace(/\{[^}]+\}/g, '([^/]+)') + '$')
  })))

const readers = [{ employee: [] },{ worker: [] }]
function internal(method, pattern, operationId, security = readers, parameters = []) {
  routes.push({ method, pattern, op: { operationId,security,parameters,internal: true } })
}
internal('GET',/^\/v1\/internal\/audit-traces\/([^/]+)$/,'auditTrace')
internal('POST',/^\/v1\/internal\/cases\/([^/]+)\/versions\/([^/]+)\/notifications$/,'notify',
  [{ worker: [] }],[{ in: 'header', name: 'Idempotency-Key' }])
internal('GET',/^\/v1\/internal\/cost-ledger$/,'listCosts')
internal('POST',/^\/v1\/internal\/cost-ledger$/,'addCost')

internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/messages$/,'postMessage')
internal('GET',/^\/v1\/internal\/rooms\/([^/]+)\/messages$/,'listMessages')
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/questions$/,'askQuestion')
internal('POST',/^\/v1\/internal\/questions\/([^/]+)\/answer$/,'answerQuestion',[{ employee: [] }])
internal('GET',/^\/v1\/internal\/(?:inbox\/)?needs-you$/,'needsYou',[{ employee: [] }])

for (const [method,pattern,operationId] of governanceRoutes)
  routes.push({ method,pattern,op:{ operationId,security:readers,parameters:[],internal:true,governance:true } })

for (const [method,pattern,operationId] of studioRoutes)
  routes.push({ method,pattern,op:{ operationId,security:readers,parameters:[],internal:true,studio:true } })

const employees = [{ employee: [] }]
internal('GET',/^\/v1\/internal\/solution-bundle\/export$/,'exportBundle',employees)
internal('POST',/^\/v1\/internal\/solution-bundle\/import$/,'importBundle',employees)
internal('GET',/^\/v1\/internal\/solution-bundle\/logs$/,'listBundleLogs',employees)
internal('GET',/^\/v1\/internal\/onboarding\/readiness$/,'onboardingReadiness',employees)
for (const [method,pattern,operationId] of workflowRoutes)
  routes.push({ method,pattern,op:{ operationId,security:employees,parameters:[],internal:true,workflow:true } })
for (const [method,pattern,operationId,handler] of prdRoutes)
  routes.push({ method,pattern,op:{ operationId,security:employees,parameters:[],internal:true,prd:handler } })
routes.push({ ...routes.find(r => r.op.operationId === 'dispatch'),pattern:/^\/v1\/rooms\/([^/]+)\/tasks$/ })
internal('GET',/^\/v1\/internal\/feishu\/user-mappings$/,'getMappings',employees)
internal('PUT',/^\/v1\/internal\/feishu\/user-mappings$/,'putMapping',employees)
internal('GET',/^\/v1\/internal\/rooms\/([^/]+)\/whiteboard$/,'getWhiteboard')
internal('PUT',/^\/v1\/internal\/rooms\/([^/]+)\/whiteboard\/([^/]*)$/,'putWhiteboard',employees)
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/feishu-bridge\/pull-messages$/,'pullFeishuBridge',employees)
internal('GET',/^\/v1\/internal\/rooms\/([^/]+)\/feishu-bridge$/,'getFeishuBridge',employees)
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/feishu-bridge\/retry$/,'retryFeishuBridge',employees)
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/feishu-bridge\/reconcile$/,'reconcileFeishuBridge',employees)
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/feishu-bridge\/outbound$/,'outboundFeishuBridge')
internal('POST',/^\/v1\/internal\/rooms\/([^/]+)\/guests\/([^/]+)\/approve$/,'approveGuest',employees)
internal('POST',/^\/v1\/internal\/feishu\/events$/,'feishuEvent')

function timestamp(s) {
  return validDay(s.slice(0, 10)) &&
    /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(s.slice(10)) &&
    Number.isFinite(Date.parse(s))
}

async function input(req, op) {
  const task = taskRoutes.includes(op.operationId), room = roomWrites.includes(op.operationId)
  const limit = op.operationId === 'importBundle' ? 8 * 1024 * 1024 :
    task || quoteRoutes.includes(op.operationId) ? 1048576 : room ? 262144 : 32768
  const chunks = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > limit) fail(422, 'body_too_large')
    chunks.push(part)
  }
  if (op.operationId === 'putMapping' && !size) fail(400,'invalid_mapping')
  if (!size) {
    if ((op.studio || op.workflow) && req.method === 'PATCH') fail(400,'missing_body')
    if ((op.prd || op.studio || op.workflow) && req.method === 'POST') return {}
    if (['notify','pullFeishuBridge','retryFeishuBridge','reconcileFeishuBridge','approveGuest'].includes(op.operationId)) return {}
    if (op.requestBody || (op.internal && ['POST','PUT'].includes(req.method))) fail(422, 'missing_body')
    return
  }
  let body
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    fail(op.internal || actionRoutes.includes(op.operationId) || task || room || quoteRoutes.includes(op.operationId) ? 422 : 400, 'invalid_json')
  }
  if (op.internal && ['POST','PUT','PATCH'].includes(req.method)) {
    if (op.operationId === 'putMapping' && (!body || typeof body !== 'object' || Array.isArray(body)))
      fail(400,'invalid_mapping')
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        (op.operationId === 'notify' && Object.keys(body).length)) fail(422,'invalid_body')
    return body
  }
  if (!op.requestBody || !body || typeof body !== 'object' || Array.isArray(body)) fail(422, 'invalid_body')
  const ref = op.requestBody.content['application/json'].schema.$ref
  const schema = spec.components.schemas[ref.split('/').at(-1)]
  const estimates = op.operationId === 'dispatch' ? ['estimated_cost_fen','estimated_tokens'] : []
  if (Object.keys(body).filter(k => !estimates.includes(k)).length !== schema.required.length) fail(422, 'invalid_body')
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
  if ((req.method === 'POST' && (path.startsWith('/workbench/') || path === '/_demo/feishu/fault')) ||
      (req.method === 'GET' && path === '/_demo/rooms')) {
    const body = req.method === 'GET' ? {} : await input(req, { internal: true, requestBody: true })
    return workbench(req,path,pool,secret,adapters,body,callback => dispatch(callback,pool,secret,trace_id,adapters))
  }
  if (req.method === 'GET' && path === '/healthz') {
    await input(req, {})
    await verifyRuntime(pool)
    return { status: 200, body: { status: 'ok', db: 'ok' } }
  }
  const route = routes.find(r => r.method === req.method && r.pattern.test(path))
  if (!route) fail(404, 'route_not_found')
  const { op, pattern } = route
  const auth = authenticate(req.headers.authorization, secret)
  if (auth.kind === 'external_guest') fail(403,'external_guest_forbidden')
  if (!op.security.some(s => Object.hasOwn(s, auth.kind))) fail(403, 'forbidden')
  if (['previewDirectory','publishDirectory'].includes(op.operationId)) requireDirectoryRole(auth,op.operationId)
  if (auth.kind === 'employee' && ['listCosts','addCost'].includes(op.operationId) &&
      !hasRole(auth,'finance','tenant_admin') && !(op.operationId === 'listCosts' && hasRole(auth,'auditor')))
    fail(403,'forbidden')
  const isQuote = quoteRoutes.includes(op.operationId)
  let [,id,number] = pattern.exec(path)
  const item = op.prd ? number : undefined
  if (op.prd) number = undefined
  const guestId = op.operationId === 'approveGuest' ? number : undefined
  let item_key
  if (op.operationId === 'putWhiteboard') {
    try { item_key = decodeURIComponent(number) } catch { fail(422,'invalid_item_key') }
    number = undefined
  }
  if (guestId) number = undefined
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
  const bundle = ['exportBundle','importBundle','listBundleLogs'].includes(ctx.route)
  if (bundle && !canManageStudio(auth)) fail(403,'management_required')
  // Validate the whole document before acquiring a database connection or writing a log.
  if (ctx.route === 'importBundle') ctx.bundleImport = validateBundleImport(body)
  if (bundle || op.studio) {
    const hints = new URL(req.url,'http://localhost').searchParams.getAll('tenant_id')
    if ([...hints,body?.tenant_id,body?.bundle?.tenant_id].some(t => t !== undefined && t !== auth.tenant_id))
      fail(404,'resource_not_found')
  }
  if (item_key !== undefined) ctx.item_key = item_key
  if (guestId) ctx.guest_id = guestId
  if (roomWrites.includes(ctx.route)) {
    ctx.feishu = adapters.feishu
    const scope = req.headers['x-feishu-group-scope']
    if (scope !== undefined && ctx.route !== 'decideSeat') ctx.group_scope = groupScope(scope)
  }
  if (number) Object.assign(ctx,{ business_no: id, version_no: Number(number), resource: JSON.stringify([id,number]) })
  if (ctx.route === 'registerQuote') return registerQuote(pool,ctx,adapters)
  const app = op.internal || isQuote || req.method === 'GET' || ctx.route === 'dispatch' || roomWrites.includes(ctx.route)
  // These two outbound handlers must atomically write the event ledger. Job
  // credentials remain SELECT-only on R10 tables, including for worker callers.
  const writesBoundary = ['outboundFeishuBridge','previewBoundary'].includes(ctx.route)
  const roleKind = auth.kind === 'worker' && !writesBoundary ? 'job' : app ? 'app' : 'dir'
  const tenantId = auth.tenant_id
  async function checkEmployee(client) {
    const active = await client.query('SELECT 1 FROM pcx.person WHERE person_id=$1 AND active', [auth.person_id])
    if (!active.rowCount) fail(403, 'inactive_employee')
  }
  if (ctx.route === 'auditTrace') {
    const { result,link } = await withTenantTx(pool,{ tenantId,roleKind: 'audit' },client => auditTrace(client,ctx))
    // The audit role cannot read room membership. Release it before checking the caller's live access.
    if (auth.kind === 'employee') await withTenantTx(pool,{ tenantId,roleKind },async client => {
      await checkEmployee(client)
      if (link) await checkTraceAccess(client,ctx,link)
    })
    if (!result) fail(404,'trace_not_found')
    return result
  }
  const result = await withTenantTx(pool, { tenantId, roleKind }, async client => {
    // Serialize directory, room and task writes per tenant, including preflight snapshots and revocation.
    if (body || req.method === 'DELETE' || ctx.route === 'exportBundle')
      await client.query('SELECT pg_advisory_xact_lock(709002,hashtext($1))', [auth.tenant_id])
    if (auth.kind === 'employee') await checkEmployee(client)
    if (bundle) return solutionBundleRequest(client,ctx)
    if (ctx.route === 'onboardingReadiness') return onboardingReadiness(client,ctx)
    if (op.workflow) return workflowRequest(client,{ ...ctx,resource:id ?? '' },new URL(req.url,'http://localhost').searchParams)
    if (op.governance) return governanceRequest(client,ctx,new URL(req.url,'http://localhost').searchParams)
    if (op.studio) return studioRequest(client,{ ...ctx,resource:id ?? '' },adapters.cnIm)
    if (op.prd) return prdRequest(op.prd,client,{ ...ctx,item },new URL(req.url,'http://localhost').searchParams)
    if (ctx.route === 'getMappings' || ctx.route === 'putMapping') return userMappings(client,ctx)
    if (ctx.route === 'getWhiteboard' || ctx.route === 'putWhiteboard') return whiteboard(client,ctx)
    if (ctx.route.endsWith('FeishuBridge') || ['feishuEvent','approveGuest'].includes(ctx.route))
      return bridgeRequest(client,ctx,adapters.feishu)
    if (ctx.route === 'postMessage') return postMessage(client,ctx)
    if (ctx.route === 'listMessages') return listMessages(client,ctx,new URL(req.url,'http://localhost').searchParams)
    if (ctx.route === 'askQuestion') return askQuestion(client,ctx)
    if (ctx.route === 'answerQuestion') return answerQuestion(client,ctx)
    if (ctx.route === 'needsYou') return needsYou(client,ctx)
    if (ctx.route === 'readReceipt') return readReceipt(client,ctx)
    if (ctx.route === 'reconcile') return idempotent(client,ctx,() => reconcile(client,ctx,adapters.ledger))
    if (ctx.route === 'notify') return idempotent(client,ctx,() => notify(client,ctx,adapters.ledger))
    if (ctx.route === 'addCost') return addCost(client,ctx)
    if (ctx.route === 'listCosts') return listCosts(client,new URL(req.url,'http://localhost').searchParams)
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
    if (serveStatic(req,res)) return
    const trace_id = randomUUID()
    let result
    try {
      result = await dispatch(req, pool, secret, trace_id, adapters)
    } catch (error) {
      const status = error.status || 503
      const code = error.status ? error.code : 'dependency_unavailable'
      const reason = error.status ? error.message : 'Database unavailable'
      const bindingError = ['SKILL_NOT_REGISTERED','TOOL_NOT_BOUND_TO_SKILL'].includes(code)
      result = { status, body: { code, ...(bindingError && { error:code }), reason, trace_id, retryable: status === 503 } }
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
