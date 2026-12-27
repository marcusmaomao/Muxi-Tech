# 企业扩展库原型

目标环境为 PostgreSQL 16 独立空库。迁移只创建 `pcx` 架构及其内部对象。在应用侧用 `company_ref`、`pc_user_ref`、`pc_agent_ref`、`channel_ref` 和 `task_ref` 与 Paperclip API 对齐，不改上游表，不建立跨库外键。

**验证状态**　本次只完成离线结构检查。15 张表均在行级权限策略列表内，25 条内联或复合外键做了目标及列数核对，22 项测试编号完整。临时 PostgreSQL 16.14 在初始化时被操作系统拒绝共享内存调用（shmget），未启动、未连接任何现有服务，临时目录已清理。SQL 尚未由 PostgreSQL 实际执行，部署前须在隔离测试环境重跑。Python 样例使用自己的 SQLite 模型，不能用其结果替代本目录的测试。

## 两个文件

- `001_enterprise.sql` 是一次性建库脚本，显式事务。目标已存在同名架构时应停止，无删除或重建步骤。
- `smoke.sql` 在空集群中创建两套临时测试角色及虚构数据，检查正常路径和拒绝路径，末尾回滚。测试需要临时集群管理员权限。不要在共享实例执行。

## 对应的业务操作

| 调用方的操作 | 读写对象 | 约束或约定 |
| --- | --- | --- |
| 导入组织 | tenant、org_unit、person、assignment | 每个租户对应一家 Paperclip 公司。身份匹配使用 issuer 和 subject，岗位按任职区间生效 |
| 注册 Agent | agent_binding | 绑定本企业人员与外部 Agent 引用。更换所有人时建议新建版本化绑定，先停用旧绑定 |
| 组房及同意 | room、room_member | 创建者本人也要占一个已同意的席位。人与 Agent 分开，Agent 席位由登记的所有人确认 |
| 记录交接 | delegation | 两端 Agent 均须已有对应房间席位。按任务和领取批次唯一，保存凭证摘要 |
| 冻结版本 | case_version | 保存受控对象引用、完整载荷摘要、申请人、指定签批人、价格成本、政策版本、期限。仅允许 register_quote |
| 发起 OA 审批 | outbox、approval | 与冻结版本在同一事务写入 create_approval 待发命令。查询 OA 后回填审批单号和原快照摘要 |
| 受理回调 | inbox、vote | 接收时按来源与事件 ID 去重，表决按角色与人员分别唯一。仅指定岗位实际通过才能建立登记意图 |
| 申请内部登记 | effect、outbox | 双签等校验通过后，插入 effect 的触发器在同一事务生成 register_quote 待发命令 |
| 接收回执及审计 | inbox、effect、audit_log | 外部回执核验后更新状态并写审计。只有 registered 状态能关联回执号，不能将审批单号当成业务回执 |

示例 Q-017 v3 使用 `price_fen=12600000`、`cost_fen=10710000`，毛利率 15%。低于 18% 时需要销售负责人和财务两名独立自然人，二者均不能是申请人。达到 18% 后可以不填财务，指定了财务仍需其通过。外部时间使用含时区的 ISO 8601，库内时点为 timestamptz，人民币以整数分计。业务去重键是 `(tenant_id, business_no, version_no, action)`，同一外部命令另加 command 区分审批申请和内部登记。没有外发动作。

## 数据库身份及授权

使用与数据库所有者、迁移所有者分离的受限角色。示例租户为 t1。四个授权角色均应为 NOLOGIN、非超级用户、无 BYPASSRLS、无建库建角权限，且不能拥有表、继承其他租户或迁移权限。由迁移所有者在确认角色后执行 `CALL pcx.grant_tenant('t1')`。各服务使用独立登录身份，只能切换到对应租户的一个指定角色。在事务入口用固定配置的 `SET LOCAL ROLE pcx_app_t1` 等选择身份，禁止从请求正文拼接角色名。

| 角色 | 边界 |
| --- | --- |
| pcx_dir_t1 | 导入租户及组织、任职和 Agent 权属 |
| pcx_app_t1 | 创建房间、成员及交接记录、追加冻结版本和审批命令，无权覆盖已冻结内容 |
| pcx_job_t1 | 独立的 OA 连接服务，受理审批、回调、登记和回执。禁止将其凭证给浏览器、Agent 或本地脚本 |
| pcx_audit_t1 | 只读本企业审计记录。其余三个角色只可追加审计事件 |

所有表均启用并强制行级权限策略，按 current_user 与 tenant_id 对应关系过滤。单个租户的不同服务还受各自表和列授权约束。不要使用可以任意切换所有租户的通用登录账号。数据库超级用户、具备绕开行级策略权限的身份和基础设施管理权限应独立治理。高敏客户可按客户分库分实例。

## 尚需应用层及真实系统保证

1. 受信身份源校验登录、代理权、实际确认人、岗位对应的部门与金额权限。表中填写的人员 ID 不能替代认证，角色也不等于 OA 审批资格。组织树多级环路、调岗回收、会话失效及冲突处理由目录同步服务负责。
2. 中文请求解析、邀请同意证据、交接凭证校验、租约续期、旧执行者隔离及失败补偿由服务处理。登记触发器只检查已存席位，不能代替完整成员名单和 A 到 B 执行证据校验。
3. 以可信服务生成摘要，包含客户、收件人、正文、金额、动作、版次、签批人、有效期等。此原型不会解析对象正文或验签。示例 SQL 使用占位摘要。原文、令牌与完整回调存放在受控存储中，引用也要受权访问。目录身份、金额、同意记录、审批意见和审计轨迹按敏感数据管理。
4. 收件箱写入和表决落库须同一事务。先验证 OA 回调来源、签名、时效、单号、快照和审批人，再回查权威状态。同事件 ID 不同摘要必须报警。应用负责退回、条件通过、改版、撤回、到期、终止及并发冲突，数据库只对建立意图时的快照做有限复核。
5. 按业务号串行化改版和执行。发送前重新确认最新版本、岗位、授权、票据、同意、外部审批有效及预算状态。已入队后发生撤权或改版须停止旧命令。建议通过专用受审计服务约束状态转换，不能将原型中的列更新授权视为完整状态机。
6. 数据库唯一性只约束本地记录。真实 OA 须支持相同业务键的幂等写入和权威查单。超时先查，结果不明标 unknown 或 manual，禁止直接重发。回执须核对业务键和内容。外部系统、工作库之间没有分布式事务。
7. 对成功、拒绝、超时和人工接管均要记录审计。原型不自动生成全量审计事件，操作表失败后须由独立通道补记。追加权限不等于防篡改归档，需另接留存、脱敏、备份和恢复演练。

## 仅供隔离测试的复现命令

在本目录下用非 root 操作系统账户执行。要求 PostgreSQL 16 的 initdb、pg_ctl、psql 已位于 PATH。脚本使用私有临时目录和专用 Unix socket，显式禁用 TCP。启动或验证失败即退出，不回退到现有实例。若当前环境不允许共享内存，应在获准的测试环境运行。

```sh
env -i PATH="$PATH" LC_ALL=C /bin/sh <<'ISOLATED'
set -eu
umask 077
tmp=$(mktemp -d /tmp/pcx-test.XXXXXX)
export HOME="$tmp"
cleanup() {
  if [ -f "$tmp/data/postmaster.pid" ]; then
    pg_ctl -D "$tmp/data" -w -m fast stop || return 1
  fi
  if [ ! -f "$tmp/data/postmaster.pid" ]; then rm -rf "$tmp"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
initdb -D "$tmp/data" --auth-host=reject --auth-local=trust --username=pcx_tmp --locale=C --encoding=UTF8
printf "\nlisten_addresses = ''\nunix_socket_directories = '%s'\nport = 55221\n" "$tmp" >> "$tmp/data/postgresql.conf"
pg_ctl -D "$tmp/data" -l "$tmp/log" -w start
test "$(psql -X -h "$tmp" -p 55221 -U pcx_tmp -d postgres -Atc "show listen_addresses")" = ''
psql -X -h "$tmp" -p 55221 -U pcx_tmp -d postgres -v ON_ERROR_STOP=1 -f 001_enterprise.sql -f smoke.sql
ISOLATED
```

成功判据为退出码 0、全部 22 项 PASS、事务已回滚、实例已停止。不得将脚本末尾的预期文字作为执行记录。
