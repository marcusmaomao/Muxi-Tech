# 通宵软件工厂 · poteto-factory

本目录是 `Muxi-Tech` 下的独立项目组，组织方式与 [`projects/paperclip-enterprise/`](../paperclip-enterprise/) 相同：自带 README、文档、清单和脚本，不把上游巨型仓库源码 vendoring 进本仓。

它把 Lauren Tan（[@poteto](https://github.com/poteto)）公开的 7 个开源组件收成一条可落地的闭环：

`how` → `pstack` → `noodle` → `verification-skill-example` + `playwright` & `bombadil` → `brainmaxxing`

本仓只提供索引、起步模板和安装脚本。Playwright、Noodle、Bombadil 等上游代码仍从官方渠道安装。净室边界见仓库根目录 [`CLEAN_ROOM.md`](../../CLEAN_ROOM.md)：不复制 qOntology 或其他受限第三方实现。本组合的模板是沐曦自写的轻量脚手架。

完整核验报告见 [`docs/7-repos-deep-analysis.md`](docs/7-repos-deep-analysis.md)。机器可读索引见 [`manifest/repos.json`](manifest/repos.json)。

## 7 个已核验仓库

清单第 7 项曾写成 `poteto/brainma`。2027-01-02 实测 `https://github.com/poteto/brainma` 返回 **HTTP 404**。真实仓库是 [`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing)。

| # | 仓库 | 工厂环节 | 接入方式 |
|---|---|---|---|
| 1 | [`poteto/how`](https://github.com/poteto/how) | 老代码架构拆解 | Cursor Skill / 插件；已内置于 `pstack` 的 `/how` |
| 2 | [`cursor/plugins` 中的 `pstack`](https://github.com/cursor/plugins/tree/main/pstack) | 方法论与 60 个技能 | Cursor：`/add-plugin pstack` |
| 3 | [`poteto/noodle`](https://github.com/poteto/noodle) | 多 Agent 编排与 Git Worktree 隔离 | CLI：macOS 用 Homebrew，Linux 用 GitHub Release |
| 4 | [`poteto/verification-skill-example`](https://github.com/poteto/verification-skill-example) | 行为级 Feature Map 验收样板 | 按业务仓改写成 `verify-<app>` |
| 5 | [`microsoft/playwright`](https://github.com/microsoft/playwright) | 浏览器驱动、截图、Trace、录屏 | 项目测试用 Playwright；Agent 用 `@playwright/cli` |
| 6 | [`antithesishq/bombadil`](https://github.com/antithesishq/bombadil) | 属性驱动的破坏性 UI 找茬 | GitHub Release 单文件二进制，或 npm `@antithesishq/bombadil` |
| 7 | [`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing) | 持久记忆与技能自进化 | 把 `brain/`、技能和 hooks 复制进目标仓库 |

许可证：`how`、`noodle`、`pstack`、`bombadil`、`brainmaxxing` 为 MIT；Playwright 为 Apache-2.0；`verification-skill-example` 未声明许可证，只作结构参考，不要整仓复制。

## 快速开始

需要 macOS 或 Linux、`curl`、`tar`、Node.js 与 npm。把 `~/.local/bin` 放进 `PATH`。

```bash
# 在 Muxi-Tech 仓库根目录执行
bash projects/poteto-factory/scripts/install-factory-tools.sh
```

脚本会幂等安装并当场执行版本命令：

- `noodle`
- `bombadil`
- `@playwright/cli`（命令名是 `playwright-cli`，不是 `playwright`）

`pstack`、`how`、验收样板和 `brainmaxxing` 不是独立 CLI，按下面步骤接入。

### macOS

```bash
# 1. Noodle（官方 Homebrew Tap）
brew install poteto/tap/noodle
noodle --version

# 2. Bombadil。官方手册给出的是 Apple Silicon 二进制。用 curl 下载，不要用浏览器，以免被 Gatekeeper 拦截。
mkdir -p ~/.local/bin
curl -fsSL -o ~/.local/bin/bombadil \
  https://github.com/antithesishq/bombadil/releases/download/v0.9.0/bombadil-aarch64-darwin
chmod +x ~/.local/bin/bombadil
bombadil --version

# 3. Playwright Agent CLI
npm install -g @playwright/cli@latest
playwright-cli --version

# 若全局 npm 目录无写权限：
# npm install -g --prefix ~/.local @playwright/cli@latest

# 4. 把 Bombadil 技能装给本机 Coding Agent
bombadil skill setup
bombadil skill status
```

Intel Mac 的 Bombadil 官方 Release 目前没有 `x86_64-darwin` 资产。可改用：

```bash
npm install -g @antithesishq/bombadil
bombadil --version
```

### Linux

按机器架构选择资产名：`x86_64` 用 `amd64` / `x86_64`，`aarch64` 用 `arm64` / `aarch64`。

```bash
mkdir -p ~/.local/bin

# 1. Noodle（以 linux amd64 为例）
curl -fsSL -o /tmp/noodle_linux_amd64.tar.gz \
  https://github.com/poteto/noodle/releases/download/v0.1.5/noodle_linux_amd64.tar.gz
tar -xzf /tmp/noodle_linux_amd64.tar.gz -C /tmp noodle
install -m 0755 /tmp/noodle ~/.local/bin/noodle
noodle --version

# 2. Bombadil（以 linux x86_64 为例）
curl -fsSL -o ~/.local/bin/bombadil \
  https://github.com/antithesishq/bombadil/releases/download/v0.9.0/bombadil-x86_64-linux
chmod +x ~/.local/bin/bombadil
bombadil --version

# 3. Playwright Agent CLI
npm install -g @playwright/cli@latest
playwright-cli --version

# 若全局 npm 目录无写权限：
# npm install -g --prefix ~/.local @playwright/cli@latest

# 4. Bombadil 技能
bombadil skill setup
bombadil skill status
```

Linux arm64 把 Noodle 换成 `noodle_linux_arm64.tar.gz`，Bombadil 换成 `bombadil-aarch64-linux`。

业务仓若要自己跑 Playwright 测试，另执行：

```bash
npm init playwright@latest
```

需要 Agent 通过 MCP 操控浏览器时，可再加 `npx @playwright/mcp@latest`。

### pstack 插件

Cursor：

```text
/add-plugin pstack
/setup-pstack
```

Claude Code：

```text
/plugin marketplace add cursor/plugins
/plugin install pstack@cursor-plugins
```

`/how` 已随 `pstack` 提供，不必再单独装 `poteto/how`。

## 从 0 到 1

先在白天用监督模式跑通一个小任务，再考虑夜间排队。目标仓库可以是任意业务仓，包括本仓。

### 第 1 步：方法论与记忆底座

1. 在 Cursor 执行 `/add-plugin pstack`，再运行 `/setup-pstack`。
2. 把 [`templates/brain/index.md`](templates/brain/index.md) 复制到目标仓 `brain/index.md`。若要完整 hooks 与 6 个技能，按 [`poteto/brainmaxxing`](https://github.com/poteto/brainmaxxing) 的安装说明复制 `brain/`、`.agents/skills/`、`.claude/hooks/`，并合并 `.claude/settings.json` 与 `CLAUDE.md`。
3. 运行 `bombadil skill setup`。

### 第 2 步：摸清老代码并写下验收基准

```text
/how 梳理一下 <目标模块> 的核心数据流与状态管理，并 critique 当前设计的架构风险
```

把 [`templates/verify-app/`](templates/verify-app/) 复制到目标仓 `.cursor/skills/verify-<app>/`，至少写 1 份行为级 Feature Map。也可先用 `pstack` 的 `/create-verification-skill` 生成草稿，再按模板补齐启动、`doctor`、截图和 DOM 断言。

### 第 3 步：接入 Noodle

1. 按 [`poteto/noodle` 安装说明](https://raw.githubusercontent.com/poteto/noodle/main/INSTALL.md) 放入 `.agents/skills/noodle/`。
2. 把 [`templates/noodle.toml.example`](templates/noodle.toml.example) 复制为项目根目录 `.noodle.toml`。默认是 `mode = "supervised"`、`provider = "codex"`、`paths = [".agents/skills"]`。人工确认合并之前，不要改成全自动合并。
3. 把 `.noodle/` 写入目标仓 `.gitignore`。
4. 检查：

```bash
noodle skills list
noodle status
```

### 第 4 步：构建 → Playwright 验真 → Bombadil 找茬

```text
/poteto-mode 实现 <小而独立的原子需求>。完成后用 Playwright 跑通 Feature Map 中的正常/异常/刷新回环路径并输出截图证据，再用 Bombadil 跑 2 分钟属性破坏性测试，零违规后再开 PR。
```

```bash
# Agent 操控页面
playwright-cli open http://localhost:3000
playwright-cli snapshot
playwright-cli screenshot

# Web UI 找茬
bombadil browser test --time-limit=2m http://localhost:3000

# 若已有自定义属性规范
bombadil browser test --time-limit=5m --specification ./bombadil/spec.ts http://localhost:3000

# 回放二进制 Trace
bombadil trace ./bombadil-output/trace.bin
```

多任务夜间排队时再启动：

```bash
noodle start
```

先在独立分支或 `supervised` 模式下试 2–3 个原子任务。

### 第 5 步：晨间收网

1. 用 `/bro` 或 `/ketchup` 看过夜摘要、验真证据和待审 PR。
2. 审核合并后执行 `/reflect`，把踩坑写入 `brain/`。每周运行一次 `/meditate`，清理过期记忆，并把反复出现的人工纠偏收成 Lint、类型或属性测试。

## 本目录结构

```text
projects/poteto-factory/
  README.md
  docs/7-repos-deep-analysis.md
  manifest/repos.json
  templates/noodle.toml.example
  templates/verify-app/SKILL.md
  templates/verify-app/feature-map-example.md
  templates/brain/index.md
  scripts/install-factory-tools.sh
```

## 本仓检查

本项目组不改 `ci.yml` 与 `security.yml`。拉取请求仍走现有后端、前端、端到端和密钥/漏洞扫描。本地可先做：

```bash
bash -n projects/poteto-factory/scripts/install-factory-tools.sh
python3 -m json.tool projects/poteto-factory/manifest/repos.json >/dev/null
```
