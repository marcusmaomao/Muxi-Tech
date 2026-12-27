// Run only against an isolated demo database after provisioning both tenants.
import pg from 'pg'
import { pathToFileURL } from 'node:url'
import { sample } from '../tests/sample.mjs'
import { runtimePool, tenantRole, withTenantTx } from '../src/db/pool.mjs'
import { registerManifest } from '../src/db/register.mjs'

export async function prepareDemo(admin, pool) {
  for (const tenantId of ['t_alpha','t_beta']) {
    const data = sample(tenantId)
    // Four distinct humans: applicant/reviewer, sales, finance and room initiator.
    data.person[3].status = 'active'
    data.assignment = data.assignment.filter(a => a.external_id !== 'J02')
    data.assignment[0].role_code = 'review'
    for (const a of data.assignment) {
      a.valid_from = '2000-01-01'
      a.valid_to = ''
    }
    await withTenantTx(pool, { tenantId, roleKind: 'dir' }, async c => {
      for (const p of data.person) {
        await c.query(`INSERT INTO pcx.person(tenant_id,person_id,issuer,subject)
          VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenantId,p.external_id,p.issuer,p.subject])
        await c.query("INSERT INTO pcx.project_member VALUES ($1,'P-09',$2) ON CONFLICT DO NOTHING",
          [tenantId,p.external_id])
      }
      for (const id of ['worker-1','worker-2'])
        await c.query("INSERT INTO pcx.agent_binding VALUES ($1,$2,'U01',$2) ON CONFLICT DO NOTHING",[tenantId,id])
      const ref = 'demo-s6-' + tenantId
      const existing = await c.query('SELECT 1 FROM pcx.registered_manifest WHERE tenant_id=$1 AND manifest_ref=$2',
        [tenantId,ref])
      if (!existing.rowCount) await registerManifest(c,tenantId,ref,data)
    })
    // Only the demo database accepts browser drafts. Normal S4 grants stay sealed.
    await admin.query(`GRANT INSERT(tenant_id,business_no,version_no,room_id,applicant,sales_id,finance_id,
      price_fen,cost_fen,customer_ref,recipient_ref,tax_basis,attachment_versions,policy_version,valid_until),
      UPDATE(room_id,sales_id,finance_id,price_fen,cost_fen,valid_until)
      ON pcx.quote_draft TO ${tenantRole(tenantId,'app')}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const admin = new pg.Client({ connectionString: process.env.PCX_ADMIN_DATABASE_URL })
  const pool = runtimePool()
  await admin.connect()
  try { await prepareDemo(admin,pool) }
  finally { await pool.end(); await admin.end() }
}
