# 群聊主动接活与原生群公告看板（`group_lobby`）

> 本文说明 Larkway 如何把 **群聊天空间分层**、**主动接活（三态预筛与单群记忆）** 与 **飞书原生群公告「驻场 Agent 信息看板」** 串成留在飞书客户端内的完整闭环，同时严守 [产品与技术原则](principles.md) 的薄通道边界。

---

## 一、双轨治理：普通被动群 vs 主动驻场小群

飞书群首先服务于人与人的高信噪比沟通。Larkway 按群规模与协作密度提供两条互不干扰的治理轨道：

| 维度 | 轨道 A · 普通被动群（默认） | 轨道 B · 主动驻场小群（`group_lobby`） |
|---|---|---|
| **推荐场景** | 15～100+ 人部门群、职能交流群 | `< 10` 人目标型项目作战群 / 专项值守群 |
| **群内 Agent 编制** | 全部为被动 `@` Agent | **1 个主动执行 Agent** + 按需 N 个被动 `@` 专家 |
| **触发方式** | 仅响应显式 `@bot` 或已关联话题续聊 | 显式 `@bot` + 免 `@` 三态旁听（`deliver` / `absorb` / `drop`） |
| **对话分层** | `@` 消息拉起或续接飞书话题 `om_*` | 主群 5–8 行简短收口 + 重活下沉 `om_*` 专项话题并回写 `omt_*` 直达深链 |
| **进度与卡点可视** | 0 群公告写入；沿话题主卡与个人关注的 [飞书任务句柄](task-handle.md) 定向触达 | 飞书原生内置 **`📢 群公告`** 自动渲染五区「驻场 Agent 信息看板」 + 卡点主群单次 `@` 拍板人 |

---

## 二、三位一体闭环架构

```mermaid
flowchart LR
  subgraph Chat["1. 群聊天空间分层"]
    M["群主区消息流<br/>低噪沟通 · 5-8 行结论"]
    T["专项话题 om_* / omt_*<br/>读代码 · 跑命令 · 多专家接力"]
  end

  subgraph Intake["2. 主动接活与单群记忆"]
    G["三态预筛门卫<br/>drop / absorb / deliver"]
    I["context-inbox.md<br/>零模型原文落盘 + Get 表情"]
    C["summary.md<br/>单群目标契约 Charter"]
    S["silent_triage<br/>定时巡检静默前置分诊"]
  end

  subgraph Board["3. 原生群公告驻场看板"]
    A["📢 群公告面板<br/>docx.v1 + im.v1 双引擎兼容"]
  end

  M -->|"未 @ 消息"| G
  G -->|"drop 闲聊/对线"| Z["0 卡片 · 0 打扰"]
  G -->|"absorb 群外背景/红线"| I
  I -->|"下次执行/巡检注入"| C
  G -->|"deliver 可执行诉求"| M
  M -->|"topic_dispatches"| T
  C -->|"<group-charter> 自动继承"| T
  S -->|"核实真风险才出卡"| M
  C -->|"群约摘要"| A
  T -->|"四态生命周期 + 步骤进度"| A
  S -->|"心跳与静默过滤计数"| A
  A -->|"点击 omt_* 页内滑出话题"| T
```

---

## 三、第一环：群聊天空间分层（主群分诊 vs 专项话题施工）

### 1. 主群常驻会话与专项话题会话分离

- **主群分诊会话（`sessions/lobby-<chat_id>/`）**：在列入 `group_lobby.chats` 的群内，主群顶层消息由该群专属的常驻会话承接（支持单独指定更轻快的 `group_lobby.model` 与 `group_lobby.effort`，并按 `reseed_turns` 周期平滑换代防上下文无限膨胀）。
- **专项施工话题（`sessions/om_<root_id>/`）**：涉及跨文件排查、改代码、跑测试、开 MR 或跨 Agent 协同的任务，主群会话通过 `.larkway/state.json` 的 `topic_dispatches` 派发至独立飞书话题执行：
  - Bridge 先确保主群简短确认卡独立落地（不被折叠进话题回复区），待专项话题首卡建好拿到真实 `omt_*` 话题 ID 后，自动在主群回复末尾补上可点击的页内直达深链；
  - 话题内真人可直接发送裸 `/stop` 免 `@` 中止当前话题回合，不会误伤并发的主群会话。

### 2. 四态话题生命周期与临时步骤进度条

Agent 可在话题 `.larkway/state.json` 中声明软失败扩展字段（详见 [Prompt 与状态契约](prompt-contract.md)）：

- **`lifecycle` 四态**：
  - `processing`：正在执行（话题开跑即持久化并在主卡/看板实时展示工具计数或高层级步骤 `2/4`；异常或 `/stop` 回退原态）；
  - `suspended`：**等待人工确认/授权/拍板**（主卡头部切换为橙色 `⏸ 等待确认`，携带 `pending_human_open_id` 与 `pending_question`；主动群自动浮现看板焦点提醒并幂等发送 1 条带 `omt_*` 深链的主群 `@` 提醒；后续人工回复自动恢复并在结案时回落）；
  - `active`：阶段性交付待继续跟进；
  - `closed`：已完结归档（群话题交付完整终稿且无挂起后台任务、未显式声明持续中或挂起时自动收敛至此，即便中途写过裸 `status: "in_progress"` 或 `card_progress` 进展心跳也不会卡在 `processing`；结案同时自动清理绑定该话题的待触发一次性闹钟）。
- **运行中步骤清单（`plan_steps`）**：运行期间从原生 CLI 规划事件或 `state.json` 提取最多 6 步高层级清单展示于卡片临时进度区；回合 `finalize` 收尾时**自动清除**，确保终态卡片只保留干净结论。

---

## 四、第二环：主动接活与三态静默吸收

### 1. 三态 HTTP 预筛契约（`prefilter_url`）

启用 `group_lobby.ambient: true` 并配置 `prefilter_url` 后，Bridge 将通过机械前置过滤的群主区未 `@` 消息 POST 给本地预筛服务，支持三种返回动作：

| `action` | 适用语义 | Bridge 机械行为 |
|---|---|---|
| `"drop"` | 寒暄、玩笑、同事间互相催人工进度 | 0 模型唤醒、0 卡片、0 表情 |
| `"absorb"` | 群外客观事实、临时白名单、封网窗口、目标收敛边界 | **不唤醒主模型、不出卡**；原子追加原文至 `sessions/lobby-<chat_id>/context-inbox.md`（按 `messageId` 去重，滚动保留 30 条），并对原消息轻点飞书 `Get` 表情（可通过 `absorb_reaction` 自定义或设 `false` 关闭） |
| `"deliver"` | 明确求助、报错排查、已拍板的可执行指令 | 唤醒主群会话；若最终模型判断仍无需插话，输出 `[SILENT]` 或 `suppress_reply: true` 仍保证物理 0 出卡 |

### 2. 单群目标契约（`summary.md`）四路复用

单群目录 `sessions/lobby-<chat_id>/summary.md` 作为该群隔离的长期记忆与群规契约（不跨群串味）：

1. 下次主群回合或后台静默巡检唤醒时，未消化的 `context-inbox.md` 通过 `<group-context-inbox>` 自动注入，由主模型遵守并顺手将长期有效约定归并进 `summary.md`；
2. 该群新派出的所有 `om_*` 专项话题首轮通过 `<group-charter>` 自动继承本群约定；
3. 主群满 `reseed_turns` 换代时无损保留；
4. 自动提炼前 3 条要点展示在群公告「驻场 Agent 信息看板」的 **群约** 栏。

### 3. 防打扰护栏、静默前置分诊与隐式反馈

- **0ms 机械避让与防撞车**：未 `@bot` 但显式 `@其他真人`（或回复其他真人点名楼层）直接 0ms 跳过；用户先发未 `@` 消息紧接着在 15 秒内补发 `@bot` 时，Bridge 自动调用预筛 `/supersede` 合并为单次执行，杜绝双卡撞车；在 `omt_*` 专项话题内同样支持 15 秒裸 `@bot` 自动继承同人上一条未 `@` 正文；若未 `@` 静默旁听轮次已启动、随后收到真人显式 `@bot` 运行中插话（`steer` 吸收），Bridge 立即解除静默视觉抑制（补弹 1 楼流式占位卡、保留过渡 `Typing` 并在建卡落地后清理，同时将该轮次升级为显式响应态避免被 `[SILENT]` 误吞）。
- **单人专属群自动即时反馈与话题免 `@`（`defer_surface` / `ambient_threads`）**：默认情况下，Bridge 通过缓存的飞书群成员数（`im.v1.chat.get`，10 分钟 TTL，缺失权限时保守降级）自动识别「1 人 + 1 Bot」专属群（`user_count <= 1 && bot_count <= 1`）——在这类无其他人类干扰的专属群中，未 `@` 发言于 `t=0` 立即亮 `Typing` 并弹流式占位卡（不再盲等 30 秒），且在 Bot 所在 `omt_*` 话题内直接回复也无需反复手动 `@bot`（仍支持显式配置 `group_lobby.defer_surface: true|false` 与 `group_lobby.ambient_threads: true|false` 覆盖）。多人协作群默认保持 `defer_surface` 与话题内需 `@bot` 的零噪点策略不变。
- **`bots/<id>.memory.md` 热投影**：除 `bots/*.yaml` 热重载外，Bridge 同步监听托管工作区 Bot 的 `bots/<id>.memory.md` 变更并自动重投影至 `AGENTS.md` 角色区块，调整角色规范无需重启进程。
- **未 `@` 重活渐进可视化与静默撤回兜底**：未 `@` 的主群主动接活轮次在快速本地分诊（读 `state.json`、`sessions.json`、`summary.md`、`context-inbox.md`、`AGENTS.md`/`CLAUDE.md` 等）阶段保持 0 `Typing`、0 卡片，确保 `[SILENT]` 零噪点；一旦进入持续实质性重活（默认 `>= 15s` 且调用实质工具、或连续 `>= 3` 次实质工具先亮可逆 `Typing`；默认 `>= 30s` 且累计 `>= 2` 次实质工具或仍有实质工具执行中则弹出 1 楼流式进度卡），实时呈现工具计数与步骤进展；若极少数情形下弹卡后模型最终仍判定 `[SILENT]`/`suppress_reply: true`，Bridge 自动调用飞书消息撤回接口撤回占位卡（撤回不可用时则体面收尾为中性核查完结文案，绝不残留 `[SILENT]` 字样或卡死占位卡）。
- **可信告警机器人白名单（`allowed_bot_senders`）**：默认忽略所有机器人消息；可显式放行指定外部监控/告警机器人的 `open_id` 或 `app_id` 进入预筛，Bridge 内部强制剔除自身 ID 严防自激循环。
- **定时巡检静默前置分诊（`silent_triage: true`）与无消息签到（`patrol_note`）**：定时调度或本地 `wakes/*.json` 启用 `silent_triage: true` 时，先零噪声后台唤醒 Agent 核查日志与群记忆；属误报或已知白名单时 0 出卡 0 `@人` 静默结束，并可在 `.larkway/state.json` 附带简短 `patrol_note`（最多 240 字符）——Bridge 自动将其原子写入 `sessions/lobby-<chat_id>/.larkway/patrol-health.json`（原地更新巡检备注、时间戳与 `silentFilteredCount` 且不重复计数）并触发群公告 **区域 4** 静默刷新；仅确认真实风险才直发精炼主群摘要并可锚定自身开专项话题。
- **个人自助免打扰、群记忆透明镜与隐式校准样本**：群成员发 `@bot /ambient off|on|status` 零 Token 即时切换个人免主动打扰；发 `@bot /charter [refresh]` 零 Token 即时回显本群完整 `summary.md` 目标契约、待消化 `context-inbox.md` 条目与后台巡检快照（`refresh` 还会立即重刷群公告看板）；预筛漏接（`drop` 后 `120s` 内补 `@bot`）与误接（主动回复被点 `THUMBSDOWN` 踩表情）自动记入 `<bot-id>/ambient-feedback.jsonl` 供阈值校准。
- **引用回复与合并转发一级拆包 + 超长卡片云文档物理兜底**：触发消息带 `parent_id`（引用历史文本/富文本/卡片/图片）或 `merge_forward`（合并转发聊天记录）时，Bridge 自动通过 `<referenced-messages>` 首轮直喂拆包内容；常规云文档创作、SVG 画板与精炼卡片摘要交由 Agent 自身技能负责，仅当专项话题产出接近飞书 30KB 卡片上限（默认 `>= 24,000` 字）或显式声明 `deliverable_doc_title`、且应用具备 `docx:document`、`docx:document.block:convert` 与 `drive:drive` 权限时，Bridge 才极薄透传飞书官方 `blocks/convert` + `descendant` 自动兜底建档并静默授予本群协作编辑权限（`edit`），卡片保留无孤立标题截断的精炼预览与文档链接。
- **`⏸ 等待确认` 单选按钮与多题表单拍板**：当 Agent 写入 `lifecycle: "suspended"` 并附带 `choices` 单选按钮，或声明结构化多题表单 `questions` / `question_form`（1–10 题原生 CardKit 2.0 `form` 下拉选单 + `⭐ 推荐` 标 + 可选补充说明框 + `提交确认` 按钮）时，卡片渲染橙色 `⏸ 等待确认` 头部（需开启长连接接收 `card.action.trigger` 回调），并自动联动主群提醒与群公告焦点舱。支持跨进程重启路由与 `decision.json` 原子防重锁：空提交或漏填必选题仅发**话题内回复提示**拒绝且不消耗 token（可补填重提）；有效提交原子消耗 token 后，非阻塞地在话题内回显纯文本确认回执（`✅ 已提交确认`）并启动下一轮；已跳过题目回传时显式附带「跳过不构成高风险/不可逆操作批准」安全契约（详见 [实时协作](live-collaboration.md) 与 [Prompt 与状态契约](prompt-contract.md)）。
- **标准化用户侧故障分类与卡片脱敏**：运行器、进程与上游模型异常统一经两层故障分类器（平台层如 `agent_timeout`、`cleanup_blocked`、`stream_stalled`，与模型提供方层如 `provider_quota_limit`、`provider_auth_or_access`、`context_overflow` 等）映射为克制、可行动的中文提示与下一步建议（例如 `context_overflow` 明确引导操作而不静默清空原生会话；未确认退出的冷进程以 `cleanup_blocked` 锁定该会话防踩踏，待进程退出或用户 `/stop` 解除）。原始 `stderr`、堆栈、CLI 参数、本机路径与密钥均被脱敏留在本地日志，不向飞书卡片泄漏。

---

## 五、第三环：飞书原生群公告「驻场 Agent 信息看板」

### 1. 为什么选择飞书原生 `📢 群公告`？

- **100% 飞书客户端内闭环**：相比单行折叠且点击会滚乱历史聊天位置的「消息置顶（Pin）」，以及在开启外部浏览器打开云文档时会跳出飞书再弹窗跳回的「独立云文档标签页（`chatTab doc`）」，飞书内置 **`📢 群公告`** 在群顶栏一键切换、聊天滚动位置 100% 保留、点击 `omt_*` 话题链接直接在飞书右侧滑出话题栏。
- **双引擎无感兼容（`docx.v1` + `im.v1`）**：
  - 新建群（`announcement_type: "docx"`）自动通过 `docx.v1.chatAnnouncement` 渲染双列 Bento 网格；
  - 历史存量老群（`announcement_type: "doc"`，客户端无升级按钮）自动切换 `im.v1.chatAnnouncement` 单次原子 `PATCH` 渲染同款圆角 `Callout` Bento 卡片、3 列任务表与引用轨，无需人工迁移文档。
- **静默原地刷新 + 保留人工群规**：仅在内容签名实际变化时写入（`2s` 合并防抖），全程 **0 群聊天系统通知、0 `@所有人` 打扰**；以 `驻场 Agent 看板` 标题为无损锚点局部替换，群主写在该标题上方的人工群规永久保留。

### 2. 五区 Bento × Linear 看板结构

1. **区域 1 · 驻场身份与实时脉搏 Bento 头**：展示 Agent 名称、`主动接活` 模式胶囊、协同专家 `peers`、主要职责（`description` 或 `role_summary`）、从本群 `summary.md` 提炼的 `群约`，以及 `待拍板 / 进行中 / 已完成` 实时计数与巡检心跳。
2. **区域 2 · 按需异常焦点舱（常态隐身）**：正常无阻塞时 `0` 彩色横幅；仅当存在 `待拍板`（`suspended`）话题或巡检数据源故障时，才浮现浅琥珀提醒舱（含原生 `@拍板人` 与 `去拍板 ↗` 深链）或浅红告警舱。
3. **区域 3 · `750px` 三列任务进展表（`状态 | 任务话题 | 当前进展`）**：适配桌面群公告视口零横向滚动条；`进行中` 行展示等宽 `` `2/4` `` 步骤芯片与 `查看进展 ↗`，`已完成` 行展示真实归档时间 `` `MM-DD HH:mm` `` `归档 · 回看 ↗`（默认保留最近 3 条），并自动清洗派单提示词中的原始 `ou_*` ID。
4. **区域 4 · 值守与定时巡检竖线轨**：紧凑单行展示绑定到本群的 `schedules` 周期任务以及外部巡检健康快照。
5. **区域 5 · 快捷指令与用法速查轨**：紧凑单行展示 `@bot /charter`、`@bot /ambient`、`@bot /effort`（及按底座自适应的 `/swarm` `/goal`）、话题内裸 `/stop` 与待确认按钮拍板提示，免去群成员记忆命令成本。

### 3. 巡检健康快照与静默签到协议（可选 `patrol-health.json`）

`sessions/lobby-<chat_id>/.larkway/patrol-health.json` 同时承接两类写入：Bridge 内置 `silent_triage` 静默巡检收口时会自动将 `patrol_note`（或默认正常备注）原子合并写入并累加 `silentFilteredCount`；若 Agent 在 `workspace/ops/` 下维护独立的系统级定时巡检脚本，也可按相同结构原子写入该文件。看板在下次刷新时原地合并展示于区域 4（不重复计数；当 `ok: false` 时自动点亮顶部红色数据源异常警示）：

```json
{
  "updated_at": "2026-12-29T01:40:00+08:00",
  "summary": "网关指标与慢查询水位正常",
  "silentFilteredCount": 4,
  "sources": [
    { "name": "GatewayLog", "ok": true, "detail": "水位 01:40" }
  ],
  "jobs": [
    {
      "name": "网关异常流量巡检",
      "schedule": "每 10 分钟",
      "enabled": true,
      "ok": true,
      "detail": "静默前置分诊开启 · 水位 01:40"
    }
  ]
}
```

---

## 六、开通与配置步骤

### 1. 飞书开放平台权限（仅需应用身份 `tenant_access_token`）

在飞书开放平台为对应自建机器人应用开通以下两项群公告权限并发布版本：

- `im:chat.announcement:read`（获取群公告信息）
- `im:chat.announcement:write_only`（更新群公告信息）
- `docx:document` + `drive:drive`（可选：用于长篇报告自动生成飞书云文档并静默授予本群阅读权限；未开通时自动降级为原卡片投递）
- 事件与回调中开启长连接接收 **`card.action.trigger`**（可选：用于 `⏸ 等待确认` 卡片交互按钮一键拍板续跑）

> 若目标群开启了「仅群主和群管理员可编辑群信息」，请将该机器人设为群管理员；在飞书客户端群顶栏点一次 **`+ → 添加群公告`** 即可将看板固定在顶栏。即使暂未开通权限，Bridge 也只会记录告警并按 10 分钟退避，不影响正常对话。

### 2. Bot YAML 配置示例（`~/.larkway/bots/<id>.yaml`）

```yaml
id: pod-lead
name: PodLead
description: "项目驻场工程师 — 负责代码排查、提交修复 MR、协调专项验证；高风险变更先确认"
backend: antigravity
runtime: agent_workspace
model: gemini-4-neon
effort: high

chats:
  - oc_example_mission_pod_chat_id

group_lobby:
  chats:
    - oc_example_mission_pod_chat_id
  model: gemini-4-neon
  effort: medium
  reseed_turns: 80
  ambient: true
  # defer_surface: false        # 可选：单人 1+1 群默认自动即时出卡；显式设 true/false 可强制覆盖
  # ambient_threads: true       # 可选：单人 1+1 群默认自动开启话题内免 @；多人群默认需 @（带 15s 裸 @ 继承）
  prefilter_url: http://127.0.0.1:18791/prefilter
  prefilter_timeout_ms: 12000
  absorb_reaction: Get          # 设为 false 可关闭静默吸收轻表情
  allowed_bot_senders: []       # 可选：放行指定告警机器人的 open_id / app_id
  feedback_log: true            # 记录预筛 FN/FP 隐式校准样本
  status_board:
    enabled: true               # 默认对 group_lobby.chats 自动开启；设 false 可关闭
    max_closed: 3               # 任务进展表最多保留的近期已完成话题数
    # role_summary: "..."       # 可选：覆盖看板头部展示的简短职责文案
```
