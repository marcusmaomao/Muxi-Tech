# 技术说明 · BOX-W01

算法版本：`box-w01.1.1`。实现文件：`src/engine.js`。页面只是把同一份规则画出来。

这一页回答的是「这份表里写下了什么，以及哪些间隔能由时间戳支持」。它不回答「应该怪谁」或「能省多少钱」。

## 输入

输入可以是 UTF-8 CSV 或 JSONL。两种格式使用同一套必填字段，顺序可以不同，不能多也不能少：

`case_id, activity, timestamp, role, source`，以及 `evidence` 或兼容旧名 `evidence_id` 中的恰好一个。

`timestamp` 仍是规范时间字段。调用方只有显式传入 `acceptTimeAlias: true` 时，才可用精确小写的 `time` 代替 `timestamp`；缺省、`false` 及其他任何非严格 `true` 的值都关闭此映射。启用后，同时出现 `timestamp` 和 `time` 会以 `conflicting_time_columns` 整份拒绝，不比较两值；仅有 `time` 时先归一化为内部 `raw.timestamp`。导出 CSV、JSON 报告和行结构仍只有 `timestamp`，不记录开关状态或别名来源。`Time`、`created_at` 等其他名称不是别名。

`evidence` 输入会归一化为内部字段 `raw.evidence_id`；内部、JSON、导出 CSV 和界面的 `evidence_id`、`from_evidence_id` 与 `to_evidence_id` 保持不变。两个证据列同时出现时整份拒绝；两者都缺时按缺少规范列 `evidence` 拒绝。证据单元格为空时仍标记 `missing_evidence_id` 和 `excluded_from_duration`。

解析按 RFC 4180 的逗号、引号和双写引号处理，也接受引号内的换行。表头或数据行列数不是 6，就整份拒绝，不错位拼接。字段先去掉首尾空白。空白等于缺失。

JSONL 把 CSV 字段契约换成逐行 JSON 对象：正文空白行忽略，每个非空行必须是对象，且对象的每个字段值必须是字符串。非法 JSON、非对象或任一非字符串值会以 `jsonl_syntax` 整份拒绝，并记录 1 起算的物理行号。每个对象独立检查双证据键、时间键冲突、缺字段和多余字段，检查顺序与 CSV 表头相同；不同对象可以分别使用 `evidence` 或 `evidence_id`，别名启用时也可以分别使用 `timestamp` 或仅用 `time`。仅文件开头的 BOM 会被忽略。

重复 JSON 对象键是本切片明确未覆盖的边界：标准 `JSON.parse` 不能可靠检测，通常会保留后出现的值。本实现不声称能识别这种重复，也不为它提供假通过测试。

`analyzeCsvText` 始终只解析 CSV。`analyzeJsonlText` 可直接解析 JSONL；`analyzeText` 负责内容分派：文件名 basename 以 `.jsonl` 结尾（ASCII 大小写不敏感）时强制 JSONL，否则去掉可选开头 BOM 后，首个非空字符为 `{` 时使用 JSONL，其余仍使用 CSV。文件名、`byteLength` 等选项由调用方继续传入。内嵌合成样本固定使用 CSV 路径。

上限：

- 文件 262144 字节。调用方如果先给出更大的 `byteLength`，在解析之前拒绝。超限文件的内容可以完全不读。
- 数据行 500。超过则整份拒绝，不截断后继续算。
- 每个字段 500 个 Unicode 码位。错误里只保留前 60 个码位，不把超长原文留在结果里。

UTF-8 非法序列由 `decodeUtf8` 拒绝。BOM（EF BB BF）被记下来并从正文去掉，不当成表头的一部分。

## 时间

只接受下面这种时间戳：

`YYYY-MM-DDTHH:MM:SS[.sss]Z` 或 `YYYY-MM-DDTHH:MM:SS[.sss]±HH:MM`

日期必须是真实公历日期，含闰日。时、分、秒和偏移都要落在范围内。没有 `T`、没有显式偏移、只有 `+08`、或写成 `Asia/Shanghai` 这类名字，记为 `invalid_timezone`。像 `not-a-time` 或 2 月 30 日，记为 `invalid_timestamp`。空时间记为 `missing_timestamp`。

换算用公历转 Unix 天数（Hinnant 的天数公式），再减去显式偏移，得到绝对毫秒。解析不用本机时区。测试在 `UTC`、`Pacific/Kiritimati` 和 `America/New_York` 下比对同一份样本，并另用 Python `datetime` 核对若干时刻。

显示单位：1 天 = 86400000 毫秒，是绝对时刻差，不是工作日。原始时间字符串保持原样，旁边另给 UTC。

## 哪些行进入间隔

一行在同时满足这些条件时才进入路径：

- 有个案编号、活动、证据编号
- 证据编号在全文件中只出现一次
- 不是整行重复（六个字段都相同的每一份都排除）
- 时间戳通过上面的校验

缺角色或来源会标 `missing_provenance`，但行仍可进入路径。词表外活动也进入路径，原文不改写，只是不参与「已知活动」汇总。

已知活动只有这 12 个，中文是界面对照，不是原始字段：

| 代码 | 对照 |
| --- | --- |
| inquiry_received | 询价已记录 |
| requirements_logged | 需求已登记 |
| technical_clarification | 技术澄清 |
| configuration_drafted | 配置草拟 |
| cost_estimate_prepared | 成本估算 |
| quotation_drafted | 报价草拟 |
| quotation_reviewed | 报价复核 |
| quotation_sent | 报价已发出 |
| revision_requested | 收到修订请求 |
| quotation_revised | 报价已修订 |
| quotation_accepted | 报价已接受 |
| quotation_declined | 报价已拒绝 |

「词表内完整」只表示：纳入路径的记录里既有 `inquiry_received`，又有 `quotation_accepted` 或 `quotation_declined`。这是本原型写死的定义，不是从数据里学出来的流程。发出报价不算完整。

## 顺序和间隔

同一个案里，纳入的记录按绝对时刻排序，时刻相同再按文件中的行号稳定排列。文件顺序和时间顺序不同时，标 `file_order_differs_from_time`，仍以时刻为准，不把文件顺序当成时间。

同一时刻有多条记录时，标 `simultaneous_timestamp`。这种时刻层不和其他层组成「从某一条到某一条」的等待。时钟差可以显示为跨度，但 `used_as_wait` 为 false，不进入中位数。

只有前后两个时刻层都恰好一条记录时，才产生有序步骤。持续时间是后一个绝对时刻减去前一个，单位毫秒。已知活动到已知活动的步骤进入汇总。碰到词表外活动的步骤留在个案上，标成未知步骤，不进入瓶颈。

`observed_span_ms` 是纳入记录里最早和最晚时刻的差，与排序无关。只有在没有未知步骤、没有被停用的步骤、而且已知步骤之和等于这个跨度时，`span_equals_known_step_sum` 才为 true。

## 中位数和分母

一组毫秒值先升序。奇数个取中间一个。偶数个取中间两个的算术平均。样本里的平均都能被 2 整除，所以中位数仍是整数毫秒。

分母有两个，报告和界面都写出来：

- `denominator_known_step_cases`：至少有一条已知步骤的个案数
- `denominator_all_cases`：出现过的非空个案编号数

每个活动对另外有自己的 `case_count`（有这个活动对的个案数）和 `step_count`（步骤条数）。一个个案可以贡献多步，所以步骤数可以大于个案数。

排序：中位数降序，其次最大间隔，其次步骤数，其次活动名。`primary` 是这个排序的第一名。`repeated_case_median` 是其中 `case_count >= 2` 的第一名。没有这样的间隔时就是 null，界面写「没有编造瓶颈」。文案固定为：中位数最长只描述已记录且可排序的已知活动间隔，不是原因归属。

## 正向样本的手算结果

`samples/positive-exact.csv` 有 26 行、4 个个案。下面的分钟都是绝对时刻差。

CASE-Q-1001：150、1350、1740、1110、390、1140、260。和与跨度都是 6140 分钟，即 4 天 6 小时 20 分。没有接受或拒绝，词表内不完整。

CASE-Q-1002：40、320、1140、240、270、990、75、1725、1140、240、90、3870。和与跨度都是 10140 分钟，即 7 天 1 小时。最后一步是 E-2012 → E-2013，报价发出到报价接受。这是四条里唯一的词表内完整个案。

CASE-Q-1003：询价到需求 480 分钟，需求到报价草拟 960 分钟。跨度 1 天。路径里没有技术澄清、配置、复核或发出，这些活动不会被补进去。

CASE-Q-1013：`Z` 时间，150 分钟，即 2 小时 30 分。

已知步骤一共 22 条。最长中位数是 `quotation_sent → quotation_accepted`，3870 分钟，1 个个案 / 4 个有已知步骤的个案。至少出现在 2 个个案中的最长中位数是 `technical_clarification → configuration_drafted`，1440 分钟，个案 CASE-Q-1001 与 CASE-Q-1002。

`inquiry_received → requirements_logged` 的四次间隔是 150、40、480、150 分钟，中位数 150。`requirements_logged → technical_clarification` 是 1350 与 320，中位数 835。`quotation_reviewed → quotation_sent` 是 260、75、90，中位数 90；CASE-Q-1002 贡献了后两步。

问题行在合成样本里，不改变上面四条个案的已知步骤。同时刻、重复证据、缺编号、坏时间和词表外活动都被标出，而不是被修成一条完整路径。`verbal_discount` 和 `<script>alert(1)</script>` 不进入活动对汇总。

## 观察到，以及没有推断

报告里的 `statements` 是固定句子。界面直接渲染这些句子，不另写一套结论。

观察到的是原文、通过校验的时刻差，以及两端证据编号。

没有做的是：补活动、把等待算到某个角色或部门头上、从一份文件判断整条工作流已经清楚、计算节省或投资回报、把提案动画当成观测改善。

提案动画 `proposal-parallel-clarification` 固定四拍，其中一拍把技术澄清和配置草拟画成并列，最后一拍把后续活动画紧。它的 `measured_improvement` 是 false。报告不给这张图配分钟数。

## 导出和公式

JSON 用 `JSON.stringify` 后再把 `<`、`>`、`&` 换成 `\u003c`、`\u003e`、`\u0026`。解析回去仍是原文，所以脚本模样的活动不会在 JSON 文本里变成标签。

CSV 每个字段都加引号。若去掉前导空白后以 `=`、`+`、`-`、`@`、制表符或回车开头，先加一个单引号。这只发生在导出，不改分析用的原文。

`exported_at_iso` 放在 `non_deterministic` 里。它不参与间隔。测试构造报告时不传时钟，该字段为 null。

SHA-256 只调用 `crypto.subtle.digest`。成功时 `input_sha256` 是 64 位十六进制；失败或没有 API 时，这个字段就是字符串 `unavailable`，并在 `input_sha256_reason` 里写原因。没有第二套哈希去填这个字段。

本次云端 Chrome 157 在 `file://` 且网络模拟为离线时，`crypto.subtle` 实际上可用。浏览器测试核对了报告哈希与 Node `crypto` 对同一文件字节的 SHA-256。这不能推广成「所有浏览器的 file:// 都有 WebCrypto」。单元测试会暂时拿掉 `crypto.subtle`，确认那时不会写出哈希。

## 页面边界

`src/ui.js` 只用 `textContent`、`createElement` 和属性设置文本。导入的字符串不会被当成 HTML。浏览器测试确认：脚本模样的活动是表格里的文本节点，`document.images` 为 0，脚本标签仍只有页面自己那一个，没有对话框。

页面提供「本次页面会话的文件范围许可」：按行解析文件名，去掉每行首尾空白、忽略空行并去重，匹配时区分大小写。含 `/` 或 `\` 的名单条目不会被裁成 basename，也永远不匹配 `File.name`。许可只存在于页面内存，不写入 localStorage、sessionStorage、IndexedDB 或 cookie；没有墙上时钟过期机制。启用后名单锁定，只能显式撤销或清会话后用更大的页面内单调序号新建许可。

点击「准备内嵌合成样本」后，页面在许可启用和分析之前显示 `env.sampleName` 提供的精确文件名，并保留「尚未分析」状态。该名称通过 `textContent` 显示，不作为 HTML 解释；显示名称不会代替权属确认，也不会绕过文件范围许可。

这个闸门位于 UI 的正文读取入口，不在分析引擎里。直接调用 `analyzeText`、`analyzeCsvText` 或 `analyzeJsonlText` 可以绕过本 UI 闸门；调用方不能把这些文本分析 API 当成已执行会话许可检查。本片只是 R01 的一个纯内存子项，不是完整 R01，也不是法律授权或操作系统隔离。

撤销、改选文件、准备样本或清会话会作废异步读取 token，并尝试 `FileReader.abort()`；旧成功或失败回调不再产生分析和导出。撤销或清会话还丢弃页面持有的分析、元数据、SHA、对象 URL 与已知派生 DOM 引用。`abort()` 和丢弃页面引用都不等于物理清除，已经下载的文件不能被页面收回，也不声称零痕迹。

文件选择接受 `.csv` 和 `.jsonl`，只记下 `File` 对象和大小。按下确认并导入之后才 `FileReader.readAsArrayBuffer`。超过字节上限时不创建读取。内嵌样本不经过 `FileReader`。

页面的「将输入列 time 映射为 timestamp（默认关闭）」复选框只在每次点击导入时读取。换文件保留勾选状态，但仍会重置权属确认；清除会话会关闭别名复选框。单独改变勾选不会重跑已完成的分析，也不写入任何浏览器持久存储。

清除会增加一次作废记号，丢掉分析、字节、对象 URL 和勾选。不调用浏览器存储。测试比对了导入前后的 storage 键。

内容安全策略是 `default-src 'none'`，并单独禁止连接、字体、图片、worker。内联脚本和内联样式是自包含页面所必需的。本次测试里，本机 blob 下载仍然成功，下载目录出现 JSON 和 CSV。这是 Chrome 157 的观察，不是对所有浏览器的保证。

构建脚本把样本嵌进脚本时会转义 `<`，避免样本里的 `</script>` 提前结束脚本标签。

页面加载时把样本放在 `globalThis.FDE_EMBEDDED_SAMPLE_CSV`，但不会分析它。这是页面自带的合成文本，不是使用者导入的数据。清除不改写 HTML。

网络：源码和生成页面不包含 `fetch(`、XHR、WebSocket、service worker、远程 URL。唯一允许出现的 `http://` 文本是样本里的 `http://evil.example`，它被当作普通字符串。本次浏览器测试在离线模拟下只看到对 `file://` 文档本身的一次请求。

## FM-CB1-P0-QR01 合成事件质量报告

`src/quality-report.js` 导出异步函数 `buildQualityReportFromText(text, options)`。`options` 接收 `filename`、仅严格 `true` 启用的 `acceptTimeAlias`、缺省为空数组的 `declared_required_activities`，以及缺省为 `null` 的 `process_population`。报告固定使用规则版本 `FM-CB1-P0-QR01.v0`、算法版本字面量 `box-w01.1.1`、包版本 `0.1.0` 和权限标记 `synthetic-no-grant`。

该函数只借用现有 `analyzeText` 的整份接受、字段归一化与文件级错误。质量报告自行按六个逻辑字段 `case_id`、`activity`、`timestamp`、`role`、`source`、`evidence` 执行严格分类：任一空值（包含空 `role`）都不进入确定流程；重复只计完全相同签名的后续行。它不使用旧引擎的 `excluded_from_duration` 或 `buildReport` 摘要代替 QR01 口径。

节点保留 1 起算原始提交行号。同刻节点保留但不造边；缺少已声明活动时不补节点，也不建立跨越该缺口的边。`elapsed_ms` 只是绝对时刻间的自然历时，不是人工工时或收益。无流程总体时覆盖率为 `null`；报告始终不声称已重建组织级完整流程，也不补造节点。

输入 UTF-8 字节通过 `crypto.subtle` 计算 SHA-256；`report_id` 是 `qr01-` 加输入哈希前 16 个十六进制字符，不包含时钟字段。构建器在 `src/engine.js` 之后、`src/ui.js` 之前内联该模块；页面加载不会自动分析。这一窄增量不改变时间列、会话许可、撤销、旧回调、内嵌样本名称可见或权属确认契约。

## 为什么没有引入现成库

CSV、JSONL、日期和界面都写在这个仓库里，运行时依赖是零。没有使用 Papa Parse、D3、React 或其他组件库。原因是最终页面必须在 `file://`、无网络、无安装的条件下打开，而且后面还要替换部件。输入接口是 `analyzeCsvText`、`analyzeJsonlText` 和 `analyzeText`，报告接口仍是 `buildReport` 与 `stringifyReport`。换解析器时应继续通过现有测试向量，而不是在这一步先选定一个重型栈。

## 自测不是验收

`evidence/` 保存的是这次实现时的原始输出。失败时也不会改测试去变绿。复核者应在自己的环境重新执行 README 里的命令。Mac Apple Silicon 和真实隔离部署都还没有做。

## 建议的下一原子任务

BOX-W02：给同一份 CSV 和 `box-w01.1.1` 写一份独立复核清单。复核者只运行测试和 `file://` 脚本，比对 JSON 里的分母、中位数，以及在 WebCrypto 可用时的 `input_sha256`。仍然不接模型、不接客户系统。可选的更小一步是把 CSV 解析收成一个可替换函数，并保留现在这些测试向量，方便别人比较开源解析库。不要在这一步引入界面框架或声称真实客户案例。
