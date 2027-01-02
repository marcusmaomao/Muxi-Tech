<!-- 本文完整收录 2027-01-02 核验的 7 仓深度分析。安装命令以 README.md 与 scripts/install-factory-tools.sh 的当前官方核验结果为准。 -->

# 土豆姐（Lauren Tan / @poteto）通宵软件工厂 7 大开源仓库深度分析与部署实证报告

> **核验时间**：2027-01-02 22:08（UTC+8）
> **验真原则**：严格遵循「直接对象验真」铁律——所有仓库元数据、目录树、技能数量、安装方式均直接取自 GitHub API / 仓库源码与文档；所有本机工具状态均以实际执行的 `which`、`--version`、`--help` 命令输出及退出码为准，零编造、零猜测。

---

## 一、7 个开源仓库全景对比表

> **关键核验纠偏**：清单第 7 项 `github.com/poteto/brainma` 经 GitHub API 与原始文件拉取实测均返回 **HTTP 404 Not Found**，系链接末尾被截断。通过检索 `@poteto` 公开仓库列表核实，其真实完整仓库为 **[`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing)**（4,448 Star，Python，MIT）。

| # | 仓库（已核验链接） | 状态 / Star / 主语言 / License / 最近推送（UTC+8） | 核心定位（工厂环节） | 真实官方安装/接入方式 | 本机（box）实测状态 |
|---|---|---|---|---|---|
| 1 | [`poteto/noodle`](https://github.com/poteto/noodle) | 公开 / **5,035** / Go / MIT / 2026-03-19 15:46 | **多 Agent 编排调度器**（厨房总厨循环 + Git Worktree 隔离） | macOS: `brew install poteto/tap/noodle`<br>Linux: 下载 GitHub Releases 二进制放 PATH；项目内补 `.noodle.toml` 与 `.agents/skills/noodle/` | **已全局安装并实测通过**<br>`/home/box/.local/bin/noodle`<br>`v0.1.5`（exitCode=0） |
| 2 | [`cursor/plugins/tree/main/pstack`](https://github.com/cursor/plugins/tree/main/pstack) | 公开（位于 `cursor/plugins`，**34,732** Star）/ TS+Markdown / MIT（`pstack/plugin.json` v0.15.51）/ 2027-01-02 16:17 | **核心 60 技能方法论栈**（60 Skills + 2 Agents + 1 Automation，22 套 Playbook） | Cursor: `/add-plugin pstack`（插件市场 ID `9717366`）<br>Claude Code: `/plugin marketplace add cursor/plugins` + `/plugin install pstack@cursor-plugins` | **非 CLI 二进制（插件/Skill 集）**<br>需在 Cursor / Claude Code 插件市场接入 |
| 3 | [`poteto/how`](https://github.com/poteto/how) | 公开 / **1,721** / Markdown（无代码语言）/ MIT / 2026-04-15 06:14 | **老代码架构深度拆解**（Explain + Critique 双模式，并行扇出探索） | 作为 Cursor Plugin / Skill 导入；**注：已内置收录于 `pstack/skills/how`**，装 `pstack` 后无需重复装 | **非 CLI 二进制（纯 Skill 插件）**<br>通过 `pstack` 或独立 Skill 目录接入 |
| 4 | [`poteto/verification-skill-example`](https://github.com/poteto/verification-skill-example) | 公开 / **533** / Markdown / 无声明 License / 2026-07-31 04:07 | **项目级实证验收模板**（行为级 Feature Map + CDP 操控验收规范） | 参考样板仓库（含 30 份虚构 Atlas 特性文档，驱动脚本 `control-atlas.mjs` 刻意省略）；按其目录范式复制到业务仓 `.cursor/skills/verify-<app>/` 改造 | **非 CLI 二进制（参考样板）**<br>需按业务仓自行落地 Feature Map 与驱动脚本 |
| 5 | [`microsoft/playwright`](https://github.com/microsoft/playwright) | 公开 / **104,201** / TypeScript / Apache-2.0 / 2027-01-02 17:01 | **浏览器自动化、截图、Trace 与录屏底座** | 项目测试: `npm init playwright@latest`<br>Agent CLI: `npm i -g @playwright/cli@latest`<br>MCP: `npx @playwright/mcp@latest`（插件市场 ID `48677659`） | **已全局安装并实测通过**<br>`/home/box/.local/bin/playwright`<br>`Version 1.65.0`（exitCode=0）；本机已有 `/usr/bin/google-chrome` |
| 6 | [`antithesishq/bombadil`](https://github.com/antithesishq/bombadil) | 公开 / **5,107** / Rust / MIT / 2026-12-31 04:49 | **属性驱动破坏性 UI 找茬测试**（Web / Terminal 自主探索 + 时序性质校验） | Linux/macOS: 下载 GitHub Releases 单文件二进制放 PATH；或 `npm i -D @antithesishq/bombadil`；内置 `bombadil skill setup` 注入 Agent 技能 | **已全局安装并实测通过**<br>`/home/box/.local/bin/bombadil`<br>`bombadil 0.9.0`（exitCode=0） |
| 7 | [`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing)<br>*(原清单截断为 `poteto/brainma`，404)* | 公开 / **4,448** / Python+Markdown+Shell / MIT / 2026-02-28 03:47 | **持久记忆与技能自进化闭环**（Obsidian 兼容 Markdown 记忆库 + 6 技能 + 2 钩子） | 项目级复制接入：复制 `brain/`、`.agents/skills/`、`.claude/hooks/`，合并 `.claude/settings.json` 与 `CLAUDE.md` | **非 CLI 二进制（Markdown Vault + Hooks）**<br>按项目目录复制启用 |

---

## 二、逐仓深度技术拆解

### 1. `poteto/noodle` —— 通宵工厂的“总厨调度引擎”
- **仓库实证**：Go 编写（`go.mod`），1,770 个文件对象，最新 Release 为 `v0.1.5`（2026-03-04 UTC+8），提供全平台预编译二进制。
- **核心架构（Kitchen Brigade 厨房编队模型）**：
  - **Skill 即调度单元**：在普通 Skill 的 YAML Frontmatter 中只新增一个自然语言字段 `schedule`（例如 `schedule: "After execute completes and all tests pass."`），让静态 Skill 变成可自主触发的阶段节点。
  - **状态机与文件契约**：总厨（Scheduler）读取 `.noodle/mise.json`（项目全景状态：backlog、活跃 Agent、历史记录、已注册 Skill），生成订单 `.noodle/orders-next.json`；Go 主循环推进订单，为每个任务拉起独立 **Git Worktree** 并派发底层编码 Agent（支持 Claude / Codex，通过 `.noodle.toml` 路由模型）。
  - **最小闭环与扩展性**：最小闭环是 `schedule → execute → merge`；可通过新增带 `schedule` 的 Skill 串联 `adversarial-review`、`verification`、`reflect` 等多阶段流水线。
  - **核心 CLI 命令**：`noodle start`、`noodle status`、`noodle skills list`、`noodle worktree {create,exec,merge,cleanup,list,prune}`、`noodle event emit`、`noodle schema list`、`noodle reset`。

### 2. `cursor/plugins/tree/main/pstack` —— 核心 60 技能方法论栈（v0.15.51）
- **目录结构实证**：
  - `skills/`：**实测恰好 60 个技能目录**。
  - `agents/`：**2 个专职子 Agent**（`poteto-agent.md`、`comment-sicko.md`）。
  - `automations/`：**1 个自动化任务**（`benny`）。
  - `plugin.json`：版本 `0.15.51`，MIT，作者 Lauren Tan。
- **核心设计哲学**（“要快先深 / If you want to go fast, go deep first”）：
  - **统一入口 `/poteto-mode`**：内置 **22 套严格 Playbook**，覆盖全工程生命周期：
    - 排障与性能：`investigation`、`bug-fix`、`perf-issue`、`hillclimb`（指标科学爬坡）、`runtime-forensics`、`trace-forensics`
    - 构建与重构：`feature`、`refactoring`、`prototype`、`visual-parity`（像素级 UI 对齐）
    - 无人值守与通宵交付：`autonomous-run`、`autopilot-full`（一 PR 一负责人 + Swarm 独立验真 + 自动合并）、`autopilot-stack`（叠栈 PR 待人工合并）、`babysit`（盯 CI/冲突/评审直至可合并）、`shipping`、`session-pickup`、`pause-safely`、`worktree-cleanup`、`opening-a-pr`
    - 技能工程：`authoring-a-skill`、`eval`（盲测 Skill 效果）
  - **四大类技能协同**：
    1. **沟通与对齐（直接对应你已采纳的准则）**：`in-your-own-words`（复述目标）、`sharpen`（更深而非更大）、`reframe`（补足专业词汇）、`ketchup` / `ketchup-video` / `bro`（进度与待决事项同步）、`teach`。
    2. **深度认知与设计**：`how`（架构拆解）、`why`（查提交/PR 历史动机）、`blast-radius`（变更影响面实跑证明）、`architect`、`statechart`。
    3. **并行编排与对抗审校**：`arena`（N 路并行实现择优）、`swarm`（N 路切分并行执行汇总）、`interrogate`（多模型对抗找茬，只保留实跑证实的缺陷）、`unslop`（去 AI 味垃圾代码）、`no-comments`。
    4. **22 条工程原则 Skill（`principle-*`）**：将“直接对象验真（`principle-prove-it-works`）”、“先减后加（`principle-subtract-before-you-add`）”、“把教训编码进结构/Lint（`principle-encode-lessons-in-structure`）”、“守卫上下文窗口”等全部原子化。
  - **跨端适配**：Cursor 原生通过 `/add-plugin pstack` 安装；Claude Code 通过官方生成器输出至 `harness/pstack/`，命令自动加 `/pstack:` 前缀。

### 3. `poteto/how` —— 老代码架构拆解专家
- **仓库实证**：14 个文件对象，包含 `.cursor-plugin/plugin.json`、`skills/how/SKILL.md` 及 4 份提示词模板（`explorer-prompt.md`、`explainer-prompt.md`、`critic-prompt.md`、`critique-rubric.md`）。
- **工作原理**：
  - **自动路由**：简单问题单 Agent 端到端解释；跨多模块/服务的复杂问题自动拆解为 **2–4 个并行探索视角**，扇出多个 Explorer 子 Agent 并行读取源码，再由 Synthesis Agent 消解矛盾、合成为结构化文档（Overview / Key Concepts / How It Works / Where Things Live / Gotchas）。
  - **Explain 与 Critique 双模式**：当提问含设计评估意图时，先完成 Explain，再派发**多模型独立 Critic** 对照 `critique-rubric.md` 暴露架构缺陷。
  - **与 `pstack` 关系**：`pstack` 已经完整内置了 `/how` 技能。

### 4. `poteto/verification-skill-example` —— 项目级实证验收与 Feature Map 范式
- **仓库实证**：42 个文件对象，核心是 `.cursor/skills/verify-atlas/SKILL.md` + `references/features/` 下的 `README.md` 与 **30 份行为级特性文件**（如 `command-palette.md`、`multi-surface-journeys.md`、`live-preview.md` 等）。驱动脚本 `control-atlas.mjs` 刻意省略，展示的是结构契约。
- **核心洞察（为什么不用 Wiki）**：
  - Wiki 是给人读的，Agent 重读全量 Wiki 会耗尽上下文窗口；**Skill + 行为级 Feature Map** 按变更精准加载单份特性文件。
  - 每份特性文件只回答 4 个可执行问题：**有什么功能、用户怎么进入、如何用驱动脚本操控、哪些地方最容易“撒谎”（假通过）**。
  - **Checkout 隔离机制**：通过 `test -f .git` 自动识别 Git Worktree，强制使用 `--checkout` 派生独立 CDP 端口与 `user-data-dir`，避免通宵并行验收时污染主会话或争抢 9222 端口；先跑 `doctor` 自检，再收集截图、DOM 断言、网络与刷新回环证据。

### 5. `microsoft/playwright` —— 浏览器操控、截图、Trace 与录屏底座
- **仓库实证**：104,201 Star，v1.65.0，支持 Chromium / Firefox / WebKit 单一 API 驱动。
- **在软件工厂中的三重角色**：
  1. **E2E 与实证取证**：自动等待、Web-first 断言、页面截图（`playwright screenshot`）、PDF、录屏与时间线 Trace 回放（`playwright trace` / `show-trace`）。
  2. **Coding Agent 专用通道**：官方已提供 `@playwright/cli` 与 `@playwright/mcp`，让 Agent 直接通过 CLI 或 MCP 操控页面。
  3. **自定义验收脚本底层**：为 `verify-<app>` 里的 CDP / 浏览器操控脚本提供可靠驱动。

### 6. `antithesishq/bombadil` —— 属性驱动破坏性 UI 找茬测试
- **仓库实证**：Antithesis 开源，Rust 编写（`v0.9.0`），支持 **Browser（CDP）/ BiDi（实验）/ External（SwiftUI/Compose/Flutter 实验）/ Terminal UI** 四种驱动。
- **核心机制（为什么能测出 Playwright 测不出的 Bug）**：
  - 传统 E2E 脚本只走“开发想到的固定路径”；Bombadil 是**自主状态空间探索器 + 属性测试（Property-based Testing）引擎**。
  - 开发者用 TypeScript 编写规范模块（Specification），导出两类对象：**不变量/时序属性（Properties）**（例如“任意操作序列后不得出现白屏/未捕获异常/状态撕裂”）与 **动作生成器（Action Generators）**。
  - Bombadil 在限定时间（如 `--time-limit=5m`）内高强度随机+引导式乱点、输入、跳转、并发操作，一旦违背属性即输出可回放的**二进制 Trace**（`bombadil trace` 查看每一步状态转移）。
  - **原生 Agent 友好**：内置 `bombadil skill setup` 命令，可直接把 `fuzzing-with-bombadil`、`writing-bombadil-specifications`、`investigating-bombadil-failures` 等技能安装给本机 Coding Agent。

### 7. `poteto/brainmaxxing`（原清单截断 `poteto/brainma`）—— 持久记忆与技能反思进化
- **仓库实证**：52 个文件对象，包含 `brain/`（`index.md` + `plans/` + **16 份 starter 工程原则**）、6 个 Skill（`brain` / `reflect` / `meditate` / `ruminate` / `plan` / `review`）、2 个 Shell Hook（`inject-brain.sh` 启动注入索引、`auto-index-brain.sh` 变更自动重建索引）及 1 个历史对话挖掘脚本（`extract-conversations.py`）。
- **三层自学习闭环**：
  - `/reflect`（会话后）：提炼本轮踩坑与纠偏写入 `brain/`（同时兼容 Obsidian 人工浏览）。
  - `/ruminate`（周期性）：用 Python 脚本挖掘历史对话里 `/reflect` 漏掉的重复偏好与隐性知识。
  - `/meditate`（积累后）：审计 `brain/` 与现有 Skills 之间的矛盾，**裁剪过期记忆并直接反向升级 Skill 与原则**。

---

## 三、7 件套“通宵软件工厂”完整闭环协作链路

这 7 个项目并非零散工具，而是构成一条**“认知 → 规范 → 编排 → 执行 → 双重实证验收 → 反思进化”**的无人值守闭环：

```text
[1. 认知老代码] poteto/how（或 pstack 内置 /how）
      │  并行扇出探索源码 → 输出架构地图与设计缺陷清单
      ▼
[2. 规范与方法论] cursor/plugins/pstack（/poteto-mode 22套 Playbook + 22条原则）
      │  /in-your-own-words 对齐目标 → /architect 定数据边界 → 拆可独立验证原子任务
      ▼
[3. 无人值守编排] poteto/noodle（Go 调度循环）
      │  读 .noodle/mise.json → 写 orders-next.json → 为每个任务拉独立 Git Worktree 并行派发 Agent
      ▼
[4. 双重实证验收（编码与验证分离）]
      ├─ 确定性路径验真：verification-skill-example（Feature Map 范式） + microsoft/playwright（截图/DOM/录屏/Trace）
      └─ 破坏性边界找茬：antithesishq/bombadil（TS 属性规范 + 自主乱点探索 + 二进制 Trace 复现）
      │  （未过验真退回 Worktree 修复；全部实证通过后由 noodle/pstack 合入或开 PR 待审）
      ▼
[5. 持久记忆与自进化] poteto/brainmaxxing（/reflect + /ruminate + /meditate + Hooks）
      │  把今晚踩过的坑、修过的 Bug 沉淀进 brain/ → 反向迭代 Skills、原则与 Lint 规则
      └─► 反馈回下一个通宵班次（越跑越稳，越跑越少犯同类错）
```

> **与你现有 POTETO-MODE 体系的契合点**：你设定的「Verification is all you need」「角色隔离」「Feature Map 为基准」「不认口头自述只认实跑证据」正是 `pstack` + `verification-skill-example` + `bombadil` 的原生内核；`noodle` 补齐多 Worktree 通宵排班，`brainmaxxing` 补齐跨夜记忆自进化。

---

## 四、本机（box）全局安装实测清单一览

### A. 本机已完成全局安装并通过实测验真的 CLI 工具（3 项）

| 工具 | 实测路径（`which`） | 实测版本（`--version`） | 退出码 | 说明 |
|---|---|---|---|---|
| **noodle** | `/home/box/.local/bin/noodle` | `v0.1.5` | `0` | 官方 Linux amd64 Release 二进制，`noodle --help` 全部子命令正常输出 |
| **bombadil** | `/home/box/.local/bin/bombadil` | `bombadil 0.9.0` | `0` | 官方 Linux x86_64 Release 二进制，支持 `browser` / `terminal` / `trace` / `skill` |
| **playwright** | `/home/box/.local/bin/playwright` | `Version 1.65.0` | `0` | 本机已全局就绪；系统已存在 `/usr/bin/google-chrome`（如需 Playwright 托管浏览器可执行 `playwright install chromium`） |

### B. 需通过插件市场或项目级模板接入的组件（4 项，非独立 CLI）

| 组件 | 类型 | 接入位置与精确方式 |
|---|---|---|
| **pstack** | Cursor / Claude Code 插件（60 Skills） | Cursor 内执行 `/add-plugin pstack`（或插件市场 ID `9717366`）；Claude Code 内执行 `/plugin marketplace add cursor/plugins` 与 `/plugin install pstack@cursor-plugins` |
| **Playwright MCP** | MCP 插件（可选补充） | 插件市场 ID `48677659`，或 `npx @playwright/mcp@latest` |
| **how** | Cursor Skill 插件 | **已随 `pstack` 自动内置**（`/how`），无需重复安装 |
| **verification-skill-example** | 项目级验收样板 | 复制 `.cursor/skills/verify-atlas/` 结构到具体业务仓库，改写为 `verify-<your-app>` 并配套驱动脚本 |
| **brainmaxxing** | 项目级记忆 Vault + Hooks | 复制 `brain/`、`.agents/skills/`、`.claude/hooks/` 到目标仓库并合并 `.claude/settings.json` 与 `CLAUDE.md` |

### C. 若需同步在你的 MacBook Pro（`jamesmaoMacBook-Pro`）全局安装，对应命令如下

```bash
# 1. Noodle（macOS 官方 Homebrew Tap）
brew install poteto/tap/noodle && noodle --version

# 2. Bombadil（Apple Silicon 官方二进制，勿用浏览器下载以避开 GateKeeper）
mkdir -p ~/.local/bin
curl -fsSL -o ~/.local/bin/bombadil https://github.com/antithesishq/bombadil/releases/download/v0.9.0/bombadil-aarch64-darwin
chmod +x ~/.local/bin/bombadil && bombadil --version

# 3. Playwright CLI（Agent 专用全局 CLI）
npm i -g @playwright/cli@latest && playwright --version

# 4. 让 Bombadil 自动把自身 Skill 注入本机 Coding Agent
bombadil skill setup && bombadil skill status
```

---

## 五、从 0 到 1 跑通第一条“通宵软件工厂”任务使用指南

以任意现有业务仓库（例如 `Muxi-Tech`）为例，推荐按以下 **5 步** 渐进上线（先白天跑通单任务，再开夜间监督模式）：

### 第 1 步：装好方法论与记忆底座（10 分钟）
1. 在 Cursor 中执行 `/add-plugin pstack`，然后运行 `/setup-pstack` 选定各角色模型与推理预算。
2. 在目标仓库根目录引入 `brainmaxxing` 的 `brain/`、`.agents/skills/` 与 `.claude/hooks/`，让每次会话自动加载 `brain/index.md`。
3. 运行 `bombadil skill setup`，让 Agent 具备自动编写 Bombadil 属性规范与排查失败 Trace 的能力。

### 第 2 步：先摸清老代码与建立验收基准（20 分钟）
1. 对要改造的模块执行：
   ```text
   /how 梳理一下 <目标模块> 的核心数据流与状态管理，并 critique 当前设计的架构风险
   ```
2. 参考 `verification-skill-example`，在仓库内创建 `.cursor/skills/verify-<app>/`（可用 `pstack` 内置的 `/create-verification-skill` 辅助生成），至少为当前改造模块写出 **1 份行为级 Feature Map**，并明确启动、健康检查（`doctor`）、截图/DOM 断言命令。

### 第 3 步：接入 Noodle 多 Agent 调度器（10 分钟）
1. 在项目根目录放置 `.agents/skills/noodle/SKILL.md`（及 `references/`）与 `.noodle.toml`（初始强烈建议 `mode = "supervised"`，等人工确认合并，切勿直接全自动合并）：
   ```toml
   mode = "supervised"

   [routing.defaults]
   provider = "codex"   # 或 "claude"
   model = "gpt-5.4"    # 按你的可用订阅模型调整

   [skills]
   paths = [".agents/skills"]
   ```
2. 检查识别到的技能与状态：
   ```bash
   noodle skills list
   noodle status
   ```

### 第 4 步：跑通“构建 → Playwright 验真 → Bombadil 找茬”单任务闭环
1. 用 `/poteto-mode` 发起带实证验收要求的需求：
   ```text
   /poteto-mode 实现 <小而独立的原子需求>。完成后用 Playwright 跑通 Feature Map 中的正常/异常/刷新回环路径并输出截图证据，再用 Bombadil 跑 2 分钟属性破坏性测试，零违规后再开 PR。
   ```
2. 手动或由 Agent 触发 Bombadil 破坏性找茬（Web 或 CLI）：
   ```bash
   # Web UI 找茬测试（1–5 分钟）
   bombadil browser test --time-limit=2m http://localhost:3000

   # 若有自定义属性规范
   bombadil browser test --time-limit=5m --specification ./bombadil/spec.ts http://localhost:3000

   # 发现违规时回放二进制 Trace
   bombadil trace ./bombadil-output/trace.bin
   ```
3. 若需要多任务通宵排队，启动 Noodle 循环（建议先在独立分支或 `supervised` 模式下试跑 2–3 个原子任务）：
   ```bash
   noodle start
   ```

### 第 5 步：晨间收网与记忆进化（5 分钟）
1. 醒来后先运行 `/bro` 或 `/ketchup` 获取自昨晚以来的执行摘要、验真证据与待你拍板的 PR 列表。
2. 审核合并后，执行 `/reflect` 把本次踩坑写入 `brain/`；每周运行一次 `/meditate` 清理过期记忆、把高频人工纠偏沉淀为 Lint/类型/属性测试。

---

## 六、你的 GitHub 仓库现状（`marcusmaomao`）与“放入独立组”落点建议

### 1. 现状实测（只读核查，未做任何写入）
通过 `cursor-github` 与 `gh repo list marcusmaomao` 双重核验，你的 GitHub 账号 `marcusmaomao` 当前仅有 **1 个公开仓库**：
- **[`marcusmaomao/Muxi-Tech`](https://github.com/marcusmaomao/Muxi-Tech)**（默认分支 `main`，公开，最近推送 `2026-12-28 11:46 UTC+8`）
- 顶层目录结构实测如下：
  - 根配置与治理：`.github/`、`.gitleaks.toml`、`.trivyignore`、`CLEAN_ROOM.md`、`LICENSE`、`NOTICE`、`README.md`
  - 主业务模块：`backend/`、`frontend/`、`deploy/`、`docs/`、`e2e/`、`offline-fde-box/`
  - **独立子项目分组目录**：`projects/`（当前已有 `projects/paperclip-enterprise/`）

### 2. “放入我的仓库独立组里面”的 3 种落地建议（待你确认后执行）

| 方案 | 精确落点 | 优点 | 注意事项 |
|---|---|---|---|
| **方案 A（推荐，最契合现有结构）** | 在 `marcusmaomao/Muxi-Tech` 的现有独立组目录 `projects/` 下新建 **`projects/poteto-factory/`**，通过 **PR** 合入 | 与 `projects/paperclip-enterprise/` 保持完全一致的独立组规范，自动走现有 `ci.yml` / `security.yml` 校验；内放本深度分析文档、7 仓索引清单（`manifest.yaml`）、可复用 `.noodle.toml` / `brainmaxxing` / `verify-template` 脚手架与一键安装脚本，**不把 10 万星的 Playwright 等巨型上游源码直接塞进业务仓污染体积** | 需走 PR 流程并由你确认合并（符合 `Muxi-Tech` 仓库规范） |
| **方案 B（彻底隔离为工具库）** | 在 `marcusmaomao` 下新建独立仓库 **`marcusmaomao/poteto-factory`**（公开或私有），用 Git Submodule 或脚手架模板管理 7 个仓库 | 与沐曦本体平台主业务代码完全物理隔离，适合作为你所有项目的通用“通宵软件工厂母版” | 需你授权新建仓库 |
| **方案 C（双端同步）** | 选方案 A 或 B 入仓，**同时**在你的 MacBook Pro（`jamesmaoMacBook-Pro`）全局安装 `noodle` + `bombadil` + `@playwright/cli` 并拉取该独立组目录 | 云端 box 与本地 Mac 开箱一致，随时可在 Mac 的 Cursor 里直接开跑 | Mac 端安装需你确认后远程执行 |
