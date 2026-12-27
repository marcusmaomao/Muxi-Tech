import { readFileSync } from 'node:fs'

export function sample(tenant = 't1') {
  const data = {}
  for (const table of ['org_unit','person','assignment']) {
    const [header,...rows] = readFileSync(new URL('../contracts/directory/' + table + '.csv', import.meta.url),
      'utf8').trim().split(/\r?\n/)
    data[table] = rows.map(line => {
      const values = line.split(',')
      values[0] = tenant
      return Object.fromEntries(header.split(',').map((k,i) => [k,values[i]]))
    })
  }
  return data
}

export const invalid = [
  ['org_cycle', d => d.org_unit[0].parent_id = 'SA'],
  ['missing_parent', d => d.org_unit[1].parent_id = 'absent'],
  ['duplicate_id', d => d.org_unit[1].external_id = 'HQ'],
  ['duplicate_id', d => d.person[1].external_id = 'U01'],
  ['duplicate_principal', d => d.person[1].subject = 'sub01'],
  ['mixed_tenant', d => d.person[1].tenant_id = 't_beta'],
  ['reverse_tenure', d => d.assignment[1].valid_to = '1999-01-01'],
  ['reverse_tenure', d => d.assignment[1].valid_to = '2000-01-01'],
  ['primary_conflict', d => d.assignment[2].is_primary = '1']
]
