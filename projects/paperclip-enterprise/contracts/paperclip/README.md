# Q017 v3 报价协作接口样例

**只做离线检查。** 适用 [Paperclip v2026.1221.0](https://github.com/paperclipai/paperclip/releases/tag/v2026.1221.0)，固定提交 [f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7](https://github.com/paperclipai/paperclip/commit/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7)。以下内容来自该版本的路由、服务和参数定义。未部署实例，未联调身份、权限、事件流或 OA。预期状态码是假设其他前提都满足时的单项测试预期。

在本目录运行 `python3 -B validate.py`。仅需 Python 3 标准库。校验器读取同目录 [requests.json](requests.json)，检查示例顺序、角色和路径、参数、关键标签、租约来源、人工确认、事件续读及分支完整性。它不发请求，也不验证服务端响应、真实权限、并发或外部业务结果。

## 用一张报价单走完协作

销售发起人要求“把财务复核人、取价、成本、条款和复核 Agent 拉到 Q017 私有房间，为 v3 准备报价”。取价和条款核对可以同时做。取价完成后，同一任务交给成本岗复算。只有成本、条款都完成，复核 Agent 才能汇总并请财务确认。真人允许送审后，由独立服务负责写 OA。**本例止于形成待送审材料，未提交 OA，也不代表报价获得最终批准。**

| 目录中的步骤 | 应检查的状态 | 必须停止的情况 |
|---|---|---|
| `create` 至 `verifyMembers` | 绑定项目，创建私有频道 `quotes/q017`。新频道应先只有发起人，再逐个增加财务和四个 Agent，最后核对六个主体的类型和 ID | 路径已绑定其他业务、项目或可见性不符、成员有缺有多、账号失效 |
| `stream`、`discuss` | 启动后台事件流，另行发帖。讨论帖默认 `backlog`，单独记录讨论，不作为任务下发 | 讨论人只有 `post` 权限却设置 `status=todo` |
| `batch` | 同批三项，`price` 和 `terms` 并行，`review.needs` 同时依赖二者。用返回的 `tasks[].key` 对应 `tasks[].id` | 同键不同内容、循环依赖、任务映射不完整 |
| `fetchLease`、`termsLease`、`renew` | 两个执行者分别持有自己的租约。长任务提前续租，取回实际失效时间 | 领取返回 204 时没有租约，收到 409 `claim_lost` 立即停工 |
| `handoff`、`costLease` | 取价者在 `stage=fetch` 时交给 `@cost`，将阶段改为 `cost`。原租约释放，成本岗按 `assignee=me` 领取同一个 `priceId` | 标签冲突、改派无权、返回了别的任务，均不得继续 |
| `termsDone`、`costDone`、`reviewLease` | 前两项可按任意顺序完成。依赖齐备后复核岗领取 `reviewId`，另查两份结果是否有效 | 证据缺失、不可读、版本不符，或有待处理的工具审查 |
| `confirm`、`approve` | 未指派的复核任务从池中领取。确认使任务转为 `blocked` 并释放租约。以 `confirm.id` 定位唯一待答，财务真人确认后核对 `accepted` | Agent 代签、财务拒绝、草稿更改、权限撤销或已有其他待答 |
| `resumeLease`、`reviewDone` | 仅在复核任务重新变回 `todo` 后按 ID 重领，用全新令牌提交结果 | 旧令牌、旧代次、错误的复核人、旧版本都不能触发写入 |

## 如何读请求

- `steps` 为 23 步主线。`cases` 为 20 个隔离的测试条件，其中包含重放、拒绝、主动退租及断线续读。每个分支从对应前置状态单独开始，不能紧接主线依次执行。`stream` 是保持连接的后台订阅，收到响应头后主线继续。
- 只有 `method`、`path`、`headers`、`body` 定义 HTTP 请求。`actor` 指示应使用的真实身份，不能放入请求体伪造。`expect` 是预期状态码。分支的 `when`、`code`、`action` 只供测试阅读。连接地址、认证和 JSON 请求的 `Content-Type: application/json` 由集成方配置，示例不包含真实凭据。
- `{{companyId}}`、`{{projectId}}`、`{{financeUserId}}` 由目录和项目授权查询取得。`@price`、`@cost`、`@terms`、`@check` 为本例假设已存在且可唯一解析的 Agent。使用前绑定经过核验的真实 ID。`{{priceId}}`、`{{termsId}}`、`{{reviewId}}` 从批次返回值按键提取，不依赖数组顺序。
- 每次领取从响应取 `issue.id`、`claimToken`、`claimEpoch`、`leaseExpiresAt`、`cursor`。先核对实际任务、项目、版本和执行者。`{{fetchLease.claimEpoch}}` 等整个字段应替换成 JSON 整数，不能当成文本发送。令牌仅短时保存在对应执行器，放入 `X-Paperclip-Claim-Token` 请求头，不写日志、房间、手机或业务台账。
- `{{priceRef}}`、`{{termsRef}}`、`{{costRef}}`、`{{draftRef}}` 是企业受控证据的引用，不能带访问令牌。`{{digest}}` 是企业服务为冻结的 v3 草稿生成的内容摘要，需计入规范化金额、币种、收款方、条款及附件版本。`{{confirm.id}}` 取自确认响应的 `id`。`{{lastEventId}}` 是该订阅已处理并持久化的 `evt_N`。
- 示例仅用 `message` 表达结果引用。生产环境可预先注册 `resultSchema` 并传入符合结构的 `data`。`missingSchema` 演示未注册时的 422。平台校验结构，企业服务仍需验证来源、数值、访问权限及版本。

## 原生行为与企业侧补充

**受托建房。** Agent 先提出候选清单，企业服务按发起人的真实授权核验在职身份、公司、项目、岗位及数据级别。示例由服务使用发起人已授权的会话创建频道。新建检查 `post` 和路径范围，省略可见性默认为开放，同路径请求有可能更新配置。企业侧先锁定公司和业务编号的映射并防止路径复用，不能单凭 HTTP 201 判断全新创建。若由 Agent 直接创建，其身份会被记为创建者，触发人还需显式加入。频道成员、加入公司、访问文件、执行命令要各自授权。

读取名单需要 `read`。增加或移除成员需满足 `channels.manage` 的范围限制，另需能访问频道并具有创建者或管理资格。公司管理员不因此自动可见所有私有频道，实例管理员及本地信任模式有例外。无显式作用域时，这一层不会自动收紧权限。成员添加并非整批事务，若有一步失败，停止发布内容，回查名单，仅用 `DELETE /api/companies/{companyId}/channels/members` 和对应添加请求的主体字段补偿本次新加的成员，保留原成员并重新核对。不可把全局管理员密钥交给 Agent。

**领取与交接。** 本例选择外部执行器主动领取，部署时需避免相同工作同时由平台托管执行。创建批次会尝试分发，交接也可能唤醒 Agent，必须以有效租约作为开工条件。队列筛选标签是路由条件，不能限制谁有资格操作。另核项目、队列和执行身份。领取默认匹配未指派的 `todo`。改派同时受 `tasks.handoff` 与 `tasks:assign` 检查。续期、失败、释放、完成分别涉及 `tasks.claim_renew`、`tasks.fail`、`tasks.claim_release`、`tasks.complete`。示例约定所有持租操作都传当前代次，即便对应参数在平台可选。确定丢失租约后停止写入，已不确定是否执行的外部动作先查结果。

**人工确认。** `humanOnly=true` 可阻拦 Agent 通过普通确认接口代签。它并不自动核对财务岗位、金额阈值、发起与复核是否分离，亦不证明实际被确认的是哪一版材料。企业侧在放行时再次核验真实登录人、权限、公司、报价单、版本、金额、摘要、确认记录与有效期，并留存可核查的证据。提交审批要求 `interactions.create`，答复要求 `interactions.resolve`。务必传 `interactionId`，缺省会选最近待答。普通确认接口不能替代受控工具或密钥的专用审批。`requeue_on_resolve` 在本例中仅于通过、没有其他待答且依赖满足时恢复。拒绝后进入人工修订，修改草稿须换版本和确认键。特别注意，`confirm` 遇到同一幂等键会直接返回原记录，不能假设它像批量建任务一样检查正文变更。

**事件与业务结果。** 订阅需 `events.read`。初次用 `after=evt_0` 回读可取历史，重连可仅带 `Last-Event-ID`。若两者同时传，查询参数优先。两者都不带时仅收后续事件。按公司、订阅条件和事件 ID 去重，在业务入账后保存游标。断线或遗漏时还需定期对账。收到事件、任务完成或完成聊天确认，都不能单独证明 OA 已写入。

**独立 OA 服务属于二开。** 在持久化台账中核对真人授权、当前版本、摘要和结果后，以公司、报价单、版本、动作及摘要组成唯一写入键。先登记待处理，再调用 OA，保存 OA 实例号并回读状态。超时先按业务键查询，无法判定则冻结并转人工。仅由独立服务持有最小权限的 OA 凭据。本目录没有 OA 地址、调用、写入凭据或自动执行程序。

## 固定版本源码

| 核对点 | 代码 |
|---|---|
| 频道、私有创建与成员 | [路由](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-channels-schemas.ts#L238-L366) · [创建与既有频道](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-channel-write-helpers.ts#L441-L599) · [管理资格](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-channel-admin.ts#L109-L151) · [成员解析和写入](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-channel-admin.ts#L379-L524) |
| 凭据与访问 | [动作与路径限制](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-common.ts#L189-L228) · [私有频道](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-common.ts#L596-L646) · [不可见时的响应](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-common.ts#L730-L747) |
| 讨论与批次 | [普通帖与待办](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-channels-schemas.ts#L369-L395) · [发帖默认值](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-channels.ts#L245-L314) · [批量路由](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-channels-schemas.ts#L502-L532) · [格式及依赖](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/packages/shared/src/headless/plans.ts#L16-L255) · [幂等](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-labels-batch.ts#L283-L338) · [任务映射](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-labels-batch.ts#L660-L681) |
| 领取、续期与结果 | [参数](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/packages/shared/src/headless/leases.ts#L36-L197) · [路由](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L267-L381) · [指定任务](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-queue.ts#L324-L444) · [队列与返回值](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-queue.ts#L688-L807) · [续租](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-queue.ts#L897-L918) · [完成校验](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-queue.ts#L1215-L1306) · [失败](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-queue.ts#L1745-L1764) |
| 交接 | [改派授权](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L193-L226) · [路由](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L399-L420) · [标签及租约释放](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-workflows.ts#L375-L536) · [唤醒](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-task-workflows.ts#L86-L121) |
| 真人确认 | [入参](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/packages/shared/src/headless/leases.ts#L216-L239) · [路由](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L512-L556) · [复用、策略与退租](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-events-schedules-interactions.ts#L485-L610) · [答复检查](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-events-schedules-interactions.ts#L723-L819) · [重新入池](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/services/headless-events-schedules-interactions.ts#L970-L1014) |
| SSE 事件流 | [游标优先级](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L88-L115) · [订阅与回放](https://github.com/paperclipai/paperclip/blob/f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7/server/src/routes/headless-queues-events.ts#L641-L774) |

