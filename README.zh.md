# Larkway

> 把本机的 Claude Code / Codex 订阅（以及遵循 Google CLI 条款的 Antigravity / Gemini，或经 `pi` 接入的自带模型）变成全团队都能 @ 的飞书 Agent。

🌐 [larkway.dev](https://larkway.dev) · [English](README.md)

---

你在飞书话题里 @ bot，它在你的机器上运行——读真实代码库、执行命令、开 MR——把结果贴回飞书。你可以直接接入已经配置好的 Claude Code / Codex / Gemini（Antigravity）workspace，或创建托管 workspace。Larkway 负责飞书触发与本地 runtime 的连接。

**当前版本：v0.3.121**

---

## 💬 交流群（飞书）

想看实际效果、聊聊怎么给你的团队搭 agent？扫码加入 **Larkway 交流群**（二维码永久有效）：

<img src="https://raw.githubusercontent.com/chuckwu0/larkway/main/assets/larkway-feishu-qr.jpg" width="260" alt="Larkway 交流群 飞书二维码" />

---

## 背景

工程师知道某个功能是怎么实现的，其他人不知道，只能问。这个摩擦不断叠加：数据分析师想弄清楚某个指标有没有过滤已删除的记录，PM 想知道某个图表背后调的是哪个 API，QA 工程师在没有上下文的情况下试图复现一个 bug。

通用 AI 助手无法可靠地回答这些问题——它访问不到你的代码。而一个在你真实仓库里运行 Claude Code、Codex 或 Gemini（Antigravity）的 bot 可以。

Larkway 让这个 bot 的安装和持久运行变得简单：在一台常开的机器上 `larkway start`，在任何飞书话题里 @-mention，团队就有了一个自助回答"这个到底是怎么实现的"的入口。

---

## 适合什么时候用 —— 以及什么时候不该用

**适合用 Larkway：**

- 团队日常协作就在 **飞书 / Lark** 里，希望直接沿用 **话题 = Session**（以及面向作战小群的内置 `📢 群公告` 驻场看板），不想再引入一套新的网页工单系统或账号体系。
- 想复用本机已有的编程 CLI 与订阅（**Claude Code、Codex、Antigravity / Gemini**，或通过 **`pi`** 接入自带模型），直接对接真实代码仓库、skills 和 `AGENTS.md` / `CLAUDE.md`。
- 希望代码、工作区和凭据留在**自己的机器或内网 VPC**，仅通过纯出网 WebSocket 连飞书（无需暴露公网 webhook 端口）。

**不适合用 Larkway：**

- 想要一个 **独立的 Linear / Jira 式网页工单系统**、看板产品或跨组织 SaaS 协作平台 —— Larkway 刻意留在飞书原生协作内，不另造第二套协作空间。
- 想要 **单一厂商的封闭云端 IDE 或开箱即用的多租户云沙箱** —— Larkway 是跑在宿主机用户权限下的薄通道，OS / 容器 / VM 级隔离需由部署方配置（详见 [docs/security-model.md](docs/security-model.md)）。
- 想要把 **固定业务编排流水线写死在 bridge 里** —— Larkway 只做薄通道，工作流、审批习惯和仓库操作全部归 Agent 的指南、skills 与工具。

---

## 工作原理

```
飞书话题
  │  @bot "留存指标是怎么处理已删除用户的？"
  │
  ▼  WebSocket 长连接（纯出网，不需要公网端口）
larkway bridge
  │  spawn 子进程  ──►  claude --resume <session_id> -p "<prompt>"
  │                     （或：codex / agy / pi ...）
  │
  ▼  stream-json (NDJSON)
lark.card              ◄──  agent 读仓库、跑 bash、改代码、
  │  节流 PATCH               开 MR、起 dev 预览
  │
  ▼
飞书话题
     "retention.ts 第 47 行：deleted_at IS NULL 过滤在聚合窗口之前
      生效，已删除用户被排除在外。"
```

**Larkway 做的事**（仅此而已）：

- 飞书长连接订阅（接收入站事件）
- 子进程生命周期：spawn、stream-json 解析、session ID 持久化
- 飞书卡片：agent 流式输出时节流 PATCH 实时更新
- Session KV：`thread_id → session_id`，后续消息自动续接上下文
- 空闲 GC：过期 session 产物回收与遗留 worktree 清理

**Larkway 不做的事**——agent 自己决定：

- 不调 GitLab/GitHub API（agent 自己跑 `glab`/`gh`）
- 不建 worktree（agent 自己跑 `git worktree add`）
- 不管 dev server（agent 自己启动）
- 不做流程编排——agent 读你的 `AGENTS.md` / `CLAUDE.md` / skills，自主规划步骤

这个边界是刻意设计的。流程变化进你仓库的 agent guide，不进 Larkway。

---

## 快速上手

> 全局安装：
>
> ```bash
> npm i -g larkway
> ```

```bash
# 1. 检查环境
larkway doctor          # 列出缺失的依赖；--fix 自动修复部分问题

# 2. 注册飞书 app + 配置第一个 bot
larkway                 # 直接打开本地 Web 管理面（推荐：扫码绑定 + 可视化配置）
# 无浏览器 / 纯终端服务器场景可用 CLI 向导：
# larkway init          # CLI 向导：扫码 → 命名 bot → 选 backend

# 3. 启动 bridge
larkway start           # 注册系统服务（launchd / systemd / 任务计划程序），日志写入 ~/.larkway/logs/

# 4. 把 bot 加到飞书群
#    群设置 → 群机器人 → 添加机器人 → 选你的 bot → @ 它提需求
```

---

## Backend 选择

| Backend | CLI | 鉴权方式 | 计费方式 |
|---|---|---|---|
| **Claude Code** | `claude` | 本地订阅登录态（`~/.claude/.credentials.json`） | 现有 Claude 订阅，不按 token 扣费 |
| **Codex** | `codex` | `codex login`，或通过 Codex 原生配置使用提供方（含 CC Switch） | 现有 Codex 订阅，或由所选提供方计费 |
| **pi** | `pi`（[pi coding agent](https://github.com/earendil-works/pi)） | `~/.pi/agent/models.json` 里的 provider API key（或 provider 对应环境变量） | 自带模型：pi 支持的任何 provider，含自定义 OpenAI 兼容端点 |
| **Antigravity** | `agy` | 本机 Google 账号登录 | Antigravity 账号额度 |

Google 将个人套餐的无界面 CLI 用途限定为直接运行脚本和 CI。此类第三方应用封装超出其支持范围，启用前请核对账号的适用条件。[Google Antigravity FAQ](https://antigravity.google/docs/faq/)。

安装 [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)，用运行 bridge 的系统用户启动一次 `agy` 并登录 Google。在 bot YAML 设置 `backend: antigravity`，可选配 `model: gemini-4-neon` 和 `effort: high`。每轮启动本地进程，按飞书话题保存的 conversation ID 续聊，主卡显示原生最终回答。权限模式 `acceptEdits` 对应 `accept-edits`，`ask` 对应 `plan`，`bypassPermissions` 自动批准工具。此底座暂未接入飞书交互审批和热进程。

**pi 底座**是订阅 token 用尽时的出口：bot yaml 写 `backend: pi` + `model: <provider>/<model>`，pi 就在同一个 workspace（`AGENTS.md`、`.agents/skills/`、已 clone 的仓库）上跑你在 pi 里配好的模型。Larkway 对 pi 子进程原样透传环境变量：自己仍不注入任何 key，但也不像 claude/codex 那样剥掉 provider key，因为对 pi 来说 key 就是登录态。`effort` 对应 pi 的 `--thinking` 档位（`models.json` 里该模型要声明 `reasoning: true`，否则 pi 只支持 `off`）。用 `pi auth check --model <provider>/<model>` 验证凭据；`larkway doctor` 会对 pi bot 配置的每个 model 跑这项检查。pi 默认每轮冷启动；bot yaml 写 `warmProcess: true` 则为每个活跃话题常驻一个 `pi --mode rpc` 进程（需显式开启，限制、内存占用和与冷启动的差异见[原生运行时约定](docs/native-runtime.md)）。注意 pi 没有权限系统，所有权限模式在 pi 上都等于全量访问，`ask` 无效；larkway 以 `--approve`（项目信任）启动 pi，workspace 及其父目录里的 `.pi/extensions`、`.pi/settings.json` 也会被加载——agent 能写自己的 cwd，因此它这一轮装的扩展下一轮就会在 pi 进程内执行；这不比它已有的 shell 权限更宽，但值得知道。开了 pi 热池时 pi 以 RPC 模式运行，MCP 服务还会看到 sampling/elicitation 能力（larkway 对这类请求一律回复取消），见[原生运行时约定](docs/native-runtime.md)。

Larkway 使用各底座已有的凭据。启动 Codex 子进程时会移除环境变量 `OPENAI_API_KEY` 和 `ANTHROPIC_API_KEY`，启动 Antigravity 子进程时会移除 `GEMINI_API_KEY`、`GOOGLE_API_KEY` 和 `AGY_ADC_AUTH`。

如果 CC Switch 配置的 Codex 已经能用，用同一个系统用户和 `CODEX_HOME` 启动 Larkway 即可。Codex 确认当前提供方无需 OpenAI 登录时，可以跳过 `codex login`。`larkway doctor` 检查这一条件时无需提交模型请求。

---

## 安全模型 —— 把 bot 拉进群前先读这段

Larkway 在**你自己的机器上，以你的系统用户权限**运行真实的编程 Agent。请务必明确这意味着什么：

**谁能触发它。** 默认配置为 `chats: []`（*开放模式*）：只要 bot 被拉进某个群，群里任何人 `@` 它都会触发执行。如需收窄范围，请在 bot YAML 中填写允许的群白名单（`chats: [oc_…]`），其他群的消息会被直接忽略。

**被触发的 Agent 能做什么。** Larkway 本身不对 Agent 子进程做 OS 沙箱隔离。在默认的 `bypassPermissions` 模式下（无人值守无界面运行必需，否则交互权限提示会让轮次静默挂起），Claude 底座的 Agent 拥有当前系统用户的文件读写、命令执行与网络权限；Codex 底座对应全量访问。你可以在 `~/.larkway/config.json` 中通过 `permissions.mode` 全局收紧（`acceptEdits` / `ask`），代价是遇到被拦截的操作时轮次会停住。**注意：上述模式名沿用 Claude 语义；在 Codex 上除 `ask` 外均映射到全量访问；在 pi 上所有模式均等价全量访问（pi 本身无权限系统，`ask` 无法生效）。Larkway 启动 pi 时必带 `--approve`（项目信任），workspace 及父目录的 `.pi/extensions` 和 `.pi/settings.json` 会被加载；开启 pi 热池（RPC 模式）时 MCP 服务会收到 `sampling` / `elicitation` 能力声明，Larkway 对此类请求一律回复取消，详见[原生运行时约定](docs/native-runtime.md)。**

**提示词注入是真实风险。** 触发消息、以及 Agent 自行拉取的话题历史与附件都会进入模型输入。群内成员可能试图诱导 Agent 执行未预期操作；L2 memory 与仓库里的 `AGENTS.md` / `CLAUDE.md` 属于行为指引，而非安全边界。

**实践建议：**
- 把「bot 所在的群」视为第一道安全边界；任何有写权限的 bot 建议配置 `chats:` 白名单。
- 有写代码能力的 bot 建议对接可评审、可回滚的仓库（如通过 PR/MR 流程），不要把高危生产凭据直接暴露在宿主机环境变量中。
- `~/.larkway/.env` 中的密钥由同一台宿主机上的所有 bot 共享，任何可读宿主目录的 Agent 都能访问；不要把低信任开放群的 bot 与高价值生产凭据混部在同一宿主机。
- 默认每个 bot 使用独立的 lark-cli 配置目录（`~/.larkway/<botId>/lark-cli/`）及自身应用 profile，不继承宿主个人登录态（显式 `lark_cli_isolated: false` 保留旧共享行为）。这是身份配置隔离，不是 OS 沙箱。

完整的安全模型 —— 包括推荐的 OS 用户 / 容器 / VM 隔离分层、飞书应用身份（`tenant_access_token`）边界、订阅鉴权与环境变量剥离、四底座权限模式真实映射表以及 BYO 工作区零覆盖边界 —— 请阅读 **[docs/security-model.md](docs/security-model.md)**。

---

## 定义一个 bot（三层）

| 层 | 是什么 | 放在哪 |
|---|---|---|
| **运行连接** | App 凭据、backend、workspace、响应群范围、repo 指针 | `~/.larkway/bots/<id>.yaml` |
| **身份与职责** | 托管 workspace 的简短角色定义 | `~/.larkway/bots/<id>.memory.md`，同步到 workspace `AGENTS.md` |
| **原生指南与 skills** | 项目流程、知识与工具用法 | **workspace / 业务 repo**：`AGENTS.md`、`CLAUDE.md`、`.agents/skills/`、`.claude/skills/` |

密钥只存在本机 `~/.larkway/.env`（权限 0600）。配置和 memory 不含密钥。

默认每个 bot 使用自己的 lark-cli 配置目录（`~/.larkway/<botId>/lark-cli/`）和应用 profile，不通过配置继承宿主机的个人登录态。显式设置 `lark_cli_isolated: false` 可保留原先的共享配置行为。这是身份配置隔离，并非 OS 沙箱；默认全权限 runtime 仍可访问宿主用户有权限的本机文件。

接入已经配置好的本机 workspace，可在 Web 管理面的「接入现有 workspace」高级选项中填写绝对路径，或写入 YAML：

```yaml
runtime: agent_workspace
workspace: /absolute/path/to/existing-workspace
```

目录必须已存在。Larkway 直接使用其中的原生指南、skills 和底座配置，不向其中生成文件。此模式请直接维护 `AGENTS.md` / `CLAUDE.md`，管理面的身份说明编辑器会禁用。留空则使用 Larkway 托管目录；更换路径后，话题下次运行会开启新的底座 session。

仓库配置是默认工作指针，不是访问白名单；关闭它不会撤销本机文件访问或 Git 凭据。轮次设置只是协作提醒，不是工具调用的硬预算。组织知识库按需开启：只有需要共享同一知识库的 Agent 才设置 `sharedKnowledge: true`。默认行为与兼容说明见[原生运行时约定](docs/native-runtime.md)。

---

## 功能

- **一个 bridge 跑多个 bot** —— 只读答疑 bot 和有写权限的工程 bot 可以共用同一个进程，各自有独立的 L1/L2/L3 定义
- **Web 管理面** —— `larkway ui` 打开本地管理后台（127.0.0.1 + token），可以建 bot、编辑 memory、查看实时日志
- **Session 续接** —— 每个飞书话题映射到持久 `session_id`，agent 记得之前做了什么
- **Agent Workspace** —— 可创建托管目录或接入现有目录，每个话题有独立 session 工件。多个话题共享 workspace；并发改代码需要 Agent 自行创建独立 worktree。
- **Codex 运行时预检** —— `larkway doctor` 在启动前验证 Codex 状态目录可写
- **系统服务常驻** —— `larkway start` 自动注册为 launchd（macOS）/ systemd（Linux）/ 任务计划程序（Windows）服务，重启自启、崩溃自动拉起；`larkway stop` 停止并禁用自启
- **话题↔飞书任务句柄** —— 把话题转成飞书任务，agent 自动认领并自己维护整个生命周期（完成/失败重开/停滞唤醒/协作断链检测/过期催更）——详见下方
- **群聊主动接活与原生群公告看板** —— 面向 `<10` 人项目作战小群（`group_lobby`），打通群主区低噪收口、三态静默吸收（`drop` / `absorb` / `deliver`）、专项话题下沉施工与飞书内置 `📢 群公告`「驻场 Agent 信息看板」（自动兼容 `docx` 与老群 `doc`）——详见下方

---

## 话题↔飞书任务句柄（可选功能）

把一个飞书话题转成任务，agent 会自动认领它，然后自己维护整个生命周期——完成、
失败/reopen、停滞唤醒、协作 bot 之间的断链检测、任务过期催更——不需要额外提示。

```bash
# 1. 先在飞书任务中心自己手动建一个清单（名字随便起）
# 2. adopt 它 —— 把你的 bot 加为 editor，所有权还是归你自己：
larkway tasklist-init --adopt "<清单名>" --team <bot1,bot2,…>
# 3. 在 bot 所在的群里，对任意话题消息右键「转任务」进这个清单——
#    大约一分钟内自动认领，不用再聊。
```

也可以直接对 Claude Code / Codex 说：帮我配置 Agent Team —— 不带任何参数跑
`larkway tasklist-init` 就会自动对本机所有已配置的 bot 做对的事。

`larkway doctor` 的常规检查里会包含每个 bot 的话题↔任务句柄配置状态（是否配置、
scope 是否健康）。完整设计、配置项、平台事实排查记录见：
[docs/task-handle.md](docs/task-handle.md)。

---

## 群聊主动接活与原生群公告看板（可选功能）

普通几十人大群建议保持默认的纯被动 `@` 模式；对于围绕明确目标组建的 `<10` 人项目作战小群，可以在 bot YAML 中配置 `group_lobby`，把 **群聊天、主动接活与驻场看板** 串成留在飞书客户端内的完整闭环：

- **群聊天分层**：群主区保持 5–8 行简短结论，重活通过 `topic_dispatches` 自动下沉至独立飞书话题并回写 `omt_*` 页内直达链接；话题支持 `processing / suspended / active / closed` 四态与收尾自动隐藏的临时步骤进度。
- **三态主动接活**：配合本地预筛服务区分「忽略闲聊（`drop`）」「零模型静默吸收群外背景进 `context-inbox.md` 并点 `Get` 轻表情（`absorb`）」与「主动承接执行（`deliver`）」，新话题与 `silent_triage` 静默巡检自动继承单群 `summary.md` 目标契约。
- **原生 `📢 群公告` 驻场看板**：自动兼容飞书新版 `docx` 与历史老群 `doc` 群公告（保留顶部人工群规、0 群消息刷屏），集中展示驻场 Agent 职责与群约、`待拍板 / 进行中 / 已完成` 话题进展表及定时巡检状态。

权限要求、四区看板结构与完整 YAML 配置见：[docs/group-lobby.md](docs/group-lobby.md)。

---

## 前置要求

- **macOS / Linux / Windows** —— 原生 Windows 支持处于 beta(服务注册走任务计划程序;全量测试已在 Windows CI 上运行);偏好 Linux 环境也可继续用 [WSL](https://learn.microsoft.com/windows/wsl/install)
- **Node.js 20+ LTS**
- **至少一个已安装并登录的本地 Agent CLI**（Claude Code `claude`、Codex `codex`、Antigravity / Gemini `agy`，或自带模型的 `pi`）
- **`lark-cli`** —— 飞书长连接客户端和消息工具
- **`git` + `gh`** —— 需要开 PR 的 bot 必须(GitHub 为默认;GitLab 仓库用 `glab`);只读 bot 可省
- **一台常开的机器** —— bridge 必须持续运行才能接收飞书事件；经常休眠的笔记本会漏消息，小服务器或台式机更合适

---

## 命令速查

| 命令 | 作用 |
|---|---|
| `larkway` | 打开 Web 管理面（首次配置推荐） |
| `larkway init` | CLI 向导：注册飞书 app + 配置第一个 bot |
| `larkway doctor [--fix]` | 环境检查，自动修复部分问题 |
| `larkway start \| stop \| status \| logs` | Bridge 生命周期（`logs --follow` 实时流） |
| `larkway bot add \| list \| edit` | 管理 bot |
| `larkway memory edit <id>` | 编辑 L2 身份 memory |
| `larkway perms <id>` | 调整 L1 权限 |
| `larkway ui` | 启动本地 Web 管理面 |
| `larkway update --package larkway@<version>` | 从显式包版本升级并重启 bridge（`--latest` 才会使用 npm latest） |

---

## 文档

| 主题 | 文件 |
|---|---|
| 安全模型（执行边界、身份隔离、权限矩阵与 BYO 边界） | [docs/security-model.md](docs/security-model.md) |
| 架构图 + 模块 I/O | [docs/architecture.md](docs/architecture.md) |
| Agent 能力模型（L0–L3） | [docs/agent-capability-model.md](docs/agent-capability-model.md) |
| Agent workspace 运行时（v0.3） | [docs/agent-workspace.md](docs/agent-workspace.md) |
| 原生运行时约定与性能调优 | [docs/native-runtime.md](docs/native-runtime.md) |
| 版本历史与 semver 映射 | [docs/versioning.md](docs/versioning.md) |
| Bridge ↔ Agent Prompt 契约 | [docs/prompt-contract.md](docs/prompt-contract.md) |
| 组织知识库（记忆/收割/维护） | [docs/knowledge-base.md](docs/knowledge-base.md) |
| 话题↔飞书任务句柄（设计 + 配置） | [docs/task-handle.md](docs/task-handle.md) |
| Bot 配置 + memory 模板 | [bots-examples/](bots-examples/) |

---

## License

MIT
