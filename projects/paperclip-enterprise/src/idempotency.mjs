import { digest, fail } from './common.mjs'

export async function checkIdempotency(client, ctx) {
  const { tenant_id, actor, route, resource, key, body, match } = ctx
  const scope = [tenant_id, actor, route, resource, key]
  // A completed action replays by body even if the caller refreshed its receipt ETag.
  const hash = digest(['registerQuote','reconcile'].includes(route) ? { body } : { body, match, group_scope: ctx.group_scope })
  // Transaction lock covers the initial miss as well as an existing key.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(scope)])
  const { rows: [saved] } = await client.query(`SELECT * FROM pcx.idempotency_record
    WHERE (tenant_id,actor_ref,route_key,resource_key,idempotency_key)=($1,$2,$3,$4,$5)`, scope)
  if (saved) {
    if (hash !== saved.request_hash) fail(409, 'idempotency_conflict')
    return { cached: { status: saved.status_code, headers: saved.response_headers, body: saved.response_body } }
  }
  return { scope, hash }
}

export async function idempotent(client, ctx, execute) {
  const request = await checkIdempotency(client, ctx)
  if (request.cached) return request.cached
  const result = await execute()
  // A policy or quota refusal commits its audit event without reserving the dispatch key.
  if (result.status === 402 || result.status === 403 ||
      (result.status === 409 && result.body.code === 'CHECKPOINT_REQUIRED')) return result
  return saveResponse(client, request, result)
}

export async function saveResponse(client, { scope, hash }, result) {
  await client.query(`INSERT INTO pcx.idempotency_record
    (tenant_id,actor_ref,route_key,resource_key,idempotency_key,request_hash,status_code,response_headers,response_body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...scope, hash, result.status, result.headers, result.body])
  return result
}
