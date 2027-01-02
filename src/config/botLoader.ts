/**
 * src/config/botLoader.ts
 *
 * Loads per-bot configuration from `bots/*.yaml` files.
 *
 * V1 compatibility:
 *   - If `botsDir` does not exist, returns [] (V1 single-bot path unchanged).
 *   - If `botsDir` exists, parses every *.yaml with zod — strict schema.
 *
 * Security:
 *   - `app_secret_env` is an env-var *name*, not the secret value itself.
 *     The secret is read from process.env at startup, never stored in yaml.
 *   - `peers` references are validated against the loaded bot set after parsing.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import yaml from "js-yaml";
import { ResponseSurfacePrototypeConfigSchema } from "../responseSurface.js";
import { MAX_RUN_TIMEOUT_SECONDS } from "../agent/runTimeout.js";

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

/**
 * Larkway's canonical effort vocabulary — confirmed supported by all three
 * backends: the claude CLI's `--effort <value>` flag verbatim (see
 * src/claude/runner.ts), codex's `turn/start.effort` via the
 * codexEffortFromLarkway low/medium/high/max → low/medium/high/xhigh mapping
 * (see src/codex/runner.ts), and pi's `--thinking <level>` verbatim (larkway's
 * four values are a subset of pi's levels; see src/pi/runner.ts). Advisory only — `effort` itself stays an open
 * zod string so an unrecognized value never fails validation, it's just
 * flagged with a warn.
 */
const KNOWN_EFFORT_VALUES = new Set(["low", "medium", "high", "max"]);

const GitIdentitySchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
});

/**
 * 话题 ↔ 飞书任务句柄(docs/task-handle.md,v2:团队共享单清单)。全部可选 ——
 * 真正的开关是「有没有 tasklistGuid」,不是配置字段。清单只由
 * `larkway tasklist-init --team` 一次性建(main.ts 在 startup 时只做只读解析:
 * yaml 里的 tasklistGuid,或共享注册文件里同组 bot 已经建好的那个;从不自动
 * 建清单——省略这个字段/两处都查不到 = 功能保持休眠,零网络调用,不注入 prompt)。
 */
const TaskHandleConfigSchema = z.object({
  /**
   * owner 的「Agent Team」共享清单 GUID。由 `larkway tasklist-init --team`
   * provisioning 子命令产出并手工填入,或经共享注册文件(task-team.json)被
   * 同组 bot 自动发现。缺失 = 功能休眠(main.ts 不会替你建)。
   */
  tasklistGuid: z.string().min(1).optional(),
  /**
   * @deprecated v1 遗留字段,v2 已去掉「enabled 开关」语义 —— 真正门槛见上。
   * 仅为了不 break 现网已写 `enabled: true` 的 yaml(strict schema 否则会拒绝
   * 未知字段)而接受它;接受后从不读取,loadBots() 会打一条 deprecation warn
   * 提示删除。新 yaml 不要再写这个字段。
   */
  enabled: z.boolean().optional(),
  /**
   * v3.1 停滞检测(docs/task-handle.md §12)全部可选,均有保守默认值——不配
   * 就用默认阈值,不是新的 enable 开关(检测本身跟 tasklistGuid 一样,只要有
   * 认领记录就跑;想彻底关掉停滞检测本身,见 stallDetectionDisabled)。
   */
  /** 绑定话题超过这个时长(ms)无活动 → 判定停滞,唤醒认领的 agent。默认 24h。 */
  stallThresholdMs: z.number().positive().optional(),
  /** 若该话题最后一轮 turn 以失败/崩溃收场,改用这个更短的阈值(ms)。默认 30min。 */
  stallFastThresholdMs: z.number().positive().optional(),
  /**
   * v3.2 交接断链检测(docs/task-handle.md §13):若最后一轮完成 turn 的回复
   * @ 了花名册上的另一个 bot,且对方的 bridge 在这个阈值(ms)内在同一话题没
   * 有收到任何事件,改用这个更短的阈值(优先级高于上面两个,取更短者)。
   * 默认 5min——协作断链比一般停滞紧急得多,任务多为小时级,理应分钟级发现。
   * **下限提示**:5min 对应本机 open 模式 bot 的 gap-fill 巡检周期(300s)+
   * 一个 patrol tick 缓冲——配更短不会被拦,但低于部署实际的 gap-fill 周期
   * 有跟补投撞车、同一事件被提醒两次的风险,见 docs/task-handle.md §13。只有
   * 明确 chats 白名单(非 open 模式)的 bot 没有周期性 gap-fill(只有断线重连
   * 触发),下限可以放宽到 2min。且只对**同一 bridge 进程内**的协作 bot 生
   * 效——跨 bridge 的 @ 天生观察不到对方的收到时间,走一般停滞阈值。
   * **收到只是暂缓,不是永久解除**——见 stallHandoffReceiptGraceMs。
   */
  stallHandoffThresholdMs: z.number().positive().optional(),
  /**
   * v3.2 revision 3(docs/task-handle.md §13):对方"收到了事件"只在这个阈值
   * (ms)内被信任——收到之后这段时间里,如果对方**真的跑完一轮 turn**(不是
   * 又收到一次事件),才算真正解除交接断链;超过这个时长仍没有对方跑完 turn
   * 的记录,重新判定为断链、再次提醒。默认 30min(相对 handler.ts 自己注释的
   * 单轮 turn 5-15 分钟耗时留足余量)。防的是反向漏洞:如果"收到"永久解除
   * 断链判定,对方收到后真的崩了/卡死,就再也不会被判定断链了。
   */
  stallHandoffReceiptGraceMs: z.number().positive().optional(),
  /** 同一任务两次提醒之间的最短间隔(ms),防止骚扰。默认 24h。 */
  stallNudgeCooldownMs: z.number().positive().optional(),
  /** 连续几次提醒仍无进展后改为升级(任务评论通知人类,此后对该任务静默直到有新活动)。默认 2。 */
  stallEscalateAfterNudges: z.number().int().positive().optional(),
  /** 彻底关闭停滞检测(默认 false = 开启,阈值保守)。 */
  stallDetectionDisabled: z.boolean().optional(),
  /**
   * v3.3 候选黑洞提示(docs/task-handle.md §14):共享清单里一个未认领候选
   * 任务连续滞留超过这个时长(ms)仍没被任何话题绑定(自动或人工认领都算解除),
   * TasklistPoller 就在该任务下留一条机械提示评论(每个候选只提一次,绑定
   * 成功后从"已提示"集合清除,再次滞留可再提)。默认 1h。只对同一 tasklistGuid
   * 共享组里"首个解析出该 guid 的 bot"的配置生效(跟 TasklistPoller 本身
   * "一个 guid 一个实例"的粒度一致,见 clientOwnerBotId 的同款约定)。
   */
  candidateUnboundAlertMs: z.number().positive().optional(),
  /**
   * v3.3 全局唤醒保险丝(docs/task-handle.md §14):这个 bot 的 StallDetector
   * 每小时(滚动窗口,非整点分桶)最多合成几次唤醒 turn(含通用/断链/过期各
   * 档,不含升级评论)。超限本轮抑制,只打一条点名哪个任务被抑制的 warn 日志,
   * 不改任何持久状态,下一轮正常重新评估。默认 6——纯粹是防止未知 bug 导致
   * 唤醒风暴烧推理额度的保险丝,正常路径永远碰不到它,不是需要调优的阈值。
   */
  stallNudgeHourlyCap: z.number().int().positive().optional(),
}).strict();

const GitCloneUrlSchema = z.string().min(1).refine(
  (value) => {
    if (/^https?:\/\/\S+$/i.test(value)) return true;
    if (/^ssh:\/\/\S+$/i.test(value)) return true;
    return /^[A-Za-z0-9_.-]+@[^:\s]+:[^ \t\r\n]+$/.test(value);
  },
  "url must be an http(s), ssh://, or scp-like Git clone URL",
);

export const BotConfigSchema = z.object({
  /** Unique identifier, kebab-case. Used as key in sessionStore. */
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "id must be kebab-case"),

  /** Human-readable display name — shown in card title prefix. */
  name: z.string().min(1),

  /**
   * One-sentence capability description.
   * Injected into peer bots' prompts so they know when to @ this bot.
   */
  description: z.string().min(1),

  /** Feishu app_id for this bot's WS subscriber. */
  app_id: z.string().min(1),

  /**
   * Environment variable *name* (not value) that holds the app secret.
   * Read from process.env at startup.
   */
  app_secret_env: z.string().min(1),

  /**
   * The bot's own open_id inside Feishu groups.
   * NOTE: this is the per-group open_id, NOT the auth self open_id.
   * See memory [reference-v2-test-env]: hasBotMention uses group bot open_id.
   */
  bot_open_id: z.string().min(1),

  /**
   * 可选允许群限制:为空表示 bot 被加入的任意群里 @ 它都响应;
   * 填写 chat_id 后才只在列出的群里响应 @。
   * **空 `[]`(默认)= 不设白名单,任何群 @ 都会起话题回复**(SDK groupAllowlist
   * 空数组即全放;onboarding 默认低摩擦)。要收窄就在这里列具体 chat_id。
   * 注:requireMention 始终为真(必须 @ 才触发);DM(单聊)默认也响应。
   */
  chats: z.array(z.string().min(1)).default([]),

  /**
   * Peer bot ids this bot is allowed to @ for handoff.
   * Validated post-load: all ids must resolve to another loaded bot.
   */
  peers: z.array(z.string()).default([]),

  /**
   * Repos this bot builds in — **0, 1, or many**:
   *   - 0 (omit / `[]`): a repo-less agent (e.g. an operator's custom agent that
   *     only answers / calls lark-cli — no code, no git). The bridge gives it a
   *     plain per-thread scratch dir instead of a git worktree.
   *   - 1: the common code bot. In legacy runtime, `repos[0]` is the DEFAULT the
   *     bridge pre-creates each turn's worktree from (fast path: cached clone +
   *     pre-installed node_modules). In agent_workspace runtime, repo entries are
   *     only pointers; the Agent decides whether/where to clone/fetch/worktree.
   *   - many (e.g. a frontend bot spanning a Next.js repo + a React-Native repo):
   *     legacy runtime treats `repos[0]` as the default worktree source and keeps
   *     `repos[1..]` warm (clone + fetch). agent_workspace treats all entries as
   *     repo pointers.
   *
   * 2026-05-30: replaced the single config.json `defaultProjectSlug`/`defaultBranch`
   * AND the old unused `repos: string[]` with this structured per-bot list —
   * project/branch is per-bot (multi-bot, multi-repo, OR no-repo), config.json
   * keeps only host-level conventions (devHostname / ports).
   *
   * 2026-05-31: removed `access` field (was read/write). All repos are treated
   * uniformly — bridge warms up every repo (clone-if-missing + fetch) and injects
   * the token regardless. Whether to read/write is the agent's call based on the
   * token scope. See docs/provisioning-model.md.
   */
  repos: z
    .array(
      z.object({
        /** Full GitLab path `group/name`, e.g. "group/repo". */
        slug: z.string().min(1),
        /** Branch worktrees branch off / MRs target. @default "master" */
        branch: z.string().min(1).default("master"),
        /**
         * Full clone URL for the repo (e.g. "https://gitlab.company.com/group/repo.git").
         * Legacy runtime: when provided, the bridge can auto-clone the repo if the
         * local cache does not exist; when absent, it expects an existing local
         * clone at `~/.larkway/repos/<basename(slug)>` (V1 manual-clone compat).
         * Agent workspace runtime: URL is a pointer only; the Agent decides clone
         * timing and destination.
         */
        url: GitCloneUrlSchema.optional(),
      }),
    )
    .default([]),

  /**
   * Git author/committer identity for commits made inside this bot's worktrees.
   * Falls back to the V1 hardcoded "larkway-bot" identity if omitted.
   */
  git_identity: GitIdentitySchema.optional(),

  /**
   * Max consecutive turns before the bot stops and notifies the user.
   * @default 10
   */
  turn_taking_limit: z.number().int().min(1).default(10),

  /**
   * Dumb-alarm-clock schedules (docs/schedule.md). Each entry fires
   * UNCONDITIONALLY at its cron instants (host-local time): the bridge posts
   * one mirror note into the target chat (new topic = durable human-visible
   * record) and locally dispatches a turn for THIS bot carrying `prompt`
   * verbatim. The bridge never interprets the prompt and never reads business
   * state to decide whether to fire — "is there anything to do" is the woken
   * agent's first question (thin-channel iron rule 1).
   */
  schedules: z
    .array(
      z.object({
        /** 5-field cron (minute hour dom month dow), vixie semantics. */
        cron: z.string().min(1),
        /** Wake prompt, delivered verbatim as the turn's message text. */
        prompt: z.string().min(1),
        /** Short label for the mirror note header + logs. */
        note: z.string().min(1).optional(),
        /** Target chat; falls back to schedule_chat_id. */
        chat_id: z.string().min(1).optional(),
        enabled: z.boolean().default(true),
        /** Cron fires older than this many minutes are skipped, not fired late. @default 10 */
        misfire_grace_minutes: z.number().int().min(0).optional(),
      }),
    )
    .default([]),

  /**
   * Default target chat for schedules/one-shot wakes that don't name a
   * chat_id. Also what `larkway wake` falls back to.
   */
  schedule_chat_id: z.string().min(1).optional(),

  /**
   * Feishu bot avatar URL (from bot/v3/info `avatar_url`). Persisted here so the
   * Web 管理面 can show an avatar even before the bridge has written status.json
   * (pre-bridge / central roster). The bridge's live status.json avatar takes
   * precedence when available. Optional — old yamls without this field still load.
   */
  avatar: z.string().url().optional(),

  /**
   * lark-cli named profile (from ~/.lark-cli/config.json) to use when spawning
   * `lark-cli event +subscribe`. Required for V2 multi-bot because lark-cli
   * 1.0.38 silently ignores FEISHU_APPID/FEISHU_APPSECRET env injection and
   * falls back to the default profile — meaning all bots without --profile
   * would subscribe to the same app's events.
   *
   * V1 single-bot path doesn't need this (uses default profile naturally).
   */
  lark_cli_profile: z.string().min(1).optional(),

  /**
   * Per-bot lark-cli profile directory. Effective default true; explicitly
   * false preserves the legacy shared host directory. This scopes CLI
   * credentials, not OS file access. Profiles contain this bot's app identity.
   */
  lark_cli_isolated: z.boolean().optional(),

  /**
   * Env-var *name* (not value) that holds this bot's Git PAT.
   * Read from process.env at startup and injected as GITLAB_TOKEN into the
   * agent subprocess env, so MRs/git ops use the bot's own account.
   * When absent, the subprocess inherits process.env.GITLAB_TOKEN
   * (V1 single-bot behavior — one global token).
   *
   * Preferred field name; `gitlab_token_env` below is the backward-compat alias.
   */
  git_token_env: z.string().min(1).optional(),   // preferred: generic git PAT env-var name

  /**
   * @deprecated Backward-compat alias for `git_token_env`. If both are present,
   * main.ts prefers `git_token_env`. Old bot yamls with this field continue to
   * work without changes.
   */
  gitlab_token_env: z.string().min(1).optional(),  // compat alias (legacy)

  /**
   * Compatibility editing source, relative to bots/. Managed workspaces
   * project it into AGENTS.md; only legacy runtime injects it into prompts.
   * BYO workspaces own their native definition and do not load this file.
   */
  memory_file: z.string().min(1).optional(),

  /**
   * 只读模式资源提示(资源/worktree 层面标志,**不是** git 权限模型)。
   *
   * 为 true 时,bridge 跳过 per-thread `git worktree add` 和 `node_modules`
   * 安装,改为给该话题创建普通 scratch 目录——适用于只做答疑/收 bug 的 bot
   * (如 chuckwu0/larkway),避免每条消息堆积一个 worktree 和一套 node_modules。
   *
   * 注意:
   * - bridge 仍然执行 `ensureRepoClone + git fetch` 来保持 repo cache 热身;
   *   提示中会告知 agent 仓库位于 repoCachePath(只读缓存,无独立 branch)。
   * - 实际的 git 读/写权限由 GitLab token scope 决定,与此标志无关。
   *   参见 docs/provisioning-model.md。
   *
   * @default false  — 所有现存 bot yaml 未设此字段时行为字节级不变。
   */
  read_only: z.boolean().default(false),

  /**
   * Dark-launch gate for the response-surface prototype.
   *
   * Default stays disabled so existing bots keep the legacy card-only path.
   * Even when enabled, PR1/PR2 only prepare schema/controller plumbing; post
   * outbound is not implemented here, so handler keeps a visible card fallback.
   */
  response_surface_prototype: ResponseSurfacePrototypeConfigSchema,

  /**
   * Runtime layout used by the bridge.
   *
   * - "legacy": V0.2 behavior. Bridge may warm repo caches, create per-topic
   *   worktrees/scratch dirs, and run the agent inside that per-topic dir.
   * - "agent_workspace": V0.3 behavior. Bridge creates/passes a long-lived
   *   agent workspace and per-topic session artifact dir, then lets the local
   *   runtime decide how to clone repos, branch, inspect Feishu history, and
   *   update state.
   *
   * Default stays "legacy" so existing production bots do not change behavior.
   */
  runtime: z.enum(["legacy", "agent_workspace"]).default("legacy"),

  /**
   * BYO workspace (agent_workspace runtime only): absolute path to an
   * externally-owned directory used as the agent's working directory instead
   * of the Larkway-managed `<LARKWAY_HOME>/agents/<id>/workspace`.
   *
   * Contract when set:
   * - The directory is a pointer, not a Larkway artifact: Larkway never
   *   creates it, never scaffolds into it (no AGENTS.md / CLAUDE.md symlink /
   *   memory / permissions files), and never GCs inside it. The owner is
   *   fully responsible for its contents (CLAUDE.md, .claude/, .mcp.json,
   *   .agents/skills/, …) — which is exactly the point: the local runtime
   *   discovers all of that natively from its cwd.
   * - Larkway-owned runtime state (per-topic session artifact dirs) moves to
   *   `<LARKWAY_HOME>/agents/<id>/sessions` — session pointers are injected
   *   into the prompt as absolute paths, so nothing needs to live under cwd.
   * - Resume is gated to the workspace path a session was recorded under
   *   (agent CLI sessions encode their cwd); changing this value starts
   *   fresh sessions rather than resuming into a dead cwd.
   *
   * Unset (default) = Larkway-managed workspace, existing behavior unchanged.
   */
  workspace: z.string().min(1).optional(),

  /**
   * Agent backend to use when spawning the AI subprocess for this bot.
   *
   * Open string — not an enum — so future backends (gemini, local-llm, …) can be
   * added without a schema change. The bridge validates the value against the
   * registered runners at createRunner() time, which gives a clear error listing all
   * known backends. Registered today: "claude", "codex", "pi" (the BYO-model
   * backend — pi talks to whatever provider ~/.pi/agent/models.json defines,
   * so `model` is effectively required for it; see src/pi/runner.ts).
   *
   * @default "claude"
   */
  backend: z.string().min(1).default("claude"),

  /** Per-bot concurrent turns across topics. Same-session turns remain serial.
   * Defaults to 5; changes take effect after restarting the bridge. */
  max_concurrent_turns: z.number().int().positive().optional(),

  /**
   * When a silent turn starts SAYING it is silent, in seconds.
   *
   * BL-48 修订 (2026-07-28): this no longer interrupts anything. Past this much
   * event silence the card's status line switches to
   * 「⏳ 模型已 X 没有输出,仍在等待...」 (refreshed while the silence lasts) and the
   * turn keeps running. Automatic interruption is a separate, opt-in knob —
   * `idle_kill_seconds` below.
   *
   * Raise it for bots whose turns legitimately go quiet for minutes (a huge tool
   * result puts the model into a long prefill during which the CLI emits
   * nothing); lower it to be told sooner. Floor 30 s.
   *
   * ⚠️ Only a UX choice while `idle_kill_seconds` is UNSET. If that knob IS set,
   * the effective interrupt point is `min(max(this, idle_kill_seconds), 15min)`,
   * so raising this ALSO delays the interrupt — do not treat it as "just tell me
   * later" on an opted-in bot (independent review, round 3).
   *
   * ⚠️ The ⏳ line can only be rendered on the CardKit status line. A bot degraded
   * to the legacy card / post fallback gets no visible stall notice at all — see
   * handler.ts's KNOWN GAP note next to the watchdog.
   */
  idle_timeout_seconds: z.number().int().min(30).optional(),

  /**
   * Optional total wall-clock budget for one native turn, from runner startup
   * through completion (including tool waits). Unset or 0 = no total deadline.
   * Positive values interrupt even an active turn; activity does not reset it.
   * Separate from idle notices, opt-in idle kills, and warm-pool idle eviction.
   * Bound to Node's safe timer range so large values cannot become 1 ms kills.
   */
  subprocess_timeout_seconds: z.number().int().min(0).max(MAX_RUN_TIMEOUT_SECONDS).optional(),

  /**
   * Automatic-interrupt budget, in seconds of continuous silence. **Unset (the
   * default) = the bridge never interrupts for silence alone.**
   *
   * The bridge cannot tell a hung turn from a legitimately slow one — silence
   * looks identical for a real hang, a long prefill, upstream backoff, and any
   * phase the backend doesn't report — and it has no idea what the operator is
   * using the agent for, so it does not decide. A silent turn instead says so on
   * the card (⏳ …, threshold = `idle_timeout_seconds`) and keeps running; it
   * ends when the runner finishes, when the user clicks the 思考气泡's ⏹ (or
   * sends `/stop`), or an explicit `subprocess_timeout_seconds` budget expires.
   *
   * Set this only where nobody is watching the card — cron / batch dispatch /
   * unattended fleets — and a wedged turn would otherwise remain pending.
   * Effective value = `min(max(idle_timeout_seconds, this), 15min)`
   * (handler.ts IDLE_KILL_CEILING_MS). The 15-min clamp is absolute, so on a bot
   * with a very large `idle_timeout_seconds` the interrupt CAN land before the ⏳
   * notice is due. This existing opt-in ceiling is independent of the optional
   * total wall-clock budget and never enables idle killing on a default bot.
   */
  idle_kill_seconds: z.number().int().min(30).optional(),

  /**
   * COT (思维链) 气泡:把 agent 的 thinking 思考过程 + 工具调用摘要实时推到飞书
   * 原生的可折叠思维链气泡(与最终答案卡片互不干扰,最终答案永远只走卡片)。
   *
   * - "off"(默认):完全不调用 message_cot API(零网络、零副作用,话题与群主区均保持单卡片一楼搞定)。
   * - "brief":思考过程 + 工具名摘要。
   * - "detailed":额外推工具入参(TOOL_CALL_ARGS)与截断后的工具结果。
   *
   * message_cot 是无公开文档的 API —— 任何一步失败都会在本次会话内自动降级、
   * 只记 warn,绝不影响卡片和最终答案(见 src/bridge/cotProgress.ts)。
   */
  cot: z.enum(["off", "brief", "detailed"]).default("off"),

  /**
   * COT 展示形态。`cot` 管密度(off/brief/detailed),这个管落点:
   * - "bubble"(默认):走飞书原生 message_cot 思维链气泡(src/bridge/cotProgress.ts)——
   *   客户端原生渲染(工具图标列表 + 可折叠头),真机体验最好。已知限制:话题内
   *   锚定不可用(气泡落群顶层,本租户 thread 通道判死),收尾 bug 已在 main 修复。
   * - "card":思考过程内嵌进答案卡片里的 collapsible_panel(懒创建、答案上方)。
   *   ⚠️ 实验选项 —— 2026-07-05 真机实测:飞书客户端**不渲染 collapsible_panel 的
   *   折叠交互**(API 全 code=0,但面板被拍平成普通文本、无折叠箭头、终态也不可折叠;
   *   CardKit 无 GET 读回、只能真机人眼验)。故 card 形态目前仅作纯文本内嵌展示用,
   *   体验不如气泡,不建议作默认。见 memory feishu-message-cot-api。
   * cot="off" 时本字段无意义(两种形态都不产出)。
   */
  cotSurface: z.enum(["card", "bubble"]).default("bubble"),

  /**
   * 话题 ↔ 飞书任务句柄(docs/task-handle.md,v2)。省略此字段不代表关闭,但也
   * 不会触发任何自动建清单——main.ts 在 startup 时只做只读解析(yaml 里的
   * tasklistGuid,或共享注册文件里已有的 guid);清单本身只由
   * `larkway tasklist-init --team` 建一次。
   */
  taskHandle: TaskHandleConfigSchema.optional(),

  /**
   * Per-bot model override (perf plan 批 C 旋钮). Passed through verbatim to
   * the backend CLI as `--model <value>` (claude, pi — pi also accepts the
   * `provider/id` form, e.g. `zhipu/glm-5.3-flashx`) / `turn/start.model`
   * (codex) — larkway does not validate or allowlist model ids, same
   * precedent as `backend` above. Omitted = unchanged host/backend default
   * behavior (byte-identical to before this field existed).
   */
  model: z.string().min(1).optional(),

  /**
   * Per-bot reasoning-effort override (perf plan 批 C 旋钮). Passed through
   * verbatim as `--effort <value>` on the claude CLI (confirmed supported:
   * `claude --effort low|medium|high|max`, also non-interactive). Also
   * confirmed supported on codex via `turn/start.effort`, mapped through
   * codexEffortFromLarkway (src/codex/runner.ts) since codex's own value
   * space is low/medium/high/xhigh, not low/medium/high/max. Omitted =
   * unchanged default behavior.
   */
  effort: z.string().min(1).optional(),

  /**
   * Optional gate for thread-level `/effort` switching in Feishu.
   * Omitted = enabled for all users who can mention this bot, across all
   * levels supported by the configured backend/model.
   */
  effort_override: z
    .object({
      enabled: z.boolean().optional(),
      allowed_levels: z.array(z.string().min(1)).optional(),
      xhigh_owner_only: z.boolean().optional(),
    })
    .strict()
    .optional(),

  /**
   * Optional gate for Antigravity native `/swarm` and `/goal` commands.
   * Omitted = open by default (unadvertised advanced commands).
   */
  agy_commands: z
    .object({
      enabled: z.boolean().optional(),
      swarm_owner_only: z.boolean().optional(),
      goal_owner_only: z.boolean().optional(),
    })
    .strict()
    .optional(),

  /**
   * Per-group main-chat lobby session + optional ambient (no-@) intake gate.
   *
   * When configured for specific `chats` (`oc_...`):
   *   - Pure top-level messages in those groups key to `lobby-<chat_id>` and
   *     reply directly in the group main stream (`replyInThread = false`) using
   *     `group_lobby.model` / `group_lobby.effort` (defaulting to `bot.model` /
   *     `bot.effort`), while in-topic turns (`om_*` / `omt_*` and
   *     `topic_dispatches`) continue running per-topic sessions on `bot.model`.
   *   - When `ambient: true`, unmentioned human messages in `group_lobby.chats`
   *     are accepted (all other chats still strictly require `@`).
   *   - When `prefilter_url` is set, unmentioned ambient messages first pass
   *     through that local HTTP gate and fail-closed (`drop`) on timeout/error.
   */
  group_lobby: z
    .object({
      chats: z.array(z.string().min(1)).default([]),
      model: z.string().trim().min(1).optional(),
      effort: z.string().trim().min(1).optional(),
      ambient: z.boolean().default(false),
      /**
       * Optional allowlist of external bot/app sender IDs (`ou_...` open_id
       * in this bot's app scope or `cli_...` app_id) whose unmentioned
       * messages in `group_lobby.chats` may pass into `prefilter_url`
       * (e.g., an alerting/monitoring bot). This bot's own `bot_open_id` and
       * `app_id` are always excluded to prevent self-excitation loops.
       * Note: Feishu also requires `im:message.group_msg.include_bot:read`
       * on the receiving app to push unmentioned messages from other bots.
       */
      allowed_bot_senders: z.array(z.string().min(1)).optional(),
      prefilter_url: z.string().url().optional(),
      prefilter_timeout_ms: z.number().int().min(50).max(20_000).optional(),
      /**
       * Optional turn-count reseed threshold scoped specifically to sticky
       * `lobby-<chat_id>` sessions (0 disables; defaults to `sessionReseedTurns`).
       * Keeps long-lived group lobby conversations fast without disturbing
       * deep multi-turn topic sessions or lowering `group_lobby.effort`.
       */
      reseed_turns: z.number().int().nonnegative().optional(),
      /**
       * Feishu emoji_type reacted on a message silently absorbed into
       * `sessions/lobby-<chat_id>/context-inbox.md` when `prefilter_url`
       * returns `action: "absorb"`. Defaults to `"Get"`; set `false` to
       * absorb with zero reaction.
       */
      absorb_reaction: z.union([z.string().trim().min(1), z.literal(false)]).optional(),
      /**
       * Optional per-group Feishu Native Group Announcement Agent Info Dashboard
       * (`📢 群公告` via `docx.v1.chatAnnouncement`) for `group_lobby.chats`.
       * Renders a 3-module native inline dashboard (`驻场 Agent 看板` role &
       * charter Callout card + `任务进展` 4-column Table + `定时任务与巡检`
       * 4-column Table) with zero external browser jump, zero `@所有人` chat
       * spam, and non-destructive preservation of human rules above the board.
       * Defaults to enabled for `group_lobby.chats`; set `false` to disable.
       */
      status_board: z
        .union([
          z.boolean(),
          z
            .object({
              enabled: z.boolean().optional(),
              max_closed: z.number().int().min(0).max(20).optional(),
              role_summary: z.string().trim().min(1).max(240).optional(),
            })
            .strict(),
        ])
        .optional(),
      /**
       * Controls whether unmentioned messages in `group_lobby.chats` defer
       * visual feedback (`Typing` reaction + streaming placeholder card) until
       * sustained substantive work or real speech.
       * - Omitted (default): auto — multi-person groups defer surface to avoid
       *   `[SILENT]` noise, while solo 1-human + 1-bot groups (`user_count <= 1`
       *   and `bot_count <= 1`) surface `Typing` + placeholder card at `t=0`.
       * - `false`: always surface immediately at `t=0`.
       * - `true`: always defer surface on unmentioned messages.
       */
      defer_surface: z.boolean().optional(),
      /**
       * Controls whether unmentioned human replies inside `omt_*` topic threads
       * of `group_lobby.chats` (not `@`-mentioning another human/bot) are
       * dispatched automatically.
       * - Omitted (default): auto — enabled ONLY in solo 1-human + 1-bot groups
       *   (`user_count <= 1 && bot_count <= 1`); multi-person groups still
       *   require `@bot` inside `omt_*` threads (with 15s bare-`@` inheritance).
       * - `true`: enable unmentioned in-topic replies in `group_lobby.chats`.
       * - `false`: always require `@bot` inside `omt_*` threads.
       */
      ambient_threads: z.boolean().optional(),
      /**
       * Implicit FN/FP feedback sampling (`<botDir>/ambient-feedback.jsonl`).
       * Defaults to enabled when `ambient: true`; set `false` to disable.
       */
      feedback_log: z.boolean().optional(),
    })
    .strict()
    .optional(),

  /**
   * 批E (E1) — continuation-prompt mode. "delta" renders continuation turns
   * as dynamic facts + a 3-line contract anchor instead of re-sending every
   * static block (state contract, L2 memory, workspace block, peers) that is
   * already in the resumed session history from the thread's first turn.
   * Measured on a real bot config: continuation prompt ~11.7k → ~2k chars.
   * Omitted = "delta" for agent_workspace, "full" for legacy runtime.
   * `.optional()` (not `.default()`) deliberately — same strict-schema
   * backward-compat reasoning as `warmProcess` below.
   */
  promptMode: z.enum(["full", "delta"]).optional(),

  /** Opt in to host-wide organization knowledge; ordinary agents use their native workspace. */
  sharedKnowledge: z.boolean().optional(),

  /**
   * 批F (F1) — p2p sticky sessions. When true, every PURE top-level message
   * in a p2p (单聊) chat (no root_id, no parent_id) keys to ONE chat-level
   * session (`p2p-<chat_id>`) instead of a fresh session per message — a 1:1
   * conversation becomes continuous, like chatting with a person. Explicit
   * thread-panel replies keep their own topic session; quote replies keep
   * today's behavior (incl. v4 task-card rekey). Known v1 trade-off: a
   * task-handle claim made FROM a sticky session cannot receive stall-nudge
   * cards (the synthetic wake-up needs a real message id to anchor on —
   * main.ts skips those with a log line); lifecycle writeback (comments/
   * complete) is unaffected. Omitted = false (per-message sessions, the
   * historical behavior).
   */
  p2pStickySession: z.boolean().optional(),

  /**
   * 批F (F2) — session reseed threshold, in completed turns. Past this many
   * turns on one backend session, the next turn starts a FRESH backend
   * session seeded with summary.md + the transcript tail (session record and
   * directory continue in place) — bounding the "resume 无压缩,话题越滚越慢"
   * growth. 0 disables. Omitted = 0: retain native session and its compaction policy.
   */
  sessionReseedTurns: z.number().int().nonnegative().optional(),

  /**
   * 批F (F1/F2) — idle gap (ms) after which a STICKY p2p session reseeds on
   * its next message (fresh backend session + seed; same mechanism as
   * sessionReseedTurns). Only sticky sessions have an idle trigger — topic
   * sessions resuming days later with full context is a feature. 0 disables.
   * Omitted = 0: idle time alone does not discard a native conversation.
   */
  p2pStickyIdleMs: z.number().int().nonnegative().optional(),

  /**
   * 批H (H2) — session reseed threshold by VOLUME (approx chars): assistant
   * answer text + JSON.stringify length of visible tool_result events,
   * accumulated per turn (an explicit LOWER-BOUND estimate — thinking /
   * replayed history aren't counted). Fires the same seeded fresh start as
   * sessionReseedTurns; whichever trips first wins. A turn-count alone misses
   * the "few turns, huge tool outputs" session shape. 0 disables. Omitted =
   * 0: this historical traffic estimate is not native context usage.
   */
  sessionReseedChars: z.number().int().nonnegative().optional(),

  /**
   * 批G (G7) — the OWNER's Feishu open_id AS SEEN BY THIS BOT'S APP.
   * Deliberately per-bot, never host-level: open_id is app-scoped (proven on
   * this fleet — the same human resolves to DIFFERENT ou_ ids under each
   * bot's app), so one shared value would misidentify the owner for every
   * bot but one. The bridge does exactly two things with it: store it, and
   * inject a `sender_is_owner: yes/no` fact line per turn (prompt.ts).
   * What non-owners may do is POLICY — it lives in the AGENTS.md/L2
   * scaffold text, owner-editable, never in bridge code. Omitted =
   * `sender_is_owner: unknown` (and a doctor red flag once wired).
   */
  owner_open_id: z.string().min(1).optional(),

  /**
   * docs/larkway-perf-plan.md §4 — persistent warm process instead of a
   * one-shot cold start per turn. Takes effect for `backend: "codex"` (a
   * single bot-level `codex app-server` process — src/codex/pool.ts
   * CodexProcessPool), `backend: "claude"` (one warm process per active
   * thread — src/claude/pool.ts ClaudeProcessPool) and `backend: "pi"` (one
   * warm `pi --mode rpc` per active thread — src/pi/pool.ts PiProcessPool).
   * Any other backend value is a no-op (main.ts only constructs a pool for
   * these three; botLoader's advisory warn below flags the mismatch upfront).
   *
   * 批D (warm-by-default):
   * DEFAULT IS NOW ON for codex/claude — `undefined` means `true` there (see
   * {@link effectiveWarmProcess}, the single source of that rule). Set
   * `warmProcess: false` explicitly to opt a bot back out. pi stays OFF
   * unless set to `true` (WP-9 opt-in; see docs/native-runtime.md for how a
   * warm pi process differs from the cold one). `.optional()` (not `.default(true)`) is still
   * deliberate: a `.default()` would make every future `larkway bot` yaml
   * write-out bake the value in, and — because this schema is `.strict()` —
   * would break loading that yaml back with an OLDER larkway build that
   * predates this field.
   */
  warmProcess: z.boolean().optional(),

  /**
   * 批D: pre-warm a BLANK agent process at bridge boot (and keep one on
   * standby thereafter), so even the FIRST message of a NEW thread skips the
   * cold start. Only meaningful when the warm pool is on (see
   * `warmProcess`); default true. backend=claude: ClaudeProcessPool keeps
   * one blank (no --resume) child matching the bot's static spawn signature,
   * adopted by the first new-session turn and replenished after adoption.
   * backend=codex: CodexProcessPool spawns its app-server eagerly at boot
   * instead of on the first turn. Set false to keep warm pooling but skip
   * the always-resident standby (saves ~300MB RSS per bot at idle).
   * backend=pi: no standby is kept; the value has no effect.
   */
  prewarmProcess: z.boolean().optional(),

  /**
   * Idle threshold (ms) before a warm process (see `warmProcess` above) with
   * no in-flight turn gets SIGTERM'd. Only meaningful when `warmProcess` is
   * true. @default 10 * 60 * 1000 (10 min) — see DEFAULT_WARM_PROCESS_IDLE_MS
   * in src/codex/pool.ts (backend "codex") / src/claude/pool.ts (backend
   * "claude") / src/pi/pool.ts (backend "pi") — all use the same default value.
   */
  warmProcessIdleMs: z.number().int().positive().optional(),

  /**
   * `backend: "claude"` / `"pi"`: cap on how many warm per-thread processes
   * ClaudeProcessPool / PiProcessPool keeps alive at once (LRU-evicts the
   * longest-idle one past this). Meaningless for `backend: "codex"`, which
   * only ever holds one bot-level process regardless. @default 6 — see
   * DEFAULT_MAX_PROCESSES in src/claude/pool.ts and src/pi/pool.ts.
   */
  warmProcessMaxProcesses: z.number().int().positive().optional(),
}).strict();

/**
 * BotConfig = validated yaml + the resolved Agent Memory content.
 * `agent_memory` is loaded by loadBots() from `memory_file` (not part of yaml).
 */
export type BotConfig = z.infer<typeof BotConfigSchema> & {
  /** Resolved content of `memory_file`, if present. Injected into the prompt. */
  agent_memory?: string;
  /** 批G G4: absolute path of `memory_file` for per-turn live re-reads. */
  agent_memory_path?: string;
};

/**
 * 批D: the single source of the warm-pool default. Warm pooling is ON by
 * default for claude/codex and can only be disabled with an explicit
 * `warmProcess: false`. Every other backend — pi included (WP-9: its pool is
 * opt-in, on only with an explicit `warmProcess: true`) — defaults off.
 * main.ts's pool wiring must consult THIS, never `bot.warmProcess` directly.
 */
export function effectiveWarmProcess(bot: Pick<BotConfig, "warmProcess" | "backend">): boolean {
  if (bot.backend !== "claude" && bot.backend !== "codex") return bot.warmProcess === true;
  return bot.warmProcess !== false;
}

/**
 * 批D: blank-standby prewarm default — ON whenever the warm pool itself is
 * effectively on, unless explicitly disabled via `prewarmProcess: false`.
 */
export function effectivePrewarmProcess(
  bot: Pick<BotConfig, "warmProcess" | "backend" | "prewarmProcess">,
): boolean {
  return effectiveWarmProcess(bot) && bot.prewarmProcess !== false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * A bot that failed to load — surfaced instead of thrown (批I I1).
 */
export interface SkippedBot {
  /** yaml filename (not full path). */
  file: string;
  /** bot id when parse got far enough to know it. */
  botId?: string;
  reason: string;
}

export interface LoadBotsResult {
  bots: BotConfig[];
  /** Bots whose yaml failed to load — the fleet keeps running without them. */
  skipped: SkippedBot[];
  /** peers entries dropped because they referenced an unknown bot id. */
  strippedPeers: Array<{ botId: string; peerId: string }>;
}

/**
 * Load all bot configurations from `botsDir/*.yaml`.
 *
 * 批I I1 (adversarial-audit fix): failure isolation. Previously ANY single
 * bad yaml — schema error, unreadable memory_file, or a peers entry pointing
 * at a deleted bot (the exact state the Web deleteBot flow used to leave
 * behind) — threw out of this function and main.ts exit(1)'d the whole
 * bridge: one config mistake took every bot offline. Now a bad file SKIPS
 * that one bot (loud console.error + returned in `skipped` for 体检), and an
 * unknown peer is STRIPPED from the referencing bot with a warning instead
 * of failing the fleet. Duplicate ids keep the first file and skip later ones.
 *
 * @returns bots + skipped diagnostics. Empty bots if botsDir does not exist
 *          (V1 compat path). Only an unreadable botsDir itself still throws.
 */
export async function loadBotsDetailed(botsDir: string): Promise<LoadBotsResult> {
  // V1 compat: no bots/ directory → single-bot mode
  let entries: string[];
  try {
    entries = await readdir(botsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { bots: [], skipped: [], strippedPeers: [] };
    }
    throw new Error(`[botLoader] Failed to read bots directory ${botsDir}: ${String(err)}`);
  }

  const yamlFiles = entries.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));

  if (yamlFiles.length === 0) {
    return { bots: [], skipped: [], strippedPeers: [] };
  }

  // Parse each file — 批I I1: per-file failures skip THAT bot only.
  const bots: BotConfig[] = [];
  const skipped: SkippedBot[] = [];
  const strippedPeers: Array<{ botId: string; peerId: string }> = [];
  const skip = (file: string, reason: string, botId?: string): void => {
    skipped.push({ file, botId, reason });
    console.error(
      `[botLoader] ⛔ SKIPPING bot config ${file}${botId ? ` (id "${botId}")` : ""} — ${reason}\n` +
        `[botLoader]    其余 bot 正常加载;修复该文件后重启生效。`,
    );
  };
  for (const filename of yamlFiles.sort()) {
    const filePath = path.join(botsDir, filename);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch (err) {
      skip(filename, `failed to read: ${String(err)}`);
      continue;
    }

    let parsed: unknown;
    try {
      parsed = yaml.load(raw);
    } catch (err) {
      skip(filename, `YAML parse error: ${String(err)}`);
      continue;
    }

    const result = BotConfigSchema.safeParse(parsed);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
        .join("\n");
      skip(filename, `schema validation failed:\n${issues}`);
      continue;
    }

    const bot: BotConfig = result.data;

    // Minor fix (perf plan model/effort knobs): `effort` is an open string
    // (not a zod enum — larkway doesn't want to hardcode/allowlist model-
    // specific vocab, same precedent as `backend`), so a typo'd value would
    // otherwise silently reach the CLI and fail the bot's spawn every turn
    // with no upfront signal. Advisory only — matches the existing
    // doctor/warn style (never blocks startup over it).
    if (
      bot.effort &&
      !KNOWN_EFFORT_VALUES.has(bot.effort) &&
      !((bot.backend === "antigravity" || bot.backend === "codex" || bot.backend === "pi") && bot.effort === "xhigh")
    ) {
      console.warn(
        `[botLoader] Bot "${bot.id}" effort "${bot.effort}" is not one of the known values ` +
          `(${[...KNOWN_EFFORT_VALUES].join(", ")}). Continuing — the value is still passed ` +
          `through to the backend CLI verbatim (claude: --effort; pi: --thinking; codex: mapped through ` +
          `codexEffortFromLarkway), but a typo here will silently fail the bot's spawn every turn.`,
      );
    }

    // BYO workspace is a hard config error when malformed: a wrong value here
    // means the agent silently runs in the wrong cwd (the exact bug the field
    // exists to fix), so unlike the advisory warns above this one skips the bot.
    if (bot.workspace !== undefined) {
      if (bot.runtime !== "agent_workspace") {
        skip(filename, `workspace: is only supported with runtime: agent_workspace (got "${bot.runtime}")`);
        continue;
      }
      if (!path.isAbsolute(bot.workspace)) {
        skip(filename, `workspace: must be an absolute path (got "${bot.workspace}")`);
        continue;
      }
    }

    // perf plan §4: warmProcess only has an implementation for backend=codex
    // (CodexProcessPool), backend=claude (ClaudeProcessPool) and backend=pi
    // (PiProcessPool, WP-9) today. Advisory only — matches the effort-typo
    // warning style above — main.ts is the actual enforcement point (it
    // simply never constructs a pool for any other backend), this is just an
    // upfront heads-up for a likely-surprising no-op.
    if (bot.warmProcess && bot.backend !== "codex" && bot.backend !== "claude" && bot.backend !== "pi") {
      console.warn(
        `[botLoader] Bot "${bot.id}" sets warmProcess:true but backend is "${bot.backend}" ` +
          `(only "codex"/"claude"/"pi" are supported as of this writing). warmProcess will be a no-op for this bot.`,
      );
    }

    // F3 (task-handle v2 migration): `taskHandle.enabled` was the v1 on/off
    // flag; v2 dropped the concept entirely (the real gate is whether a
    // tasklistGuid resolves — see TaskHandleConfigSchema's doc comment). The
    // field stays accepted (not stripped) purely so already-deployed yaml
    // carrying `enabled: true` from before this migration doesn't fail to
    // load under this schema's `.strict()` — but it is never read by any
    // code path. Advisory-only nudge to clean it up, matches the
    // effort/warmProcess warning style above.
    if (bot.taskHandle?.enabled !== undefined) {
      console.warn(
        `[botLoader] Bot "${bot.id}" has taskHandle.enabled set, but this field was removed in v2 ` +
          `(docs/task-handle.md §6.3 — the gate is now whether a tasklistGuid resolves, not a flag). ` +
          `The value is accepted for backward compat but never read; safe to delete it from the yaml.`,
      );
    }

    // BYO workspaces own their native definition; a legacy memory_file reference
    // is retained for compatibility but never loaded or required in BYO mode.
    // L2 Agent Memory: load memory_file content (relative to botsDir) so the
    // bridge can inject it as the agent's role preamble. Missing file is fatal
    // — a memory_file pointing nowhere is a config error worth failing loud.
    // 批G G4: the resolved absolute path is ALSO recorded so the handler can
    // re-read the file per turn ("下一次全量渲染即新鲜") — editing L2 no
    // longer requires a bridge restart; this boot-time content remains the
    // fallback when a live read fails mid-flight.
    if (bot.memory_file && !bot.workspace) {
      const memoryPath = path.join(botsDir, bot.memory_file);
      try {
        bot.agent_memory = await readFile(memoryPath, "utf-8");
        bot.agent_memory_path = memoryPath;
      } catch (err) {
        skip(filename, `memory_file not readable: ${memoryPath}: ${String(err)}`, bot.id);
        continue;
      }
    }

    bots.push(bot);
  }

  // Post-load validation: duplicate id → keep the first, skip later ones.
  const idSet = new Set<string>();
  const deduped: BotConfig[] = [];
  for (const bot of bots) {
    if (idSet.has(bot.id)) {
      skip("(duplicate)", `duplicate bot id "${bot.id}" — 保留先加载的一份`, bot.id);
      continue;
    }
    idSet.add(bot.id);
    deduped.push(bot);
  }

  // Post-load validation: peers referencing unknown ids are STRIPPED, not
  // fatal — the Web deleteBot flow used to leave exactly this dangling state
  // behind and the resulting throw took the whole bridge down on restart.
  for (const bot of deduped) {
    const unknown = bot.peers.filter((peerId) => !idSet.has(peerId));
    if (unknown.length > 0) {
      bot.peers = bot.peers.filter((peerId) => idSet.has(peerId));
      for (const peerId of unknown) {
        strippedPeers.push({ botId: bot.id, peerId });
        console.warn(
          `[botLoader] ⚠️ Bot "${bot.id}" references unknown peer "${peerId}" — 已从 peers 中剔除` +
            `(known ids: ${[...idSet].join(", ")})。若该 peer 是被删除的 bot,请顺手清理 yaml。`,
        );
      }
    }
  }

  return { bots: deduped, skipped, strippedPeers };
}

/**
 * Back-compat wrapper — returns bots only. Skips/strips are already logged
 * loudly inside loadBotsDetailed; callers needing them for 体检/status use
 * the detailed variant.
 */
export async function loadBots(botsDir: string): Promise<BotConfig[]> {
  return (await loadBotsDetailed(botsDir)).bots;
}

// ---------------------------------------------------------------------------
// Schedule hot-reload (docs/schedule.md)
// ---------------------------------------------------------------------------

/** The slice of a bot yaml the scheduler hot-reloads. Everything else in the
 *  yaml (peers/model/repos/...) still requires a bridge restart. */
export interface BotScheduleSlice {
  schedules: BotConfig["schedules"];
  schedule_chat_id?: string;
}

// BotConfigSchema is `.strict()`; pick() inherits that and would reject every
// OTHER key in the yaml (id/name/...). strip() relaxes it back to "validate
// these two fields, ignore the rest" — exactly the hot-reload contract.
const ScheduleSliceSchema = BotConfigSchema.pick({
  schedules: true,
  schedule_chat_id: true,
}).strip();

/**
 * Returns a closure the BotScheduler polls each tick to hot-reload the bot's
 * `schedules:` / `schedule_chat_id` without a bridge restart ("edit yaml →
 * live within one tick"). Contract: resolve to the fresh slice when the yaml
 * CHANGED since the last successful read, null otherwise — null also covers
 * every failure mode (file mid-edit / temporarily missing during an editor's
 * atomic save / YAML broken / slice invalid), so a bad edit never nukes the
 * currently-armed schedules; the next tick simply retries.
 *
 * File resolution: bot yaml filenames are not guaranteed to equal the bot id
 * (the id lives INSIDE the file), so the first call scans botsDir for the
 * yaml whose `id` matches, then caches that path and stat-guards it by mtime.
 */
export function createScheduleConfigReloader(
  botsDir: string,
  botId: string,
): () => Promise<BotScheduleSlice | null> {
  let filePath: string | undefined;
  let lastMtimeMs: number | undefined;

  return async () => {
    try {
      if (filePath === undefined) {
        const entries = (await readdir(botsDir)).filter(
          (f) => f.endsWith(".yaml") || f.endsWith(".yml"),
        );
        for (const f of entries.sort()) {
          const p = path.join(botsDir, f);
          try {
            const parsed = yaml.load(await readFile(p, "utf-8")) as
              | Record<string, unknown>
              | null
              | undefined;
            if (parsed && parsed["id"] === botId) {
              filePath = p;
              break;
            }
          } catch {
            /* unparseable candidate — keep scanning */
          }
        }
        if (filePath === undefined) return null;
      }

      const st = await stat(filePath);
      if (lastMtimeMs !== undefined && st.mtimeMs === lastMtimeMs) return null;

      const parsed = yaml.load(await readFile(filePath, "utf-8"));
      const result = ScheduleSliceSchema.safeParse(parsed);
      if (!result.success) return null; // mid-edit/broken → keep current, retry next tick

      lastMtimeMs = st.mtimeMs;
      return {
        schedules: result.data.schedules,
        schedule_chat_id: result.data.schedule_chat_id,
      };
    } catch {
      // stat/read raced an atomic save or the file is gone — keep current;
      // if it was renamed, drop the cached path so the next tick rescans.
      try {
        if (filePath !== undefined) await stat(filePath);
      } catch {
        filePath = undefined;
        lastMtimeMs = undefined;
      }
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// General runtime config hot-reload (model / effort / group_lobby / cot / limits)
// ---------------------------------------------------------------------------

/**
 * Runtime-mutable slice of `BotConfig` that can be hot-reloaded in-place from
 * `bots/*.yaml` without restarting the bridge process or interrupting in-flight
 * turns. Connection-identity / process-topology fields (`id`, `app_id`,
 * `app_secret_env`, `backend`, `runtime`, `workspace`, `warmProcess*`) remain
 * startup-pinned.
 */
export interface BotRuntimeConfigSlice {
  name: string;
  description: string;
  chats: string[];
  turn_taking_limit: number;
  max_concurrent_turns?: number;
  idle_timeout_seconds?: number;
  subprocess_timeout_seconds?: number;
  idle_kill_seconds?: number;
  cot: "off" | "brief" | "detailed";
  cotSurface: "card" | "bubble";
  response_surface_prototype: BotConfig["response_surface_prototype"];
  model?: string;
  effort?: string;
  effort_override?: BotConfig["effort_override"];
  agy_commands?: BotConfig["agy_commands"];
  group_lobby?: BotConfig["group_lobby"];
  promptMode?: BotConfig["promptMode"];
  sharedKnowledge?: boolean;
  p2pStickySession?: boolean;
  sessionReseedTurns?: number;
  p2pStickyIdleMs?: number;
  sessionReseedChars?: number;
  owner_open_id?: string;
}

const RuntimeConfigSliceSchema = BotConfigSchema.pick({
  name: true,
  description: true,
  chats: true,
  turn_taking_limit: true,
  max_concurrent_turns: true,
  idle_timeout_seconds: true,
  subprocess_timeout_seconds: true,
  idle_kill_seconds: true,
  cot: true,
  cotSurface: true,
  response_surface_prototype: true,
  model: true,
  effort: true,
  effort_override: true,
  agy_commands: true,
  group_lobby: true,
  promptMode: true,
  sharedKnowledge: true,
  p2pStickySession: true,
  sessionReseedTurns: true,
  p2pStickyIdleMs: true,
  sessionReseedChars: true,
  owner_open_id: true,
}).strip();

/**
 * Create a stat-guarded hot-reloader for a bot's runtime-mutable YAML fields.
 *
 * Signature checks `ino:size:mtimeMs:ctimeMs` so:
 *   - Unchanged YAML costs a single `stat()` (<0.05 ms) and returns `null`.
 *   - Sub-millisecond atomic `write + rename` edits (where `mtimeMs` can round
 *     identically) are still detected immediately via `ino` / `ctimeMs`.
 *   - Mid-edit / invalid YAML returns `null` (fail-safe: keeps running config).
 */
export function createBotRuntimeConfigReloader(
  botsDir: string,
  botId: string,
): () => Promise<BotRuntimeConfigSlice | null> {
  let filePath: string | undefined;
  let lastStatSig: string | undefined;

  return async () => {
    try {
      if (filePath === undefined) {
        const entries = (await readdir(botsDir)).filter(
          (f) => f.endsWith(".yaml") || f.endsWith(".yml"),
        );
        for (const f of entries.sort()) {
          const p = path.join(botsDir, f);
          try {
            const parsed = yaml.load(await readFile(p, "utf-8")) as
              | Record<string, unknown>
              | null
              | undefined;
            if (parsed && parsed["id"] === botId) {
              filePath = p;
              break;
            }
          } catch {
            /* unparseable candidate — keep scanning */
          }
        }
        if (filePath === undefined) return null;
      }

      const st = await stat(filePath);
      const statSig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (lastStatSig !== undefined && statSig === lastStatSig) return null;

      const parsed = yaml.load(await readFile(filePath, "utf-8"));
      const result = RuntimeConfigSliceSchema.safeParse(parsed);
      if (!result.success) return null;

      lastStatSig = statSig;
      return result.data;
    } catch {
      try {
        if (filePath !== undefined) await stat(filePath);
      } catch {
        filePath = undefined;
        lastStatSig = undefined;
      }
      return null;
    }
  };
}

/**
 * Create a stat-guarded hot-reloader for a bot's `bots/<memory_file>` Markdown
 * file so edits to role notes re-project into managed `AGENTS.md` without
 * restarting the bridge.
 */
export function createBotMemoryReloader(
  botsDir: string,
  memoryFile: string,
): () => Promise<string | null> {
  const filePath = path.join(botsDir, memoryFile);
  let lastStatSig: string | undefined;

  return async () => {
    try {
      const st = await stat(filePath);
      const statSig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (lastStatSig !== undefined && statSig === lastStatSig) return null;
      const content = await readFile(filePath, "utf-8");
      lastStatSig = statSig;
      return content;
    } catch {
      lastStatSig = undefined;
      return null;
    }
  };
}
