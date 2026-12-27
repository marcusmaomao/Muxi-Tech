import { digest, field, validDay } from './common.mjs'

const columns = {
  org_unit: 'parent_id name status',
  person: 'issuer subject display_name primary_unit_id status',
  assignment: 'person_id unit_id role_code valid_from valid_to is_primary'
}
const principal = p => JSON.stringify([p.issuer, p.subject])
const grant = a => JSON.stringify([a.person_id, a.unit_id, a.role_code, a.valid_from])

export async function snapshot(client) {
  const units = (await client.query('SELECT unit_id,parent_id,name FROM pcx.org_unit ORDER BY unit_id')).rows
  const people = (await client.query('SELECT person_id,issuer,subject,active FROM pcx.person ORDER BY person_id')).rows
  const jobs = (await client.query(`SELECT person_id,unit_id,role_code,
    to_char(valid_from AT TIME ZONE 'UTC','YYYY-MM-DD') AS valid_from,
    to_char((valid_to AT TIME ZONE 'UTC') - interval '1 day','YYYY-MM-DD') AS valid_to,
    valid_from::text AS start_time,valid_to::text AS end_time,
    (valid_from AT TIME ZONE 'UTC')::time = time '00:00' AND
    (valid_to IS NULL OR (valid_to AT TIME ZONE 'UTC')::time = time '00:00') AS whole_days
    FROM pcx.assignment ORDER BY person_id,unit_id,role_code,valid_from`)).rows
  return { units, people, jobs }
}

export function preflight(data, tenant, source, baseline, day) {
  const issues = [], diff = { units: [], people: [], jobs: [], baseline: digest(baseline), day }
  const summary = { changed: 0, added: 0, disabled: 0, privilege_increases: 0, impacted_refs: [] }
  const tables = {}
  if (data?.complete === false)
    issues.push({ entity: 'manifest', row: 1, code: 'missing_page', reason: 'Incomplete directory' })
  for (const [entity, extra] of Object.entries(columns)) {
    const rows = data?.[entity]
    const map = tables[entity] = new Map()
    const keys = ('tenant_id source external_id ' + extra).split(' ')
    if (!Array.isArray(rows) || !rows.length) {
      issues.push({ entity, row: 1, code: 'empty_table', reason: 'Missing or empty table' })
      continue
    }
    rows.forEach((r, i) => {
      const error = (code, reason) => issues.push({ entity, row: i + 2, code, reason })
      if (!r || Object.keys(r).length !== keys.length || keys.some(k =>
        !(r[k] === '' && ['parent_id','valid_to'].includes(k)) &&
        (!field(r[k]) || r[k].trim() !== r[k]))) return error('invalid_columns', 'Check fields and whitespace')
      if (r.tenant_id !== tenant) error('mixed_tenant', 'Tenant mismatch')
      if (r.source !== source) error('mixed_source', 'Source mismatch')
      if (map.has(r.external_id)) return error('duplicate_id', 'Repeated external ID')
      if (entity !== 'assignment' && !['active','disabled'].includes(r.status))
        error('invalid_status', 'Unknown status')
      map.set(r.external_id, { ...r, error })
    })
  }
  const { org_unit: units, person: people, assignment: jobs } = tables
  const available = new Map()
  const oldUnits = new Map(baseline.units.map(u => [u.unit_id, u]))
  const oldPeople = new Map(baseline.people.map(p => [p.person_id, p]))
  const oldJobs = new Map(baseline.jobs.filter(a => a.whole_days).map(a => [grant(a), a]))
  const identities = new Map(baseline.people.map(p => [principal(p), p.person_id]))
  function impact(type, id, old) {
    summary[old ? 'changed' : 'added']++
    const ref = [...(type + ':' + id)].slice(0, 256).join('')
    if (summary.impacted_refs.length < 100 && !summary.impacted_refs.includes(ref)) summary.impacted_refs.push(ref)
  }
  for (const [id, unit] of units) {
    let node = id, active = true
    const path = new Set()
    while (node && !available.has(node)) {
      if (path.has(node)) {
        unit.error('org_cycle', 'Circular reporting')
        active = false
        break
      }
      const current = units.get(node)
      if (!current) {
        unit.error('missing_parent', 'Unknown parent unit')
        active = false
        break
      }
      path.add(node)
      active &&= current.status === 'active'
      node = current.parent_id
    }
    if (node) active &&= available.get(node) === true
    available.set(id, active)
    const old = oldUnits.get(id)
    if (!old || old.name !== unit.name || old.parent_id !== (unit.parent_id || null)) impact('unit', id, old)
    diff.units.push({ id, parent: unit.parent_id || null, name: unit.name })
  }
  for (const [id, p] of people) {
    const key = principal(p), old = oldPeople.get(id)
    if (identities.has(key) && identities.get(key) !== id)
      p.error('duplicate_principal', 'Login already assigned')
    identities.set(key, id)
    if (old && principal(old) !== key) p.error('identity_conflict', 'Login remapping requires review')
    if (!units.has(p.primary_unit_id)) p.error('missing_unit', 'Unknown primary unit')
    const active = p.status === 'active' && old?.active !== false
    if (!active) summary.disabled++
    if (!old || active !== old.active) impact('person', id, old)
    diff.people.push({ id, issuer: p.issuer, subject: p.subject, active })
  }
  const primary = new Set(), seen = new Set()
  for (const [id, a] of jobs) {
    const p = people.get(a.person_id)
    if (!p || !units.has(a.unit_id)) a.error('missing_reference', 'Unknown person or unit')
    if (!validDay(a.valid_from) || (a.valid_to && !validDay(a.valid_to))) a.error('invalid_date', 'Expected calendar date')
    else if (a.valid_to && a.valid_to <= a.valid_from) a.error('reverse_tenure', 'End must follow start')
    if (!['0','1'].includes(a.is_primary)) a.error('invalid_primary', 'Expected 0 or 1')
    const key = grant(a)
    if (seen.has(key)) a.error('duplicate_grant', 'Repeated assignment key')
    seen.add(key)
    if (p?.status !== 'active' || oldPeople.get(a.person_id)?.active === false ||
        !available.get(a.unit_id) || !available.get(p.primary_unit_id) ||
        day < a.valid_from || (a.valid_to && day > a.valid_to)) continue
    if (a.is_primary === '1') {
      if (primary.has(a.person_id) || p.primary_unit_id !== a.unit_id)
        a.error('primary_conflict', 'Conflicting primary assignment')
      primary.add(a.person_id)
    }
    const old = oldJobs.get(key)
    if (!old || old.valid_to !== (a.valid_to || null)) {
      impact('assignment', id, old)
      if (!['review','propose','employee'].includes(a.role_code)) summary.privilege_increases++
    }
    diff.jobs.push(id)
  }
  return { issues, summary, diff }
}
