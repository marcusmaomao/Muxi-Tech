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

## PCX-R9 流程编排

升级时请在启动服务前为每个已有租户重新执行 `PCX_TENANT=租户标识 npm run db:migrate`，确保迁移 013 和租户授权均已生效。人工确认点裁决也需要读取新的节点运行记录。

在「流程编排」中，U01 或 U04 可选择行业模板并点击「一键初始化」。重复初始化会复用本租户的助手、模拟通道和流程。就绪检查只看当前租户。若尚未保存自定义策略，启用含节点的流程后，数据边界项会计入已生效的默认 L3 保护。点击待配置项可前往对应页面。所有步骤均为受控模拟，不执行主机命令，不访问外部通道。

- 「运行流程」按步骤顺序执行。生效等级为 G0 时自动通过，G1 等待人工确认，G2 要求由发起人以外的复核人裁决。点击「需要你处理」可查看脱敏证据。通过后继续执行，驳回或越级阻断后停止。
- 工作流接口位于 `/v1/internal/workflows`。通过 `PATCH /:workflowId` 更新元数据或节点，通过 `PUT /:workflowId/nodes` 提交包含 `nodes` 数组的对象。替换后仍可在 `/v1/internal/workflow-runs` 查询先前运行。节点标识前缀 `@history/` 保留给历史记录。
- 节点只传递脱敏后的内容，并保留原始密级供后续步骤检查。没有适用策略时，超过节点上限会阻断。若所有适用策略均允许越级脱敏，则可脱敏后继续。隔离级数据始终阻断，疑似凭据的输入会被直接拒绝。

## PCX-R10 数据边界与确认点

启动服务前，为每个已有租户执行 `PCX_TENANT=租户标识 npm run db:migrate`，应用迁移 014 并刷新租户授权。

- 在「07 数据边界」登记字段密级和脱敏策略。字段名按精确匹配、最长前缀、正则表达式依次匹配。未分类的数值和业务文本默认按 L3 脱敏。已核实的公开内容可显式声明 `explicit_level: "L1_PUBLIC"`，仍会检查商密和凭据。事件台账支持按通道和处理结果筛选。
- 「出站脱敏预览器」按字段检查 JSON 对象，其他输入按文本检查。可将 `public_sku` 登记为 L1 公开并允许放行，再试算 `{"public_sku":"A100","bid_amount":88000}`。默认上限为 L2 时，预览保留 A100，未登记金额按 L3 脱敏并阻断。对于 `secret_` 开头的数值字段，浏览器在本地隔离原值，按至少 L3 试算。接口仍会拒绝密钥字段。
- 在「08 人工确认点」登记动作。连接器的默认动作是 `connector_dispatch:通道类型`，流程节点使用 `workflow_node:节点标识`。规则依次匹配连接器键、通道类型和 `*`。未登记的动作默认需要 G1，流程和手工确认点取声明等级与规则等级中更严格的一项。
- 派发返回 `409 CHECKPOINT_REQUIRED` 时尚未发送。确认通过后，在原请求中附上返回的 `checkpoint_id` 重试。更改内容或目标后需要重新确认。关联 OA 的 G2 确认点需提供 `oa_business_no` 或 `oa_instance_ref`，可附 `oa_version_no`。系统核验有效的 OA 审批记录后，才允许其他复核人放行。

## PCX-R11 技能、版本与执行记录

启动前运行 `npm run db:migrate`。迁移 015 为现有流程及进行中的运行补齐版本快照。升级前已退休的旧步骤仍保留原运行记录。所有节点均以 `controlled_mock` 执行，不调用主机命令或外部通道。

- 在「流程编排」的「Skill 技能注册表」登记自定义技能。管理员可通过 `GET /v1/internal/skills` 按 `status`、`category` 筛选，通过 `POST` 注册，通过 `PATCH /v1/internal/skills/:code` 修改。应用任一行业模板会登记五项核心技能和三套模板所需的技能。旧流程的自定义技能也须登记并启用后才能执行。
- 节点支持 `skill_code` 和原有的 `skill_key`。绑定工具时，技能和连接器都须允许该工具。运行时重新检查授权及数据边界。展开运行记录可查看脱敏输出、耗时、费用和拦截原因。
- 新流程从 v1 开始。点击「编辑节点」可改标题、增删步骤或调整顺序。点击「保存新版本」后，模板卡片显示最新节点数，`GET /v1/internal/workflows/:id/versions` 按版本倒序列出快照。编辑时可提交当前 `version_no` 防止覆盖他人修改。如果等待确认的运行还有后续 G2 步骤，移除所有 G2 步骤时需携带当前版本号。已有运行始终使用启动时锁定的定义。
- 在「Agents 管理」点击「编辑」可调整月预算和汇报上级。月预算为 0 时不限额。每步默认花费 ¥1.00，可用 `estimated_cost_fen` 调整。界面按元输入和展示，接口仍使用整数分。超额时暂停在 `paused_budget`，仅本步的 G1 预算审批通过后才可继续。流程原有的人工确认仍须独立完成，成功执行后才累计 `spent_month_fen`。驳回会终止本次运行。
- 审批通过自动继续。管理员也可调用 `POST /v1/internal/workflow-runs/:id/advance` 推进运行中的流程。等待裁决或已终止的运行只返回当前状态，重复请求不会重复扣费。

## PCX-R12 国内 IM、移动审批与方案包

启动前执行 `npm run db:migrate`。迁移 016 会为已有租户补齐方案包日志授权。演示沿用上文的隔离演示库，以 U01 打开控制台，保留模拟模式。

### 1 分钟客户演示

1. **安装行业方案**。在「流程编排」点击「安装行业方案」。U01 首次安装会自动初始化「销售报价与底价审批流」，已有方案则复用。点击「运行流程」生成待办。未登记的步骤默认停在 G1。
   - 首次建房时，从「上手就绪检查」进入「01 组织目录」，加载示例目录、预览差异，由 U04 复核发布。进入「02 建房规划」，依次点击「提议房间」「确认席位并邀请」「各席位及助手所有者同意」，再返回流程编排查看 **6/6 已就绪**。流程已启用默认边界策略，未分类的数值和业务文本按 L3 机密处理。
2. **演示出站 L3 拦截**。第二步会自动填入「采购单价 980 元」并预览。核对超过 L2 上限的阻断判定、脱敏结果和事件台账。演示不会向外发送消息。
3. **处理人工确认与预算拦截**。第三步会筛选并高亮待办。核对脱敏证据后通过或驳回。预算超额须单独审批。遇到「OA 未批准」，从卡片进入「04 报价审批」，由发起人 U01 在报价提交后依次模拟销售、财务签批。必要时点击「刷新本单回执」。OA 批准后返回待办，由另一位审批人（如 U04）独立复核 G2，发起人不能自批。
4. **查看审计或导出方案**。点击「查看审计留痕」进入「06 审计留痕」。点击「导出行业方案包」直达「统一连接器」的方案包区，再点击「导出方案包」并下载 JSON。切换目标租户后粘贴文件内容，先「干跑预览」核对变更，再「一键导入应用」。

### 接入与迁移边界

- `GET /v1/internal/connectors/readiness` 返回国内 IM 和业务工具两组配置统计，仅列出环境变量名。国内 IM 实时派发需在服务端设置 `PCX_CN_IM_LIVE_ENABLED=true` 并配置对应通道的全部凭据。未启用或凭据缺失时返回 `missing_env_credentials`。配置就绪只表示已满足环境要求，健康检查不会试发消息。
- 同一服务进程共用一组通道凭据。多租户部署请设置 `PCX_CN_IM_LIVE_TENANT`，仅允许指定租户实时投递，其他租户仍可模拟。不同租户使用不同账号时应分别部署。变更账号或 Webhook 目标后需重新确认。
- 应用接收方在连接器的 `config_safe` 中指定。飞书使用 `chat_id`，钉钉使用 `group_id`，企业微信使用 `touser` 和 `agent_id`，微信客服使用 `external_userid` 和 `open_kfid`，微信服务号使用 `open_id`。两种群机器人仅用服务端配置的官方 Webhook。微信只支持官方客服和服务号渠道。
- 管理员与目录复核人可通过 `GET /v1/internal/solution-bundle/export` 导出当前租户的定义，向目标租户的 `POST /v1/internal/solution-bundle/import` 提交 `{ "bundle": …, "dry_run": true }`。干跑只写操作日志。应用时按业务标识匹配，重建汇报关系和流程节点引用，不复制运行记录、已花预算或接收方。**同标识的连接器也会切换为模拟模式**，重新启用前须核对目标环境与接收方。`GET /v1/internal/solution-bundle/logs` 返回本租户最近 50 条记录。
