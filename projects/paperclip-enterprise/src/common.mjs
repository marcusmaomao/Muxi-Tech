import { createHash } from 'node:crypto'

export function fail(status, code, reason = code.replaceAll('_', ' ')) {
  throw Object.assign(new Error(reason), { status, code })
}

export function canonical(value) {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export function validDay(day) {
  return /^(?!0000)\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
}

export function field(v) {
  return typeof v === 'string' && v.length > 0 && [...v].length <= 256 && !v.includes('\0') && v.isWellFormed()
}

export const tenantPattern = /^[a-z][a-z0-9_]{0,31}$/
