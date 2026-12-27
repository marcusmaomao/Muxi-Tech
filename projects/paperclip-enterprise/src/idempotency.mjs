import { digest, fail } from './common.mjs'

export async function idempotent(client, ctx, execute) {
  const { tenant_id, actor, route, resource, key, body, match } = ctx
  const scope = [tenant_id, actor, route, resource, key]
  const hash = digest({ body, match })
  // Transaction lock covers the initial miss as well as an existing key.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(scope)])
  const { rows: [saved] } = await client.query(`SELECT * FROM pcx.idempotency_record
    WHERE (tenant_id,actor_ref,route_key,resource_key,idempotency_key)=($1,$2,$3,$4,$5)`, scope)
  if (saved) {
    if (hash !== saved.request_hash) fail(409, 'idempotency_conflict')
    return { status: saved.status_code, headers: saved.response_headers, body: saved.response_body }
  }
  const result = await execute()
  await client.query(`INSERT INTO pcx.idempotency_record
    (tenant_id,actor_ref,route_key,resource_key,idempotency_key,request_hash,status_code,response_headers,response_body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...scope, hash, result.status, result.headers, result.body])
  return result
}
