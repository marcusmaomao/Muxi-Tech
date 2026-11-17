# FDE Evidence Box · BOX-W01

这是一个离线、只读、规则计算的证据原型。它读一份**合成的**工业装备销售报价事件表，标出数据质量问题，并只在时间戳足够可靠时计算个案路径和间隔。

它不是在线 AI 平台，不连接模型，不声称客户收益。页眉上的移动线条只是装饰。深色区域里的「提案」是绘图，不是已经发生的改善。

工作名称是 **FDE Evidence Box**。界面不使用其他公司的标志或官方界面。

## 本切片做了什么

BOX-W01 已在这个仓库里可运行：

- 单个自包含页面 `offline-demo.html`。用浏览器以 `file://` 打开即可，不需要安装包，不加载远程字体、脚本或图片。
- 内嵌合成样本，以及由使用者亲自选择的本地 CSV。不会扫描文件夹，也不会在确认前读取文件。
- 每次导入都要勾选「有权使用」。确认不写入浏览器存储，清除或下一次导入都要重新确认。
- UTF-8（可带 BOM）、引号字段。超过 262144 字节、500 行或单字段 500 个码位时整份拒绝。
- 原文事件表、质量旗标、个案路径、间隔、分母、瓶颈证据跳转。
- 观测回放和提案动画：播放、暂停、逐步、速度、键盘、减少动态。
- 筛选只改变表格显示。
- 本机 JSON 报告和消毒后的 CSV。SHA-256 只在 `crypto.subtle` 可用时计算，否则报告写 `unavailable`。
- 清除会丢掉本次导入的内存状态。

规则引擎在 `src/engine.js`，算法版本 `box-w01.1.0`。页面里的脚本由这个文件生成，测试会核对两者结果一致。

## 本切片没有做什么

这些是后续能力，页面上标为未交付，代码里也没有：

- 模型集成、OCR、CRM 回写、加密与身份认证
- 连接客户系统、购买、对外通信、发布、合并
- 用少量文件宣布整条工作流已经清楚
- 节省时间、金额或投资回报

草稿 PRD 里的其他条目不是这一次的实现范围。

## 验证状态

下面几项**没有**在这里被验证：

- Mac、Apple Silicon 上的打开与操作。这里的浏览器测试是云端 Linux 上的 Chrome，不能当作 Mac 测试。
- 真实隔离网络（air-gapped）机器上的部署。测试只在本环境用 Chrome 的离线模拟和 `file://` 做了一次。
- 独立验收。`evidence/` 里的日志是实现者自己跑的，后面的复核者应重新执行命令。

这次运行没有关联的 environment id（`environment` 为 null）。运行标识是 `bc-a939fa68-42f1-5adb-823e-7d0c2d32f66f`。提交哈希用 `git rev-parse HEAD` 查看，不写进源码，避免文件把自己的哈希算进去。

## 怎么打开

不需要 `npm install`。

1. 用 Chrome、Firefox 或 Safari 打开仓库根目录的 `offline-demo.html`。地址应类似 `file:///.../offline-demo.html`。
2. 可以关掉网络后再打开。页面自己不会发请求。
3. 勾选使用权，然后「准备内嵌合成样本」或选择本地 CSV，再按「确认并导入」。
4. 合成样本在 `samples/synthetic-quotation-events.csv`。它是虚构事件，并故意包含缺字段、乱序、重复、词表外活动、脚本模样的文本和表格公式模样的文本。请在证据盒里导入。不要把这份原始 CSV 当成已经消毒的表格用表格软件打开后执行公式。
5. 导出的 CSV 才会给公式样前缀加上单引号。

只改了 `src/` 或样本之后，才需要重新生成页面：

```bash
node scripts/build-html.mjs
```

生成页面只使用 Node 自带模块。打开页面仍然不需要 Node。

## 怎么测试

```bash
node --test tests/engine.test.js tests/safety.test.js tests/html-artifact.test.js
node tests/browser-file-protocol.mjs
node scripts/run-all.mjs
```

`run-all` 会把原始输出写到 `evidence/node-test.log`、`evidence/browser-file-protocol.console.log` 和 `evidence/exit-codes.txt`。浏览器测试另外写 `evidence/browser-file-protocol.log`，截图在 `evidence/screenshots/`。浏览器测试需要本机的 `google-chrome`，会以无头方式打开 `file://` 页面，并打开 Chrome 的离线网络模拟。

正向样本 `samples/positive-exact.csv` 的间隔是手算的分钟数，测试锁定这些数字，而不是让程序自己生成期望值。说明见 `docs/技术说明-BOX-W01.md`。

## 样本

| 文件 | 作用 |
| --- | --- |
| `samples/positive-exact.csv` | 四条时间戳完整的合成个案，用来核对间隔 |
| `samples/synthetic-quotation-events.csv` | 正向样本加上质量问题和恶意模样的字段，页面内嵌的就是这一份 |
| `samples/issue-rows.csv` | 只含问题行，用来和正向样本拼成上面那份 |
| `samples/invalid-header.csv` | 表头不对，应整份拒绝 |
| `samples/unclosed-quote.csv` | 引号未闭合，应整份拒绝 |

个案 `CASE-Q-1001` 的已知步骤和是 4 天 6 小时 20 分。`CASE-Q-1002` 是 7 天 1 小时，并且是这四条里唯一同时有询价和接受的个案。`CASE-Q-1003` 从需求直接到报价草拟，中间没有的活动不会被补上。
