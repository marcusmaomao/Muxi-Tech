# Q-017 v3  飞书审批与内部台账联调指南

**联调模板，未连接真实租户。** 已对照飞书开放平台、官方 Go SDK 和腾讯 iOA 接入文档整理。没有凭据、授权、网络请求或真实审批。参见 [mapping.json](mapping.json)。文件中的路径以各自的 `base` 为前缀，尖括号、冒号参数须由受信服务填充。文件本身不能发请求。

本例只授权 `register_quote`，在受限的飞书多维表格登记一行内部报价。不发送客户邮件、不发微信群、不改 CRM 或 ERP。若客户指定 ERP 为正式台账，应替换台账适配器，以 ERP 自己的单号与查单结果验收。

## 1  先把三张凭证分开

| 凭证 | 能确认的事 | 还缺什么 |
| --- | --- | --- |
| 创建审批返回 `data.instance_code` | 飞书已有一张审批单 | 审批人的实际决定 |
| GET 详情确认为 `APPROVED` | 此实例流程通过 | 本版内容、两人身份、有效期和实际登记 |
| 多维表格返回 `data.record.record_id` | 有了候选记录编号 | 回读一致、业务键唯一、关联当前写入命令后才确认登记 |

例子沿用 [离线实验](../lab/README.md) 的销售甲、销售负责人乙和财务丙。报价 126,000 元，成本 107,100 元，毛利 18,900 元，毛利率 15%。示例规则低于 18% 需要销售负责人和财务**两名不同的自然人会签**。两人都不能是申请人。达到 18% 时至少销售负责人审批，另指定财务则仍需财务通过。示例有效期 1,800 秒，生产期限及起算点由客户指定。

金额只用整数分，先验证报价为正、成本非负。按 `(price_fen - cost_fen) × 100 < price_fen × 18` 做整数比较，不先把百分比四舍五入。审批人看到的表单须明确标出单位，并展示可核对的元值。

## 2  客户测试租户配置

1. 为审批和台账配置单独服务身份，或至少分开权限。仅服务端取得租户授权，按各接口开启所需最小权限，并向应用授予目标多维表格读写权限。服务端使用租户访问令牌，浏览器、房间、Agent 和日志均不接收令牌。表格路径的 `app_token` 是多维表格标识，不能代替授权。
2. 在审批后台发布专用“低毛利报价内部登记”模板。配置一个双人会签节点，必须两人均同意。固定销售负责人、财务人员或由受信组织目录解析。禁止自选任意审批人、自动通过和将两票合并给同一人。如果使用自选人节点，由服务端按定义补齐 `node_approver_user_id_list` 等参数。高毛利路径另配并测试。不要用六个文本框驱动数值分支。
3. 按 `GET /approvals/:approval_code` 取回已发布定义，映射六个示例单行文本控件 ID 及会签节点 ID。另把受控报价原件、冻结版本、客户和用途展示给审批人，可用模板中的受权引用字段。六个示例控件本身不足以约束原件。审批人看不到完整内容或无法验证版本时禁止自动登记。生产模板若改用金额或数值控件，要依其实际格式重新做单位转换和回读测试。
4. 每家企业、每类动作绑定专用表。建立六列，名称与大小写须匹配。报价号 `business_no`、脱敏客户标识 `customer_id` 和快照摘要 `packet_hash` 为文本，摘要对应扩展库里同名字段。其余 `version_no`、`price_fen`、`cost_fen` 均为整数数值。六列均为本方案自建。试点只允许登记服务写入，无外发自动化。若多租户共表或有其他写入者，须另增加租户、动作和命令关联列及对应隔离控制，六列模板不够。
5. 在开放平台订阅“审批实例状态变更”事件，设置验签、解密和回调地址。再以该应用按定义调用 `POST /approvals/:approval_code/subscribe`。这两步都要完成。以 [官方 SDK 实际路径](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/resource.go#L114-L126) 为准，部分概览页的路径省略了 `approvals`。先核对测试租户 API 调试台，再发起样单。

在 `mapping.json` 内，`<CUSTOMER_ID>` 使用测试租户的脱敏客户编号。`<APPROVED_PACKET_SHA256_HEX_64>` 由受信服务按冻结快照计算，摘要输入不含摘要字段本身。审批、登记、回读和搜索返回项全部核对同一客户与同一摘要。搜索时不要用客户或摘要作为排除条件，以免漏掉同业务键的冲突记录。

## 3  原生审批 v4 的处理顺序

下表以 `https://open.feishu.cn/open-apis/approval/v4` 为根路径。使用 JSON 请求体。所有 API 响应都要检查 HTTP、业务码 `code` 及关键字段。

| 阶段 | 动作 | 持久化与异常边界 |
| --- | --- | --- |
| 冻结 | 绑定企业、报价号、版本、动作、申请人、审批人、政策版本、期限及完整报价摘要 | 在同一数据库事务保存冻结版本、审批请求唯一 UUID 和待发命令。不同版本不得共用 UUID |
| 收单 | `POST /instances`，请求体见 `approval.create_body` | 必填模板号、发起人的 `user_id` 或 `open_id`、按控件构建的 `form`。先构建数组，序列化为字符串一次，再序列化整个请求。保存实例号和链接 |
| 响应丢失 | `GET /instances/:instance_id` | 若创建时传入 `uuid`，可以用原 UUID 查。重复 UUID 可能返回业务码 60012。不得换 UUID 重建。查无结果先待核，再有限次查单，无法证明则人工处理 |
| 接收事件 | 飞书向应用配置的回调地址推送 `approval_instance` | 按官方 SDK 校验来源并解密，匹配租户、应用和定义。将事件可靠写入收件箱后，在 3 秒内返回 HTTP 200。异步处理决策。失败未落库不能确认已收 |
| 复查 | `GET /instances/:instance_id` | 优先用实例号。核对 `approval_code`、`instance_code`、`uuid`、发起人、`status`、`reverted`、解码后的 `form`、`task_list` 及必要的 `timeline`。漏回调时同样查单 |
| 撤回 | `POST /instances/cancel?user_id_type=user_id` | 请求体见 `approval.cancel_body`，包含模板号、实例号和原提交人。只有模板允许且满足撤回期限才能调用。再次查单确认最终状态，不能据接口返回推断业务记录已撤销 |

事件去重以租户、应用、事件标识为键。飞书 1.0 事件用最外层 `uuid`，2.0 用 `header.event_id`。样例回调中的 `event.uuid` 是创建时传入的实例标识，同一单的多次状态变化会共用它。不能用它去重所有通知。收到早于创建响应的事件时先保留，查明实例绑定后再处理。

**复查通过条件** 同一租户、同一冻结版本及完整内容，实例为 `APPROVED` 且未撤销。核对当前有效轮次、指定节点和两名审批人员的实际通过记录。将 `task_list` 中审批人标识映射到企业目录的独立人员，按节点和人员核实签批岗位，排除自动审批、旧轮次、同人多账号、发起人、自批、超时及已离职人员。缺失必要字段、转办归属不明或无法确认节点语义时应停下核验。不要只数两条任务。意见中的“有条件通过”不自动放行，需改版重审。

`PENDING` 只等待。`REJECTED`、`CANCELED`、`DELETED`、`REVERTED`、`OVERTIME_CLOSE` 停止登记。`OVERTIME_RECOVER` 或陌生状态触发复查，不能直接放行。事件可能重复或迟到，状态以受权查单和有效版本为准。执行前再验人员、有效期、授权及内容。若撤回与提交交错，在确认外部结果前冻结后续动作。

## 4  单独写内部台账

根路径为 `https://open.feishu.cn/open-apis/bitable/v1/apps/:app_token/tables/:table_id`。这里不使用审批实例的接口。以 [扩展库设计](../db/README.md) 的 `(tenant_id, business_no, version_no, action)` 作本地唯一业务键，区分送审和登记两条命令。登记服务独占消费，按业务键领取并记下执行批次，持久化独立的 UUIDv4 作为 `client_token`。只在新命令上生成一次。查单和写单不构成一个跨系统事务。

1. **先按键查。** `POST /records/search` 传 `ledger.search_body`。本模板按 `business_no` 搜索，按 `has_more` 与 `page_token` 翻完所有页，再精确筛选整数 `version_no=3`。企业和动作由专表绑定，组合起来才是完整业务键。请求失败或分页不完整时不能当作零条。无既有记录、无未决写入且所有审批条件成立才可首次创建。
2. **登记。** `POST /records?client_token=:uuid_v4` 传 `ledger.create_body`。保持一致性检查开启。这里只写报价号、版次、报价分、成本分、客户标识和快照摘要。保存候选 `data.record.record_id`、命令号及出站快照。客户端幂等标识不能取代本地唯一约束和后续对账。
3. **逐字段回读。** `GET /records/:record_id`。比对 `data.record.record_id` 和 `data.record.fields`。若返回富文本数组，按该字段真实类型提取纯文本。客户标识和快照摘要要分别与冻结版本中的对应值相同，摘要采用 64 个小写十六进制字符。金额须为无损整数，不能将空值当 0。回读目标必须与冻结版本相同。
4. **再查业务键。** 再次按第 1 步查全。只有一个匹配版本且 ID 与 GET 一致、六列相等、能关联本次命令、无撤销或权限变化，才把内部登记记为 `registered`。完整回执保存 `mapping.json` 的 `required_proof` 及租户、命令号、政策版本和时间。摘要必须与冻结的原件重新核对，原件与摘要由受控服务另存。
5. **结果未知只查不补写。** 超时、响应丢失、进程崩溃后恢复时先搜索，再按候选记录 ID 查。缺少可靠关联、同键不同金额、重复记录或多次仍查不到时转人工。不得据字段相同认领其他写入者的记录，不自动删行。已登记后发生撤销则另立纠正单，保留原凭证。

## 5  客户验收用例

| 输入或故障 | 应观察到的结果 |
| --- | --- |
| Q-017 v3 两名指定审批人均通过 | 一张审批单、两名有效签批人、一条可复查的内部登记、零外发 |
| 创建审批已成功但断网，重试遇到 60012 | 按原 UUID 找回同一实例。查不到则待核 |
| 重复事件、迟到的待审事件、漏通知 | 事件去重与定时复查生效。不会重复登记或用旧事件覆盖已核结果 |
| 一人兼两岗、系统自动通过、外企业同名用户、口头同意 | 不登记，列出缺少的身份或授权依据 |
| 双签后改价 1 分、改收件人或改动作 | 原审批失效。重新冻结、复核与签批 |
| 业务期限到、签批前后撤权、通过后撤回 | 未执行则中止。已执行或状态不明时查单，按实际结果发起纠正 |
| 台账写入已受理但回包丢失 | 搜索和 GET 回读，只有可信唯一结果可以恢复成功，否则转人工 |
| 同键两行、错版、权限不足、分页中断 | 不再写入，进入异常清单，保留操作人、原因和核查依据 |

## 6  企业微信的差异

企业微信使用**企业自建应用和 OA 审批模板**。项目组要核准企业标识、应用、审批模板、应用和模板的可见范围、可信出口、接收消息配置，以及模板上的审批事件授权。腾讯 iOA 的接入指南给出了真实做法，调用 `applyevent` 取得 `SpNo` 后，继续等待审批通知并复核。只完成回调地址校验，模板没有授权时仍可能收不到真实审批事件。

将企业标识和审批单号映射到本地业务键，另行实现并验证查单、回调验签、撤回、重试与台账登记。个人微信不能代替企业身份。此处未直接取得企业微信开放平台完整接口正文，未给出未经核验的请求体、撤回路径或幂等承诺。客户联调前需核对其应用类型、官方 API 权限、字段、限频和模板配置。企微审批若与飞书台账跨平台组合，还需单独确认数据跨平台传递授权。

## 7  官方核对入口

- 飞书开放平台 [原生审批实例](https://open.feishu.cn/document/server-docs/approval-v4/instance/overview-approval-instance) · [事件处理与重试](https://open.feishu.cn/document/server-docs/approval-v4/event/function-introduction) · [实例状态事件结构](https://open.feishu.cn/document/ukTMukTMukTM/uIDO24iM4YjLygjN/event/common-event/approval-instance-event) · [字段筛选指南](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/bitable-v1/app-table-record/record-filter-guide)
- 官方 Go SDK，以下链接固定至同一提交。审批 [撤回限制和路径](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/resource.go#L428-L441) · [创建及查单](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/resource.go#L480-L544) · [发起人、表单、UUID 冲突](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/model.go#L6542-L6563) · [创建响应](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/model.go#L15918-L15922) · [按 UUID 回查及响应字段](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/model.go#L16037-L16125) · [实际审批人和节点](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/approval/v4/model.go#L7713-L7733)
- 该 SDK 的多维表格 [新增、读取与搜索路径](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/bitable/v1/resource.go#L1129-L1251) · [client_token 与一致性](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/bitable/v1/model.go#L10008-L10018) · [筛选条件结构](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/bitable/v1/model.go#L3838-L3844) · [分页与结果](https://github.com/larksuite/oapi-sdk-go/blob/e3861dc9810f9c7d766a1ec7d749caf8264c8fd1/service/bitable/v1/model.go#L10630-L10657)
- 腾讯云 [iOA 企业微信自定义审批配置指南](https://ioa.cloud.tencent.com/support/225264635085180928/) 提供接入案例。所述代理部署为该产品的具体实施方式。

