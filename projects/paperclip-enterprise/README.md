# Paperclip 企业协作中控台 · PCX-S6

Slice 1 implements the five directory and operation endpoints numbered 1–4 and 18 in the frozen [OpenAPI contract](contracts/openapi.json). Slice 2 adds room planning, confirmation, consent and room reads at endpoints 5–8 and 19. Run commands from this directory with Node.js 22 or 24.

## Database and simulation boundary

PostgreSQL 16 is real. The HTTP service checks that its login is `pcx_runtime` with `NOSUPERUSER NOBYPASSRLS NOINHERIT`. A transaction selects a tenant role and sets `app.tenant_id` locally. The 15 DevKit tables enforce role-based RLS. All ten S1–S3 tables additionally require the matching tenant setting. Never give end users runtime credentials. The service is trusted to choose the role from the verified token.

Paperclip, OA and the external ledger are fault-injectable mock adapters in [src/adapters.mjs](src/adapters.mjs). Pass a callback that throws to `mockAdapters` to simulate a failure. These routes make no external calls. Signed test tokens simulate employee login and worker authentication, including the worker mTLS boundary. This slice provides no production authentication, live HR sync or external approvals.

## Local setup

Use an isolated PostgreSQL 16 cluster. Set `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and `PGPASSWORD` for the migration owner. Use an existing database. The migration account must be able to create and grant roles. For the verification commands use a disposable cluster with a PostgreSQL administrator, no pre-existing test roles and permission to create databases. Roles are cluster-wide. Run verification before provisioning your development login.

```sh
npm ci
export PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=postgres PGUSER=postgres
# Supply PGPASSWORD through the environment.
export PYTHON_BIN=python3
"$PYTHON_BIN" -m pip install 'jsonschema>=4,<5'
node --test tests/offline.test.mjs
npm run baseline:check
npm run test:db
npm run test:api
npm run test:e2e
```

The baseline requires `psql` on PATH and Python 3.10+ with jsonschema 4.x. It hashes the frozen files, runs the DevKit checks and executes the two frozen SQL files in a temporary database. Each Node suite creates and drops a separate database and its own test roles. The API tests use the Python validator against every OpenAPI response.

```sh
export PCX_TENANT=t_alpha PORT=3000
export PCX_RUNTIME_PASSWORD="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export PCX_AUTH_SECRET="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
npm run db:migrate
unset PCX_ADMIN_DATABASE_URL PGUSER PGPASSWORD
npm start
```

Keep the generated credentials for subsequent use. Check `GET /healthz` on the configured port. Environment options follow.

| Variable | Use |
| --- | --- |
| `PCX_ADMIN_DATABASE_URL` | Optional PostgreSQL URI overriding admin PG settings for migration and verification. |
| `PCX_APP_DATABASE_URL` | Optional separate PostgreSQL URI for the `pcx_runtime` login. Otherwise the server uses the PG host, port and database with `PCX_RUNTIME_PASSWORD`. Set runtime connection values separately if the admin URI points elsewhere. |
| `PCX_RUNTIME_PASSWORD` | Provision the login during migration. Existing passwords are preserved. |
| `PCX_TENANT` | Optional tenant to provision. Use lowercase letters, digits and underscores, beginning with a letter, up to 32 characters. |
| `PCX_COMPANY_REF`, `PCX_DISPLAY_NAME` | Default to the tenant ID. |
| `PCX_AUTH_SECRET` | Shared HMAC secret. Omission generates a random process-local key suitable for in-process tests only. |
| `PORT`, `PYTHON_BIN` | Default to 3000 and `python3`. |

Migration 001 owns its transaction. The runner serializes migrations, checks recorded hashes and adopts an unrecorded existing schema only after checking all 15 core tables and forced RLS. Migrations 002, 003 and 004 each commit with their own history record. An existing tenant needs provisioning to receive the new grants.

## Try an import

For local testing, use a second shell with the same runtime and signing environment. Seed two active employees and register the frozen sample for `t_alpha`. This example uses the simple unquoted sample CSVs only.

```sh
"$PYTHON_BIN" -B -c 'import sys,json; sys.path.insert(0,"contracts/directory"); from check_directory import load,Path; print(json.dumps(load(Path("contracts/directory"))))' |
node --input-type=module -e '
import { readFileSync } from "node:fs"
import { runtimePool, withTenantTx } from "./src/db/pool.mjs"
import { registerManifest } from "./src/db/register.mjs"
import { issueTestToken } from "./src/auth.mjs"
const pool = runtimePool(), tenantId = "t_alpha"
const data = JSON.parse(readFileSync(0))
for (const row of Object.values(data).flat()) row.tenant_id = tenantId
try {
  await withTenantTx(pool, { tenantId, roleKind: "dir" }, async c => {
    for (const id of ["initiator","reviewer"]) {
      await c.query("INSERT INTO pcx.person(tenant_id,person_id,issuer,subject) VALUES ($1,$2,$3,$2) ON CONFLICT DO NOTHING", [tenantId,id,"local"])
    }
    await registerManifest(c, tenantId, "sample-1", data)
  })
  for (const person_id of ["initiator","reviewer"])
    console.log(person_id, issueTestToken({ kind:"employee", tenant_id:tenantId, person_id, roles:["directory_admin"] }))
} finally { await pool.end() }'
```

Use `Authorization: Bearer <token>` and a unique `Idempotency-Key` per write. The initiator posts `{"source":"hr","source_version":"1","mode":"full","manifest_ref":"sample-1"}` to `/v1/directory/imports`. The returned `resource_ref` is the batch ID. Read `/v1/directory/imports/{batchId}` and send its strong ETag unchanged in `If-Match` when posting `{"diff_digest":"<returned digest>","review_ref":"review-1"}` to its `/publish` path. The signed publisher makes the review decision. A reference alone cannot authorize it. Operations at `read_path` are private to the originating actor by default.

## Slice conventions

- Manifest content uses the exact three DevKit CSV names without extensions and arrays of string-valued rows. The registry stores a SHA256 of recursively key-sorted JSON. Runtime roles cannot update or delete registered files. Only opaque references are accepted. Mark missing pages with `complete: false`.
- Both modes upsert supplied records. Omitted records never imply departure. Provide referenced units and persons within the batch. Source versions must increase in numeric-aware string order. Preview uses the current UTC date and inclusive CSV end dates. Equal or reversed dates block publication. Only current eligible assignments project. A changed baseline or date requires a new preview.
- Each `blocking_errors` item is a JSON string with `entity`, CSV `row`, `code` and `reason`. The API caps each list at 100 entries. The database retains the full issues. Roles outside `employee`, `propose` and `review` require independent review on a new or changed grant. The reviewer must be a different active employee with `directory_approver`, `directory_admin`, `approver` or `admin`.
- `SuspendInput` accepts only `source`, `external_id` (person ID), `effective_at` and `event_id`. The last two map to occurrence time and source version. Numeric IDs and simple versions such as `event-10` also carry a monotonic counter. Opaque IDs use timestamp ordering. An ignored event returns a successful operation with `suspension/ignored/` in its reference. Imports preserve suspension. Reactivation is outside the frozen input schema.


## Private quote rooms

Provision existing tenants again after migration 003. The directory role manages the private roster in `pcx.project_member(tenant_id, project_ref, person_id, active)`. Each participant needs active project membership and a current directory assignment. This slice uses the quote template with a `propose` initiator and three distinct invitees for `sales_lead`, `review` and `finance`. The instruction is descriptive. The bridge preference is stored for future integration. Only the internal channel is simulated.

1. Post the intent to `/v1/room-plans`. Read the plan using the returned `resource_ref`. The initiator sees candidate identities. Other employees see their own seats and opaque placeholders for everyone else.
2. Post the plan's `scope_version` and selected seat IDs in `seats` to its `/confirm` path. Choose one person per role and optionally include assistants belonging to the initiator or selected people. Invitations last 24 hours. A rejection or expiry allows a replacement from the same plan. Reconfirmation requires fresh consent.
3. Each owner posts a separate decision to `/consents` for each selected seat. Use the current plan ETag for each write. The scope ceiling is `technical.read` and `draft.write`. Use empty scopes for `reject` or `revoke`. After verified readback, the plan ID also identifies the room at `/v1/rooms/{roomId}`.
4. Inject `mockAdapters(callback)` as the third argument to `createService`. Throw on `addMember` by member reference or one-based index. The operation reference identifies the failed stage and compensation outcome. Its ID matches the audit event. Replaying the same request returns that operation. To retry after compensation, read the new plan ETag and repeat the acceptance with a new idempotency key. The original grants and expiry remain in force. A `manual` status requires checking the channel for incomplete cleanup.

Channel membership lives in memory for the lifetime of the mock adapter. The database stores verified membership and audit evidence. External effects and PostgreSQL commits are separate.

## Work orders and handoff

Migration `004_s3_tasks.sql` adds `pcx.task`, `pcx.task_need` and generation-specific handoff details in `pcx.delegation`. Reprovision each existing tenant to apply the S3 grants. Both writes require an idempotency key and the current resource ETag in `If-Match`. Follow the operation's `read_path` as the submitting actor.

- **9 · POST /v1/rooms/{roomId}/work-orders** — Only the active room owner can dispatch. Discussion and mentions have no dispatch side effects. Use accepted agents with `technical.read`, unique batch keys and acyclic, batch-local `needs`. Input suffixes such as `-v3` must match the business version. This simulation incurs no spend. Up to three active or draft tasks reserve slots per room, including dependent tasks. The operation's `resource_ref` identifies the first task. Append `.2` or `.3` for subsequent tasks in request order.
- **20 · GET /v1/tasks/{taskId}** — The signed worker's `worker_id` is the assigned agent binding ID. The projection includes only the current generation's evidence. Each read rechecks live room membership and consent.
- **10 · POST /v1/tasks/{taskId}/handoff** — Supply the current `claim_epoch` within the five-minute lease. All prerequisites must be handed off. The receiver needs independent read consent. The service records `grant_ref` for audit. Each successful handoff releases the dispatch slot, advances the epoch and starts a fresh lease. Cycles and a third hop are blocked. Lease renewal is outside these endpoints.

Offline evidence accepts `source:document-3`, `citation:document-3#section` or an exact versioned task input such as `price-v3`. This checks reference syntax and input membership locally without fetching documents. Any uncited item leaves a draft with a failed operation. The fourth distinct evidence failure puts the task and operation in `manual` and stops automatic handoff.


## PCX-S6 本地工作台

`npm run test:e2e` 使用独立 PostgreSQL 16 测试库和系统 Chrome，可通过 `CHROME_PATH` 指定浏览器。截图保存在 `test-logs/e2e-screenshots/`。在手动创建数据库角色之前运行测试。

手动演示请使用隔离的空白数据库。按上文设置管理连接和运行时口令，在移除管理连接环境变量之前执行以下命令。

```sh
PCX_TENANT=t_alpha npm run db:migrate
PCX_TENANT=t_beta npm run db:migrate
node scripts/prepare-demo.mjs
unset PCX_ADMIN_DATABASE_URL PGUSER PGPASSWORD
npm start
```

在本机打开 `http://127.0.0.1:3000/`。演示脚本预置 HR 清单、项目成员和助手，并仅在演示库中授予两个租户的应用角色写入草稿字段的权限。冻结保护和行级安全策略保持生效。演示会话允许本机用户切换授权身份，请勿用于生产库或通过反向代理对外开放。浏览器通过 `/workbench/` 取得演示身份、准备草稿和控制模拟适配器，业务请求走冻结契约中的 `/v1/` 路由。

先加载、预览并发布目录。U04 确认房间邀请后，各成员使用自己的演示身份同意，最后一个席位同意后自动建房。每个业务单号都需要独立房间。U01 申请报价，U02 与 U03 签批。切换到执行服务后登记并查询回执。模拟 OA 和登记台账驻留在服务进程中，重启服务会清空外部模拟记录。
