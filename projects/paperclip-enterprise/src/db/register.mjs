import { digest, field } from '../common.mjs'

export async function registerManifest(client, tenantId, reference, content) {
  if (!field(reference) || !content || typeof content !== 'object' || Array.isArray(content))
    throw new Error('Expected reference and directory object')
  await client.query(`INSERT INTO pcx.registered_manifest(tenant_id,manifest_ref,content,sha256)
    VALUES ($1,$2,$3,$4)`, [tenantId, reference, content, digest(content)])
}
