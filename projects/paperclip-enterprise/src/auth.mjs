import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto'
import { fail, field, tenantPattern } from './common.mjs'

const fallback = randomBytes(32)
function signature(data, secret) {
  return createHmac('sha256', secret || process.env.PCX_AUTH_SECRET || fallback)
    .update(data).digest('base64url')
}

export function issueTestToken(claims, secret) {
  const data = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return data + '.' + signature(data, secret)
}

export function authenticate(header, secret) {
  const match = /^Bearer ([\w-]+)\.([\w-]{43})$/i.exec(header)
  if (!match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(match[1], secret))))
    fail(401, 'invalid_token')
  let claims
  try {
    claims = JSON.parse(Buffer.from(match[1], 'base64url').toString())
  } catch {
    fail(401, 'invalid_token')
  }
  if (!field(claims?.tenant_id) || !tenantPattern.test(claims.tenant_id)) fail(401, 'invalid_token')
  const { kind, person_id, worker_id, roles } = claims
  if (kind === 'external_guest' || claims.role === 'external_guest' ||
      (Array.isArray(roles) && roles.includes('external_guest'))) {
    const id = claims.guest_id ?? person_id ?? worker_id
    if (!field(id)) fail(401, 'invalid_token')
    return { ...claims, kind: 'external_guest', actor: 'external_guest:' + id }
  }
  const employee = kind === 'employee' && field(person_id) && Array.isArray(roles) && roles.every(field)
  if (!employee && !(kind === 'worker' && field(worker_id))) fail(401, 'invalid_token')
  return { ...claims, actor: kind + ':' + (employee ? person_id : worker_id) }
}

export function hasRole(auth, ...roles) {
  return auth.kind === 'employee' && roles.some(role => auth.roles.includes(role))
}
