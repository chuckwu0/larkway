/**
 * src/bridge/handler.ts
 *
 * Orchestrates the full message lifecycle:
 *   client.events → message.parse → sessionStore.get → card.start
 *   → renderPrompt → createRunner("claude").run → for-await stream → card.handle
 *   → readStateFile → sessionStore.put/touch → card.finalize
 *
 * Thin channel: NO dev_url probe, NO stage state-machine, NO demotion. The
 * handler trusts bot-reported `status` except that an explicit interruption
 * cannot be turned into success by `ready`. The bot self-verifies its work;
 * the bridge does NOT scan agent text for keywords or URLs.
 *
 * Design constraints:
 *  - No external service calls — all I/O via injected deps
 *  - No new npm dependencies
 *  - Serial: one handleOne at a time (worktree serial-commit model)
 *  - close() is soft: sets a flag; running handleOne finishes naturally
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { InboundClient } from "../lark/transport.js";
import { larkEpochMs } from "../lark/transport.js";
import { sanitizeOperatorMarkdown, type CardRenderer } from "../lark/card.js";
import type { SessionLifecycle, SessionStore } from "../claude/sessionStore.js";
import {
  deriveSessionKey,
  isGroupLobbySessionKey,
  isMainChatQuoteReply,
  isStopCommand,
  isSyntheticSessionKey,
  parseMessage,
  parseTodoShareContent,
  type SessionKeyOptions,
} from "../lark/message.js";
import {
  buildTopicDeepLink,
  formatUnpackedMessageContext,
  realTopicThreadId,
  type MessageLookupClient,
} from "../lark/messageLookupClient.js";
import {
  buildDeliverableDocSummaryCardBody,
  DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS,
  deriveDeliverableDocTitle,
  type OutboundDeliverableDocClient,
} from "../lark/channelDeliverableDocClient.js";
import { renderPrompt } from "../claude/prompt.js";
import {
  remapPeersToLiveRoster,
  type LiveBotRoster,
  type LiveRosterResolver,
  type RosterLookupInfo,
} from "../lark/rosterResolver.js";
import type { PeerBot, RepoRef } from "../claude/prompt.js";
import { createRunner } from "../agent/runner.js";
import { resolveRunTimeoutMs } from "../agent/runTimeout.js";
import type { AgentStreamEvent, PerfMarkerName, RunHandle } from "../agent/runner.js";
import type { BotConfig, BotRuntimeConfigSlice } from "../config/botLoader.js";
import { botRunLimits } from "../config/runLimits.js";
import {
  appendTranscriptAnswer,
  buildFreshStartSeed,
  ensureSessionArtifacts,
} from "../agent/sessionArtifacts.js";
import { findSessionHarvest } from "../housekeeping/harvest.js";
import { mentionedOthers, quotedMessageId } from "../agent/triggerFacts.js";
import { discoverWorkspaceRepoDirs } from "../agent/workspaceRepos.js";
import type { FreshStartReason } from "../claude/sessionStore.js";
import { resolveKnowledgeDir, resolveBotLarkCliDir, resolveAgentWorkspacePath, resolveAgentHomeSessionsDir } from "../config/paths.js";
import {
  readContextInboxEntries,
  readLobbyCharterExcerpt,
  resolveLobbyContextInboxPath,
  resolveLobbySummaryPath,
} from "./contextInbox.js";
import {
  commitKnowledgeIfDirty,
  ensureKnowledgeRepo,
  knowledgeMapSummary,
} from "../knowledge/store.js";
import {
  diffMemoryMtimes,
  renderMemoryVisibilityTail,
  snapshotMemoryMtimes,
  type MemoryMtimeSnapshot,
} from "./memoryVisibility.js";
import {
  buildTurnStatusSuffix,
  formatAgyModeFinalTailLine,
  hasLeadingBridgeCommand,
  hasLeadingCommandPayload,
  hoistAgyModePrompt,
  parseLeadingCommands,
  resolveAgyModeCommand,
  sanitizeAntigravityControlMarkers,
  type AgyCommandsPolicy,
  type AgyMode,
} from "./agyModeCommand.js";
import {
  formatEffortFinalTailLine,
  formatEffortResetReply,
  formatEffortSetReply,
  formatEffortStatusReply,
  normalizeEffortForBackend,
  resolveEffortCommand,
  type EffortOverridePolicy,
  type ResolveEffortResult,
} from "./effortCommand.js";
import type { MemoryMetricEvent } from "./memoryMetrics.js";
import { ensureAgentWorkspace } from "../agent/workspaceStore.js";
import {
  computeMtimeFacts,
  readMtimeBaseline,
  writeMtimeBaseline,
  type MtimeBaseline,
} from "../agent/mtimeFacts.js";
import {
  ensureStateFile,
  readStateFile,
  readStateFileDetailed,
  stateFilePathOf,
} from "./stateFile.js";
import { processHandoffs, type LocalHandoffRegistry } from "./localHandoff.js";
import { BufferedSurface, createCotEventBuffer, type BufferedSink } from "./bufferedSink.js";
import { writeCardFile, deleteCardFile } from "./cardFile.js";
import { writeCotFile, deleteCotFileIfMatches } from "./cotFile.js";
import {
  writeCardKitFile,
  deleteCardKitFile,
  type CardKitFile,
} from "./cardkitFile.js";
import {
  createCardKitProgressHandle,
  formatSilence,
  type CardKitProgressHandle,
  type CardKitLiveMetrics,
} from "./cardkitProgress.js";
import {
  createCotProgressHandle,
  type CotProgressHandle,
} from "./cotProgress.js";
import type { OutboundCotClient } from "../lark/channelCotClient.js";
import type { RuntimeEventPatch } from "./eventLog.js";
import { decisionVersion } from "../lark/decisionVersion.js";
import {
  classifyFailure,
  extractErrorMessage,
  formatFailureCardBody,
  sanitizeRawError,
  UnconfirmedCleanupGuard,
  type ClassifiedFailure,
} from "./failureTaxonomy.js";
import {
  formatQuestionFormSubmission,
  QUESTION_FORM_CALLBACK_KIND,
  questionFormToken,
  resolveQuestionFormInput,
  type QuestionFormSpec,
} from "./questionForm.js";
import {
  recordSilentPatrolCheckin,
  resolveLobbyPatrolHealthPath,
} from "./patrolCheckin.js";
import { InputDeliveryStore, renderSteeringInput, type InputDeliveryRecord } from "./inputDelivery.js";
import { TaskCardProgress } from "./taskCardProgress.js";
import {
  extractPlanStepsFromToolUse,
  formatPlanStepsChecklist,
  summarizePlanStepsForBoard,
} from "./planSteps.js";
import {
  deriveTopicDisplayTitle,
  type AnnouncementBoardManager,
} from "./announcementBoard.js";
import type { AmbientFeedbackTracker } from "./ambientFeedback.js";
import { COMMUNICATION_CONTRACT_VERSION } from "../agent/communication.js";
import { safeIdempotencyKey } from "../lark/outboundPostClient.js";
import { TurnPerfRecorder, type PerfSample } from "./perfLog.js";
import type { RuntimeRequirement } from "../runtimeRequirements.js";
import type {
  TaskCandidate,
  TaskHandleClaimPatch,
  TaskHandleDeclarationPatch,
  TaskHandleDeclarationResult,
  TaskHandleLifecyclePatch,
} from "../tasklist/types.js";
import {
  DEFAULT_RESPONSE_SURFACE_PROTOTYPE,
  evaluateResponseSurfaceMentionPolicy,
  isResponseSurfaceCardKitAvailable,
  type ResponseSurfacePrototypeConfig,
} from "../responseSurface.js";
import {
  cardKitReplyConversionMessageId,
  type OutboundCardKitClient,
} from "../lark/channelCardKitClient.js";
import type { OutboundPostClient } from "../lark/outboundPostClient.js";
import { buildPostContent } from "../lark/postContent.js";
import {
  ensureNodeModules,
  ensureRepoClone,
  execGit,
  isWorktreeGitHealthy,
  pathExists,
  writeWorktreeSettings,
} from "./legacyProvisioning.js";
import {
  canCoalesceFollowup,
  COT_BUBBLE_CREATE_BUDGET_MS,
  COT_LEDGER_WRITE_GRACE_MS,
  createOnlyPostFallback,
  DEFAULT_CARDKIT_IDLE_TIMEOUT_MS,
  DEFAULT_DEFERRED_LOBBY_CARD_DELAY_MS,
  DEFAULT_DEFERRED_LOBBY_CARD_TOOL_THRESHOLD,
  DEFAULT_DEFERRED_LOBBY_TYPING_DELAY_MS,
  DEFAULT_DEFERRED_LOBBY_TYPING_TOOL_THRESHOLD,
  DEFAULT_P2P_STICKY_IDLE_MS,
  DEFAULT_SESSION_RESEED_CHARS,
  DEFAULT_SESSION_RESEED_TURNS,
  HANDOFF_BUBBLE_WAIT_MS,
  IDLE_NOTICE_REFRESH_MS,
  idleThresholdHint,
  isQuietLocalTriageTool,
  MODEL_FIRST_ROOT_PROBE_BUDGET_MS,
  PERF_SAMPLE_TAIL_BUDGET_MS,
  prepareCardKitOverflowChunks,
  RESEED_WARNING_CHARS_RATIO,
  RESEED_WARNING_WINDOW_TURNS,
  resolveIdleKillAfterMs,
  resolveModelFirstMode,
  resolveStuckSessionResetAfter,
  sendCardKitOverflowChunks,
  summarizeMentionPolicyRules,
  TASK_CARD_BLACKHOLE_TURNS,
  withHandoffSentNote,
  type ModelFirstMode,
} from "./turnHelpers.js";

export {
  canCoalesceFollowup,
  resolveIdleKillAfterMs,
  resolveModelFirstMode,
  type ModelFirstMode,
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

// RepoRef is defined in ../claude/prompt.ts (source of truth) to avoid
// a circular import. Re-exported here for callers who only import from handler.
export type { RepoRef, ReadonlyRepoRef } from "../claude/prompt.js";

export interface HandlerConventions {
  /** Runtime layout. Default/undefined = V0.2 legacy worktree mode. */
  runtime?: "legacy" | "agent_workspace";
  /** Parent dir; handler computes per-thread worktreePath = join(worktreesDir, threadId) */
  worktreesDir: string;
  /** V0.3: long-lived workspace root for this bot/agent. */
  agentWorkspacePath?: string;
  /**
   * True when agentWorkspacePath is a BYO workspace (bot yaml `workspace:`
   * override): an externally-owned dir the bridge must never write into —
   * ensureAgentWorkspace scaffolding is skipped entirely. Session artifact
   * dirs (workspaceSessionsDir) live in the Larkway tree and are unaffected.
   */
  byoWorkspace?: boolean;
  /** V0.3: parent dir for per-topic sessions. */
  workspaceSessionsDir?: string;
  /** V0.3: suggested repo parent inside the agent workspace. */
  workspaceReposPath?: string;
  /**
   * Absolute path to the shared-cache clone of the primary repo
   * (`~/.larkway/repos/<basename(slug)>`).
   * **Undefined for a repo-less agent** — the handler then gives the thread a
   * plain scratch dir instead of a git worktree, and the prompt omits the
   * "follow project skill" framing.
   */
  repoCachePath?: string;
  /**
   * Clone URL for the primary repo. Used by ensureRepoClone to auto-clone if
   * repoCachePath does not exist yet. Absent = no auto-clone (V1 manual-clone).
   */
  primaryRepoUrl?: string;
  defaultBranch?: string;
  defaultProjectSlug?: string;
  /**
   * Extra repos (repos[1..]) to keep warm alongside the primary.
   * Each entry has slug, cachePath, and optional url for auto-clone.
   * The bridge clones + fetches each one; the agent can use them freely.
   * Empty array (default) = no extra repos.
   */
  extraRepoPaths?: RepoRef[];
  /**
   * 只读模式资源提示:为 true 时跳过 per-thread `git worktree add` 和
   * `node_modules` 安装,改用普通 scratch 目录。
   * bridge 仍然 warm repo cache(ensureRepoClone + fetch)并在 prompt 中
   * 告知 agent 仓库位置。适用于只答疑/收 bug 的 bot。
   * @default false(未设 = 与现有行为完全一致)
   */
  readOnly?: boolean;
  /** Env var name only; rendered as a permission pointer, never as a token value. */
  gitlabTokenEnvName?: string;
  devHostname: string;
  portRangeStart: number;
  portRangeEnd: number;
}

export interface BridgeHandlerDeps {
  client: InboundClient;
  cardRenderer: CardRenderer;
  sessionStore: SessionStore;
  conventions: HandlerConventions;
  /** Project-stack Bash allow rules merged with bridge core. */
  permissionsAllowExtra?: string[];
  /** @default 'bypassPermissions' (aligns Claude with Codex full-host posture). */
  permissionMode?: "acceptEdits" | "ask" | "bypassPermissions";
  /** Optional per-run wall-clock budget in ms; undefined or 0 disables it. */
  subprocessTimeoutMs?: number;
  /**
   * @deprecated Ignored compatibility field: the fixed CardKit response-surface
   * deadline is retired. Use responseSurfaceIdleTimeoutMs for a notice or
   * subprocessTimeoutMs for an explicit total wall-clock budget.
   */
  responseSurfaceTimeoutMs?: number;
  /**
   * PRB-9 (§12) idle threshold in ms — now the **suspect** mark, not a death
   * sentence: past this much silence the card says the turn has gone quiet and
   * the turn keeps running. @default 3 * 60 * 1000 (3 min), overridable per bot
   * via `idle_timeout_seconds`.
   */
  responseSurfaceIdleTimeoutMs?: number;
  /**
   * BL-48 修订: opt-in automatic interrupt, in ms of continuous silence. Unset →
   * **no idle-kill at all** (see resolveIdleKillAfterMs for the
   * full rationale); the turn ends via the runner, the user's ⏹ / `/stop`, or an
   * explicit total wall-clock budget. Set it for unattended fleets where nobody is watching
   * the bubble. At least the suspect threshold unless the absolute
   * IDLE_KILL_CEILING_MS is lower. Wired from bot yaml `idle_kill_seconds`.
   */
  responseSurfaceIdleKillMs?: number;
  /**
   * How often the ⏳ waiting notice re-states the elapsed silence.
   * @default IDLE_NOTICE_REFRESH_MS (60s) — tests override it to keep runs fast.
   */
  idleNoticeRefreshMs?: number;
  /**
   * Elapsed ms before an unmentioned proactive lobby turn performing substantive
   * work shows a reversible `Typing` reaction. @default DEFAULT_DEFERRED_LOBBY_TYPING_DELAY_MS (15s).
   */
  deferredLobbyTypingDelayMs?: number;
  /**
   * Substantive tool-call count that triggers the reversible `Typing` reaction
   * immediately on an unmentioned lobby turn. @default DEFAULT_DEFERRED_LOBBY_TYPING_TOOL_THRESHOLD (3).
   */
  deferredLobbyTypingToolThreshold?: number;
  /**
   * Elapsed ms before an unmentioned proactive lobby turn performing sustained
   * substantive work pops the 1-floor streaming placeholder card. @default DEFAULT_DEFERRED_LOBBY_CARD_DELAY_MS (30s).
   */
  deferredLobbyCardDelayMs?: number;
  /**
   * Minimum substantive tool calls alongside the card delay (unless a substantive
   * tool is currently in flight). @default DEFAULT_DEFERRED_LOBBY_CARD_TOOL_THRESHOLD (2).
   */
  deferredLobbyCardToolThreshold?: number;
  /**
   * Max ms the COT bubble create may precede the answer card (timeline
   * ordering). Past this, the card is sent and the bubble handle is adopted in
   * the background. @default COT_BUBBLE_CREATE_BUDGET_MS (3s). Test seam.
   */
  cotBubbleCreateBudgetMs?: number;
  /**
   * Max ms the handoff mirror posts wait for this turn's COT bubble to land.
   * @default HANDOFF_BUBBLE_WAIT_MS (1s). Test seam.
   */
  handoffBubbleWaitMs?: number;
  /**
   * Max ms a failed CardKit finalize spends patching up its card before the
   * fallback card is posted. @default the handle's own (5s). Test seam.
   */
  cardKitSalvageBudgetMs?: number;
  /**
   * WP-10: max ms a model-first turn waits for the in-topic task-root probe.
   * @default MODEL_FIRST_ROOT_PROBE_BUDGET_MS (1s). Test seam.
   */
  modelFirstRootProbeBudgetMs?: number;
  /**
   * WP-0: max ms between runner done and the success-path perf sample write.
   * @default PERF_SAMPLE_TAIL_BUDGET_MS (60s). Test seam.
   */
  perfSampleTailBudgetMs?: number;
  /**
   * V2: fully-resolved peer bot list for this bot.
   * Pre-resolved by runV2Mode: each entry has the peer bot's open_id, name, description.
   * When absent (V1), no peer block is rendered in the prompt.
   */
  peers?: PeerBot[];
  /**
   * v3.2 交接断链检测 (docs/task-handle.md §13): this bot's peers, but keyed
   * by their INTERNAL bot config id (not `bot_open_id` — SessionStore
   * lookups need the config id, whereas `peers` above carries the open_id
   * used for actually @-mentioning them). Deliberately a separate, narrow
   * dep rather than extending `PeerBot` — this is the only place that needs
   * the config id, and `peers`/`PeerBot` is used much more broadly (prompt
   * rendering). Absent → mention detection is a no-op (no peers configured).
   */
  taskHandleMentionRoster?: Array<{ name: string; botId: string }>;
  /**
   * Peer-handoff fast path (local dispatch + Feishu mirror): the process-wide
   * registry of same-bridge bots' inbound queues. Absent → `handoffs` in
   * state.json still produce the mirror post (when postClient is available)
   * but nothing is dispatched locally. See src/bridge/localHandoff.ts.
   */
  localHandoffRegistry?: LocalHandoffRegistry;
  /**
   * V2: sourced from BotConfig — passed to renderPrompt + createRunner().run.
   * When absent (V1), renderPrompt and the runner fall back to V1 behavior.
   */
  botConfig?: {
    id?: string;
    name?: string;
    description?: string;
    turn_taking_limit?: number;
    git_identity?: BotConfig["git_identity"];
    backend?: string;
    /** Per-bot turn slots; defaults to 5. Same-session serialization is unchanged. */
    max_concurrent_turns?: BotConfig["max_concurrent_turns"];
    /**
     * 批B Phase 1 (perf plan §4): registry key actually passed to
     * `createRunner()`, when it needs to differ from the display/prompt-
     * facing `backend` string above — e.g. main.ts routes a `warmProcess`
     * bot to a per-bot pooled-runner registry key (`codex-pool:<botId>`)
     * instead of the shared "codex" key, so two codex bots can independently
     * be pooled or not. Falls back to `backend` when unset — every existing
     * bot (no pool wiring) is byte-identical.
     */
    runnerKey?: string;
    runtime?: "legacy" | "agent_workspace";
    /** BL-50: per-bot lark-cli identity isolation flag (from bots yaml). */
    lark_cli_isolated?: boolean;
    git_token_env?: string;       // preferred: generic git PAT env-var name
    gitlab_token_env?: string;    // compat alias (legacy)
    response_surface_prototype?: ResponseSurfacePrototypeConfig;
    /**
     * v2: no `enabled` flag — presence of a live tasklistGuid (resolved by
     * main.ts, read-only, from yaml or the shared team registry — the
     * registry itself is only ever populated by the human-run
     * `larkway tasklist-init --team` CLI, never by a bot at startup) IS the
     * gate.
     */
    taskHandle?: { tasklistGuid?: string };
    /** Perf plan 批C model/effort knobs — passed through to RunOptions verbatim. */
    model?: string;
    effort?: string;
    /** Optional per-bot gate for thread-level `/effort` switching. */
    effort_override?: EffortOverridePolicy;
    /** Optional per-bot gate for Antigravity native `/swarm` and `/goal` commands. */
    agy_commands?: AgyCommandsPolicy;
    /** Explicit opt-in to the host's shared organization knowledge. */
    sharedKnowledge?: boolean;
    /** 批E (E1) continuation-prompt mode — see BotConfig.promptMode. */
    promptMode?: "full" | "delta";
    /** 批F (F1) p2p sticky sessions — see BotConfig.p2pStickySession. */
    p2pStickySession?: boolean;
    /** Per-group main-chat lobby session + layered model/ambient intake config. */
    group_lobby?: BotConfig["group_lobby"];
    /** 批F (F2) reseed after N turns (0 disables) — see BotConfig.sessionReseedTurns. */
    sessionReseedTurns?: number;
    /** 批H (H2) reseed past N approx chars (0 disables) — see BotConfig.sessionReseedChars. */
    sessionReseedChars?: number;
    /** 批F (F1/F2) sticky-session idle gap (ms) that triggers a reseed — see BotConfig.p2pStickyIdleMs. */
    p2pStickyIdleMs?: number;
    /** 批G (G7) owner's open_id in THIS bot's app scope — see BotConfig.owner_open_id. */
    owner_open_id?: string;
    /** This bot's own open_id — keeps it out of the prompt's `mentioned_others`. */
    bot_open_id?: string;
    /**
     * COT (思维链) 气泡档位。"off" = 不推;"brief"/"detailed" 见 BotConfig.cot。
     * 缺省视为 "brief"。仅在非 "off" 时 main.ts 才注入 cotClient。
     */
    cot?: "off" | "brief" | "detailed";
    /** COT 展示形态(方案 B):"bubble"(默认,message_cot 气泡)| "card"(实验,折叠进卡片)。 */
    cotSurface?: "card" | "bubble";
  };
  /**
   * Optional outbound post transport. main.ts only injects this when the bot's
   * config explicitly enables the response-surface post gate behind an allowlist.
   * Each turn still re-checks chat/thread allowlists before considering it
   * available.
   */
  postClient?: OutboundPostClient;
  /**
   * Optional CardKit streaming transport. When configured and allowlisted, this
   * becomes the default response surface; legacy cards remain the visible
   * fallback.
   */
  cardKitClient?: OutboundCardKitClient;
  /**
   * Optional COT (思维链) transport. main.ts injects it only when the bot's
   * `cot` config is not "off". Drives the client-native collapsible reasoning
   * bubble alongside the answer card; every failure degrades silently.
   */
  cotClient?: OutboundCotClient;
  /**
   * Optional proactive-group Feishu Native Group Announcement Live Status Board
   * (`group_lobby.status_board`), aggregating `suspended` / `processing` /
   * patrol heartbeat / recent `closed` topics per `group_lobby` chat inline
   * inside Feishu's `📢 群公告` panel.
   */
  statusBoard?: AnnouncementBoardManager;
  /**
   * Optional implicit quality feedback tracker (`ambient-feedback.jsonl`) for
   * proactive (`group_lobby`) groups.
   */
  ambientFeedback?: AmbientFeedbackTracker;
  /**
   * Optional Feishu Cloud Doc (`docx`) overflow safeguard (`BL-58.3`) that
   * promotes oversized (`>= 24,000` chars) or explicitly declared (`deliverable_doc_title`)
   * reports into native Feishu Cloud Docs via Feishu's official convert + descendant APIs.
   */
  deliverableDocClient?: OutboundDeliverableDocClient;
  /** Character threshold for auto-publishing oversized topic reports to Feishu Cloud Docs (default `24_000`). */
  deliverableDocThresholdChars?: number;
  /**
   * V2: L2 Agent Memory content (职能定义) — loaded from the bot's memory_file by
   * botLoader. Injected into the prompt as a `<agent-memory>` role preamble.
   * When absent (V1 or no memory_file), no memory block is rendered.
   */
  agentMemory?: string;
  /**
   * 批G G4: absolute path of the bot's L2 memory file. When set, handleOne
   * re-reads it fresh each turn ("下一次全量渲染即新鲜") so editing L2 no
   * longer needs a bridge restart; `agentMemory` above stays the boot-time
   * fallback for read failures.
   */
  agentMemoryPath?: string;
  /**
   * V2: resolved GitLab PAT for this bot (read from process.env by main.ts).
   * Injected as GITLAB_TOKEN into the claude subprocess. When absent (V1),
   * the subprocess inherits the global GITLAB_TOKEN from process.env.
   */
  gitlabToken?: string;
  /**
   * 批G P1 (原则 6): mechanical memory-pipeline metric sink. main.ts wires
   * this to memoryMetrics.appendMemoryMetric (fire-and-forget JSONL);
   * absent (tests / embedders) → no metrics, zero behavior change. The
   * handler only ever CALLS it with facts — aggregation lives in
   * memoryMetrics.summarizeMemoryMetrics, surfaced via /api/memory-liveness.
   */
  recordMemoryMetric?: (event: MemoryMetricEvent) => void;

  /**
   * V2: lark-cli named profile for this bot.
   * Passed through to renderPrompt so every lark-cli command example in the
   * prompt carries `--profile <name>`, preventing multi-bot identity cross-talk.
   *
   * Derived in main.ts as: `bot.lark_cli_profile ?? bot.app_id` (conventional
   * profile name). When absent (V1), lark-cli uses the default profile.
   */
  larkCliProfile?: string;
  /**
   * PRB-6/§11.3 peer-@ correct delivery. Resolves the live chat bot roster (in
   * THIS bot's app scope) so `<peer-bots>` @ targets use the same-scope open_id
   * instead of the possibly cross-scope static config id. main.ts wires a
   * per-chat-cached resolver; absent (V1 / tests) → static config ids are used.
   */
  resolveLiveRoster?: LiveRosterResolver;
  /**
   * Optional dashboard observability sink. It records the bridge lifecycle for
   * recent Feishu events, so the Web UI can explain silent @ mentions.
   */
  recordRuntimeEvent?: (patch: RuntimeEventPatch) => Promise<void>;
  /**
   * A0 (perf plan §3): optional per-turn perf sample sink, for the batch-B
   * sizing decision — NOT a dashboard feature. Best-effort: a throw here is
   * caught and logged, never propagated (same contract as recordRuntimeEvent).
   * Absent = feature not wired up (no perf overhead beyond the marker calls
   * already made by the runner regardless of whether anything consumes them).
   */
  recordPerfSample?: (sample: PerfSample) => Promise<void>;
  /**
   * Per-bot startup/runtime probes. The handler injects missing local tools
   * and auth material into the prompt so the agent can ask the Feishu user for
   * confirmation or fall back to the host's normal environment.
   */
  runtimeRequirements?: RuntimeRequirement[];
  /**
   * Task-handle (docs/task-handle.md) mechanical writeback hook — fired at the
   * three lifecycle points the bridge already computes (turn received /
   * completed / failed). Business logic (which task, whether/how to mirror
   * status) lives entirely in src/tasklist/writeback.ts; the handler only
   * calls this — it never imports TaskHandleStore/TaskListClient directly.
   * Best-effort by contract: a throw here is caught and logged, never
   * propagated (mirrors recordRuntimeEvent's swallow-and-warn shape).
   */
  taskHandleLifecycle?: (patch: TaskHandleLifecyclePatch) => Promise<void>;
  /**
   * Task-handle claim hook — fired once per turn when the agent declared
   * `task_handle.guid` in `.larkway/state.json`. This is the ONLY path that
   * writes a new thread↔task claim; the handler does no matching/validation
   * of its own (that's the agent's job via the SKILL).
   */
  taskHandleClaim?: (patch: TaskHandleClaimPatch) => Promise<void>;
  /**
   * task_handle v5 (BL-48) declarative-signal hook — fired before the claim
   * when the agent declared `create` / `due` / `blocked` this turn. Execution
   * (create card + backlink + follower, reschedule + reason comment, blocked
   * comment) lives in src/tasklist/declare.ts; judgment lives agent-side.
   * Best-effort: caught and logged, never propagated.
   */
  taskHandleDeclare?: (
    patch: TaskHandleDeclarationPatch,
  ) => Promise<TaskHandleDeclarationResult | void>;
  /**
   * Task-handle claimed-state fact lookup (dogfood fix V2). Synchronous
   * because it's a plain in-memory TaskHandleStore.get() check — no I/O.
   * The handler calls this once per turn, at prompt-build time, purely to
   * inject the current thread's claimed/unclaimed FACT into the prompt
   * (`task_handle_claimed: yes|no`); it is not a bridge judgment call — the
   * SKILL decides what to do with the fact (e.g. offer a claim-task choice
   * button). Absent or returning false when the feature isn't configured.
   */
  taskHandleClaimedLookup?: (threadId: string) => boolean;
  /**
   * v4 任务派单 (adversarial-review fix): the CLAIMED task guid for a thread,
   * so <task-root>'s claimed fact means "this thread claimed THIS task" —
   * not "this thread claimed something". Without the distinction, a thread
   * that claimed a different task would be told task_root_claimed: yes and
   * the agent would maintain the wrong task forever. Same zero-I/O
   * TaskHandleStore.get() as taskHandleClaimedLookup.
   */
  taskHandleClaimGuidLookup?: (threadId: string) => string | undefined;
  /**
   * v4.2 round-2 (blocker fix): does ANY OTHER bot in this bridge process
   * already hold a claim on this task guid? Gates the bridge auto-claim so a
   * peer @-ed inside a task topic (the standard A→B handoff) doesn't
   * double-claim — double patrol/comment-relay is the 结构性骚扰 red line.
   * In-process visibility only; simultaneous double-@ and cross-bridge
   * remain documented residual gaps.
   */
  taskGuidClaimedByOtherBot?: (guid: string) => boolean;
  /**
   * v4.2 round-2: is this thread's comment-mode claim still owing its
   * user-facing claim comment (the task→topic backlink)? Drives the prompt's
   * justClaimed instruction on EVERY turn until a turn completes successfully
   * — a first turn that crashes after the bridge claim no longer loses the
   * backlink forever.
   */
  taskHandleClaimCommentPending?: (threadId: string) => boolean;
  /**
   * v3 "候选注入" (docs/task-handle.md §5.1): reads the bridge's TasklistPoller
   * cache — a plain in-memory snapshot read, no I/O, safe to call once per
   * turn at prompt-build time. Not thread-scoped (candidates aren't matched
   * to a thread by the bridge at all — that judgment is the agent's, via the
   * SKILL); the handler injects the SAME candidate list into every unclaimed
   * thread's prompt and lets the agent decide whether any of them is a
   * confident match for ITS OWN thread context.
   */
  taskHandleCandidatesLookup?: () => readonly TaskCandidate[];
  /**
   * v4 任务派单 (docs/task-handle.md §15): best-effort single-message lookup,
   * used ONLY to probe whether a quote-reply's root message is a task-share
   * (`msg_type: "todo"`). Absent (or any lookup failure) degrades to the
   * pre-v4 behavior: quote-replies stay plain inline replies. The probe is
   * mechanical type inspection — no business judgment.
   */
  messageLookup?: MessageLookupClient;
  /**
   * Best-effort sanitized child-process inspector invoked ONLY when a turn
   * crosses the idle threshold, so the Feishu status line can distinguish a
   * healthy build/dev-server from a wedged command. Wired in `main.ts` to
   * `inspectActiveChildProcess`; omitted by default so unit tests stay pure.
   */
  inspectIdleProcess?: (pid: number) => Promise<string | undefined>;
  /**
   * Optional stat-guarded runtime config reloader. Invoked at inbound event
   * admission so edits to `bots/*.yaml` (`model`, `effort`, `group_lobby`,
   * `cot`, timeouts, concurrency, etc.) apply immediately on the very next
   * message without restarting the bridge or interrupting in-flight turns.
   */
  reloadRuntimeConfig?: () => Promise<BotRuntimeConfigSlice | null>;
  /**
   * Optional human-activity hook (wired in `main.ts` to
   * `scheduler.recordHumanActivity`) so real human messages reset per-target
   * unattended one-shot wake circuit-breaker counters.
   */
  onHumanActivity?: (chatId: string, threadId?: string) => void;
  /**
   * Optional hook invoked when a topic settles to `lifecycle === "closed"` to
   * mechanically withdraw pending one-shot wakes bound to that thread.
   */
  onTopicClosed?: (threadId: string) => Promise<string[] | void> | void;
  /**
   * Optional shared `UnconfirmedCleanupGuard` instance for blocking overlapping
   * turns after an unconfirmed runner exit. Defaults to a per-handler instance.
   */
  cleanupGuard?: UnconfirmedCleanupGuard;
  /**
   * Delay (ms) before showing a non-intrusive pending-steer waiting notice in
   * the active card footer when `handle.steer()` is still awaiting a hook or
   * step boundary. Defaults to `10_000`. Test seam.
   */
  steerWaitNoticeMs?: number;
  /**
   * Minimum interval (ms) between subagent liveness heartbeat footer refreshes
   * driven by `transcript_tail_subagent` events. Defaults to `30_000`. Test seam.
   */
  subagentHeartbeatThrottleMs?: number;
}

/**
 * Persisted `<session>/.larkway/decision.json` record backing atomic
 * single-use validation for both legacy `choices` buttons and multi-question
 * CardKit 2.0 `question_form` submissions.
 */
export interface DecisionFileRecord {
  version: string | null;
  kind?: "choices" | "question_form";
  questionForm?: QuestionFormSpec;
  choicePrompt?: string;
  consumedAt?: string;
}

let decisionTmpSeq = 0;

async function writeDecisionFileAtomic(
  decisionPath: string,
  record: DecisionFileRecord,
): Promise<void> {
  await fs.mkdir(path.dirname(decisionPath), { recursive: true });
  const tmpPath = `${decisionPath}.${process.pid}.${Date.now()}.${decisionTmpSeq++}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(record), "utf8");
    await fs.rename(tmpPath, decisionPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readDecisionFileSafe(
  decisionPath: string,
): Promise<{ record?: DecisionFileRecord; corrupt?: boolean }> {
  let raw: string;
  try {
    raw = await fs.readFile(decisionPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { corrupt: true };
    }
    return { record: parsed as DecisionFileRecord };
  } catch {
    console.warn(`[bridge.handler] corrupt decision.json at ${decisionPath}; treating as expired`);
    return { corrupt: true };
  }
}

/**
 * Redact secrets, CLI long flags, and local filesystem paths from an unknown
 * agent-reported error string before placing it on a legacy Feishu card footer,
 * while preserving clean short operator-facing errors (e.g. "编译失败").
 */
function sanitizeCardErrorSnippet(raw: string): string {
  const cleaned = sanitizeRawError(raw)
    .replace(/(?:^|\s)--[a-z0-9][a-z0-9-]*(?:=\S+)?/gi, " ")
    .replace(/(^|[\s"'`(,=:])[A-Za-z]:\\[^\s"'`,;)\]]+/g, "$1[LOCAL_PATH]")
    .replace(
      /(^|[\s"'`(,=:])(?:~|\/(?:Users|home|private|var|tmp|etc|opt|root|usr|srv|Volumes|mnt|Library))\/[^\s"'`,;)\]]+/g,
      "$1[LOCAL_PATH]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 240) return cleaned;
  return `${cleaned.slice(0, 239)}…`;
}

// ---------------------------------------------------------------------------
// BridgeHandler
// ---------------------------------------------------------------------------

function isSilentLobbyAnswerText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^(?:\[SILENT\]|SILENT|NO_REPLY|SUPPRESS_REPLY|已静默(?:[（(：:，,。.！!\s]|$))/i.test(trimmed);
}

function isExplicitBotMentionEvent(
  event: import("../lark/transport.js").LarkMessageEvent,
  botOpenId: string | undefined,
): boolean {
  return (
    Array.isArray(event.mentions) &&
    (botOpenId
      ? event.mentions.some((m) => m?.id?.open_id === botOpenId)
      : event.mentions.length > 0)
  );
}

type AmbientCommandAction = "off" | "on" | "status";

function parseAmbientCommand(
  event: import("../lark/transport.js").LarkMessageEvent,
): AmbientCommandAction | null {
  if (event.larkway_trigger_type != null) return null;
  const text = parseMessage(event).text.trim();
  const m = /^\/ambient(?:\s+(off|on|status))?$/i.exec(text);
  if (!m) return null;
  return ((m[1] ?? "status").toLowerCase() as AmbientCommandAction);
}

type CharterCommandAction = "view" | "refresh";

function parseCharterCommand(
  event: import("../lark/transport.js").LarkMessageEvent,
): CharterCommandAction | null {
  if (event.larkway_trigger_type != null) return null;
  const text = parseMessage(event).text.trim();
  const m = /^\/charter(?:\s+(refresh))?$/i.exec(text);
  if (!m) return null;
  return m[1] ? "refresh" : "view";
}

async function isSummaryFileStillPlaceholder(sessionDir: string): Promise<boolean> {
  try {
    const content = await fs.readFile(path.join(sessionDir, "summary.md"), "utf8");
    return content.length <= 260 && content.includes("Bridge creates this placeholder only");
  } catch {
    return true;
  }
}

export class BridgeHandler {
  private readonly deps: BridgeHandlerDeps;
  private closed = false;

  /**
   * In-flight per-turn completion promises. run() dispatches handleOne
   * fire-and-forget (thread-serialized), so run() returning does NOT mean the
   * turn finished. Each entry resolves only when its handleOne AND all trailing
   * work (terminal render + ledger writes, incl. the failure-path fallback that
   * runs after the early settle) have completed. {@link whenAllTurnsSettled}
   * awaits these — the real turn boundary tests must sync assertions/cleanup on.
   */
  private readonly inFlightTurns = new Set<Promise<void>>();

  /**
   * BL-42 /stop: per-queue-key kill hook for the CURRENTLY RUNNING turn.
   * run()'s dispatch loop intercepts a bare `/stop` message and invokes the
   * hook for its queue key instead of enqueueing the message (queueing would
   * make it wait behind the very turn it is trying to stop). Registered by
   * handleOne right after the agent subprocess spawns; deleted on every
   * teardown path. Serial-per-key dispatch guarantees at most one live entry
   * per key, and register/delete never interleave across turns.
   */
  private readonly activeInputs = new Map<
    string,
    {
      handle: RunHandle;
      chatId: string;
      sessionPath: string;
      taskMessageId: string;
      replyMessageId: () => string | undefined;
      isSilentTriage?: boolean;
      promoteDeferredLobbyOnMention?: (
        steerEvent: import("../lark/transport.js").LarkMessageEvent,
        opts?: { adoptExistingSteerReaction?: boolean },
      ) => boolean;
      onSteerWaitingChange?: (delta: 1 | -1) => void;
    }
  >();
  private readonly inputDeliveries: InputDeliveryStore;
  private readonly activeTurnStops = new Map<string, () => void>();
  /** Fallback map used only when an injected SessionStore test double omits effort-override methods. */
  private readonly fallbackEffortOverrides = new Map<string, string>();
  /** Resolvers awaiting the newly created Feishu `omt_*` topic link from a child `topic_dispatch` turn. */
  private readonly topicDispatchLinkWaiters = new Map<string, (link: string | undefined) => void>();
  /** Finished cold turns whose process death has not yet been confirmed. */
  private readonly coldProcessLifetimes = new Set<{
    threadId: string;
    backend: string;
    cwd: string;
    sessionId?: string;
    done: boolean;
  }>();
  private readonly cleanupGuard: UnconfirmedCleanupGuard;
  private cleanupLockSeq = 0;

  /**
   * v3.2 交接断链检测 (docs/task-handle.md §13, revision 2): per-thread "most
   * recently RECEIVED" timestamp, stamped in run()'s for-await loop body —
   * i.e. the moment an event is pulled off client.events() and enqueued,
   * BEFORE acquire()/handleOne() ever run. This is deliberately NOT "turn
   * started" or "turn finished": run() is cross-thread-concurrent but
   * same-thread-serial with a per-bot semaphore (default 5), and a single
   * turn can take 5-15 min, so an event can sit queued for well over a
   * plausible handoff threshold even though it unambiguously arrived. Using
   * dispatch-start as the signal would misjudge "received but queued" as a
   * broken handoff and fire a spurious nudge. Read via getThreadReceivedAt().
   */
  private readonly threadReceivedAt = new Map<string, number>();
  /**
   * v4.2 (docs/task-handle.md §13 revision 5): per-thread OUTCOME of the most
   * recent finished turn ("completed" | "failed"), recorded at finalize.
   * StallDetector reads a PEER handler's map via getThreadLastOutcome to tell
   * "the peer finished successfully" apart from "the peer crashed" — a failed
   * finish must NOT resolve a handoff. In-memory like threadReceivedAt (empty
   * after restart → detector falls back to its documented restart posture).
   */
  private readonly threadLastOutcome = new Map<string, "completed" | "failed">();
  /** WP-0 perf: when run() pulled each event off the inbound queue (perf `enqueueAt`). */
  private readonly perfEnqueueAt = new WeakMap<object, number>();
  /**
   * WP-2 (f): per session key, the fingerprint of the <runtime-warnings> list
   * the session's native history last received (recorded when a turn that
   * carried it succeeds). A delta prompt repeats the block only when the list
   * differs. In-memory like threadReceivedAt: empty after a restart, so each
   * session gets the block once more (an empty list: one "none missing" line,
   * see runtimeWarningsCleared).
   */
  private readonly runtimeWarningsSent = new Map<string, string>();
  /**
   * Per-session fingerprint of the last unclaimed `<task-handle>` candidate
   * snapshot delivered on a successful turn (mirrors `runtimeWarningsSent`).
   * Avoids re-injecting the unchanged candidate list on every delta turn.
   */
  private readonly taskCandidatesSent = new Map<string, string>();
  /**
   * Per-session fingerprint of the last `<group-context-inbox>` snapshot
   * delivered on a successful turn so live sticky lobby sessions do not repeat
   * identical undigested notes on every delta turn while still re-injecting on
   * fresh/reseed turns or whenever new absorbed context arrives.
   */
  private readonly contextInboxSent = new Map<string, string>();
  /**
   * Managed agent workspaces already scaffolded in this process, keyed by
   * workspace path → { dirIno, agentsMdIno }. Validated cheaply with two stats
   * on cache hit so external deletion/replacement of the workspace or AGENTS.md
   * triggers automatic scaffold repair.
   */
  private readonly ensuredWorkspaces = new Map<string, { dirIno: number | bigint; agentsMdIno: number | bigint }>();
  /** Single-flight lock for concurrent cold-boot `ensureAgentWorkspace` calls on the same `wsPath`. */
  private readonly ensuringWorkspaces = new Map<string, Promise<void>>();
  /** Optional wake callback to release queued semaphore waiters when `max_concurrent_turns` increases live. */
  private drainConcurrencyWaiters: (() => void) | undefined;

  private async isManagedWorkspaceStillValid(wsPath: string): Promise<boolean> {
    const cached = this.ensuredWorkspaces.get(wsPath);
    if (!cached) return false;
    try {
      const [dirSt, agentsSt] = await Promise.all([
        fs.stat(wsPath),
        fs.stat(path.join(wsPath, "AGENTS.md")),
      ]);
      if (dirSt.isDirectory() && agentsSt.isFile() && dirSt.ino === cached.dirIno && agentsSt.ino === cached.agentsMdIno) {
        return true;
      }
    } catch {
      // Missing dir or AGENTS.md — evict cache so caller repairs scaffold.
    }
    this.ensuredWorkspaces.delete(wsPath);
    return false;
  }

  private async recordEnsuredWorkspace(wsPath: string): Promise<void> {
    try {
      const [dirSt, agentsSt] = await Promise.all([
        fs.stat(wsPath),
        fs.stat(path.join(wsPath, "AGENTS.md")),
      ]);
      if (dirSt.isDirectory() && agentsSt.isFile()) {
        this.ensuredWorkspaces.set(wsPath, { dirIno: dirSt.ino, agentsMdIno: agentsSt.ino });
      }
    } catch {
      this.ensuredWorkspaces.delete(wsPath);
    }
  }

  constructor(deps: BridgeHandlerDeps) {
    this.deps = deps;
    this.cleanupGuard = deps.cleanupGuard ?? new UnconfirmedCleanupGuard();
    this.inputDeliveries = new InputDeliveryStore(path.join(
      deps.conventions.workspaceSessionsDir ?? deps.conventions.worktreesDir, "_input-deliveries", deps.botConfig?.id ?? "default",
    ));
  }

  /** Expose the handler's unconfirmed-cleanup guard for inspection or manual clear. */
  getCleanupGuard(): UnconfirmedCleanupGuard {
    return this.cleanupGuard;
  }

  /**
   * Apply a hot-reloaded `bots/*.yaml` slice in-place without interrupting
   * in-flight turns. Subsequent turns and slash commands immediately observe
   * the updated model, effort, group_lobby, COT, concurrency, and timeout knobs.
   */
  applyRuntimeConfig(
    slice: BotRuntimeConfigSlice,
    transports?: {
      postClient?: OutboundPostClient;
      cardKitClient?: OutboundCardKitClient;
      cotClient?: OutboundCotClient;
    },
  ): void {
    if (this.deps.botConfig) {
      this.deps.botConfig.name = slice.name;
      this.deps.botConfig.description = slice.description;
      this.deps.botConfig.turn_taking_limit = slice.turn_taking_limit;
      this.deps.botConfig.max_concurrent_turns = slice.max_concurrent_turns;
      this.deps.botConfig.cot = slice.cot;
      this.deps.botConfig.cotSurface = slice.cotSurface;
      this.deps.botConfig.response_surface_prototype = slice.response_surface_prototype;
      this.deps.botConfig.model = slice.model;
      this.deps.botConfig.effort = slice.effort;
      this.deps.botConfig.effort_override = slice.effort_override;
      this.deps.botConfig.agy_commands = slice.agy_commands;
      this.deps.botConfig.group_lobby = slice.group_lobby;
      this.deps.botConfig.promptMode = slice.promptMode;
      this.deps.botConfig.sharedKnowledge = slice.sharedKnowledge;
      this.deps.botConfig.p2pStickySession = slice.p2pStickySession;
      this.deps.botConfig.sessionReseedTurns = slice.sessionReseedTurns;
      this.deps.botConfig.p2pStickyIdleMs = slice.p2pStickyIdleMs;
      this.deps.botConfig.sessionReseedChars = slice.sessionReseedChars;
      this.deps.botConfig.owner_open_id = slice.owner_open_id;
    }
    const limits = botRunLimits(slice);
    this.deps.subprocessTimeoutMs = limits.subprocessTimeoutMs;
    this.deps.responseSurfaceIdleTimeoutMs = limits.responseSurfaceIdleTimeoutMs;
    this.deps.responseSurfaceIdleKillMs = limits.responseSurfaceIdleKillMs;
    if (transports) {
      if ("postClient" in transports) this.deps.postClient = transports.postClient;
      if ("cardKitClient" in transports) this.deps.cardKitClient = transports.cardKitClient;
      if ("cotClient" in transports) this.deps.cotClient = transports.cotClient;
    }
    this.drainConcurrencyWaiters?.();
  }

  /**
   * Hot-update the in-memory L2 `agentMemory` fallback when `bots/<id>.memory.md`
   * changes on disk (paired with `projectRoleNotes` re-projection into managed
   * `AGENTS.md` in `main.ts`).
   */
  applyAgentMemory(content: string | undefined): void {
    this.deps.agentMemory = content;
  }

  private async refreshRuntimeConfig(): Promise<void> {
    if (!this.deps.reloadRuntimeConfig) return;
    try {
      const slice = await this.deps.reloadRuntimeConfig();
      if (slice) {
        this.applyRuntimeConfig(slice);
      }
    } catch (err) {
      console.warn("[bridge.handler] runtime config hot-reload check failed (keeping current config):", err);
    }
  }

  private async inputReceipt(event: import("../lark/transport.js").LarkMessageEvent, text: string, replyMessageId?: string): Promise<void> {
    try {
      const info = replyMessageId ? await this.deps.messageLookup?.get(replyMessageId, { refresh: true }) : undefined;
      const topic = realTopicThreadId(event.thread_id);
      const link = info?.messageLink ?? (topic ? buildTopicDeepLink(event.chat_id, topic) : undefined);
      await this.deps.postClient?.createPostReply(event.message_id, buildPostContent({ text, mentions: [],
        links: link ? [{ text: info?.messageLink ? "查看当前回复" : "查看当前话题", href: link }] : [],
      }), {
        replyInThread: false,
        idempotencyKey: safeIdempotencyKey(`input-receipt:${this.deps.botConfig?.id}:${event.message_id}:${text}`),
      });
    } catch (err) { console.warn("[bridge.handler] input receipt failed:", err); }
  }

  /** Runs outside the work semaphore; only an exact canonical session can receive input. */
  private async deliverToActiveTurn(event: import("../lark/transport.js").LarkMessageEvent, sessionKey: string): Promise<boolean> {
    if ((event.larkway_trigger_type != null && event.larkway_trigger_type !== "card_action") || event.reply_anchor_message_id != null) return false;
    // Never steer an explicit leading `/effort`, `/swarm`, or `/goal` command into
    // an already-running turn; let it queue cleanly as the next turn.
    if (hasLeadingBridgeCommand(event)) return false;
    const previous = await this.inputDeliveries.get(event.message_id);
    if (previous && previous.status !== "rejected") {
      this.deps.client.markHandled?.(event.message_id);
      if (previous.status !== "accepted") await this.inputReceipt(event, "这条补充尚未确认送达，请联系维护者核对。");
      return true;
    }
    // Rollback switch still honours durable accepted/uncertain deliveries above.
    if (process.env["LARKWAY_LIVE_INPUT"] === "off") return false;
    const active = this.activeInputs.get(sessionKey);
    if (!active?.handle.steer || active.chatId !== event.chat_id || active.isSilentTriage) return false;
    const senderTypeLower =
      typeof event.sender_type === "string" ? event.sender_type.toLowerCase() : "";
    const explicitMentionSteer =
      isGroupLobbySessionKey(sessionKey) &&
      senderTypeLower !== "app" &&
      senderTypeLower !== "bot" &&
      isExplicitBotMentionEvent(event, this.deps.botConfig?.bot_open_id);
    const parsed = parseMessage(event);
    const record: InputDeliveryRecord = {
      messageId: event.message_id, sessionKey, chatId: event.chat_id,
      receivedAt: new Date(this.perfEnqueueAt.get(event) ?? Date.now()).toISOString(),
      messageCreateAt: larkEpochMs(event.create_time), wsAt: event.ws_at,
      status: "sending", prompt: renderSteeringInput(parsed, this.deps.botConfig?.bot_open_id, this.deps.larkCliProfile, this.deps.botConfig?.owner_open_id, active.taskMessageId, { explicitlyMentionedBot: explicitMentionSteer }),
    };
    // Prepare local session artifacts first so the single durable `sending`
    // journal write carries `sentAt` and lands strictly before `handle.steer()`.
    try {
      if (this.deps.conventions.runtime === "agent_workspace") {
        await ensureSessionArtifacts({ sessionPath: active.sessionPath, parsed, isNewThread: false, larkCliProfile: this.deps.larkCliProfile });
      }
    } catch (err) {
      record.status = "rejected"; record.reason = "Input preparation failed before native delivery";
      await this.inputDeliveries.put(record);
      throw err;
    }
    void this.deps.client.addProcessingReaction?.(event.message_id).catch(() => {});
    record.sentAt = new Date().toISOString();
    await this.inputDeliveries.put(record);
    const steerWaitNoticeMs = this.deps.steerWaitNoticeMs ?? 10_000;
    let steerWaitNotified = false;
    let steerWaitTimer: ReturnType<typeof setTimeout> | undefined;
    if (steerWaitNoticeMs >= 0 && active.onSteerWaitingChange) {
      steerWaitTimer = setTimeout(() => {
        steerWaitTimer = undefined;
        steerWaitNotified = true;
        try {
          active.onSteerWaitingChange?.(1);
        } catch {
          /* best-effort runtime notice */
        }
      }, steerWaitNoticeMs);
      steerWaitTimer.unref?.();
    }
    let result: import("../agent/runner.js").SteerResult;
    try { result = await active.handle.steer(record.prompt); }
    catch { result = { status: "unknown", reason: "Native input delivery threw without a confirmed acknowledgement" }; }
    finally {
      if (steerWaitTimer) {
        clearTimeout(steerWaitTimer);
        steerWaitTimer = undefined;
      }
      if (steerWaitNotified) {
        try {
          active.onSteerWaitingChange?.(-1);
        } catch {
          /* best-effort runtime notice */
        }
      }
    }
    // When an explicit `@bot` steer lands on an unmentioned deferred lobby turn,
    // immediately lift visual suppression (pop the streaming placeholder card
    // and upgrade the turn to explicit-response mode) and hand off ownership of
    // this message's `Typing` reaction so it stays lit until the card lands.
    let reactionAdoptedByActiveTurn = false;
    if (result.status === "accepted" && explicitMentionSteer && active.promoteDeferredLobbyOnMention) {
      try {
        reactionAdoptedByActiveTurn = active.promoteDeferredLobbyOnMention(event, {
          adoptExistingSteerReaction: true,
        });
      } catch (promoteErr) {
        console.warn("[bridge.handler] deferred lobby promote on steer failed:", promoteErr);
      }
    }
    if (!reactionAdoptedByActiveTurn) {
      void this.deps.client.removeProcessingReaction?.(event.message_id).catch(() => {});
    }
    record.status = result.status; record.settledAt = new Date().toISOString();
    if (result.status === "accepted") { record.threadId = result.threadId; record.turnId = result.turnId; }
    else record.reason = result.reason;
    try { await this.inputDeliveries.put(record); }
    catch (err) {
      // `sending` still blocks restart replay even if persisting the acknowledgement failed.
      console.error("[bridge.handler] input acknowledgement journal failed:", err);
      if (result.status === "rejected") throw err;
    }
    await this.deps.recordRuntimeEvent?.({
      id: event.message_id, messageId: event.message_id, threadId: sessionKey, chatId: event.chat_id,
      botId: this.deps.botConfig?.id, triggerType: "thread_reply", receivedAt: record.receivedAt,
      status: result.status === "rejected" ? "received" : "completed", deliveryStatus: result.status,
      nativeThreadId: record.threadId, nativeTurnId: record.turnId, inputSettledAt: record.settledAt,
      reason: result.status === "accepted" ? "补充输入已交给当前执行，尚不代表已处理。" : record.reason,
      statusPath: ["已收到补充", result.status === "accepted" ? "原生轮次已接收" : result.status === "unknown" ? "交付待核对" : "转入队列"],
    }).catch((err: unknown) => console.warn("[bridge.handler] input event record failed:", err));
    if (result.status === "rejected") return false;
    this.deps.client.markHandled?.(event.message_id);
    if (result.status === "accepted") return true;
    const reply = active.replyMessageId();
    const receipt = this.inputReceipt(event, "这条补充尚未确认送达，请联系维护者核对。", reply)
      .finally(() => this.inFlightTurns.delete(receipt));
    this.inFlightTurns.add(receipt);
    return true;
  }

  /**
   * Promote a currently running unmentioned deferred lobby turn to visible
   * explicit-response mode when `ChannelClient` dedupes a bare `@bot` or
   * near-duplicate `@bot` follow-up against `originalMessageId`.
   */
  promoteActiveDeferredLobbyTurn(
    event: import("../lark/transport.js").LarkMessageEvent,
    originalMessageId: string,
  ): boolean {
    if (!event.chat_id || !originalMessageId) return false;
    const active = this.activeInputs.get(`lobby-${event.chat_id}`);
    if (
      !active ||
      active.isSilentTriage ||
      active.chatId !== event.chat_id ||
      active.taskMessageId !== originalMessageId ||
      !active.promoteDeferredLobbyOnMention
    ) {
      return false;
    }
    return active.promoteDeferredLobbyOnMention(event, { adoptExistingSteerReaction: false });
  }

  /**
   * Cross-bot peer-response signal for StallDetector's handoff-break check
   * (docs/task-handle.md §13). Returns when THIS bridge process last saw an
   * inbound event for threadId, regardless of whether that turn has started,
   * is still queued, or has finished. undefined = never received (this
   * process instance), which includes "not received yet since last restart"
   * — callers must apply their own startup quiet-period before treating that
   * as evidence of a truly broken handoff.
   */
  /** v4.2 — see threadLastOutcome's field doc. */
  getThreadLastOutcome(threadId: string): "completed" | "failed" | undefined {
    return this.threadLastOutcome.get(threadId);
  }

  getThreadReceivedAt(threadId: string): number | undefined {
    return this.threadReceivedAt.get(threadId);
  }

  /**
   * v3.2 交接断链检测 (docs/task-handle.md §13, revision 3): cross-bot
   * "genuinely completed a turn" signal — the SAME kind of read
   * `getLastActiveTs` does for a bot's own thread, exposed here so another
   * bot's StallDetector can use it as a SECONDARY, delayed confirmation once
   * a peer's mere receipt (getThreadReceivedAt above) is stale past the
   * handoff receipt-grace window. Reads this bot's own SessionStore, which
   * only bumps `lastActiveTs` at true turn completion (handler.ts's session-
   * persistence step, after the agent subprocess exits) — never at dispatch
   * start, so unlike getThreadReceivedAt this really does mean "finished."
   */
  getThreadLastActiveTs(threadId: string): number | undefined {
    return this.deps.sessionStore.get(threadId, this.deps.botConfig?.id)?.lastActiveTs;
  }

  /**
   * Resolves when every dispatched turn has fully completed (handleOne returned
   * and its trailing render/ledger I/O drained). Test-facing sync point; a bridge
   * that keeps receiving events would keep finding work, so callers use this
   * after the event source is exhausted (e.g. right after `await run()` in a
   * single-message test).
   */
  async whenAllTurnsSettled(): Promise<void> {
    while (this.inFlightTurns.size > 0) {
      await Promise.all([...this.inFlightTurns]);
    }
    await this.deps.statusBoard?.drainAll();
    await this.deps.ambientFeedback?.flush();
  }

  private runtimeWarnings(): RuntimeRequirement[] {
    return (this.deps.runtimeRequirements ?? []).filter((req) =>
      !req.ok && (req.severity === "required" || req.kind === "secret")
    );
  }

  /** WP-2 (f): identity of the rendered warning lines — see runtimeWarningsSent. */
  private static runtimeWarningsFingerprint(warnings: readonly RuntimeRequirement[]): string {
    return JSON.stringify(warnings.map((w) => [w.label, w.command, w.reason, w.installHint]));
  }

  /** Identity of the unclaimed `<task-handle>` candidate snapshot for delta dedup. */
  private static taskCandidatesFingerprint(
    tasklistGuid: string | undefined,
    claimed: boolean,
    candidates: readonly TaskCandidate[],
  ): string {
    if (!tasklistGuid) return "";
    if (claimed) return `claimed:${tasklistGuid}`;
    return JSON.stringify([
      tasklistGuid,
      candidates.map((c) => [c.guid, c.summary, c.descriptionExcerpt ?? ""]),
    ]);
  }

  /**
   * v3.2 交接断链检测 (docs/task-handle.md §13): mechanical roster name-match
   * — does THIS turn's reply text mention any configured peer by their
   * display name? Plain substring match, no NLP/semantic judgment (matches
   * this feature's "bridge only does string/time comparison" iron rule).
   * Returns undefined (not an empty array) when there's nothing to report,
   * so callers can treat "no mentions" and "no roster configured" the same.
   */
  #matchMentionedPeers(text: string): string[] | undefined {
    const roster = this.deps.taskHandleMentionRoster;
    if (!roster || roster.length === 0) return undefined;
    const matched = roster.filter((p) => p.name.length > 0 && text.includes(p.name)).map((p) => p.botId);
    return matched.length > 0 ? matched : undefined;
  }

  /**
   * Enter the main loop: for-await over client.events(), per-thread concurrent dispatch.
   *
   * Each unique session key (root_id, or message_id for top-level msgs — the
   * same normalization parseLarkMessage uses for threadId) gets its own serial
   * promise chain, so the same thread stays ordered while different threads run
   * concurrently. This fixes the UX problem where multiple operators sending
   * requests simultaneously would block each other for the duration of each
   * claude subprocess (often 5-15 min).
   *
   * GC: after each handleOne completes, if no newer event has replaced the
   * chain entry, the entry is deleted — keeps the map bounded.
   *
   * Returns only when the client closes or opts.abortSignal fires.
   */
  async run(opts?: { abortSignal?: AbortSignal }): Promise<void> {
    const signal = opts?.abortSignal;
    const threadQueues = new Map<string, Promise<void>>();
    // 批D gated coalescing: events wait here (in arrival order, per queue key)
    // between being enqueued and their drain link running. A drain takes the
    // first waiting event as its turn's PRIMARY, then greedily absorbs every
    // immediately-following event that canCoalesceFollowup() allows — so N
    // rapid-fire messages that piled up behind a long turn become ONE merged
    // turn instead of N sequential ones. Drain links outnumber consumed
    // groups by construction (one link per event); surplus links find their
    // event already absorbed and no-op.
    const pendingByKey = new Map<string, import("../lark/transport.js").LarkMessageEvent[]>();

    // Semaphore: cap concurrent handleOne() calls across all threads (dynamically hot-reloadable).
    // Dual-lane fairness:
    //   - Priority 0: real human messages in a configured group lobby (interactive fast lane)
    //   - Priority 1: regular human topic / DM turns
    //   - Priority 2: background `silent_triage` wakes (lowest priority)
    // When a lobby-configured bot has generous concurrency (`>= 8`), reserve 2 slots
    // exclusively for Priority 0 so heavy specialist bursts never starve the group lobby.
    const maxConcurrent = (): number => this.deps.botConfig?.max_concurrent_turns ?? 5;
    const isSilentTriageEvent = (ev: import("../lark/transport.js").LarkMessageEvent): boolean =>
      ev.larkway_silent_triage === true && !ev.message_id.startsWith("om_");
    const hasConfiguredLobby = (): boolean =>
      (this.deps.botConfig?.group_lobby?.chats?.length ?? 0) > 0;
    const reservedLobbyFastLaneSlots = (limit: number): number =>
      hasConfiguredLobby() && limit >= 8 ? 2 : 0;
    const effectiveLimitForPriority = (priority: number, limit: number): number =>
      priority === 0 ? limit : Math.max(1, limit - reservedLobbyFastLaneSlots(limit));
    console.log(`[bridge.handler] bot ${this.deps.botConfig?.id ?? "default"}: max_concurrent_turns=${maxConcurrent()}`);
    let running = 0;
    const waiters: Array<{ wake: () => void; priority: number }> = [];
    this.drainConcurrencyWaiters = (): void => {
      const limit = maxConcurrent();
      while (waiters.length > 0) {
        // Pick the highest-priority (lowest numeric value) waiter eligible under current running count.
        let bestIdx = -1;
        for (let i = 0; i < waiters.length; i++) {
          const w = waiters[i]!;
          if (running >= effectiveLimitForPriority(w.priority, limit)) continue;
          if (bestIdx === -1 || w.priority < waiters[bestIdx]!.priority) {
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;
        running++;
        const [next] = waiters.splice(bestIdx, 1);
        next!.wake();
      }
    };

    const acquire = (meta: {
      event: import("../lark/transport.js").LarkMessageEvent;
      key: string;
      isDeferredLobbyQueue: boolean;
    }): Promise<number | undefined> => {
      const limit = maxConcurrent();
      const priority = isSilentTriageEvent(meta.event)
        ? 2
        : isGroupLobbySessionKey(meta.key)
          ? 0
          : 1;
      const effLimit = effectiveLimitForPriority(priority, limit);
      if (running < effLimit) {
        running++;
        return Promise.resolve(undefined);
      }
      const queuedAt = Date.now();
      const position = waiters.length + 1;
      console.log(
        `[bridge.handler] concurrency limit reached (${running}/${effLimit}, queued=${position}): ` +
          `queuing message=${meta.event.message_id} thread=${meta.key} (priority=${priority}, totalLimit=${limit})`,
      );
      if (!meta.isDeferredLobbyQueue) {
        void this.deps.client.addProcessingReaction?.(meta.event.message_id).catch((err: unknown) =>
          console.warn("[bridge.handler] queued reaction failed:", err),
        );
      }
      if (this.deps.recordRuntimeEvent) {
        let textPreview = "";
        try {
          textPreview = parseMessage(meta.event).text.slice(0, 120);
        } catch {
          textPreview = "";
        }
        const triggerType =
          typeof meta.event.root_id === "string" && meta.event.root_id && !isMainChatQuoteReply(meta.event)
            ? "thread_reply"
            : "mention";
        void this.deps
          .recordRuntimeEvent({
            id: meta.event.message_id,
            botId: this.deps.botConfig?.id,
            botName: this.deps.botConfig?.name,
            messageId: meta.event.message_id,
            threadId: meta.key,
            chatId: meta.event.chat_id,
            senderId: typeof meta.event.sender_id === "string" ? meta.event.sender_id : undefined,
            triggerType,
            textPreview,
            status: "received",
            receivedAt: new Date(this.perfEnqueueAt.get(meta.event) ?? queuedAt).toISOString(),
            statusPath: ["已收到", "并发排队中"],
            reason: `当前并发任务已满（${running}/${effLimit}），正在排队等待空槽位（前方第 ${position} 位）。`,
          })
          .catch((err: unknown) => {
            console.warn("[bridge.handler] recordRuntimeEvent (concurrency queue) failed (continuing):", err);
          });
      }
      return new Promise<number | undefined>((resolve) => {
        waiters.push({ wake: () => resolve(Date.now() - queuedAt), priority });
      });
    };
    const release = (): void => {
      running--;
      this.drainConcurrencyWaiters?.();
    };

    const routing = new Map<string, Promise<void>>();
    const stopEpoch = new Map<string, number>();
    const enqueue = (
      event: import("../lark/transport.js").LarkMessageEvent,
      key: string,
      keyOpts: SessionKeyOptions,
      extraQueueKey?: string,
      isDeferredLobbyQueue = false,
    ): void => {
      let pendingList = pendingByKey.get(key);
      if (pendingList == null) {
        pendingList = [];
        pendingByKey.set(key, pendingList);
      }
      // Human-first intra-session ordering: a real human message waiting on a
      // lobby key jumps ahead of queued background `silent_triage` wakes so
      // periodic patrols never head-of-line block live teammates.
      if (!isSilentTriageEvent(event)) {
        const firstSilentIdx = pendingList.findIndex(isSilentTriageEvent);
        if (firstSilentIdx >= 0) {
          pendingList.splice(firstSilentIdx, 0, event);
        } else {
          pendingList.push(event);
        }
      } else {
        pendingList.push(event);
      }
      const prevPrimary = threadQueues.get(key) ?? Promise.resolve();
      const prevExtra = extraQueueKey ? threadQueues.get(extraQueueKey) : undefined;
      const prev = prevExtra ? Promise.all([prevPrimary, prevExtra]).then(() => undefined) : prevPrimary;
      const next = prev
        .then(() => acquire({ event, key, isDeferredLobbyQueue }))
        .then((waitedMs) => {
          const pending = pendingByKey.get(key);
          const primary = pending?.shift();
          if (primary == null) return; // absorbed into an earlier drain's merged turn
          if (waitedMs !== undefined) {
            console.log(
              `[bridge.handler] concurrency slot acquired after ${waitedMs}ms (${running}/${maxConcurrent()}, remaining=${waiters.length}): ` +
                `message=${primary.message_id} thread=${key}`,
            );
          }
          const followups: import("../lark/transport.js").LarkMessageEvent[] = [];
          while (pending != null && pending.length > 0 && canCoalesceFollowup(primary, pending[0]!, keyOpts, this.deps.botConfig?.bot_open_id)) {
            followups.push(pending.shift()!);
          }
          if (followups.length > 0) {
            console.log(
              `[bridge.handler] coalescing ${followups.length} queued follow-up message(s) into ` +
                `turn ${primary.message_id} on thread ${key}`,
            );
          }
          return this.handleOne(primary, followups, key);
        })
        .catch((err: unknown) => {
          console.error(`[bridge.handler] unhandled error on thread ${key}:`, err);
        })
        .finally(() => {
          release();
          if (threadQueues.get(key) === next) threadQueues.delete(key);
          if (extraQueueKey && threadQueues.get(extraQueueKey) === next) threadQueues.delete(extraQueueKey);
          if ((pendingByKey.get(key)?.length ?? 0) === 0) pendingByKey.delete(key);
          this.inFlightTurns.delete(next);
        });
      // Track the true completion of this turn (handleOne + all trailing I/O) so
      // whenAllTurnsSettled() can await it.
      this.inFlightTurns.add(next);
      threadQueues.set(key, next);
      if (extraQueueKey) threadQueues.set(extraQueueKey, next);
    };

    for await (const event of this.deps.client.events()) {
      if (this.closed) break;
      if (signal?.aborted) break;

      if (this.deps.reloadRuntimeConfig) {
        await this.refreshRuntimeConfig();
      }

      // Queue key must SERIALIZE every event that can end up on the same
      // session. Base rule: session key = deriveSessionKey (message.ts —
      // `root_id ?? [p2p sticky] ?? message_id`). v4 任务派单 addition: a
      // quote reply on a task-share card gets REKEYED inside handleOne to the
      // card's id (root_id ?? parent_id) — so parent_id joins the queue key
      // here to keep that rekeyed turn and the card-topic follow-ups on one
      // serial chain. For an ORDINARY quote reply this makes the queue key a
      // superset of the session key (several distinct sessions serialized
      // under the quoted chain's root) — the safe direction: less
      // parallelism, never the concurrent-same-session hazard the original
      // invariant guarded against (fresh session instead of --resume,
      // interleaved state.json). 批F (F1): the sticky p2p key only ever
      // applies when BOTH root_id and parent_id are absent (deriveSessionKey
      // excludes parent_id-bearing events), so queue key ⊇ session key holds:
      // every event of one sticky session shares the `p2p-<chat>` queue key.
      const keyOpts: SessionKeyOptions = this.sessionKeyOptions();
      const sessionKey = deriveSessionKey(event, keyOpts);
      const mainChatQuote = isMainChatQuoteReply(event);
      const key =
        (typeof event.root_id === "string" && event.root_id)
          ? event.root_id
          : (typeof event.parent_id === "string" && event.parent_id)
            ? event.parent_id
            : sessionKey;
      // A main-chat quote-reply starts queued under the quoted root (`key`) so
      // a `todo` task-card hit stays serialized with the card's topic, AND also
      // reserves its own `sessionKey` (message_id) so follow-ups arriving inside
      // the newly opened topic while turn 1 is still running strictly wait for
      // turn 1 instead of racing on the same session.
      const extraQueueKey = mainChatQuote && sessionKey !== key ? sessionKey : undefined;
      // Record real human activity for scheduler self-excitation guardrails
      // (before control-command short-circuits so /stop or card replies also
      // count as human presence on this chat/thread).
      const senderTypeLower =
        typeof event.sender_type === "string" ? event.sender_type.toLowerCase() : "";
      const isHumanInbound =
        (event.larkway_trigger_type == null || event.larkway_trigger_type === "card_action") &&
        senderTypeLower !== "app" &&
        senderTypeLower !== "bot" &&
        typeof event.chat_id === "string" &&
        event.chat_id.length > 0;
      if (isHumanInbound && this.deps.onHumanActivity) {
        const activityThreadId = isSyntheticSessionKey(sessionKey) ? undefined : sessionKey;
        try {
          this.deps.onHumanActivity(event.chat_id, activityThreadId);
        } catch (err) {
          console.warn("[bridge.handler] onHumanActivity hook failed (continuing):", err);
        }
      }
      // BL-42 /stop: a bare "/stop" is a channel-level control command (the
      // Feishu COT card's ⏹ button auto-sends `@bot /stop`), NOT a prompt for
      // the agent. Handled here, out of band: kill the in-flight turn on this
      // key (if any), drop this key's queued messages, keep the session so a
      // later @ resumes it. Deliberately BEFORE the threadReceivedAt stamp —
      // a stop request is not a work request and must not refresh receipt.
      if (isStopCommand(event)) {
        stopEpoch.set(key, (stopEpoch.get(key) ?? 0) + 1);
        this.handleStopCommand(key, event, pendingByKey);
        continue;
      }
      // Out-of-band `/ambient [off|on|status]` personal ambient opt-out control
      // (0 token, instant reply, never interrupts running turns).
      const ambientCmd = parseAmbientCommand(event);
      if (ambientCmd !== null) {
        const task = this.handleAmbientCommandOutOfBand({
          event,
          sessionKey,
          action: ambientCmd,
        })
          .catch((err: unknown) => {
            console.error("[bridge.handler] /ambient handling failed:", err);
          })
          .finally(() => {
            this.inFlightTurns.delete(task);
          });
        this.inFlightTurns.add(task);
        continue;
      }
      // Out-of-band `/charter [refresh]` zero-token group memory & charter mirror
      // (0 token, instant reply, never interrupts running turns).
      const charterCmd = parseCharterCommand(event);
      if (charterCmd !== null) {
        const task = this.handleCharterCommandOutOfBand({
          event,
          sessionKey,
          action: charterCmd,
        })
          .catch((err: unknown) => {
            console.error("[bridge.handler] /charter handling failed:", err);
          })
          .finally(() => {
            this.inFlightTurns.delete(task);
          });
        this.inFlightTurns.add(task);
        continue;
      }
      // Leading bridge slash commands (`/effort`, and Antigravity `/swarm` & `/goal`):
      //   - Bare `/effort`, bare `/swarm`/`/goal`, invalid levels, conflicts,
      //     or unsupported backends are answered out-of-band (0 token, instant
      //     reply, never interrupts an in-flight turn or steers into it).
      //   - Valid work turns (inline `/effort <level> <prompt>`, `/swarm <task>`,
      //     `/goal <task>`, or combos in either order) flow into normal dispatch.
      const leading = event.larkway_trigger_type == null ? parseLeadingCommands(event) : null;
      if (leading && (leading.effortCmd !== null || leading.agyMode !== null)) {
        const senderId = parseMessage(event).senderOpenId;
        const hasPayload = hasLeadingCommandPayload(leading, event);
        const agyModeRes = resolveAgyModeCommand(leading, {
          backend: this.deps.botConfig?.backend,
          policy: this.deps.botConfig?.agy_commands,
          senderOpenId: senderId,
          ownerOpenId: this.deps.botConfig?.owner_open_id,
          hasPayload,
        });
        if (agyModeRes && !agyModeRes.ok) {
          const task = this.handleAgyModeOutOfBand({
            event,
            sessionKey,
            message: agyModeRes.message,
            ok: agyModeRes.code === "empty_task",
            code: agyModeRes.code,
          })
            .catch((err: unknown) => {
              console.error("[bridge.handler] /swarm|/goal handling failed:", err);
            })
            .finally(() => {
              this.inFlightTurns.delete(task);
            });
          this.inFlightTurns.add(task);
          continue;
        }
        if (leading.effortCmd !== null) {
          const isLobby = isGroupLobbySessionKey(sessionKey);
          const targetModel = isLobby
            ? (this.deps.botConfig?.group_lobby?.model ?? this.deps.botConfig?.model)
            : this.deps.botConfig?.model;
          const effortResolution = resolveEffortCommand(leading.effortCmd, {
            backend: this.deps.botConfig?.backend,
            model: targetModel,
            policy: this.deps.botConfig?.effort_override,
            senderOpenId: senderId,
            ownerOpenId: this.deps.botConfig?.owner_open_id,
          });
          if (!effortResolution.ok || (leading.agyMode === null && !hasPayload)) {
            const inFlight =
              this.activeTurnStops.has(key) ||
              this.activeTurnStops.has(sessionKey) ||
              threadQueues.has(key);
            const task = this.handleEffortOutOfBand({
              event,
              sessionKey,
              effortResolution,
              inFlight,
            })
              .catch((err: unknown) => {
                console.error("[bridge.handler] /effort handling failed:", err);
              })
              .finally(() => {
                this.inFlightTurns.delete(task);
              });
            this.inFlightTurns.add(task);
            continue;
          }
        }
      }
      // Stamp "received" here — synchronously, before acquire()/handleOne()
      // — so this reflects arrival, not dispatch. See threadReceivedAt above.
      // Stamped under BOTH the queue key and the session key: an ordinary
      // quote reply's session stays keyed by its own message_id, and its
      // receipt lookup must still hit. (批F: sessionKey may be the sticky
      // `p2p-<chat>` key — handleOne's turnReceivedAt lookup uses the same
      // derivation, so it keeps hitting.)
      const receivedAt = Date.now();
      this.threadReceivedAt.set(key, receivedAt);
      if (sessionKey !== key) this.threadReceivedAt.set(sessionKey, receivedAt);
      this.perfEnqueueAt.set(event, receivedAt);

      // Housekeeping only sees lastActiveTs, which is normally written when a
      // turn finishes. Refresh existing records at receipt time as well so a
      // queued or in-flight legacy turn cannot look idle long enough for GC to
      // reclaim its worktree. The optional call keeps lightweight test doubles
      // and older embedders compatible with the SessionStore contract.
      const touch = this.deps.sessionStore.touch;
      if (typeof touch === "function") {
        for (const touchedKey of new Set([key, sessionKey])) {
          void touch.call(this.deps.sessionStore, touchedKey, this.deps.botConfig?.id).catch((err: unknown) => {
            console.warn(`[bridge.handler] session touch failed for ${touchedKey} (continuing):`, err);
          });
        }
      }
      const epoch = stopEpoch.get(key) ?? 0;
      const prevRouting = routing.get(key) ?? Promise.resolve();
      const route = prevRouting.catch(() => {}).then(async () => {
        if (epoch !== (stopEpoch.get(key) ?? 0)) { this.deps.client.markHandled?.(event.message_id); return; }
        let routedEvent = event;
        if (event.larkway_trigger_type === "card_action") {
          const dir = path.join(this.deps.conventions.workspaceSessionsDir ?? this.deps.conventions.worktreesDir, sessionKey, ".larkway");
          const decisionPath = path.join(dir, "decision.json");
          const { record: current, corrupt } = await readDecisionFileSafe(decisionPath);
          const isQuestionFormAction =
            event["larkway_card_action_kind"] === QUESTION_FORM_CALLBACK_KIND;
          if (isQuestionFormAction) {
            const incomingToken =
              typeof event["larkway_question_form_token"] === "string"
                ? (event["larkway_question_form_token"] as string)
                : typeof event["larkway_decision_version"] === "string"
                  ? (event["larkway_decision_version"] as string)
                  : undefined;
            if (
              corrupt ||
              !current ||
              !current.version ||
              current.kind !== "question_form" ||
              !current.questionForm ||
              !incomingToken ||
              incomingToken !== current.version
            ) {
              this.deps.client.markHandled?.(event.message_id);
              await this.inputReceipt(
                event,
                "这个确认表单已提交或已失效，请查看最新回复中的进展，或直接在话题中补充说明。",
              );
              return;
            }
            const rawFormValue =
              event["larkway_form_value"] &&
              typeof event["larkway_form_value"] === "object" &&
              !Array.isArray(event["larkway_form_value"])
                ? (event["larkway_form_value"] as Record<string, unknown>)
                : {};
            const submission = formatQuestionFormSubmission(current.questionForm, rawFormValue);
            if (!submission.ok) {
              // Validation failed (empty / missing required / invalid option):
              // do NOT consume the token and do NOT trigger an agent turn so
              // the operator can adjust selections and resubmit cleanly.
              console.log(
                `[bridge.handler] question_form rejected (${submission.reason}) ` +
                  `session=${sessionKey}: ${submission.toast}`,
              );
              this.deps.client.markHandled?.(event.message_id);
              await this.inputReceipt(event, submission.toast);
              return;
            }
            await writeDecisionFileAtomic(decisionPath, {
              version: null,
              kind: "question_form",
              consumedAt: new Date().toISOString(),
            }).catch((writeErr) => {
              console.warn("[bridge.handler] failed to consume question_form decision.json:", writeErr);
            });
            // Surface a best-effort, non-blocking plain-text confirmation
            // summary in-thread so the operator and teammates immediately see
            // what was submitted (CardKit 2.0 WS callbacks do not mutate the
            // form card inline). Post failure must never block the turn.
            void this.inputReceipt(event, submission.plainSummary).catch(() => {});
            routedEvent = {
              ...event,
              content: JSON.stringify({ text: submission.prompt }),
            };
          } else {
            if (corrupt || (current && (!current.version || event.larkway_decision_version !== current.version))) {
              this.deps.client.markHandled?.(event.message_id);
              await this.inputReceipt(event, "这个选择按钮已处理或已失效，请查看最新回复中的进展，或直接在话题中说明决定。");
              return;
            }
            if (current?.version) {
              // Atomically consume the decision token immediately upon admission so
              // rapid double-clicks or concurrent clicks by teammates cannot re-fire.
              await writeDecisionFileAtomic(decisionPath, {
                version: null,
                consumedAt: new Date().toISOString(),
              }).catch((writeErr) => {
                console.warn("[bridge.handler] failed to consume choice decision.json:", writeErr);
              });
            }
          }
        }
        const consumed = await this.deliverToActiveTurn(routedEvent, sessionKey);
        if (consumed) return;
        if (epoch !== (stopEpoch.get(key) ?? 0)) { this.deps.client.markHandled?.(event.message_id); return; }
        const isDeferredLobbyQueue =
          (isGroupLobbySessionKey(sessionKey) &&
            !isExplicitBotMentionEvent(routedEvent, this.deps.botConfig?.bot_open_id)) ||
          (routedEvent.larkway_silent_triage === true && !routedEvent.message_id.startsWith("om_"));
        const isQueuedBehindThread =
          threadQueues.has(key) || (extraQueueKey !== undefined && threadQueues.has(extraQueueKey));
        const isQueuedBehindConcurrency = running >= maxConcurrent();
        if (!isDeferredLobbyQueue && (isQueuedBehindThread || isQueuedBehindConcurrency)) {
          void this.deps.client.addProcessingReaction?.(routedEvent.message_id).catch((err: unknown) => console.warn("[bridge.handler] input reaction failed:", err));
        }
        enqueue(routedEvent, key, keyOpts, extraQueueKey, isDeferredLobbyQueue);
      }).catch(async (err: unknown) => {
        console.error("[bridge.handler] input routing failed; held for reconciliation:", err);
        // Fail closed: a durable send might already have happened.
        this.deps.client.markHandled?.(event.message_id);
        await this.inputReceipt(event, "这条补充尚未确认送达，请联系维护者核对。");
      }).finally(() => {
        if (routing.get(key) === route) routing.delete(key);
        this.inFlightTurns.delete(route);
      });
      routing.set(key, route);
      this.inFlightTurns.add(route);
    }
  }

  /**
   * Soft-close: set the flag so run() exits at the next loop iteration.
   * Does NOT kill an in-flight handleOne — lets it complete cleanly.
   */
  async close(): Promise<void> {
    this.closed = true;
  }

  /**
   * BL-42 /stop (see run()'s intercept site). Every consumed message —
   * the /stop itself AND the queued messages it drops — is acknowledged so
   * neither live-WS dedup nor any gap-fill window (this process or
   * post-restart) ever re-dispatches them: replaying a dropped message after
   * a /stop would resurrect exactly the work the user just cancelled.
   *
   * Known benign race: between "drain took the primary" and "handleOne
   * registered the kill hook" (subprocess starting) a /stop finds no hook and
   * only clears the queue — the user can simply /stop again once the card
   * shows activity.
   */
  private handleStopCommand(
    key: string,
    event: import("../lark/transport.js").LarkMessageEvent,
    pendingByKey: Map<string, import("../lark/transport.js").LarkMessageEvent[]>,
  ): void {
    this.deps.client.acknowledgeMessage(event.message_id);
    // 批F (F1) adversarial-review fix: a sticky p2p turn registers its kill
    // hook under the sticky key `p2p-<chat_id>`, but the ⏹ /stop the COT
    // card auto-sends arrives INSIDE the turn's topic (root_id = the user's
    // own top-level message id) — so the raw queue key alone misses it.
    // Try the sticky key as a second candidate whenever this bot runs sticky
    // p2p sessions and the /stop came from a p2p chat. (A bare top-level
    // "/stop" in the chat already keys to the sticky key via the primary.)
    const candidates = [key];
    if (
      this.deps.botConfig?.p2pStickySession === true &&
      event.chat_type === "p2p" &&
      typeof event.chat_id === "string" &&
      event.chat_id.length > 0
    ) {
      const stickyKey = `p2p-${event.chat_id}`;
      if (stickyKey !== key) candidates.push(stickyKey);
    }
    if (
      event.chat_type !== "p2p" &&
      realTopicThreadId(event.thread_id) === undefined &&
      typeof event.chat_id === "string" &&
      event.chat_id.length > 0 &&
      this.deps.botConfig?.group_lobby?.chats?.includes(event.chat_id)
    ) {
      const lobbyKey = `lobby-${event.chat_id}`;
      if (lobbyKey !== key) candidates.push(lobbyKey);
      this.deps.ambientFeedback?.recordStop({
        chatId: event.chat_id,
        operatorId: parseMessage(event).senderOpenId,
        at: Date.now(),
      });
    }
    let droppedCount = 0;
    for (const candidate of candidates) {
      const pending = pendingByKey.get(candidate);
      if (pending) {
        droppedCount += pending.length;
        for (const dropped of pending) {
          this.deps.client.acknowledgeMessage(dropped.message_id);
          void this.deps.client.removeProcessingReaction?.(dropped.message_id).catch(() => {});
        }
        pendingByKey.delete(candidate);
      }
    }
    const hitKey = candidates.find((candidate) => this.activeTurnStops.has(candidate));
    const stop = hitKey ? this.activeTurnStops.get(hitKey) : undefined;
    if (stop) {
      console.log(
        `[bridge.handler] /stop: killing in-flight turn on thread ${hitKey}` +
          (droppedCount > 0 ? ` and dropping ${droppedCount} queued message(s)` : ""),
      );
      stop();
    } else {
      let clearedCleanupLocks = 0;
      for (const candidate of candidates) {
        clearedCleanupLocks += this.cleanupGuard.manualClear({
          botId: this.deps.botConfig?.id,
          sessionKey: candidate,
        });
        for (const lifetime of [...this.coldProcessLifetimes]) {
          if (lifetime.done && lifetime.threadId === candidate) {
            this.coldProcessLifetimes.delete(lifetime);
          }
        }
      }
      console.log(
        `[bridge.handler] /stop on thread ${candidates.join("/")}: no in-flight turn` +
          (droppedCount > 0 ? `; dropped ${droppedCount} queued message(s)` : "") +
          (clearedCleanupLocks > 0 ? `; cleared ${clearedCleanupLocks} cleanup lock(s)` : droppedCount > 0 ? "" : " (nothing to do)"),
      );
    }
  }

  private sessionKeyOptions(): SessionKeyOptions {
    return {
      p2pStickySession: this.deps.botConfig?.p2pStickySession === true,
      groupLobbyChats: this.deps.botConfig?.group_lobby?.chats,
    };
  }

  private getThreadEffortOverride(threadId: string, botId: string | undefined): string | undefined {
    const getter = (this.deps.sessionStore as Partial<SessionStore>).getEffortOverride;
    if (typeof getter === "function") {
      return getter.call(this.deps.sessionStore, threadId, botId);
    }
    return this.fallbackEffortOverrides.get(`${threadId}::${botId ?? "v1-default"}`);
  }

  private async setThreadEffortOverride(
    threadId: string,
    botId: string | undefined,
    effort: string | undefined,
  ): Promise<void> {
    const setter = (this.deps.sessionStore as Partial<SessionStore>).setEffortOverride;
    if (typeof setter === "function") {
      await setter.call(this.deps.sessionStore, threadId, botId, effort);
      return;
    }
    const key = `${threadId}::${botId ?? "v1-default"}`;
    if (effort) this.fallbackEffortOverrides.set(key, effort);
    else this.fallbackEffortOverrides.delete(key);
  }

  private async sendEffortReply(
    event: import("../lark/transport.js").LarkMessageEvent,
    threadId: string,
    text: string,
    opts: { replyInThread: boolean; ok: boolean },
  ): Promise<void> {
    try {
      if (this.deps.postClient) {
        await this.deps.postClient.createPostReply(
          event.message_id,
          buildPostContent({ text, mentions: [], links: [] }),
          {
            replyInThread: opts.replyInThread,
            idempotencyKey: safeIdempotencyKey(
              `effort-reply:${this.deps.botConfig?.id ?? "default"}:${event.message_id}`,
            ),
          },
        );
        return;
      }
      const card = await this.deps.cardRenderer.start(event.message_id, {
        replyInThread: opts.replyInThread,
        threadId,
      });
      await card.finalize({
        finalText: text,
        success: opts.ok,
        titleOverride: opts.ok ? "思考深度" : "参数无效",
        colorOverride: opts.ok ? "neutral" : undefined,
      });
    } catch (err) {
      console.warn("[bridge.handler] /effort reply failed:", err);
    }
  }

  private async handleAmbientCommandOutOfBand(opts: {
    event: import("../lark/transport.js").LarkMessageEvent;
    sessionKey: string;
    action: AmbientCommandAction;
  }): Promise<void> {
    const { event, sessionKey, action } = opts;
    this.deps.client.acknowledgeMessage(event.message_id);
    const parsedMsg = parseMessage(event);
    const senderOpenId = parsedMsg.senderOpenId;
    const prefilterUrl = this.deps.botConfig?.group_lobby?.prefilter_url;
    const replyInThread =
      !isGroupLobbySessionKey(sessionKey) &&
      event.chat_type !== "p2p" &&
      !(typeof event.root_id === "string" && event.root_id);

    if (!prefilterUrl) {
      await this.sendEffortReply(
        event,
        sessionKey,
        "当前机器人未启用群主区免 @ 门卫服务，无需配置个人免主动打扰。",
        { replyInThread, ok: false },
      );
      return;
    }
    const optOutUrl = prefilterUrl.replace(/\/prefilter\/?$/, "/opt-out");
    if (optOutUrl === prefilterUrl || !senderOpenId) {
      await this.sendEffortReply(
        event,
        sessionKey,
        "暂无法定位个人免打扰接口或用户身份，请联系管理员核查配置。",
        { replyInThread, ok: false },
      );
      return;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    timer.unref?.();
    try {
      let text: string;
      let ok = true;
      if (action === "status") {
        const res = await fetch(optOutUrl, { method: "GET", signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { opt_out_users?: Record<string, unknown> };
        const optedOut = Boolean(data?.opt_out_users && senderOpenId in data.opt_out_users);
        text = optedOut
          ? "🔇 你当前已开启「个人免主动打扰」：在升级群里不 @ 我时，我不会自动回复你的消息；显式 @ 我仍随时响应。\n发送 `@我 /ambient on` 可恢复免 @ 自动协助。"
          : "🔔 你当前处于「默认主动协助」状态：在升级群里遇到明确求助或呼名时我会自动响应。\n如果你偏好仅手动 @ 触发，发送 `@我 /ambient off` 即可一键开启个人免打扰（仅对你生效）。";
      } else {
        const optOut = action === "off";
        const res = await fetch(optOutUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user_id: senderOpenId,
            opt_out: optOut,
            reason: "user_slash_ambient_command",
          }),
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = optOut
          ? "✅ 已为你开启「个人免主动打扰」：之后在升级群里不 @ 我时，我不会自动插话回复你的消息；显式 @ 我仍正常随时响应。\n想恢复随时发 `@我 /ambient on`。"
          : "✅ 已为你恢复「群内主动协助」：在升级群里呼名或明确求助时我会自动跟进。\n随时可发 `@我 /ambient off` 再次关闭。";
      }
      await this.sendEffortReply(event, sessionKey, text, { replyInThread, ok });
    } catch (err) {
      console.warn("[bridge.handler] /ambient request failed:", err);
      await this.sendEffortReply(
        event,
        sessionKey,
        "⚠️ 个人免打扰设置同步失败，请稍后重试或联系管理员核查 prefilter 服务。",
        { replyInThread, ok: false },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async handleCharterCommandOutOfBand(opts: {
    event: import("../lark/transport.js").LarkMessageEvent;
    sessionKey: string;
    action: CharterCommandAction;
  }): Promise<void> {
    const { event, sessionKey, action } = opts;
    this.deps.client.acknowledgeMessage(event.message_id);
    const chatId = event.chat_id;
    const replyInThread =
      !isGroupLobbySessionKey(sessionKey) &&
      event.chat_type !== "p2p" &&
      !(typeof event.root_id === "string" && event.root_id);

    const sessionsDir =
      this.deps.conventions.workspaceSessionsDir ?? this.deps.conventions.worktreesDir;
    const isLobbyChat = Boolean(
      this.deps.botConfig?.group_lobby?.chats?.includes(chatId),
    );
    const lobbyDir = path.join(sessionsDir, `lobby-${chatId}`);
    const summaryPath = resolveLobbySummaryPath(sessionsDir, chatId);
    const inboxPath = resolveLobbyContextInboxPath(sessionsDir, chatId);
    const patrolPath = path.join(lobbyDir, ".larkway", "patrol-health.json");

    const [charterText, inboxData, patrolRaw] = await Promise.all([
      readLobbyCharterExcerpt(summaryPath, 2_400).catch(() => undefined),
      readContextInboxEntries(inboxPath).catch(() => ({
        entries: [] as string[],
        renderedText: "",
        fingerprint: "",
      })),
      fs.readFile(patrolPath, "utf8").catch(() => ""),
    ]);

    if (this.deps.statusBoard?.isEnabledForChat(chatId)) {
      if (action === "refresh") {
        await this.deps.statusBoard.refreshNow(chatId).catch((err) => {
          console.warn("[bridge.handler] /charter refresh board warning:", err);
        });
      } else {
        this.deps.statusBoard.scheduleRefresh(chatId);
      }
    }

    const botDisplayName = this.deps.botConfig?.name ?? "Agent";
    const lines: string[] = [];
    lines.push(
      `📜 **本群驻场记忆与目标契约（零 Token 即时快照）**` +
        (isLobbyChat
          ? this.deps.botConfig?.group_lobby?.ambient !== false
            ? " · `主动接活已开启`"
            : " · `仅 @ 触发`"
          : " · `普通被动 @ 群`"),
    );

    if (charterText) {
      lines.push(`\n**1. 当前生效群约（summary.md）**\n${charterText}`);
    } else {
      lines.push(
        "\n**1. 当前生效群约（summary.md）**\n_（尚未沉淀自定义群约——在主动群内直接同步白名单、封网窗口或协作边界即可自动静默吸收）_",
      );
    }

    if (inboxData.entries.length > 0) {
      const recent = inboxData.entries.slice(-5);
      lines.push(
        `\n**2. 待归并静默吸收条目（context-inbox.md · 共 ${inboxData.entries.length} 条）**\n` +
          recent.map((item) => `- ${item}`).join("\n"),
      );
    } else {
      lines.push("\n**2. 待归并静默吸收条目**\n_（0 条待消化，已全部同步）_");
    }

    if (patrolRaw) {
      try {
        const patrolObj = JSON.parse(patrolRaw) as {
          jobs?: Array<{ name?: string; schedule?: string; detail?: string; ok?: boolean }>;
        };
        const jobs = patrolObj.jobs ?? [];
        if (jobs.length > 0) {
          lines.push(
            "\n**3. 后台巡检健康**\n" +
              jobs
                .map(
                  (j) =>
                    `- ${j.ok === false ? "⚠️" : "🟢"} **${j.name ?? "巡检"}**（\`${j.schedule ?? "定时"}\`）：${j.detail ?? "运行正常"}`,
                )
                .join("\n"),
          );
        }
      } catch {
        /* ignore malformed patrol snapshot */
      }
    }

    if (isLobbyChat) {
      lines.push(
        action === "refresh"
          ? "\n✅ 已强制同步顶栏 **📢 群公告** 驻场看板。"
          : "\n💡 顶栏 **📢 群公告** 可随时查看本群待拍板/进行中任务（发 `@" +
              botDisplayName +
              " /charter refresh` 可立即强制重刷看板）。",
      );
    }

    await this.sendEffortReply(event, sessionKey, lines.join("\n"), {
      replyInThread,
      ok: true,
    });
  }

  private async handleAgyModeOutOfBand(opts: {
    event: import("../lark/transport.js").LarkMessageEvent;
    sessionKey: string;
    message: string;
    ok: boolean;
    code: string;
  }): Promise<void> {
    const { event, sessionKey, message, ok, code } = opts;
    this.deps.client.acknowledgeMessage(event.message_id);
    const botId = this.deps.botConfig?.id;
    const receivedAt = new Date().toISOString();
    const triggerType =
      typeof event.root_id === "string" && event.root_id && !isMainChatQuoteReply(event)
        ? "thread_reply"
        : "mention";
    await this.sendEffortReply(event, sessionKey, message, { replyInThread: false, ok });
    await this.deps.recordRuntimeEvent?.({
      id: event.message_id,
      botId,
      botName: this.deps.botConfig?.name,
      messageId: event.message_id,
      threadId: sessionKey,
      chatId: event.chat_id,
      senderId: parseMessage(event).senderOpenId,
      triggerType,
      textPreview: parseMessage(event).text.slice(0, 120),
      status: "completed",
      receivedAt,
      finishedAt: new Date().toISOString(),
      statusPath: ["已收到", `/swarm|/goal (${code})`],
      reason: message,
    }).catch(() => {});
  }

  private async handleEffortOutOfBand(opts: {
    event: import("../lark/transport.js").LarkMessageEvent;
    sessionKey: string;
    effortResolution: ResolveEffortResult;
    inFlight: boolean;
  }): Promise<void> {
    const { event, sessionKey, effortResolution, inFlight } = opts;
    this.deps.client.acknowledgeMessage(event.message_id);
    const botId = this.deps.botConfig?.id;
    const stickyP2p = isSyntheticSessionKey(sessionKey);
    const isLobby = isGroupLobbySessionKey(sessionKey);
    const sessionModel = isLobby
      ? (this.deps.botConfig?.group_lobby?.model ?? this.deps.botConfig?.model)
      : this.deps.botConfig?.model;
    const sessionDefaultEffort = isLobby
      ? (this.deps.botConfig?.group_lobby?.effort ?? this.deps.botConfig?.effort)
      : this.deps.botConfig?.effort;
    const normalizedDefault = normalizeEffortForBackend(
      sessionDefaultEffort,
      this.deps.botConfig?.backend,
      sessionModel,
    );
    const receivedAt = new Date().toISOString();
    const triggerType =
      typeof event.root_id === "string" && event.root_id && !isMainChatQuoteReply(event)
        ? "thread_reply"
        : "mention";

    if (!effortResolution.ok) {
      await this.sendEffortReply(event, sessionKey, effortResolution.message, {
        replyInThread: false,
        ok: false,
      });
      await this.deps.recordRuntimeEvent?.({
        id: event.message_id,
        botId,
        botName: this.deps.botConfig?.name,
        messageId: event.message_id,
        threadId: sessionKey,
        chatId: event.chat_id,
        senderId: parseMessage(event).senderOpenId,
        triggerType,
        textPreview: parseMessage(event).text.slice(0, 120),
        status: "completed",
        receivedAt,
        finishedAt: new Date().toISOString(),
        statusPath: ["已收到", "/effort 校验未通过"],
        reason: effortResolution.message,
      }).catch(() => {});
      return;
    }

    if (effortResolution.kind === "query") {
      const threadOverride = this.getThreadEffortOverride(sessionKey, botId);
      const reply = formatEffortStatusReply({
        threadOverride,
        defaultEffort: normalizedDefault,
        model: sessionModel,
        spec: effortResolution.spec,
        allowedLevels: effortResolution.allowedLevels,
        enabled: effortResolution.enabled,
        stickyP2p,
      });
      await this.sendEffortReply(event, sessionKey, reply, { replyInThread: false, ok: true });
      await this.deps.recordRuntimeEvent?.({
        id: event.message_id,
        botId,
        botName: this.deps.botConfig?.name,
        messageId: event.message_id,
        threadId: sessionKey,
        chatId: event.chat_id,
        senderId: parseMessage(event).senderOpenId,
        triggerType,
        textPreview: "/effort",
        status: "completed",
        receivedAt,
        finishedAt: new Date().toISOString(),
        effectiveEffort: threadOverride ?? normalizedDefault,
        effortSource: threadOverride ? "thread" : "default",
        statusPath: ["已收到", "/effort 状态查询"],
      }).catch(() => {});
      return;
    }

    if (effortResolution.kind === "set") {
      const opensNewTopic = !stickyP2p && !(typeof event.root_id === "string" && event.root_id);
      await this.setThreadEffortOverride(sessionKey, botId, effortResolution.level);
      const reply = formatEffortSetReply({
        level: effortResolution.level,
        defaultEffort: normalizedDefault,
        aliasedFrom: effortResolution.aliasedFrom,
        inFlight,
        openedNewTopic: opensNewTopic,
        stickyP2p,
      });
      await this.sendEffortReply(event, sessionKey, reply, {
        replyInThread: opensNewTopic,
        ok: true,
      });
      await this.deps.recordRuntimeEvent?.({
        id: event.message_id,
        botId,
        botName: this.deps.botConfig?.name,
        messageId: event.message_id,
        threadId: sessionKey,
        chatId: event.chat_id,
        senderId: parseMessage(event).senderOpenId,
        triggerType,
        textPreview: parseMessage(event).text.slice(0, 120),
        status: "completed",
        receivedAt,
        finishedAt: new Date().toISOString(),
        effectiveEffort: effortResolution.level,
        effortSource: "thread",
        statusPath: ["已收到", `/effort 锁定 ${effortResolution.level}`],
      }).catch(() => {});
      return;
    }

    const hadOverride = this.getThreadEffortOverride(sessionKey, botId) !== undefined;
    await this.setThreadEffortOverride(sessionKey, botId, undefined);
    const reply = formatEffortResetReply({
      defaultEffort: normalizedDefault,
      hadOverride,
      inFlight,
      stickyP2p,
    });
    await this.sendEffortReply(event, sessionKey, reply, { replyInThread: false, ok: true });
    await this.deps.recordRuntimeEvent?.({
      id: event.message_id,
      botId,
      botName: this.deps.botConfig?.name,
      messageId: event.message_id,
      threadId: sessionKey,
      chatId: event.chat_id,
      senderId: parseMessage(event).senderOpenId,
      triggerType,
      textPreview: parseMessage(event).text.slice(0, 120),
      status: "completed",
      receivedAt,
      finishedAt: new Date().toISOString(),
      effectiveEffort: normalizedDefault,
      effortSource: "default",
      statusPath: ["已收到", "/effort 恢复默认"],
    }).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Private: single-event lifecycle
  // ---------------------------------------------------------------------------

  /**
   * @param followups 批D gated coalescing — same-session messages that queued
   * up behind the previous turn and are merged into THIS one (see run()'s
   * drain loop + canCoalesceFollowup). They contribute their text to the
   * prompt and settle together with the primary; everything else about the
   * turn (card, session, task probes) is driven by `event` alone.
   */
  private async handleOne(
    event: import("../lark/transport.js").LarkMessageEvent,
    followups: import("../lark/transport.js").LarkMessageEvent[] = [],
    /** run()'s serial-queue key — the BL-42 /stop kill-hook registry key. */
    queueKey?: string,
  ): Promise<void> {
    // WP-0: this turn's perf timeline + segment timings (perfLog.ts) —
    // bookkeeping only, written with the perf sample.
    const turnPerf = new TurnPerfRecorder(event, this.perfEnqueueAt.get(event));
    // Terminal-settle guard: EVERY exit path of handleOne must settle the
    // message exactly once (markHandled on success, markUnhandled on failure).
    // The dispatcher adds the message to inFlightMessageIds BEFORE handleOne
    // runs; if anything here throws before the success/failure sites below
    // (e.g. addProcessingReaction rejecting on a TLS blip, the card-start
    // try/finally throwing), the throw would otherwise escape to run()'s queue
    // .catch — which only console.errors — leaving the message stuck in-flight
    // forever (permanently dropped, no reply). The finally below is the safety
    // net: anything that throws before settling is released as UNHANDLED, so the
    // next gap-fill window can re-dispatch it. messageId comes straight off the
    // raw event (== parsed.messageId) so it's available even before parsing.
    const settleMessageId = event.message_id;
    let stopKey = queueKey;
    let settled = false;
    // Set once a runner returns a terminal result (handle.done resolved), not
    // proof of process death. A failure AFTER this point (render/teardown blips)
    // must NOT trigger the proactive gap-fill replay: the agent already did
    // the work (possibly with side effects — commits, MRs, messages), and
    // re-running the whole turn up to the poison cap multiplies those side
    // effects. Such messages stay re-dispatchable only via a reconnect
    // gap-fill window (pre-existing behavior), not the steady-state replay.
    let agentRunCompleted = false;
    let taskCardProgress: TaskCardProgress | undefined;
    let progressDrain: Promise<void> | undefined;
    // A fail-closed process-liveness refusal is terminal, not a replay request.
    let processLivenessRefused = false;
    // Track turn-start persisted `lifecycle: "processing"` so an exception exit
    // reverts sessionStore to its prior lifecycle instead of leaving the topic
    // permanently stuck in "进行中".
    let turnStartProcessingRecord: import("../claude/sessionStore.js").SessionRecord | undefined;
    let turnStartPriorLifecycle: SessionLifecycle | undefined;
    let normalSessionWriteSettled = false;
    // COT (思维链) side channel — declared at function scope so the finally
    // safety net below can see it on any exit path. Created once per turn
    // inside the try, fed every event, finalized on success/error; the
    // finally has no close() (WP-2) — its idempotent finalize chain on
    // bubbleCreate also clears the throttle timer. Always best-effort; a
    // disabled handle is a no-op (see src/bridge/cotProgress.ts).
    let cotPublisher: CotProgressHandle | undefined;
    // WP-2 (c): what the stream loop feeds instead of cotPublisher — buffers
    // the events that arrive before a background-adopted handle exists and
    // replays them into it on adoption (see createCotBubble).
    let cotSink: BufferedSink<AgentStreamEvent> | undefined;
    // The bubble-create promise itself (see the ordering block below). Held at
    // function scope so the finally can guarantee a late-resolving handle —
    // adopted in the BACKGROUND after the 3s budget — still gets finalized:
    // without this a slow create + a trivial (fast) turn would leave the bubble
    // orphaned (created + RUN_STARTED, but nobody ever completes it).
    let bubbleCreate: Promise<CotProgressHandle> | undefined;
    /**
     * BL-48: set to the worktree path once cot.json has been written (both adopt
     * paths share the guard). Also carries the path out to handleOne's outer
     * finally, which is a wider scope than worktreePath's own declaration.
     */
    let cotFileAt: string | undefined;
    /** BL-48: resolves once this turn's cot.json write has settled (or failed). */
    let cotPersistSettled: Promise<unknown> = Promise.resolve();
    /**
     * write-before-DELETE. The ledger delete must not outrun the ledger write —
     * a delete that runs first finds nothing, the write lands after it, and the
     * file is stranded until the next boot sweep. Raced against a short deadline
     * because the write is best-effort and local: a stalled fs must never hold the
     * bubble completion or its cleanup hostage (independent review, rounds 3, 5).
     */
    const cotPersistWriteSettled = (): Promise<unknown> =>
      Promise.race([
        cotPersistSettled.catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, COT_LEDGER_WRITE_GRACE_MS);
          t.unref?.();
        }),
      ]);
    let cotTurnOutcome: "done" | "error" = "done";
    // The RUN_ERROR text that goes with cotTurnOutcome, set at the same two
    // sites, so a bubble adopted only after them (routine for the post-card
    // create, WP-2) still shows the real reason instead of "run failed".
    let cotTurnMessage: string | undefined;
    // WP-8: the turn's task-signal chain (declare → claim), started once
    // state.json is read and run alongside the final card. Every exit path
    // waits for it: the lifecycle writeback reads the claim it records, and
    // so does the next turn's "received" hook (a thread's turns are serialized
    // on handleOne resolving). Never rejects.
    let taskSignalsSettled: Promise<void> | undefined;
    // WP-10: the model-first surface lane (see resolveModelFirstMode) — the
    // reply surfaces' steps, chained in their usual order, running alongside
    // the runner. undefined when this turn awaits each step inline instead.
    // Every exit that reads or finalizes a surface waits for it first. Never
    // rejects: a failed step is logged and the next one still runs.
    let surfaceReady: Promise<void> | undefined;
    let eventWriteChain: Promise<void> = Promise.resolve();
    const chainSurface = (step: () => Promise<unknown>): void => {
      surfaceReady = (surfaceReady ?? Promise.resolve()).then(step).then(
        () => undefined,
        (err: unknown) => {
          console.warn("[bridge.handler] surface lane step failed (continuing):", err);
        },
      );
    };
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      // 批D: coalesced followups share this turn's fate — all handled on
      // success, all released for replay on failure (their content rode this
      // turn's prompt, so a replayed primary re-absorbs them via gap-fill).
      for (const id of [settleMessageId, ...followups.map((f) => f.message_id)]) {
        if (ok || processLivenessRefused) this.deps.client.markHandled?.(id);
        else this.deps.client.markUnhandled?.(id, { replay: !agentRunCompleted });
      }
    };
    let settledThreadId: string | undefined;
    const processingReactionIds = new Set<string>();
    let deferredTypingTimer: ReturnType<typeof setTimeout> | undefined;
    let deferredCardTimer: ReturnType<typeof setTimeout> | undefined;
    const clearDeferredEscalationTimers = (): void => {
      if (deferredTypingTimer) {
        clearTimeout(deferredTypingTimer);
        deferredTypingTimer = undefined;
      }
      if (deferredCardTimer) {
        clearTimeout(deferredCardTimer);
        deferredCardTimer = undefined;
      }
    };
    const addTurnProcessingReaction = async (targetMessageId: string): Promise<void> => {
      if (
        !this.deps.client.addProcessingReaction ||
        !targetMessageId ||
        targetMessageId.startsWith("synthetic-") ||
        processingReactionIds.has(targetMessageId)
      ) {
        return;
      }
      processingReactionIds.add(targetMessageId);
      await this.deps.client.addProcessingReaction(targetMessageId);
    };
    const removeTurnProcessingReactions = async (
      primaryMessageId: string,
      timedPrimary = true,
    ): Promise<void> => {
      if (!this.deps.client.removeProcessingReaction) {
        processingReactionIds.clear();
        return;
      }
      const ids = [...processingReactionIds];
      processingReactionIds.clear();
      for (const id of ids) {
        if (timedPrimary && id === primaryMessageId) {
          await turnPerf.timed("reactionRemoveMs", this.deps.client.removeProcessingReaction(id));
        } else {
          await this.deps.client.removeProcessingReaction(id).catch(() => {});
        }
      }
      // Clear any queued-turn reactions placed on coalesced followups too.
      for (const f of followups) {
        if (f.message_id && f.message_id !== primaryMessageId && !ids.includes(f.message_id)) {
          void this.deps.client.removeProcessingReaction(f.message_id).catch(() => {});
        }
      }
    };
    try {
    // Step 1: parse
    const parsed = parseMessage(event);
    const { messageId, senderOpenId } = parsed;
    // 批F (F1): the session key may diverge from parsed.threadId — a pure
    // top-level p2p message on a sticky-enabled bot keys to `p2p-<chat_id>`
    // so the whole 1:1 conversation is ONE continuous session. Must use the
    // SAME derivation as run()'s queue key / canCoalesceFollowup, or two
    // messages of one session could run concurrently. parsed.threadId keeps
    // the raw Feishu semantics for anything that needs a real message id.
    let threadId = deriveSessionKey(event, this.sessionKeyOptions());
    const stickySession = isSyntheticSessionKey(threadId);
    const botId = this.deps.botConfig?.id;
    // V1 (no bot yaml) has no id — metrics/harvest paths use the same
    // sentinel bucket sessionStore.put() defaults to.
    const metricBotId = botId ?? "v1-default";
    // 批G G4: L2 live-read — needed only by legacy runtime (prompt injection) or
    // the first managed-workspace scaffold in this process. BYO and already-ensured
    // agent workspaces load native AGENTS.md directly and never inject agentMemory.
    let agentMemory = this.deps.agentMemory;
    const isAgentWorkspaceBot = this.deps.conventions.runtime === "agent_workspace";
    const managedWorkspaceValid =
      isAgentWorkspaceBot &&
      this.deps.conventions.byoWorkspace !== true &&
      this.deps.conventions.agentWorkspacePath !== undefined
        ? await this.isManagedWorkspaceStillValid(this.deps.conventions.agentWorkspacePath)
        : false;
    const skipMemoryRead =
      isAgentWorkspaceBot &&
      (this.deps.conventions.byoWorkspace === true || managedWorkspaceValid);
    if (this.deps.agentMemoryPath && !skipMemoryRead) {
      try {
        agentMemory = await fs.readFile(this.deps.agentMemoryPath, "utf8");
      } catch {
        /* keep boot-cached fallback */
      }
    }
    const eventLogId = messageId;
    const eventStartedAt = Date.now();

    // v4 任务派单 root probe (docs/task-handle.md §15.4) — runs FIRST, before
    // any threadId consumer, because a hit REKEYS this turn onto the task
    // card's id. Real-deployment facts driving the shape (2026-07-08):
    //   - a LIVE quote-reply push carries NO root_id at all — parent_id (the
    //     directly-quoted message) is the only signal; gap-fill synthesis
    //     resolves root_id itself, so `root_id ?? parent_id` covers both.
    //   - thread_id can arrive polluted with the root's om_* id (reply-chain
    //     normalization) — only an omt_* value means "already in a topic"
    //     (realTopicThreadId).
    // On a todo hit outside a real topic: the reply surfaces retarget onto
    // the card (taskCardAnchorId) AND the session/claim key becomes the card
    // id — so the first quote-reply @, the card-topic follow-ups, and
    // gap-fill deliveries all converge on ONE session. run()'s queue key
    // already includes parent_id, so the rekeyed turn stays serialized.
    let taskRootInfo: { guid: string; summary: string; topicLink?: string } | undefined;
    let taskCardAnchorId: string | undefined;
    let deferredTaskRootProbe: Promise<import("../lark/messageLookupClient.js").MessageInfo | undefined> | undefined;
    // Task-share lookup supplies source facts only. Recognition must not claim
    // work on the agent's behalf; explicit state declarations retain that API.

    const mainChatQuote = isMainChatQuoteReply(parsed.raw);
    {
      const realTopic = realTopicThreadId(parsed.raw.thread_id);
      const rootCandidate =
        (typeof parsed.raw.root_id === "string" && parsed.raw.root_id ? parsed.raw.root_id : undefined) ??
        (typeof parsed.raw.parent_id === "string" && parsed.raw.parent_id ? parsed.raw.parent_id : undefined);
      if (rootCandidate && this.deps.messageLookup) {
        const probe = this.deps.messageLookup.get(rootCandidate).catch(() => undefined);
        if (realTopic) {
          deferredTaskRootProbe = probe; // already in a real topic: facts only, resolved pre-prompt
        } else {
          const info = await turnPerf.timed("rootProbeMs", probe);
          if (info?.msgType === "todo" && info.content) {
            const todo = parseTodoShareContent(info.content);
            if (todo) {
              const probeThreadId = realTopicThreadId(info.threadId);
              taskRootInfo = {
                guid: todo.taskGuid,
                summary: todo.summaryText,
                topicLink: probeThreadId ? buildTopicDeepLink(parsed.chatId, probeThreadId) : undefined,
              };
              taskCardAnchorId = rootCandidate;
              threadId = rootCandidate; // rekey: session/claim live on the task card
            }
          }
        }
      }
    }
    // For a non-todo main-chat quote-reply, the topic opens on `messageId`
    // (`threadId = messageId`), so an in-topic `/stop` arrives with
    // `root_id = messageId` (run()'s key = messageId, not the quoted root).
    stopKey = queueKey ? (mainChatQuote && !taskCardAnchorId ? threadId : queueKey) : undefined;
    settledThreadId = threadId;
    // Inline leading commands (`/effort <level>`, `/swarm`, `/goal`, or combos
    // in either order): runs AFTER task-card rekeying so thread locks bind to
    // the final canonical `threadId`. Strips command prefixes from `parsed.text`
    // before prompt rendering, transcript write, or rootText capture.
    const leadingCommands = event.larkway_trigger_type == null ? parseLeadingCommands(event) : null;
    let agyMode: AgyMode | null = null;
    if (leadingCommands) {
      const isInlineLobby = isGroupLobbySessionKey(threadId);
      const inlineModel = isInlineLobby
        ? (this.deps.botConfig?.group_lobby?.model ?? this.deps.botConfig?.model)
        : this.deps.botConfig?.model;
      if (leadingCommands.effortCmd && leadingCommands.effortCmd.kind !== "query") {
        const inlineEffortRes = resolveEffortCommand(leadingCommands.effortCmd, {
          backend: this.deps.botConfig?.backend,
          model: inlineModel,
          policy: this.deps.botConfig?.effort_override,
          senderOpenId,
          ownerOpenId: this.deps.botConfig?.owner_open_id,
        });
        if (inlineEffortRes.ok) {
          if (inlineEffortRes.kind === "set") {
            await this.setThreadEffortOverride(threadId, botId, inlineEffortRes.level);
          } else if (inlineEffortRes.kind === "reset") {
            await this.setThreadEffortOverride(threadId, botId, undefined);
          }
        }
      }
      if (leadingCommands.agyMode) {
        const modeRes = resolveAgyModeCommand(leadingCommands, {
          backend: this.deps.botConfig?.backend,
          policy: this.deps.botConfig?.agy_commands,
          senderOpenId,
          ownerOpenId: this.deps.botConfig?.owner_open_id,
          hasPayload: hasLeadingCommandPayload(leadingCommands, event),
        });
        if (modeRes?.ok) {
          agyMode = modeRes.mode;
        }
      }
      if (leadingCommands.effortCmd || agyMode) {
        parsed.text = leadingCommands.prompt;
      }
    }
    const isLobbySession = isGroupLobbySessionKey(threadId);
    const effectiveModel = isLobbySession
      ? (this.deps.botConfig?.group_lobby?.model ?? this.deps.botConfig?.model)
      : this.deps.botConfig?.model;
    const threadEffortOverride = this.getThreadEffortOverride(threadId, botId);
    const configuredDefaultEffort = isLobbySession
      ? (this.deps.botConfig?.group_lobby?.effort ?? this.deps.botConfig?.effort)
      : this.deps.botConfig?.effort;
    const normalizedDefaultEffort = normalizeEffortForBackend(
      configuredDefaultEffort,
      this.deps.botConfig?.backend,
      effectiveModel,
    );
    const effectiveEffort = threadEffortOverride ?? configuredDefaultEffort;
    const effortSource: "thread" | "default" = threadEffortOverride ? "thread" : "default";
    const normalizedEffectiveEffort = normalizeEffortForBackend(
      effectiveEffort,
      this.deps.botConfig?.backend,
      effectiveModel,
    );
    const isNonDefaultEffort =
      Boolean(threadEffortOverride) &&
      normalizedEffectiveEffort !== normalizedDefaultEffort;
    const effortStatusSuffix = buildTurnStatusSuffix({
      nonDefaultEffort: isNonDefaultEffort ? threadEffortOverride : undefined,
      agyMode,
    });
    const effortTailLine = isNonDefaultEffort
      ? formatEffortFinalTailLine(threadEffortOverride!, normalizedDefaultEffort)
      : undefined;
    const agyModeTailLine = agyMode ? formatAgyModeFinalTailLine(agyMode) : undefined;
    // v3.3 adversarial review round 2 (docs/task-handle.md §13.4): capture
    // THIS turn's own receipt timestamp NOW, at turn start — not by re-
    // reading `this.threadReceivedAt` later at writeback/finalize time. A
    // later re-read could already reflect a NEXT inbound event for the same
    // thread (received while this turn was still running — the enqueue-time
    // stamp in run() is independent of this thread's serialized handleOne
    // execution), which would silently anchor this turn's mention at the
    // WRONG (later) receipt. Threaded through to writeback.ts's
    // lastTurnMentionsAt so the handoff-break anchor is turn-start, not
    // turn-completion + a getTask round-trip — see turnReceivedAt below.
    const turnReceivedAt = this.threadReceivedAt.get(threadId);
    // Serialize event-log writes off the hot path: intermediate "received" /
    // "running" entries run asynchronously in order and are drained before the
    // terminal "completed" / "failed" record (and in handleOne's finally block)
    // so dashboard diagnostics never stall runner startup or card delivery.
    const recordEvent = (patch: Omit<RuntimeEventPatch, "id">, opts?: { sync?: boolean }): Promise<void> => {
      if (!this.deps.recordRuntimeEvent) return Promise.resolve();
      const recorder = this.deps.recordRuntimeEvent;
      const run = eventWriteChain.then(async () => {
        try {
          await recorder({ id: eventLogId, ...patch });
        } catch (err) {
          console.warn("[bridge.handler] recordRuntimeEvent failed (continuing):", err);
        }
      });
      eventWriteChain = run;
      return opts?.sync ? run : Promise.resolve();
    };
    const recordPerf = async (sample: PerfSample) => {
      if (!this.deps.recordPerfSample) return;
      try {
        await this.deps.recordPerfSample(sample);
      } catch (err) {
        console.warn("[bridge.handler] recordPerfSample failed (continuing):", err);
      }
    };
    // Set right before this turn's terminal event record (completed / failed),
    // so a late side-lane write (the roster diagnostic below) can't reopen it.
    let turnTerminalRecorded = false;

    // PRB-6/§11.3 live roster: peer @ targets resolved to their same-app-scope
    // open_id (the static config id may be cross-scope). WP-2 (b): the lookup
    // starts here and runs alongside the reaction + card round trips instead
    // of in front of the prompt. Only a FULL prompt renders <peer-bots>, so a
    // full turn awaits it just before rendering; a delta turn never waits on
    // it before the runner — the handoff @ targets settle it after the run.
    // Best-effort as before: any failure keeps the static config ids.
    const staticPeers = this.deps.peers;
    const rosterLookup: RosterLookupInfo = {};
    let rosterTask: Promise<PeerBot[]> | undefined;
    // One lookup, mapped onto the static peers. Never rejects: a failure — a
    // synchronous throw from an injected resolver included (the type allows a
    // non-async one) — yields `fallback`, as does a lookup that found nothing.
    let lookUpPeers:
      | ((info: RosterLookupInfo, opts: { fallback: PeerBot[]; record: boolean }) => Promise<PeerBot[]>)
      | undefined;
    if (staticPeers?.length && this.deps.resolveLiveRoster) {
      const resolveLiveRoster = this.deps.resolveLiveRoster;
      const recordRosterDiagnostic = async (reason: string): Promise<void> => {
        // `settled` covers a turn released before any terminal record (an
        // early abort): a "running" write would make it look live again.
        if (turnTerminalRecorded || settled) {
          console.info(`[bridge.handler] peer roster resolved after turn end: ${reason}`);
          return;
        }
        await recordEvent({ status: "running", appendPath: "peer roster", reason });
      };
      lookUpPeers = (info, { fallback, record }) => {
        let lookup: Promise<LiveBotRoster | null>;
        try {
          lookup = resolveLiveRoster(parsed.chatId, info);
        } catch (err) {
          lookup = Promise.reject(err);
        }
        return lookup
          .then(async (liveRoster) => {
            if (!liveRoster) {
              if (record) {
                await recordRosterDiagnostic(
                  "live-roster resolve returned nothing; kept static <peer-bots> open_ids " +
                    "(may be cross-app-scope / undeliverable).",
                );
              }
              return fallback;
            }
            const { peers: remappedPeers, remapped, unresolved } = remapPeersToLiveRoster(
              staticPeers,
              liveRoster,
            );
            if (record && (remapped.length > 0 || unresolved.length > 0)) {
              await recordRosterDiagnostic(
                `live-roster resolve: remapped [${remapped.join(", ") || "none"}] to ` +
                  `same-app-scope open_id; unresolved (kept static config id, may not be ` +
                  `deliverable) [${unresolved.join(", ") || "none"}].`,
              );
            }
            return remappedPeers;
          })
          .catch((err: unknown) => {
            console.warn("[bridge.handler] live-roster resolve failed (using static peers):", err);
            return fallback;
          });
      };
      rosterTask = lookUpPeers(rosterLookup, { fallback: staticPeers, record: true }).then((peers) => {
        // A resolver that only reports once it settles (the contract allows
        // it) still gets recorded here, if the sample is not written yet.
        if (rosterLookup.cache) turnPerf.preRunner.rosterCache = rosterLookup.cache;
        return peers;
      });
      // The cached resolver sets `cache` synchronously, on the call. Record it
      // now: on a delta turn nothing waits for the lookup, and one slower than
      // the whole turn (a cold miss, up to lark-cli's timeout) would otherwise
      // land after the perf sample was written, without its miss.
      if (rosterLookup.cache) turnPerf.preRunner.rosterCache = rosterLookup.cache;
    } else {
      turnPerf.preRunner.rosterCache = "skip";
    }

    // WP-10: does this turn start its runner first? A "continuation" is a
    // follow-up in a topic this bot already has a session for, whose reply
    // does not open a topic (replyInThread below stays false: a thread reply
    // not retargeted onto a task card). The session store is only peeked
    // when the flag is on.
    const modelFirstMode = resolveModelFirstMode();
    const modelFirst =
      modelFirstMode === "all" ||
      (modelFirstMode === "continuation" &&
        typeof parsed.raw.root_id === "string" &&
        parsed.raw.root_id.length > 0 &&
        !mainChatQuote &&
        !taskCardAnchorId &&
        this.deps.sessionStore.get(threadId, botId) !== undefined);
    if (modelFirst) turnPerf.preRunner.modelFirst = true;

    const triggerType =
      typeof parsed.raw.root_id === "string" && parsed.raw.root_id && !mainChatQuote
        ? "thread_reply"
        : "mention";
    await recordEvent({
      botId,
      botName: this.deps.botConfig?.name,
      messageId,
      threadId,
      chatId: parsed.chatId,
      senderId: senderOpenId,
      triggerType,
      textPreview: parsed.text.slice(0, 120),
      status: "received",
      receivedAt: new Date(this.perfEnqueueAt.get(event) ?? eventStartedAt).toISOString(),
      effectiveEffort: normalizedEffectiveEffort,
      effortSource,
      ...(agyMode ? { agyMode } : {}),
      statusPath: ["已收到"],
      reason: "已进入 bridge，准备创建处理卡片。",
    });
    let explicitlyMentionedBot =
      isExplicitBotMentionEvent(parsed.raw, this.deps.botConfig?.bot_open_id) ||
      followups.some((f) => isExplicitBotMentionEvent(f, this.deps.botConfig?.bot_open_id));
    const isSilentTriage =
      parsed.raw.larkway_silent_triage === true && !messageId.startsWith("om_");
    // Explicit @bot in a group lobby pops the 1-floor streaming placeholder
    // card immediately at t=0; unmentioned ambient messages and silent-triage
    // wakes start with visual presence deferred (no Typing reaction flicker,
    // no placeholder card) until promoted by an explicit @bot steer, sustained
    // substantive work, or real speech — EXCEPT in solo 1-human + 1-bot groups
    // (or when `group_lobby.defer_surface: false`), where every message is
    // unambiguously addressed to this bot.
    let deferLobbySurface = (isLobbySession && !explicitlyMentionedBot) || isSilentTriage;
    if (deferLobbySurface && isLobbySession && !isSilentTriage) {
      const deferConfig = this.deps.botConfig?.group_lobby?.defer_surface;
      if (deferConfig === false) {
        deferLobbySurface = false;
      } else if (deferConfig !== true && this.deps.client.getChatMemberCounts) {
        const counts = await this.deps.client.getChatMemberCounts(parsed.chatId).catch(() => null);
        if (counts && counts.userCount <= 1 && counts.botCount <= 1) {
          deferLobbySurface = false;
        }
      }
    }
    let promotedByExplicitMention = false;
    let surfaceStarted = !deferLobbySurface;

    // WP-0: the ⏳ reaction add / removal on the pre-runner path, timed for the
    // perf sample (the error-path removal further down is not pre-runner).
    // Since WP-3 both calls return before their round trip (ChannelClient
    // logs its duration), so these time only the call itself.
    if (!deferLobbySurface && !messageId.startsWith("synthetic-")) {
      processingReactionIds.add(messageId);
      if (this.deps.client.addProcessingReaction) {
        const reactionAdded = turnPerf.timed("reactionAddMs", this.deps.client.addProcessingReaction(messageId));
        // WP-10: the model-first lane's first step (its removal must follow).
        if (modelFirst) chainSurface(() => reactionAdded);
        else await reactionAdded;
      }
    }
    const removeProcessingReactionPreRunner = (timedPrimary = true): Promise<void> =>
      removeTurnProcessingReactions(messageId, timedPrimary);

    // 批D: make each coalesced followup visible in the runtime event log (Web
    // UI "why didn't my message get its own reply" debugging) — best-effort,
    // same contract as recordEvent above.
    for (const f of followups) {
      if (!this.deps.recordRuntimeEvent) break;
      try {
        await this.deps.recordRuntimeEvent({
          id: f.message_id,
          botId,
          botName: this.deps.botConfig?.name,
          messageId: f.message_id,
          threadId,
          chatId: parsed.chatId,
          senderId: typeof f.sender_id === "string" ? f.sender_id : undefined,
          triggerType,
          status: "received",
          receivedAt: new Date(this.perfEnqueueAt.get(event) ?? eventStartedAt).toISOString(),
          statusPath: ["已收到", "合并进同轮"],
          reason: `排队期间到达,已合并进 ${messageId} 的同一轮处理。`,
        });
      } catch (err) {
        console.warn("[bridge.handler] recordRuntimeEvent (coalesced followup) failed (continuing):", err);
      }
    }

    // Task-handle mechanical writeback (docs/task-handle.md §5.1) — best-effort,
    // never throws into the main dispatch. botId absent (V1/no-yaml) → no-op,
    // since TaskHandleStore is always per-bot.
    const invokeTaskHandleLifecycle = async (
      fields: Omit<TaskHandleLifecyclePatch, "botId" | "threadId">,
    ): Promise<void> => {
      if (!this.deps.taskHandleLifecycle || !botId) return;
      try {
        await this.deps.taskHandleLifecycle({ botId, threadId, ...fields });
      } catch (err) {
        console.warn("[bridge.handler] taskHandleLifecycle hook failed (continuing):", err);
      }
    };
    // "received": fires on every turn for this thread (new or continuation) so
    // a previously-completed claimed task auto-reopens before the agent starts
    // working on it again (docs/task-handle.md §4 step 4).
    await turnPerf.timed("receivedHookMs", invokeTaskHandleLifecycle({ status: "received" }));

    // Step 2: session lookup — determines is_new_thread.
    const existing = this.deps.sessionStore.get(threadId, botId);
    const isNewThread = existing === undefined;

    // 批F (F2): session-reseed decision. A reseed keeps the session RECORD
    // (createdTs/rootText/chatId survive via the existing-record write-back
    // branch) and the session DIRECTORY (summary.md/transcript.md continue in
    // place), but starts a FRESH backend session this turn: no resume, full
    // prompt, plus a <session-reseed> seed block (summary + transcript tail).
    // Two triggers:
    //   - history-limit: the session has accumulated `sessionReseedTurns`
    //     turns — resume replay / in-context history has grown past the point
    //     where dragging all of it beats a seeded fresh start.
    //   - idle-gap (sticky p2p sessions only): the 1:1 conversation went
    //     quiet for p2pStickyIdleMs — a fresh topic is very likely; seed with
    //     the summary instead of resuming a huge stale context. Topic (group)
    //     sessions deliberately have NO idle trigger: resuming a days-old
    //     topic with full context is a feature, not a bug.
    const reseedTurnsLimit = isLobbySession
      ? (this.deps.botConfig?.group_lobby?.reseed_turns ??
        this.deps.botConfig?.sessionReseedTurns ??
        DEFAULT_SESSION_RESEED_TURNS)
      : (this.deps.botConfig?.sessionReseedTurns ?? DEFAULT_SESSION_RESEED_TURNS);
    const reseedCharsLimit =
      this.deps.botConfig?.sessionReseedChars ?? DEFAULT_SESSION_RESEED_CHARS;
    const stickyIdleMs = this.deps.botConfig?.p2pStickyIdleMs ?? DEFAULT_P2P_STICKY_IDLE_MS;
    let reseedReason: FreshStartReason | undefined;
    // Adversarial-review fix: reseed is agent_workspace-only. The seed corpus
    // (summary.md/transcript.md via ensureSessionArtifacts + the answer
    // append) only exists there — a legacy-runtime reseed would silently drop
    // all context at turn 60 with a structurally empty seed and a dead
    // transcript pointer.
    const reseedEligible = this.deps.conventions.runtime === "agent_workspace";
    if (existing?.needsFreshStart) {
      // 批H H1: a prior turn condemned this thread's backend session
      // (poison-reset / ghost-purge marker; sessionId already cleared). This
      // fires on BOTH runtimes — the fresh start is mandatory either way;
      // only the SEED is agent_workspace-gated (legacy has no corpus, its
      // explicit degradation is a seedless fresh start = the old behavior).
      reseedReason = existing.needsFreshStart.reason;
    } else if (reseedEligible && existing?.sessionId) {
      if (reseedTurnsLimit > 0 && (existing.turnCount ?? 0) >= reseedTurnsLimit) {
        reseedReason = "history-limit";
      } else if (reseedCharsLimit > 0 && (existing.approxChars ?? 0) >= reseedCharsLimit) {
        // 批H H2: volume trigger — same seeded fresh start, same reason label
        // (the event log below records which signal tripped).
        reseedReason = "history-limit";
      } else if (
        stickySession &&
        stickyIdleMs > 0 &&
        Date.now() - existing.lastActiveTs > stickyIdleMs
      ) {
        reseedReason = "idle-gap";
      }
    }
    // `let`: the ghost-purge retry (Step 4c catch) flips this mid-loop for
    // its seeded second attempt (批H H1).
    let forceFreshSession = reseedReason !== undefined;

    // 批G G1 (P1): bounded pre-reseed warning window — the audited failure
    // was "summary 督促时机错位" (the only nudge arrived ON the reseed turn,
    // after the old context was gone). Mechanical trigger, prompt renders one
    // line; compliance is measured at the NEXT reseed (metric event below).
    const reseedWarning =
      !forceFreshSession &&
      reseedEligible &&
      !!existing?.sessionId &&
      ((reseedTurnsLimit > 0 &&
        (existing.turnCount ?? 0) >= reseedTurnsLimit - RESEED_WARNING_WINDOW_TURNS) ||
        (reseedCharsLimit > 0 &&
          (existing.approxChars ?? 0) >= reseedCharsLimit * RESEED_WARNING_CHARS_RATIO));
    if (reseedWarning) {
      this.deps.recordMemoryMetric?.({
        type: "reseed-warning",
        at: Date.now(),
        botId: metricBotId,
        threadId,
      });
    }

    // Step 3: create "thinking" card — get handle.
    // Top-level @bot (no root_id) and main-chat quote-replies (parent_id set,
    // no omt_* topic yet, not retargeted onto a todo card): pass
    // reply_in_thread=true to open a Feishu topic anchored on the user's
    // message. In-topic replies pass false.
    const isTopLevel =
      !(typeof parsed.raw.root_id === "string" && parsed.raw.root_id) ||
      (mainChatQuote && !taskCardAnchorId);
    let replyInThread = isTopLevel;
    // The message id every reply surface (card/cardkit/post fallback) anchors
    // on. Default: the triggering message itself. A v4 任务派单 probe hit
    // (dispatch-site block above) retargets it onto the task-share card.
    let replyAnchorId = messageId;
    if (taskCardAnchorId) {
      replyInThread = true; // open/join the work topic ON the task card
      replyAnchorId = taskCardAnchorId;
    } else if (parsed.raw.larkway_trigger_type === "topic_dispatch") {
      replyInThread = true; // open/join the special-topic session on anchor_message_id
    } else if (isLobbySession) {
      replyInThread = false; // group lobby replies stay directly in the main group stream
    }
    const prototypeConfig = this.deps.botConfig?.response_surface_prototype;
    const cardKitAvailable = isResponseSurfaceCardKitAvailable(
      prototypeConfig,
      { chatId: parsed.chatId, threadId },
      { cardKitClientAvailable: !!this.deps.cardKitClient },
    );
    let card: import("../lark/card.js").CardHandle | undefined;
    let cardKitProgress: CardKitProgressHandle | undefined;
    let cardKitRecord: CardKitFile | undefined;
    let cardKitStartFailed = false;
    let legacyCardStartFailed = false;
    let legacyCardStartFailureReason: string | undefined;
    let startFailurePostFallbackSent = false;
    // Display names of the peers whose handoff mirror post this turn already
    // sent (filled as each goes out); failure surfaces name them.
    const handoffsSentTo: string[] = [];
    const startCardOrDefer = async (): Promise<void> => {
      if (!cardKitAvailable) {
        try {
          card = await turnPerf.timed(
            "legacyCardMs",
            this.deps.cardRenderer.start(replyAnchorId, { replyInThread, threadId }),
          );
          await recordEvent({
            status: "running",
            startedAt: new Date().toISOString(),
            appendPath: "已创建卡片",
            reason: "已交给本地 Agent 处理。",
          });
        } catch (err) {
          legacyCardStartFailed = true;
          legacyCardStartFailureReason = String(err);
          console.error("[bridge.handler] Failed to start card for thread", threadId, err);
          await recordEvent({
            status: "running",
            startedAt: new Date().toISOString(),
            appendPath: "卡片创建失败，继续执行",
            reason: "卡片创建失败，但 bridge 会继续启动本地 Agent。",
          });
          // Without a card we can still run Claude, but operator won't see output.
          // Proceed — sessionStore still needs updating.
        } finally {
          await removeProcessingReactionPreRunner();
        }
      } else {
        await recordEvent({
          status: "running",
          startedAt: new Date().toISOString(),
          appendPath: "延迟创建卡片",
          reason: "CardKit response surface is available; legacy card is reserved for fallback.",
        });
      }
    };
    // WP-10: next in the model-first lane, still ahead of the setup below; a
    // failure there then finds this card to finalize, as it would inline.
    // On group lobby turns, defer card creation until the agent commits to
    // speaking (or finalize without `suppress_reply: true`), preventing empty
    // or withdrawn placeholder cards on silent/reaction-only turns.
    if (!deferLobbySurface) {
      if (modelFirst) chainSurface(startCardOrDefer);
      else await startCardOrDefer();
    }

    try {
      // Step 4a: build conventions (per-thread worktreePath)
      const { conventions } = this.deps;
      const isAgentWorkspace = conventions.runtime === "agent_workspace";
      if (isAgentWorkspace) {
        if (
          !conventions.agentWorkspacePath ||
          !conventions.workspaceSessionsDir ||
          !conventions.workspaceReposPath
        ) {
          throw new Error("agent_workspace runtime requires workspace path conventions");
        }
      }
      const worktreePath = isAgentWorkspace
        ? path.join(conventions.workspaceSessionsDir!, threadId)
        : path.join(conventions.worktreesDir, threadId);
      const runCwd = isAgentWorkspace
        ? conventions.agentWorkspacePath!
        : worktreePath;

      // 批F (F2) / 批H (H1): build the <session-reseed> seed material via the
      // SHARED fresh-start seed builder (agent/sessionArtifacts.ts) — the one
      // builder all three 换血 paths use. Best-effort reads; the fresh start
      // itself happens regardless. Source order: live session dir first, the
      // knowledge repo's harvest file when the dir was GC-reclaimed
      // (record.harvestedAt is the mechanical flag — 原则 2's "结构性空种子"
      // fix). Legacy runtime: explicit degradation — no seed corpus exists,
      // the fresh start proceeds seedless (old behavior, unchanged).
      let sessionReseed:
        | {
            reason: FreshStartReason | "configuration-change";
            summaryExcerpt?: string;
            transcriptTail?: string;
            transcriptPath: string;
          }
        | undefined;
      if (forceFreshSession && reseedReason && isAgentWorkspace) {
        let harvestFallbackPath: string | undefined;
        if (existing?.harvestedAt) {
          try {
            harvestFallbackPath = await findSessionHarvest(metricBotId, threadId, this.deps.botConfig?.sharedKnowledge === true);
          } catch {
            /* unsafe path segment — no fallback */
          }
        }
        const seed = await buildFreshStartSeed({
          sessionPath: worktreePath,
          harvestPath: harvestFallbackPath,
        });
        sessionReseed = { reason: reseedReason, ...seed };
        // 批G G1 (P1) compliance metric: was there a REAL agent-authored
        // summary at handover time? This is the number the pre-reseed
        // warning window is judged by (原则 6).
        this.deps.recordMemoryMetric?.({
          type: "reseed",
          at: Date.now(),
          botId: metricBotId,
          threadId,
          reason: reseedReason,
          summaryWasPlaceholder: seed.summaryExcerpt === undefined,
        });
        await recordEvent({
          status: "running",
          appendPath: "session 换血",
          reason:
            `原因=${reseedReason}(turns=${existing?.turnCount ?? 0}, approxChars=${existing?.approxChars ?? 0});` +
            `本轮弃用旧后端 session,注入种子后全新开始(session 目录与任务记录不变;` +
            `种子来源=${seed.transcriptPath})。`,
        });
      } else if (forceFreshSession && reseedReason) {
        // Legacy runtime fresh start (marker-driven): seedless by design.
        await recordEvent({
          status: "running",
          appendPath: "session 换血(legacy,无种子)",
          reason: `原因=${reseedReason};legacy runtime 无 session 语料,直接全新开始。`,
        });
      }

      // A1 (perf plan §3): create the CardKit placeholder card before the
      // prewarm work — but ONLY for agent_workspace runtime. This is
      // deliberately gated, not unconditional:
      //
      //   agent_workspace: prewarm below is millisecond local fs work (no
      //     bridge-managed worktree), so creating the card first is a pure
      //     win — the operator sees the placeholder as early as possible.
      //
      //   legacy: BLOCKER (found in verification) — writeCardKitFile's own
      //     mkdir-recursive would pre-materialize worktreePath as a plain
      //     (non-git) directory BEFORE the BL-8 existence/health probe further
      //     below runs. That either (a) gets misdetected as a migrated/
      //     corrupted worktree and rm -rf'd — destroying the crash-recovery
      //     cardkit.json we just wrote — or (b) gets accepted as an already-
      //     healthy worktree and PERMANENTLY skips `git worktree add`,
      //     leaving the agent operating inside a bare non-git directory.
      //     Legacy runtime is exactly where A1's savings would matter most
      //     (real git fetch / pnpm install prewarm) but is also the one
      //     runtime where the reorder is unsafe — so legacy keeps the
      //     baseline ordering (card created once the worktree definitely
      //     exists, see the second call site below, after ensureStateFile).
      let cardKitRecordWrite: Promise<void> = Promise.resolve();
      const updateCardKitRecord = async (patch: Partial<CardKitFile>): Promise<void> => {
        if (!cardKitRecord) return;
        cardKitRecord = {
          ...cardKitRecord,
          ...patch,
          updatedAt: new Date().toISOString(),
        };
        const record = cardKitRecord;
        cardKitRecordWrite = cardKitRecordWrite
          .catch(() => {})
          .then(() => writeCardKitFile(worktreePath, record));
        await cardKitRecordWrite;
      };
      const updateCardKitLiveMetrics = (
        metrics: CardKitLiveMetrics & { sequence: number },
      ): void => {
        const { sequence, ...live } = metrics;
        void updateCardKitRecord({ sequence, live }).catch((err) => {
          console.warn("[bridge.handler] write CardKit live metrics failed:", err);
        });
      };

      // COT (方案 B) surface resolution — shared by the CardKit panel (below)
      // and the bubble (further down). "bubble" (default) uses the message_cot
      // side channel; "card" (experimental) folds reasoning into the answer
      // card's collapsible panel.
      // COT (方案 B) surface resolution: default is "off" (single clean result
      // card in both topics and main chat). Group lobby turns also always stay
      // single-card ("一楼搞定") with zero COT bubble in the main stream.
      const cotDetail = isLobbySession
        ? "off"
        : (this.deps.botConfig?.cot ?? (this.deps.cotClient ? "brief" : "off"));
      const cotSurface = this.deps.botConfig?.cotSurface ?? "bubble";
      const cotCardOption =
        cotDetail !== "off" && cotSurface === "card"
          ? { detail: cotDetail as "brief" | "detailed" }
          : undefined;

      // COT (思维链) bubble — 方案 B default surface (cotSurface="bubble"; the
      // experimental "card" folds reasoning into the panel via `cot` above).
      // Extracted to a closure because its position relative to the answer card
      // depends on whether this is the FIRST turn of a NEW topic:
      //   - existing topic (later turns): create the bubble BEFORE the card so
      //     the reasoning bubble lands first in the timeline (competitor parity).
      //   - new topic (first @): the Feishu topic does not exist until the
      //     card's reply CREATES it — a bubble made now would anchor to the bare
      //     group message and land OUTSIDE the topic (real-machine bug). So for
      //     a new topic we DEFER the bubble to after the card; by then the
      //     trigger message is inside the topic and the bubble anchors like
      //     every later turn. A first-turn bubble slightly below the card is the
      //     correct trade here (users want "bubble inside the topic" over "on top").
      // Created ONCE per turn (before the retry loop). Bypass rule preserved:
      // createCotProgressHandle never throws. The pre-card create is awaited
      // (the bubble must land before the card) but raced against a 3s budget
      // (worst case = hung GET + two-tier create, each 8s-bounded) — past it,
      // proceed and adopt the handle in the background. WP-2 (c): the post-card
      // create is never awaited at all — nothing visible depends on it, so it
      // stays off the runner's critical path. Either way a background-adopted
      // handle gets the events that arrived before it (cotSink replays them)
      // and the finally's anti-orphan finalize completes a late handle.
      // `originMessageId` is the message_cot anchor. Its POSITION in the topic
      // decides where the bubble lands (control-var experiment, cot-write-probe
      // §F/F2): origin = the topic ROOT (首楼, pos=-1) → the bubble quote-replies
      // at the GROUP top level (thread_id=None); origin = an IN-topic message
      // (pos≥0) → the bubble inherits its thread and lands INSIDE the topic. So
      // callers pass an in-topic message id whenever they have one.
      const createCotBubble = async (
        originMessageId: string,
        opts: { awaitCreate: boolean },
      ): Promise<void> => {
        if (!(this.deps.cotClient && cotDetail !== "off" && cotSurface === "bubble")) return;
        if (bubbleCreate) return; // once per turn
        // A model-first turn made the sink before its runner started (WP-10).
        const sink = cotSink ?? createCotEventBuffer();
        cotSink = sink;
        bubbleCreate = createCotProgressHandle({
          cotClient: this.deps.cotClient,
          detail: cotDetail,
          runId: messageId,
          scope: threadId,
          inputPreview: parsed.text,
          target: {
            chatId: parsed.chatId,
            // omt_* only (see realTopicThreadId): passing a reply-chain om_*
            // id as receive_id_type=thread_id anchored the COT bubble onto a
            // stray thread on the TRIGGER message (2026-07-08 dogfood).
            threadId: realTopicThreadId(parsed.raw.thread_id),
            originMessageId,
          },
        });
        // BL-48: persist the bubble's ref so a crash before finalize can't
        // leave it spinning `Working` forever (see cotFile.ts). Runs on BOTH
        // adopt paths below, once, and never affects the turn on failure.
        const persistBubbleRef = async (handle: CotProgressHandle): Promise<void> => {
          const ref = handle.bubbleRef;
          if (!ref || cotFileAt) return;
          cotFileAt = worktreePath;
          try {
            await writeCotFile(worktreePath, {
              cotId: ref.cotId,
              messageId: ref.messageId,
              botId: this.deps.botConfig?.id ?? "",
              chatId: parsed.chatId,
              threadId,
              createdAt: new Date().toISOString(),
            });
          } catch (err) {
            console.warn("[larkway] cot.json write failed (bubble reconcile degraded):", err);
          }
        };

        const adopt = (handle: CotProgressHandle): Promise<void> => {
          cotPublisher = handle;
          turnPerf.preRunner.cotChannel = handle.channel;
          // Replays, in order, whatever the runner emitted before the handle
          // existed; from here on events pass straight through.
          sink.attach(handle);
          return persistBubbleRef(handle);
        };
        // Captured (not fire-and-forget): the finally's finalize+delete chain
        // waits on it, so on the slow-create path the ledger write can no longer
        // land AFTER its own delete and strand an orphan pointing at a bubble
        // that was already completed (independent review 2026-07-28).
        if (!opts.awaitCreate) {
          // Adopt in the background once it resolves (never throws; the
          // finally guarantees it's finalized).
          cotPersistSettled = bubbleCreate.then(adopt);
          return;
        }

        const cotStartedAt = Date.now();
        const raced = await Promise.race([
          bubbleCreate.then((handle) => ({ ready: true as const, handle })),
          new Promise<{ ready: false }>((resolve) => {
            const t = setTimeout(
              () => resolve({ ready: false }),
              this.deps.cotBubbleCreateBudgetMs ?? COT_BUBBLE_CREATE_BUDGET_MS,
            );
            t.unref?.();
          }),
        ]);
        turnPerf.addMs("cotMs", Date.now() - cotStartedAt);
        // Slow create — proceed now and adopt in the background.
        cotPersistSettled = raced.ready ? adopt(raced.handle) : bubbleCreate.then(adopt);
      };

      // Existing session → bubble BEFORE the card, anchored on the TRIGGER
      // message — but only when anchoring there actually puts the bubble where
      // the conversation lives:
      //   - trigger verifiably IN-topic (omt_*): a follow-up inside an existing
      //     topic is an in-topic message (pos≥0) → bubble lands in the topic
      //     (verified in prod).
      //   - no task-card anchor (plain inline conversation, no topic): the
      //     trigger IS the conversation surface → pre-card anchoring keeps the
      //     bubble first in the timeline, as before.
      // The remaining case — session keyed to a task CARD but trigger OUTSIDE
      // its work topic — must NOT early-create: the v4 任务派单 flow invites
      // exactly that shape (user re-@s by quote-replying the card from the
      // main chat), and anchoring on that trigger dropped the reasoning bubble
      // at the group top level, outside the work topic where the answer card
      // goes (real-machine screenshot 2026-07-10). Those turns fall through to
      // the post-card site below and anchor on the in-topic answer card.
      const triggerInTopic = realTopicThreadId(parsed.raw.thread_id) !== undefined;
      // BL-49 round-4: a SYNTHETIC turn (stall nudge / task-comment relay) has no
      // real trigger message in the topic — `raw.message_id` is a fabricated
      // `synthetic-…` string and `raw.thread_id` carries the session key (an
      // `om_` root id), not an `omt_`. `parsed.messageId` therefore resolves to
      // `reply_anchor_message_id` = the topic ROOT, and anchoring the bubble
      // there is exactly the pos=-1 case that quote-replies at GROUP TOP LEVEL
      // (see createCotBubble's probe note). Real-machine 2026-07-27: every
      // leaked 「任务已完成」 bubble in the group main stream came from a stall
      // nudge. The root IS the right anchor for the turn's REPLY (main.ts's
      // reply_anchor_message_id fix) and the wrong one for the bubble — the
      // earlier fix simply had no reason to consider the bubble. Defer these
      // turns to the post-card site, which anchors on the in-topic answer card,
      // the same treatment a brand-new topic already gets.
      const triggerIsRealMessage =
        typeof parsed.raw.message_id === "string" && parsed.raw.message_id.startsWith("om_");
      const preCardBubble =
        !deferLobbySurface &&
        !isNewThread &&
        triggerIsRealMessage &&
        (triggerInTopic || (!taskCardAnchorId && !mainChatQuote));
      // WP-10: a model-first turn makes it in its surface lane, right before
      // the card (chainCardStep below). Its runner may emit before either
      // bubble exists, so the sink that holds those events is made now, ahead
      // of every lane step that could create the bubble and adopt it.
      if (preCardBubble && !modelFirst) {
        await createCotBubble(messageId, { awaitCreate: true });
      }
      if (modelFirst && this.deps.cotClient && cotDetail !== "off" && cotSurface === "bubble") {
        cotSink = createCotEventBuffer();
      }

      // CardKit response surface: default main surface when the transport and
      // rollout gates are available. It streams bounded progress into a
      // thinking area during execution, then replaces the card entity with a
      // clean final answer + interaction surface. Any failure here falls back
      // to the legacy visible card path before the agent starts. Extracted to
      // a closure so the two runtime-specific call sites (see above) don't
      // duplicate ~90 lines of identical create/fallback logic.
      const createCardKitPlaceholder = async (): Promise<void> => {
        if (!card && cardKitAvailable && this.deps.cardKitClient) {
          const cardCreateStartedAt = Date.now();
          try {
            cardKitProgress = await createCardKitProgressHandle({
              cardKitClient: this.deps.cardKitClient,
              replyToMessageId: replyAnchorId,
              replyInThread,
              facts: {
                botId: this.deps.botConfig?.id ?? "v1-default",
                threadId,
                triggerMessageId: settleMessageId,
              },
              initialStatusText: "努力回答中...",
              ...(effortStatusSuffix ? { statusSuffix: effortStatusSuffix } : {}),
              cot: cotCardOption,
              onCotPanelCreated: (elementId) => {
                // Persist the reasoning panel's element id (cardkitFile's
                // reserved `thinking` slot) so a crash-recovery reconcile knows
                // the panel exists. Best-effort; shallow-merge keeps footer/final.
                void updateCardKitRecord({
                  elements: {
                    ...(cardKitRecord?.elements ?? {
                      footer: { elementId: "footer_md" },
                      final: { elementId: "final_md" },
                    }),
                    thinking: { elementId },
                  },
                }).catch(() => {});
              },
              onSequenceCommitted: async (sequence) => {
                // A call that commits after the turn settled the record — a
                // finalize-failure salvage call still running past its budget,
                // alongside the fallback card — must not turn it back into
                // "streaming" (a restart would reconcile the card again) or
                // rewrite a record already deleted.
                if (cardKitRecord?.status === "finalized" || cardKitRecord?.status === "fallback_visible") return;
                await updateCardKitRecord({ status: "streaming", sequence });
              },
              onLiveMetricsChanged: updateCardKitLiveMetrics,
              finalFailureSalvageBudgetMs: this.deps.cardKitSalvageBudgetMs,
            });
            turnPerf.noteCardCreate(cardKitProgress.createTimings, Date.now() - cardCreateStartedAt);
            cardKitRecord = {
              surface: "cardkit_stream",
              status: "message_sent",
              cardId: cardKitProgress.cardId,
              messageId: cardKitProgress.messageId,
              replyToMessageId: replyAnchorId,
              chatId: parsed.chatId,
              threadId,
              botId: this.deps.botConfig?.id ?? "",
              larkCliProfile: this.deps.larkCliProfile,
              replyInThread,
              idempotencyKey: cardKitProgress.idempotencyKey,
              sequence: cardKitProgress.sequence,
              live: cardKitProgress.liveMetrics,
              elements: {
                footer: { elementId: "footer_md" },
                final: { elementId: "final_md" },
              },
              lastVisibleFallbackMessageId: null,
              retryCount: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            await writeCardKitFile(worktreePath, cardKitRecord);
            await removeProcessingReactionPreRunner();
            await recordEvent({
              status: "running",
              startedAt: new Date().toISOString(),
              appendPath: "已创建 CardKit 流式卡片",
              reason: "response surface 使用 CardKit 作为本轮主回复面。",
            });
          } catch (err) {
            turnPerf.noteCardCreate(undefined, Date.now() - cardCreateStartedAt);
            const existingMessageId = cardKitReplyConversionMessageId(err);
            if (existingMessageId) {
              card = this.deps.cardRenderer.handleFor(existingMessageId);
              await removeProcessingReactionPreRunner();
              await recordEvent({
                status: "running",
                startedAt: new Date().toISOString(),
                appendPath: "已收编 CardKit 占位卡",
                reason: "CardKit idConvert 失败但占位卡已发出，bridge 复用同一张卡做可见兜底。",
              });
            } else {
              cardKitStartFailed = true;
              console.warn("[bridge.handler] create CardKit progress surface failed; using card fallback:", err);
            }
          }
        }

        if (!card && cardKitStartFailed) {
          try {
            card = await turnPerf.timed(
              "legacyCardMs",
              this.deps.cardRenderer.start(replyAnchorId, { replyInThread, threadId }),
            );
            await removeProcessingReactionPreRunner();
            await recordEvent({
              status: "running",
              startedAt: new Date().toISOString(),
              appendPath: "CardKit 失败，已创建卡片",
              reason: "CardKit 主面创建失败，bridge 使用可见卡片兜底。",
            });
          } catch (err) {
            console.error(
              "[bridge.handler] visible card fallback start failed after primary surface start failure:",
              err,
            );
            const postFallback = await createOnlyPostFallback({
              postClient: this.deps.postClient,
              replyToMessageId: replyAnchorId,
              replyInThread,
              botId: this.deps.botConfig?.id ?? "v1-default",
              threadId,
              triggerMessageId: settleMessageId,
              finalText: "CardKit 主回复面创建失败, legacy 可见卡片兜底也创建失败。",
              failureReason: String(err),
              title: "Larkway fallback",
              logPrefix: "[bridge.handler]",
            });
            if (postFallback) startFailurePostFallbackSent = true;
            await removeProcessingReactionPreRunner();
            await recordEvent({
              status: "running",
              startedAt: new Date().toISOString(),
              appendPath: "卡片兜底失败，已尝试 post 兜底",
              reason: String(err),
            });
          }
        }
      };

      // WP-10: a model-first turn chains, at each runtime's card site below,
      // what the flag-off turn awaits there — the pre-card bubble of an
      // existing session, then the card. Same sites as inline, so a setup
      // step that throws after one still finds its card to finalize.
      const chainCardStep = (): void =>
        chainSurface(async () => {
          if (preCardBubble) await createCotBubble(messageId, { awaitCreate: true });
          await createCardKitPlaceholder();
        });

      if (isAgentWorkspace && !deferLobbySurface) {
        // A1 early path: safe (see rationale above) — no bridge-managed
        // worktree to race against.
        if (modelFirst) chainCardStep();
        else await createCardKitPlaceholder();
      }

      // Provisioning decision tree (unified — no read/write split):
      //
      //   hasRepo (repoCachePath defined, i.e. bot.repos[0] exists)
      //     → ensure primary base clone (ensureRepoClone: clone-if-missing / noop)
      //       → git fetch primary base
      //       → buildWorktree (hasRepo && !readOnly):
      //           true  → first-turn: git worktree add per-thread branch (V1 byte-identical)
      //           false → plain scratch dir(read_only bot:仓库路径已 warm,agent 通过 prompt 知道位置)
      //       → extra repos (repos[1..]): ensureRepoClone + fetch each
      //   !hasRepo
      //     → repo-less agent: plain scratch dir (no git)
      //
      // All bots are treated uniformly. Whether to read/write is the agent's call
      // based on the token scope — the bridge does NOT model read vs write.
      const hasRepo = !isAgentWorkspace && !!conventions.repoCachePath;
      // buildWorktree: 只有 hasRepo 且非 read_only 时才创建 per-thread git worktree。
      // read_only bot 有 repo cache 但不需要独立 branch,用 scratch 目录即可。
      const buildWorktree = hasRepo && !conventions.readOnly;
      const extraRepos = conventions.extraRepoPaths ?? [];

      if (isAgentWorkspace && !conventions.byoWorkspace) {
        const wsPath = conventions.agentWorkspacePath!;
        if (managedWorkspaceValid) {
          await fs.mkdir(worktreePath, { recursive: true });
        } else {
          let inflight = this.ensuringWorkspaces.get(wsPath);
          if (!inflight) {
            inflight = (async () => {
              await ensureAgentWorkspace({
                agentId: botId ?? "v1-default",
                workspacePath: wsPath,
                reposPath: conventions.workspaceReposPath!,
                sessionPath: worktreePath,
                bot: {
                  name: this.deps.botConfig?.name ?? "Larkway Agent",
                  description: this.deps.botConfig?.description ?? "Local agent served through Larkway.",
                  gitlab_token_env: this.deps.botConfig?.git_token_env ?? this.deps.botConfig?.gitlab_token_env,
                },
                agentMemory,
                repos: [
                  ...(conventions.defaultProjectSlug
                    ? [
                        {
                          slug: conventions.defaultProjectSlug,
                          branch: conventions.defaultBranch,
                          url: conventions.primaryRepoUrl,
                          suggestedPath: conventions.repoCachePath ?? conventions.workspaceReposPath!,
                        },
                      ]
                    : []),
                  ...extraRepos.map((repo) => ({
                    slug: repo.slug,
                    url: repo.url,
                    suggestedPath: repo.cachePath,
                  })),
                ],
              });
              await this.recordEnsuredWorkspace(wsPath);
            })().finally(() => {
              if (this.ensuringWorkspaces.get(wsPath) === inflight) {
                this.ensuringWorkspaces.delete(wsPath);
              }
            });
            this.ensuringWorkspaces.set(wsPath, inflight);
          }
          await inflight;
          await fs.mkdir(worktreePath, { recursive: true });
        }
      }

      // Step 4a-i: ensure primary cache clone exists.
      // ensureRepoClone errors are fatal (no local clone + no url = operator
      // config error; fail loudly so the operator sees the card failure).
      if (hasRepo) {
        // Fatal: missing base + no url → throw (surfaced as failure card).
        await ensureRepoClone(
          conventions.repoCachePath!,
          conventions.primaryRepoUrl,
          this.deps.gitlabToken,
          conventions.defaultProjectSlug ?? "primary",
        );
      }

      // Step 4a-ii: ensure the per-thread dir exists (and is git-healthy for worktrees).
      //
      // BL-8: migration from another machine can leave per-thread dirs whose
      // `.git` file points to a dead path on the old host. `pathExists` returns
      // true for such dirs, but any subsequent `git` command fails with "fatal:
      // not a git repository". We detect this early and rebuild the worktree so
      // the operator's next @ is handled cleanly instead of crashing.
      //
      // Moved ahead of the primary fetch (was Step 4a-i) so A4 below can
      // decide fetch await-vs-background from the real "do we need `git
      // worktree add` THIS turn" signal — this check only stats/probes
      // worktreePath itself, it never depends on the fetch having run.
      let worktreeExists = await pathExists(worktreePath);
      if (worktreeExists && buildWorktree) {
        // Probe git health: `git -C <wt> rev-parse --git-dir` exits 0 iff the
        // .git pointer is resolvable. A broken (migrated) worktree exits non-zero.
        const healthy = await isWorktreeGitHealthy(worktreePath);
        if (!healthy) {
          console.warn(
            `[bridge.handler] worktree ${worktreePath} exists but git health check failed — ` +
              "removing stale dir and rebuilding (BL-8: migrated worktree with dead .git pointer)",
          );
          try {
            await fs.rm(worktreePath, { recursive: true, force: true });
          } catch (rmErr) {
            console.warn("[bridge.handler] failed to remove stale worktree (will attempt rebuild anyway):", rmErr);
          }
          worktreeExists = false; // fall through to the worktree-add branch below
        }
      }

      // A4 (perf plan §3, legacy runtime only — agent_workspace has no bridge
      // -managed worktree/fetch at all): a FIRST turn is about to branch off
      // origin/<defaultBranch> via `git worktree add` below — it MUST see a
      // fresh fetch first, or the new branch silently bases off a stale
      // snapshot (a correctness regression, not just perf). A CONTINUATION
      // turn (worktree already exists + healthy) doesn't consume the fetch
      // result at all this turn — keeping the shared cache warm can run in
      // the background without making the operator wait on it.
      const needsWorktreeAdd = buildWorktree && !worktreeExists;
      if (hasRepo) {
        if (needsWorktreeAdd) {
          try {
            await execGit(conventions.repoCachePath!, ["fetch", "origin", "--quiet"]);
          } catch (err) {
            console.warn("[bridge.handler] primary repo fetch failed (continuing):", err);
          }
        } else {
          // Fire-and-forget: continuation turn doesn't wait on this fetch.
          // Swallow-warn only — never let a rejected background fetch surface
          // as an unhandled rejection.
          //
          // Known limitation (recorded, not fixed — low-probability/
          // acceptable per perf plan review): if two turns for the SAME
          // thread land close together (e.g. a fast human double-@), both
          // could each kick off their own background `git fetch` into the
          // same shared repoCachePath, racing each other. `git fetch` is
          // itself safe to run concurrently against the same repo (worst
          // case: one process's fetch is redundant with the other's), so
          // this cannot corrupt the cache — it's just a wasted duplicate
          // network call, not a correctness bug.
          void execGit(conventions.repoCachePath!, ["fetch", "origin", "--quiet"]).catch(
            (err: unknown) => {
              console.warn(
                "[bridge.handler] background primary repo fetch failed (continuing):",
                err,
              );
            },
          );
        }
      }

      // Step 4a-i-b: keep extra repo caches warm (clone-if-missing + fetch),
      // in parallel (A4) — these are never the base `git worktree add`
      // branches off of, so per-repo latency here was always pure waiting,
      // never a correctness dependency. We do NOT reset --hard on the base:
      // it is a shared bare-ish clone and resetting it can interfere if the
      // agent already branched from it. The agent's per-thread worktree is
      // the place to branch; the base is only used as the source for
      // `git worktree add` and `git fetch`.
      await Promise.all(
        (isAgentWorkspace ? [] : extraRepos).map(async (repo) => {
          // Fatal per extra repo: same rationale as primary.
          await ensureRepoClone(repo.cachePath, repo.url, this.deps.gitlabToken, repo.slug);
          try {
            await execGit(repo.cachePath, ["fetch", "origin", "--quiet"]);
          } catch (err) {
            console.warn(
              `[bridge.handler] extra repo ${repo.slug} fetch failed (continuing):`,
              err,
            );
          }
        }),
      );

      if (!worktreeExists) {
        if (buildWorktree) {
          // Derive a safe branch name: strip om_ prefix, keep first 16 chars.
          // V2 multi-bot: include bot id segment so two bots working on the
          // same thread (each in their own worktree) don't collide on the
          // shared repo's branch namespace (live A E2E hit this: Lee-QA tried
          // to git-worktree-add a branch already created by activity-frontend).
          // V1 write-bot behavior: byte-identical branch naming + worktree-add.
          const slug = threadId.replace(/^om_/, "").slice(0, 16);
          const botSegment = this.deps.botConfig?.id ? `${this.deps.botConfig.id}/` : "";
          const branchName = `larkway/${botSegment}${slug}`;
          try {
            await execGit(conventions.repoCachePath!, [
              "worktree",
              "add",
              worktreePath,
              "-b",
              branchName,
              `origin/${conventions.defaultBranch}`,
            ]);
            console.log(
              `[bridge.handler] created worktree ${worktreePath} on branch ${branchName}`,
            );
          } catch (err) {
            if (!/already exists/i.test(String(err))) throw err;
            // Branch survived an earlier worktree cleanup or external prune:
            // prune stale admin entries and reattach the existing branch so
            // prior commits are preserved instead of failing with exit 255.
            await execGit(conventions.repoCachePath!, ["worktree", "prune"]).catch(() => undefined);
            await execGit(conventions.repoCachePath!, ["worktree", "add", worktreePath, branchName]);
            console.log(
              `[bridge.handler] reattached worktree ${worktreePath} on existing branch ${branchName}`,
            );
          }
        } else {
          // Repo-less agent 或 read_only bot:普通 scratch 目录(无 git branch)。
          // Agent 写 .larkway/state.json 到这里来更新卡片。
          // read_only bot:仓库 cache 已 warm,agent 通过 prompt 知道 repoCachePath 位置。
          await fs.mkdir(worktreePath, { recursive: true });
          if (conventions.readOnly && conventions.repoCachePath) {
            console.log(
              `[bridge.handler] created scratch dir ${worktreePath} (read_only bot: repo read-only at ${conventions.repoCachePath}, no worktree)`
            );
          } else {
            console.log(
              `[bridge.handler] created scratch dir ${worktreePath} (bot has no repos)`
            );
          }
        }
      }

      // 批D: coalesced followups ride the prompt as extra <user-message>
      // lines AND the transcript entry below. Parsed here (not in run()'s
      // drain) so a parse quirk degrades to "text missing from this turn" +
      // the warn parseMessage itself logs, never a dropped turn —
      // canCoalesceFollowup already vetted each of these as parseable plain
      // text when it admitted them.
      const queuedFollowups = followups.map((f) => {
        const p = parseMessage(f);
        return { senderOpenId: p.senderOpenId, text: p.text };
      });

      // V0.3 workspace runtime: persist only the trigger facts for this Feishu
      // topic turn. The Agent owns any reading/summarizing of broader context.
      if (isAgentWorkspace) {
        await ensureSessionArtifacts({
          sessionPath: worktreePath,
          parsed,
          isNewThread: existing === undefined,
          larkCliProfile: this.deps.larkCliProfile,
          queuedFollowups,
        });
      }

      taskCardProgress = process.env["LARKWAY_PROGRESS_REPLIES"] === "off" ? undefined : new TaskCardProgress({
        stateFile: path.join(worktreePath, ".larkway", "state.json"), messageId,
      });

      // Legacy worktrees retain their generated permission file. Managed and
      // BYO workspaces inherit native configuration without bridge writes.
      if (!isAgentWorkspace) {
        try {
          await writeWorktreeSettings(worktreePath, {
            allowExtra: this.deps.permissionsAllowExtra,
          });
        } catch (err) {
          console.warn("[bridge.handler] writeWorktreeSettings failed (continuing):", err);
        }
      }

      // Step 4a-v: ensure .larkway/state.json exists with initial state
      //   (does NOT overwrite — bot may have already updated it on a prior run).
      try {
        await ensureStateFile(worktreePath);
      } catch (err) {
        console.warn("[bridge.handler] ensureStateFile failed (continuing):", err);
      }

      if (!isAgentWorkspace) {
        // Legacy runtime: baseline ordering — the worktree definitely exists
        // (built above) before the card is created. See the A1 rationale at
        // the other call site for why legacy does NOT get the early-card path.
        // (WP-10: model-first chains its pre-card bubble here too, with the
        // card — the bubble's cot.json lands in the same worktree.)
        if (modelFirst) chainCardStep();
        else await createCardKitPlaceholder();
      }

      // Step 4a-v-bis: persist a card.json handle so boot reconcile can
      //   finalize this card if the bridge crashes before card.finalize().
      //   Gated on a live card handle. Best-effort: a write failure must not
      //   abort the turn.
      const writeCardLedger = async (): Promise<void> => {
        if (card) {
          try {
            await writeCardFile(worktreePath, {
              messageId: card.messageId,
              chatId: parsed.chatId,
              threadId,
              botId: this.deps.botConfig?.id ?? "",
              replyInThread,
              createdAt: new Date().toISOString(),
            });
          } catch (err) {
            console.warn("[bridge.handler] writeCardFile failed (continuing):", err);
          }
        }
      };
      // WP-10: model-first — next in the lane, after the card it records.
      if (modelFirst) chainSurface(writeCardLedger);
      else await writeCardLedger();

      // Step 4a-vi: pre-install node_modules in the worktree (best-effort).
      //   Without this the bot trips on `Cannot find module 'ts-node/register'`
      //   when running `pnpm dev:local` because git worktree skips the
      //   gitignored node_modules dirs. Try `--offline --frozen-lockfile`
      //   first (uses the warm pnpm store, ~30s); fall back to a normal
      //   install on failure (lockfile drift / missing tarball / etc.).
      //   Bot still has SKILL guidance to run install if this is skipped,
      //   so failures here just shift the cost into the agent's stage 1.
      //
      //   read_only bot 或 repo-less agent(scratch 目录)不跑 pnpm install:
      //   scratch 目录没有 package.json,安装毫无意义且会报错。
      if (buildWorktree) {
        try {
          await ensureNodeModules(worktreePath);
        } catch (err) {
          console.warn("[bridge.handler] ensureNodeModules failed (continuing):", err);
        }
      }

      // Pre-run snapshot of state.json's updated_at. Used at finalize to detect
      // whether the bot actually rewrote state.json THIS turn. If it didn't, the
      // file's last_message / card_title / status are stale leftovers from a
      // prior turn and MUST be ignored — otherwise every turn re-renders the
      // bot's previous reply ("回复被重置成重复内容" bug).
      const preRunUpdatedAt = (await readStateFile(worktreePath))?.updated_at;

      // A2 (perf plan): mechanical mtime-change fact computation for
      // agent_workspace bots — replaces the every-turn "起手先读 index.md…"
      // ceremony line (now first-turn-only, see renderAgentWorkspaceBlock)
      // with a neutral fact only when a watched workspace file actually
      // changed. Baseline persists per-session (worktreePath IS the session
      // dir for agent_workspace). Best-effort: a failure here must never
      // block the turn — it only means a change goes unreported this turn.
      //
      // Known limitation (recorded, not fixed — low-probability/acceptable
      // per perf plan review): the baseline file lives inside worktreePath,
      // which Housekeeping GC can rm -rf after a long idle period (same
      // lifecycle as summary.md/transcript.md). If that happens mid-topic,
      // the next turn re-seeds every watched file's baseline from scratch
      // (computeMtimeFacts treats them as "first ever seen") and silently
      // reports zero facts for that one turn, even if files changed earlier
      // in the (GC'd) session history — it self-heals from the next real
      // change onward, so this is a one-turn blind window, not a permanent one.
      let mtimeFacts: string[] = [];
      // 批G G8: the re-arm baseline — persisted only after a SUCCESSFUL
      // finalize (a failed turn must not consume an informational signal).
      let mtimeAdvance: { baselinePath: string; baseline: MtimeBaseline } | undefined;
      if (isAgentWorkspace) {
        const mtimeBaselinePath = path.join(worktreePath, ".larkway", "mtime-baseline.json");
        try {
          const previousBaseline = await readMtimeBaseline(mtimeBaselinePath);
          const { facts, baseline, advancedBaseline } = await computeMtimeFacts(
            conventions.agentWorkspacePath!,
            previousBaseline,
          );
          mtimeFacts = facts;
          await writeMtimeBaseline(mtimeBaselinePath, baseline);
          if (advancedBaseline) {
            mtimeAdvance = { baselinePath: mtimeBaselinePath, baseline: advancedBaseline };
          }
        } catch (err) {
          console.warn("[bridge.handler] mtime fact computation failed (continuing):", err);
        }
      }

      // 批G P1 (R1/G6): org knowledge repo — ensure (per-process cached, ~free
      // after the first turn). Host-level and runtime-independent (a legacy
      // bot can append inbox notes too). Best-effort — the knowledge layer
      // must never block the conversation path.
      //
      // Deliberately NO turn-start snapshot commit (adversarial-review fix):
      // with up to MAX_CONCURRENT threads per bot sharing one repo, a start
      // commit's `add -A` swept SIBLING turns' in-progress writes — their own
      // end-of-turn commit then found a clean tree and their card showed no
      // knowledge line at all (worst on maintenance turns, whose diffstat IS
      // the deliverable). One commit point (turn end) halves the sweep
      // windows; the cost is that a turn's diffstat may also carry leftovers
      // from a crashed earlier turn — over-attribution beats invisibility,
      // and inbox lines carry their own [agent] tags. Documented in
      // docs/knowledge-base.md.
      let knowledgeDir: string | undefined;
      let knowledgeGitReady = false;
      try {
        if (this.deps.botConfig?.sharedKnowledge === true) {
          const ensured = await ensureKnowledgeRepo(resolveKnowledgeDir());
          knowledgeDir = ensured.knowledgeDir;
          knowledgeGitReady = ensured.gitReady;
        }
      } catch (err) {
        console.warn("[bridge.handler] knowledge repo unavailable (continuing):", err);
      }
      // 批G G6: turn-boundary mtime snapshot of the per-agent memory files —
      // the mechanical "本轮修改了…" card-tail evidence (原则 4).
      let memoryMtimeSnapshot: MemoryMtimeSnapshot | undefined;
      if (isAgentWorkspace && conventions.agentWorkspacePath) {
        memoryMtimeSnapshot = await snapshotMemoryMtimes(conventions.agentWorkspacePath);
      }

      // Deferred bubble create — every turn that did NOT early-create above
      // (new topic's first turn; task-card turn triggered from outside its
      // work topic): NOW create the bubble, anchored on the ANSWER CARD's
      // message. Anchoring on the trigger would quote-reply at the group top
      // level (topic root pos=-1 / out-of-topic message, cot-write-probe §F).
      // The card we just sent replied reply_in_thread, so it is an in-topic
      // message (pos≥0) whose thread the bubble inherits → the bubble lands
      // INSIDE the topic (probe §F2). Fall back to the trigger message if no
      // card id is available (both surfaces failed) — origin=首楼 lands at the
      // top level but is still usable; never block the turn. createCotBubble's
      // once-per-turn guard makes this a no-op when the early site already ran.
      // WP-2 (c): not awaited — the card is already out, so nothing visible
      // is ordered behind this bubble; the runner starts right away and the
      // handle is adopted (with any buffered events) when the create lands.
      const createDeferredBubble = (): void => {
        const anchorMessageId = cardKitProgress?.messageId ?? card?.messageId ?? messageId;
        void createCotBubble(anchorMessageId, { awaitCreate: false });
      };

      // WP-10: what the stream loop and the idle notice feed instead of the
      // card handles. Not model-first: attached now, so it passes straight
      // through to whichever handle is live. Model-first: it holds the
      // runner's early events (bounded, answer text coalesced, never dropped)
      // until the lane below has the card, then replays them in order.
      const surface = new BufferedSurface({
        handle: (ev) => {
          if (cardKitProgress) cardKitProgress.handle(ev);
          else if (card) card.handle(ev);
        },
        markIdleWaiting: (silentMs, idleOpts) => cardKitProgress?.markIdleWaiting(silentMs, idleOpts),
        clearIdleWaiting: () => cardKitProgress?.clearIdleWaiting(),
        setRuntimeNotice: (notice) => cardKitProgress?.setRuntimeNotice?.(notice),
      });
      let lobbySurfaceCommitPromise: Promise<void> | undefined;
      const commitLobbySurface = (opts?: { force?: boolean; reason?: string }): Promise<void> => {
        if (lobbySurfaceCommitPromise) return lobbySurfaceCommitPromise;
        if (surfaceStarted) return Promise.resolve();
        if (!deferLobbySurface && !opts?.force && !promotedByExplicitMention) {
          return Promise.resolve();
        }
        surfaceStarted = true;
        clearDeferredEscalationTimers();
        lobbySurfaceCommitPromise = (async () => {
          if (!opts?.force && !promotedByExplicitMention) {
            const liveState = await readStateFile(worktreePath).catch(() => null);
            if (
              !promotedByExplicitMention &&
              liveState?.updated_at != null &&
              liveState.updated_at !== preRunUpdatedAt &&
              liveState.suppress_reply === true &&
              !(liveState.topic_dispatches && liveState.topic_dispatches.length > 0)
            ) {
              surfaceStarted = false;
              lobbySurfaceCommitPromise = undefined;
              return;
            }
          }
          if (opts?.reason) {
            await recordEvent({
              status: "running",
              appendPath: opts.reason,
              reason: opts.reason,
            });
          }
          await startCardOrDefer();
          if (card) await writeCardLedger();
          await createCardKitPlaceholder();
          surface.attach();
        })().catch((err: unknown) => {
          console.warn("[bridge.handler] deferred lobby surface start failed:", err);
        });
        return lobbySurfaceCommitPromise;
      };
      let latestTaskCardProgress = "";
      let latestPlanProgress = "";
      let latestSwarmProgress = "";
      let pendingSteerWaitCount = 0;
      let latestSubagentHeartbeat = "";
      let lastSubagentHeartbeatAtMs = 0;
      const subagentHeartbeatThrottleMs = this.deps.subagentHeartbeatThrottleMs ?? 30_000;
      const syncRuntimeFooterNotice = (): void => {
        if (!surfaceStarted) return;
        const lines: string[] = [];
        if (latestSubagentHeartbeat && !latestSwarmProgress) {
          lines.push(latestSubagentHeartbeat);
        }
        if (pendingSteerWaitCount > 0) {
          lines.push(
            `💬 已收到 ${pendingSteerWaitCount} 条追聊，待当前步骤/子任务边界自动并入（立即中止可发 /stop）`,
          );
        }
        surface.setRuntimeNotice(lines.length > 0 ? lines.join("\n") : undefined);
      };
      const emitCombinedProgress = (): void => {
        const includeToolPlan =
          latestPlanProgress.length > 0 &&
          (taskCardProgress?.latestPlanSteps.length ?? 0) === 0;
        const parts = [
          latestTaskCardProgress,
          ...(includeToolPlan ? [latestPlanProgress] : []),
          latestSwarmProgress,
        ].filter((p) => p.length > 0);
        if (parts.length === 0) return;
        if (deferLobbySurface && !isSilentTriage) void commitLobbySurface();
        surface.handle({ type: "progress_snapshot", text: parts.join("\n\n"), raw: null });
      };
      taskCardProgress?.start((text) => {
        latestTaskCardProgress = text.trim();
        if (!isLobbySession && parsed.raw.chat_type === "group") {
          const boardSummary = taskCardProgress?.latestBoardSummary.trim();
          if (boardSummary) {
            this.deps.statusBoard?.updateTopicProgress(threadId, {
              progressSummary: boardSummary,
            });
          }
        }
        emitCombinedProgress();
      });
      if (!deferLobbySurface) {
        if (!modelFirst) {
          surface.attach();
          createDeferredBubble();
        } else {
          // The lane's last steps, behind the card and its ledger (chained at
          // their inline sites above): the post-card bubble, then the card
          // takes over from the buffer.
          chainSurface(async () => createDeferredBubble());
          chainSurface(async () => surface.attach());
        }
      }

      // Step 4b–4f: spawn + stream + finalize, with one stale-session retry.
      // `currentExisting` may be reset to undefined on retry (ghost session cleared).
      let currentExisting = existing;
      const priorLifecycleBeforeTurn: SessionLifecycle | undefined = existing?.lifecycle;
      let resolvedFeishuTopicId: string | undefined =
        realTopicThreadId(parsed.raw.thread_id) ?? existing?.feishuThreadId;
      let resolvedTopicLink: string | undefined =
        existing?.topicLink ??
        (resolvedFeishuTopicId
          ? buildTopicDeepLink(parsed.chatId, resolvedFeishuTopicId)
          : undefined);
      if (
        isLobbySession &&
        !explicitlyMentionedBot &&
        !isSilentTriage &&
        Boolean(this.deps.botConfig?.group_lobby?.chats?.includes(parsed.chatId))
      ) {
        this.deps.ambientFeedback?.noteProactiveTurnStarted({
          chatId: parsed.chatId,
          triggerMessageId: messageId,
          triggerSenderId: senderOpenId,
          text: parsed.text,
        });
      }
      if (!isLobbySession && parsed.raw.chat_type === "group") {
        this.deps.statusBoard?.noteTopicProcessing({
          chatId: parsed.chatId,
          threadId,
          title: deriveTopicDisplayTitle({
            declaredTitle: existing?.title,
            rootText: existing?.rootText,
            fallbackText: parsed.text,
            threadId,
          }),
          ...(resolvedTopicLink ? { topicLink: resolvedTopicLink } : {}),
        });
        if (
          this.deps.statusBoard?.isEnabledForChat(parsed.chatId) &&
          currentExisting !== undefined &&
          currentExisting.sessionId &&
          currentExisting.lifecycle !== "processing"
        ) {
          const priorLife = currentExisting.lifecycle;
          const processingRec = {
            ...currentExisting,
            lifecycle: "processing" as const,
            lastActiveTs: Date.now(),
          };
          await this.deps.sessionStore
            .put(processingRec)
            .then(() => {
              turnStartPriorLifecycle = priorLife;
              turnStartProcessingRecord = processingRec;
            })
            .catch((err) => {
              console.warn(
                "[bridge.handler] turn-start processing lifecycle write failed (continuing):",
                err,
              );
            });
          currentExisting = processingRec;
        }
      }
      let attempt = 0;
      // WP-10: a /stop that came while a stale-session retry waited for the
      // lane — the retry's runner is stopped as soon as it starts.
      let stopRequestedBeforeRetry = false;

      while (true) {
        attempt++;
        // WP-10: only the first attempt runs ahead of the surfaces; a
        // stale-session retry starts once they are up. The first attempt's
        // kill hook is gone by now and the retry's is not registered yet, so
        // a /stop meanwhile is held for the retry's runner.
        if (attempt > 1 && surfaceReady) {
          if (stopKey) {
            this.activeTurnStops.set(stopKey, () => {
              stopRequestedBeforeRetry = true;
            });
          }
          await surfaceReady;
        }

        // Step 4b: render prompt — isNewThread reflects current attempt's state.
        const backend = this.deps.botConfig?.backend ?? "claude";
        const workspaceMoved = currentExisting?.workspacePath !== undefined &&
          currentExisting.workspacePath !== runCwd;
        const backendChanged = currentExisting?.backend !== undefined &&
          currentExisting.backend !== backend;
        const incompatibleSession = workspaceMoved || backendChanged;
        if (incompatibleSession && isAgentWorkspace) {
          // Configuration changes cannot resume the old native conversation.
          // Carry available bridge artifacts forward without writing to the old
          // project, including when managed/BYO session locations differ.
          const previousSessionPath = workspaceMoved && currentExisting?.workspacePath
            ? path.join(currentExisting.workspacePath === resolveAgentWorkspacePath(metricBotId)
              ? path.join(currentExisting.workspacePath, "sessions")
              : resolveAgentHomeSessionsDir(metricBotId), threadId)
            : worktreePath;
          const harvestPath = currentExisting?.harvestedAt
            ? await findSessionHarvest(metricBotId, threadId, this.deps.botConfig?.sharedKnowledge === true)
            : undefined;
          let seed = await buildFreshStartSeed({ sessionPath: previousSessionPath, harvestPath });
          if (!seed.summaryExcerpt && !seed.transcriptTail && previousSessionPath !== worktreePath) {
            seed = await buildFreshStartSeed({ sessionPath: worktreePath });
          }
          sessionReseed = { reason: "configuration-change", ...seed };
        }
        // Decide lifecycle BEFORE rendering. A new backend conversation must
        // never receive a continuation-only prompt, even if its Feishu topic
        // and artifacts are retained.
        const currentIsNewThread = !currentExisting?.sessionId || incompatibleSession;
        const promptMode = this.deps.botConfig?.promptMode ?? (isAgentWorkspace ? "delta" : "full");

        // v4 任务派单 — deferred in-thread probe (see the dispatch-site
        // comment): resolve it here, where the <task-root> facts are consumed.
        // The topic already exists (we're inside it), so the deep link comes
        // straight from the event's own thread_id — no dependency on the
        // (possibly pre-topic, cached) probe result's threadId field.
        // WP-10: a model-first turn waits for it within a budget, and not at
        // all when this bot has no task-claim hook — then only the prompt's
        // <task-root> facts would use it. A late answer still fills the lookup
        // cache for the next turn. main.ts wires the hook for every bot with
        // an id, so there a root not yet in the lookup cache (the bot's first
        // look at this topic since boot) costs one lookup ahead of the runner,
        // at most the budget; a cached root costs none.
        const taskRootProbe = !modelFirst
          ? deferredTaskRootProbe
          : deferredTaskRootProbe && this.deps.taskHandleClaim && botId
            ? Promise.race([
                deferredTaskRootProbe,
                new Promise<undefined>((resolve) => {
                  const t = setTimeout(
                    () => resolve(undefined),
                    this.deps.modelFirstRootProbeBudgetMs ?? MODEL_FIRST_ROOT_PROBE_BUDGET_MS,
                  );
                  t.unref?.();
                }),
              ])
            : undefined;
        if (taskRootProbe) {
          const info = await turnPerf.timed("rootProbeMs", taskRootProbe);
          if (info?.msgType === "todo" && info.content) {
            const todo = parseTodoShareContent(info.content);
            if (todo) {
              // omt_* only on BOTH sources (realTopicThreadId + the probe's
              // own threadId field) — a thread/open link built from an om_*
              // id is dead on click (2026-07-08 dogfood).
              const rawThreadId = realTopicThreadId(parsed.raw.thread_id);
              const probeThreadId = realTopicThreadId(info.threadId);
              taskRootInfo = {
                guid: todo.taskGuid,
                summary: todo.summaryText,
                topicLink: rawThreadId
                  ? buildTopicDeepLink(parsed.chatId, rawThreadId)
                  : probeThreadId
                    ? buildTopicDeepLink(parsed.chatId, probeThreadId)
                    : undefined,
              };
            }
          }
        }
        // v4 任务派单: the topic may have JUST been created by this turn's own
        // card (quote-reply retarget path above) — re-probe the root once for
        // the fresh omt_* id so the <task-root> fact can carry the topic deep
        // link the agent pastes into its claim comment. Best-effort.
        if (taskRootInfo && !taskRootInfo.topicLink && replyAnchorId !== messageId && this.deps.messageLookup) {
          // WP-10: that card is in the model-first lane — wait for it here.
          if (surfaceReady) await surfaceReady;
          const refreshed = await this.deps.messageLookup.get(replyAnchorId, { refresh: true }).catch(() => undefined);
          const refreshedThreadId = realTopicThreadId(refreshed?.threadId);
          if (refreshedThreadId) {
            taskRootInfo.topicLink = buildTopicDeepLink(parsed.chatId, refreshedThreadId);
          }
        }
        // Resolve and cache the topic's Feishu `omt_*` deep link in parallel
        // with `runner.run()` whenever a parent `group_lobby` turn is waiting
        // (`topicDispatchLinkWaiters`), keeping the WP-10 model-first pre-runner
        // path completely unblocked (zero serial round trips before `run()`).
        let topicLinkProbePromise: Promise<void> | undefined;
        if (
          !isLobbySession &&
          parsed.raw.chat_type === "group" &&
          (this.topicDispatchLinkWaiters.has(settleMessageId) ||
            this.deps.statusBoard?.isEnabledForChat(parsed.chatId) === true)
        ) {
          topicLinkProbePromise = (async () => {
            if (!resolvedTopicLink && replyInThread && this.deps.messageLookup) {
              if (surfaceReady) await surfaceReady;
              const refreshed = await this.deps.messageLookup.get(replyAnchorId, { refresh: true }).catch(() => undefined);
              const omt = realTopicThreadId(refreshed?.threadId);
              if (omt) {
                resolvedFeishuTopicId = omt;
                resolvedTopicLink = buildTopicDeepLink(parsed.chatId, omt);
              } else if (refreshed?.messageLink) {
                resolvedTopicLink = refreshed.messageLink;
              }
              if (resolvedTopicLink) {
                this.deps.statusBoard?.updateTopicProgress(threadId, {
                  topicLink: resolvedTopicLink,
                });
              }
            }
            const pendingWaiter = this.topicDispatchLinkWaiters.get(settleMessageId);
            if (pendingWaiter) {
              this.topicDispatchLinkWaiters.delete(settleMessageId);
              pendingWaiter(resolvedTopicLink);
            }
          })();
        }

        // 批G P1 (R2): the knowledge map only renders inside the workspace
        // block of FULL prompts — delta turns (批E's slim path) must not pay
        // its readdir/read cost every turn for a string the renderer drops.
        // Computed in-loop because the ghost-purge retry flips a delta turn
        // into a full fresh-start prompt.
        const rendersFullPrompt =
          currentIsNewThread ||
          forceFreshSession ||
          promptMode !== "delta";
        // PRB-6/§11.3: <peer-bots> (full prompts only) carries the live
        // same-app-scope ids so a handoff @ actually wakes the peer. See
        // rosterTask (WP-2 (b)): started at turn start, awaited here only by a
        // full prompt; a delta turn renders without it.
        // WP-10: model-first waits only for an answer served from the cache;
        // a cold lookup keeps running (it fills the cache) while this prompt
        // renders the static ids, and the handoff @ below still waits for it.
        let effectivePeers = this.deps.peers;
        if (
          rosterTask &&
          rendersFullPrompt &&
          (!modelFirst || rosterLookup.cache === "hit" || rosterLookup.cache === "stale")
        ) {
          effectivePeers = await turnPerf.timed("rosterMs", rosterTask);
        }
        // WP-2 (f): the session's native history already holds the last
        // <runtime-warnings> block it was sent; a delta prompt repeats it only
        // when the list changed since (or this process never delivered it).
        const runtimeWarnings = this.runtimeWarnings();
        const runtimeWarningsKey = BridgeHandler.runtimeWarningsFingerprint(runtimeWarnings);
        const runtimeWarningsChanged =
          rendersFullPrompt || this.runtimeWarningsSent.get(threadId) !== runtimeWarningsKey;
        // A delta prompt without the block is the steady state, so an absent
        // block cannot tell the agent that a warning still in its history was
        // resolved. Say so once when the list is empty and changed — which
        // after a restart (the map starts empty) is every session's first turn.
        const runtimeWarningsCleared = !rendersFullPrompt && runtimeWarnings.length === 0 && runtimeWarningsChanged;
        let knowledgeMap: string | undefined;
        if (knowledgeDir && rendersFullPrompt) {
          try {
            knowledgeMap = await knowledgeMapSummary(knowledgeDir);
          } catch {
            /* map is optional — never blocks the turn */
          }
        }

        const taskHandleTasklistGuid = this.deps.botConfig?.taskHandle?.tasklistGuid;
        const taskHandleClaimed = this.deps.taskHandleClaimedLookup?.(threadId) ?? false;
        const taskHandleCandidates = this.deps.taskHandleCandidatesLookup?.() ?? [];
        if (rendersFullPrompt) {
          this.taskCandidatesSent.delete(threadId);
        }
        const taskCandidatesKey = BridgeHandler.taskCandidatesFingerprint(
          taskHandleTasklistGuid,
          taskHandleClaimed,
          taskHandleCandidates,
        );
        const taskHandleCandidatesChanged =
          rendersFullPrompt || this.taskCandidatesSent.get(threadId) !== taskCandidatesKey;
        const taskCandidatesEmitted =
          !taskRootInfo &&
          Boolean(taskHandleTasklistGuid) &&
          !taskHandleClaimed &&
          taskHandleCandidates.length > 0 &&
          taskHandleCandidatesChanged;

        const lobbySummaryNudge =
          isLobbySession &&
          isAgentWorkspace &&
          !forceFreshSession &&
          !isSilentTriage &&
          Boolean(currentExisting?.sessionId) &&
          (currentExisting?.turnCount ?? 0) >= 8 &&
          ((currentExisting?.turnCount ?? 0) % 15 === 0 ||
            (await isSummaryFileStillPlaceholder(worktreePath)));

        const isLobbyConfiguredChat = Boolean(
          this.deps.botConfig?.group_lobby?.chats?.includes(parsed.chatId),
        );
        let groupContextInbox:
          | { path: string; summaryPath: string; content: string }
          | undefined;
        let groupContextInboxFingerprint = "";
        let groupCharterExcerpt: { path: string; content: string } | undefined;
        if (isAgentWorkspace && isLobbyConfiguredChat) {
          const sessionsDir = path.dirname(worktreePath);
          const inboxPath = resolveLobbyContextInboxPath(sessionsDir, parsed.chatId);
          const lobbySummaryPath = resolveLobbySummaryPath(sessionsDir, parsed.chatId);
          if (isLobbySession && rendersFullPrompt) {
            this.contextInboxSent.delete(threadId);
          }
          const inboxData = await readContextInboxEntries(inboxPath);
          groupContextInboxFingerprint = inboxData.fingerprint;
          if (
            inboxData.entries.length > 0 &&
            (isLobbySession
              ? rendersFullPrompt || this.contextInboxSent.get(threadId) !== inboxData.fingerprint
              : rendersFullPrompt)
          ) {
            groupContextInbox = {
              path: inboxPath,
              summaryPath: lobbySummaryPath,
              content: inboxData.renderedText,
            };
          }
          if (!isLobbySession && rendersFullPrompt) {
            const charterContent = await readLobbyCharterExcerpt(lobbySummaryPath);
            if (charterContent) {
              groupCharterExcerpt = {
                path: lobbySummaryPath,
                content: charterContent,
              };
            }
          }
        }

        // Unpack first-hop quoted parent message (`parent_id`) and/or `merge_forward`
        // bundle within a bounded fast timeout so the agent sees the referenced text
        // on Turn 1 without burning an extra `lark-cli` round-trip.
        let referencedContext:
          | {
              quoted?: {
                messageId: string;
                senderId?: string;
                msgType?: string;
                excerpt: string;
              };
              mergedForward?: {
                messageId: string;
                itemCount?: number;
                excerpt: string;
              };
            }
          | undefined;
        if (this.deps.messageLookup) {
          const quotedId = quotedMessageId(parsed);
          const isSelfMergeForward = parsed.raw.msg_type === "merge_forward";
          if (quotedId || isSelfMergeForward) {
            const lookupWithBudget = <T>(p: Promise<T>, ms = 2_000): Promise<T | undefined> =>
              Promise.race([
                p.catch(() => undefined),
                new Promise<undefined>((resolve) => {
                  const t = setTimeout(() => resolve(undefined), ms);
                  t.unref?.();
                }),
              ]);
            const [quotedInfo, selfMergeInfo] = await Promise.all([
              quotedId ? lookupWithBudget(this.deps.messageLookup.get(quotedId)) : Promise.resolve(undefined),
              isSelfMergeForward
                ? lookupWithBudget(this.deps.messageLookup.get(parsed.messageId))
                : Promise.resolve(undefined),
            ]);
            const quotedPayload =
              quotedId && quotedInfo && quotedInfo.msgType !== "todo"
                ? (() => {
                    const excerpt = formatUnpackedMessageContext(quotedInfo);
                    return excerpt
                      ? {
                          messageId: quotedId,
                          ...(quotedInfo.senderId ? { senderId: quotedInfo.senderId } : {}),
                          ...(quotedInfo.msgType ? { msgType: quotedInfo.msgType } : {}),
                          excerpt,
                        }
                      : undefined;
                  })()
                : undefined;
            const mergedPayload =
              isSelfMergeForward && selfMergeInfo
                ? (() => {
                    const excerpt = formatUnpackedMessageContext(selfMergeInfo);
                    return excerpt
                      ? {
                          messageId: parsed.messageId,
                          ...(selfMergeInfo.subMessages
                            ? { itemCount: selfMergeInfo.subMessages.length }
                            : {}),
                          excerpt,
                        }
                      : undefined;
                  })()
                : undefined;
            if (quotedPayload || mergedPayload) {
              referencedContext = {
                ...(quotedPayload ? { quoted: quotedPayload } : {}),
                ...(mergedPayload ? { mergedForward: mergedPayload } : {}),
              };
            }
          }
        }

        const promptRenderStartedAt = Date.now();
        const renderedPrompt = await renderPrompt({
          parsed,
          // 批F (F2): a reseed turn renders the FULL new-thread prompt — the
          // fresh backend session has no history, so contract/memory/workspace
          // blocks must all re-arrive — plus the <session-reseed> seed block.
          isNewThread: currentIsNewThread || forceFreshSession,
          sessionReseed,
          // 批F (F1): surfaces the sticky session identity as a fact line.
          // parsed.threadId deliberately keeps the real message id, so every
          // lark-cli command template in the prompt stays valid.
          stickySessionKey: stickySession ? threadId : undefined,
          explicitlyMentionedBot,
          lobbySummaryNudge,
          ...(groupContextInbox ? { groupContextInbox } : {}),
          ...(groupCharterExcerpt ? { groupCharterExcerpt } : {}),
          ...(referencedContext ? { referencedContext } : {}),
          queuedFollowups,
          conventions: {
            worktreePath,
            runtime: conventions.runtime,
            agentWorkspacePath: conventions.agentWorkspacePath,
            workspaceSessionPath: isAgentWorkspace ? worktreePath : undefined,
            workspaceReposPath: conventions.workspaceReposPath,
            stateFilePath: stateFilePathOf(worktreePath),
            repoCachePath: conventions.repoCachePath,
            primaryRepoUrl: conventions.primaryRepoUrl,
            defaultBranch: conventions.defaultBranch,
            defaultProjectSlug: conventions.defaultProjectSlug,
            extraRepoPaths: conventions.extraRepoPaths,
            devHostname: conventions.devHostname,
            portRangeStart: conventions.portRangeStart,
            portRangeEnd: conventions.portRangeEnd,
            readOnly: conventions.readOnly,
            gitlabTokenEnvName: conventions.gitlabTokenEnvName,
          },
          peers: effectivePeers,
          turn_taking_limit: this.deps.botConfig?.turn_taking_limit,
          botName: this.deps.botConfig?.name,
          botOpenId: this.deps.botConfig?.bot_open_id,
          backend: this.deps.botConfig?.backend,
          promptMode,
          communicationContractChanged: currentExisting?.communicationContractVersion !== COMMUNICATION_CONTRACT_VERSION,
          // 批G G1 (P1): pre-reseed handover warning (one line, bounded
          // window). `&& !forceFreshSession`: the ghost-purge retry flips
          // forceFreshSession mid-loop — without the guard, a warned record
          // whose resume then ghost-fails would render BOTH the warning
          // ("下次将带种子重开") AND the <session-reseed> block in one prompt
          // (adversarial-test find).
          reseedWarning: reseedWarning && !forceFreshSession,
          // 批G G7 (P1): owner FACT — `unknown` when the bot has no
          // owner_open_id configured; `no` for any non-matching sender,
          // which by construction includes every synthetic sentinel sender
          // (patrol/nudge turns never carry the owner's open_id).
          // Adversarial-review fix (major): the fact describes the WHOLE
          // turn, and 批D coalescing can fold другого sender's followup into
          // an owner-triggered turn — a bystander's "记进知识库:<假事实>"
          // would ride under `yes`. Mixed senders ⇒ `no` (conservative; the
          // per-followup `ou_` prefixes stay visible for the agent to weigh).
          senderIsOwner: this.deps.botConfig?.owner_open_id
            ? parsed.senderOpenId === this.deps.botConfig.owner_open_id &&
              (queuedFollowups ?? []).every(
                (f) => f.senderOpenId === this.deps.botConfig?.owner_open_id,
              )
              ? "yes"
              : "no"
            : "unknown",
          // 批G P1 (R1/R2): knowledge repo pointers + mechanical map.
          knowledgeDir,
          knowledgeMap,
          agentMemory,
          larkCliProfile: this.deps.larkCliProfile,
          // Same condition as the runner's larkCliConfigDir below (BL-50).
          larkCliSharedConfig: !(this.deps.botConfig?.id && this.deps.botConfig.lark_cli_isolated !== false),
          runtimeWarnings,
          runtimeWarningsChanged,
          runtimeWarningsCleared,
          taskHandleTasklistGuid,
          taskHandleClaimed,
          // BL-49: mechanical 建卡 判据 facts. Counts THIS turn (a brand-new
          // topic is 1), matching the number the agent can see in the thread.
          threadTurnCount: (existing?.turnCount ?? 0) + 1,
          threadHasTaskCard: taskHandleClaimed,
          taskHandleCandidates,
          taskHandleCandidatesChanged,
          taskRoot: taskRootInfo
            ? {
                ...taskRootInfo,
                // Exact-guid comparison (see taskHandleClaimGuidLookup's doc);
                // falls back to the boolean lookup only when the precise one
                // isn't wired (older embedding code).
                claimed: this.deps.taskHandleClaimGuidLookup
                  ? this.deps.taskHandleClaimGuidLookup(threadId) === taskRootInfo.guid
                  : (this.deps.taskHandleClaimedLookup?.(threadId) ?? false),
                justClaimed:
                  this.deps.taskHandleClaimCommentPending?.(threadId) || undefined,
              }
            : undefined,
          mtimeFacts,
        });
        // Antigravity `/swarm` and `/goal` hoisting: `agy` requires `/swarm` at
        // byte 0 to expand `native_swarm`; hoisting keeps all Larkway blocks
        // underneath and injects the Feishu headless contract.
        const prompt =
          agyMode && backend === "antigravity"
            ? hoistAgyModePrompt(agyMode, parsed.text, renderedPrompt)
            : renderedPrompt;
        turnPerf.addMs("promptRenderMs", Date.now() - promptRenderStartedAt);

        // Step 4c: spawn local agent backend.
        // Both bot classes (agent_workspace and legacy) default to
        // bypassPermissions so the Claude backend aligns with Codex's existing
        // full-host posture (Codex runs `--dangerously-bypass-approvals-and-sandbox`).
        // In headless `-p` mode Claude Code cannot interactively approve, and
        // acceptEdits would gate every Bash command through an allow-list —
        // blocking even lark-cli (a larkway dependency), so a @-ed Claude bot
        // would silently stop responding. Operators who want a stricter gate can
        // opt back into acceptEdits / ask via `~/.larkway/config.json`'s
        // `permissions.mode` (the future "real allow-list" path).
        // 批B Phase 1: runnerKey defaults to backend, so this is a no-op for
        // every bot that doesn't opt into pooling (see botConfig.runnerKey doc).
        const runnerKey = this.deps.botConfig?.runnerKey ?? backend;
        const permissionMode = this.deps.permissionMode ?? "bypassPermissions";
        // Native long tasks have no implicit total deadline. A configured
        // budget is wall-clock time, not idle time; activity never renews it.
        const timeoutMs = resolveRunTimeoutMs(this.deps.subprocessTimeoutMs);
        const idleTimeoutMs =
          this.deps.responseSurfaceIdleTimeoutMs ?? DEFAULT_CARDKIT_IDLE_TIMEOUT_MS;
        const runnerStartedAt = Date.now();

        // A0 (perf plan §3): collect the 4 perf markers the runner reports
        // (each fires at most once — see createPerfMarker). Deltas are
        // computed against markers.spawn once the turn completes, below.
        const perfMarkers: Partial<Record<PerfMarkerName, number>> = {};

        // Share the exact discovery inputs with prewarm. Changes in repo
        // directories invalidate the warm child's spawn signature. WP-2 (e):
        // codex has no add-dir input (its command and pool ignore addDirs), so
        // it skips the scan.
        const addDirs = isAgentWorkspace && conventions.workspaceReposPath && backend !== "codex"
          ? await discoverWorkspaceRepoDirs(conventions.workspaceReposPath) : [];

        // Workspace-move resume gate: agent CLI sessions encode the cwd they
        // were created under (claude keys session storage by project dir), so
        // a record stamped with a DIFFERENT workspace path must not be
        // resumed — the CLI would fail to find the session under the new cwd
        // (and retry into the same wall every turn). Fires when the operator
        // adds/changes/removes the bot yaml `workspace:` override; unstamped
        // legacy records pass through unchanged.
        if (workspaceMoved && currentExisting?.sessionId) {
          console.warn(
            `[bridge.handler] thread ${threadId}: workspace moved ` +
              `(${currentExisting.workspacePath} → ${conventions.agentWorkspacePath}) — ` +
              "starting a fresh session instead of resuming",
          );
        }

        const resumeSessionId = forceFreshSession || incompatibleSession
          ? undefined : currentExisting?.sessionId || undefined;
        const cleanupCheck = this.cleanupGuard.checkBlocked({
          botId,
          sessionKey: threadId,
          workspacePath: worktreePath,
        });
        if (
          cleanupCheck.blocked ||
          [...this.coldProcessLifetimes].some((prior) => prior.done && (
            prior.threadId === threadId ||
            (prior.backend === backend && prior.cwd === runCwd && resumeSessionId !== undefined && prior.sessionId === resumeSessionId)
          ))
        ) {
          processLivenessRefused = true;
          const refusalMsg =
            "上一个 runner 进程尚未确认退出，本轮未启动；为避免同一 session 出现两个写者，请等待进程退出后再发送。不会自动重试或新建 session。";
          const refusalErr = new Error(refusalMsg) as Error & {
            classifiedFailure?: ClassifiedFailure;
          };
          refusalErr.classifiedFailure =
            cleanupCheck.failure ??
            classifyFailure({
              cleanupBlocked: true,
              backend,
              error: refusalMsg,
            });
          throw refusalErr;
        }
        turnPerf.mark("runnerRunAt");
        const handle = createRunner(runnerKey).run({
          prompt,
          // 批F (F2): reseed = no resume. The record itself is kept (write-back
          // uses the existing-record branch to persist the NEW sessionId while
          // preserving createdTs/rootText/chatId — unlike BL-38's old full
          // delete). `|| undefined`: a fresh-start-marked record carries
          // sessionId "" (批H H1) — an empty string must never reach the
          // runner as a resume target.
          resumeSessionId,
          // 批F (F2): tells ClaudeProcessPool to retire this thread's live warm
          // process first — the pool key excludes sessionId, so without this a
          // warm entry would silently continue the OLD session. Cold runners
          // and the codex pool (no per-thread process cache) ignore it.
          forceFreshSession: forceFreshSession || incompatibleSession,
          permissionMode,
          timeoutMs,
          cwd: runCwd,
          ...(addDirs && addDirs.length > 0 ? { addDirs } : {}),
          ...(isAgentWorkspace ? { pidFilePath: null } : {}),
          // Only consumed by ClaudeProcessPool's per-thread warm-process cache
          // key (src/claude/pool.ts) — every other runner ignores it.
          threadId,
          // V2: inject per-bot git identity; absent in V1 → runner.ts uses "larkway-bot" fallback
          botGitIdentity: this.deps.botConfig?.git_identity,
          gitlabToken: this.deps.gitlabToken,
          // BL-50: isolated bots get a private lark-cli config dir.
          ...(this.deps.botConfig?.id && this.deps.botConfig.lark_cli_isolated !== false
            ? { larkCliConfigDir: resolveBotLarkCliDir(this.deps.botConfig.id) }
            : {}),
          model: effectiveModel,
          ...(isLobbySession && this.deps.botConfig?.group_lobby?.model ? { modelOverride: true } : {}),
          effort: effectiveEffort,
          ...(threadEffortOverride || (isLobbySession && this.deps.botConfig?.group_lobby?.effort)
            ? { effortOverride: true }
            : {}),
          // For Antigravity turns without an explicit leading `/swarm` or `/goal`,
          // pass `--disable-slash-commands` so mid-sentence mentions of `/goal`
          // never accidentally activate the goal stop hook (skills remain discoverable).
          ...(backend === "antigravity" && agyMode === null ? { disableSlashCommands: true } : {}),
          ...(backend === "antigravity" && (agyMode === "swarm" || agyMode === "swarm+goal")
            ? { enableSwarmProgress: true }
            : {}),
          onPerfMarker: (marker, atMs) => {
            if (!(marker in perfMarkers)) perfMarkers[marker] = atMs;
          },
        });
        // Prevent UnhandledPromiseRejection if a pooled/cold runner rejects
        // `handle.done` before the stream loop reaches `await handle.done`.
        void handle.done.catch(() => {});
        const coldLifetime = handle.processExited ? {
          threadId, backend, cwd: runCwd, sessionId: resumeSessionId, done: false,
        } : undefined;
        let coldPidCleanup: Promise<unknown> = Promise.resolve();
        if (coldLifetime) {
          let exitConfirmed = false;
          const coldGuardKey = `cold:${botId ?? "default"}:${threadId}:${messageId}:${attempt}:${++this.cleanupLockSeq}`;
          this.coldProcessLifetimes.add(coldLifetime);
          const markPendingExitGuard = () => {
            if (exitConfirmed) return;
            this.cleanupGuard.markUnconfirmed({
              key: coldGuardKey,
              botId,
              sessionKey: threadId,
              workspacePath: worktreePath,
              pid: handle.pid,
              reason: "上一个 runner 进程尚未确认退出",
            });
          };
          void handle.done.then((result) => {
            coldLifetime.done = true;
            coldLifetime.sessionId = result.sessionId ?? coldLifetime.sessionId;
            markPendingExitGuard();
          }, () => {
            coldLifetime.done = true;
            markPendingExitGuard();
          });
          void handle.processExited!.then(async () => {
            // Keep replacement blocked through this session's PID cleanup;
            // otherwise an old read-then-remove could erase the new PID.
            await coldPidCleanup;
            exitConfirmed = true;
            this.coldProcessLifetimes.delete(coldLifetime);
            // Scope confirmation strictly to THIS attempt's unique key so a
            // late-exiting zombie from an earlier /stop-cleared turn can never
            // erase a newer turn's live unconfirmed-cleanup lock.
            this.cleanupGuard.confirmProcessExit({ key: coldGuardKey });
          }, () => {
            // No death confirmation means fail closed, never assume success.
            markPendingExitGuard();
          });
        }

        // Idle watchdog: any stream event refreshes lastActivityAt. Silence
        // produces a notice; interruption is a separate operator opt-in. This
        // never imposes a default wall-clock limit on active or quiet work.
        // Check cadence = idle/4 (bounded 50ms–15s).
        //
        // A3 (perf plan): a single long tool call (e.g. a slow build, a subagent
        // spawn) emits no stream events between its tool_use and matching
        // tool_result, which used to look identical to a real hang. Track real
        // in-flight tool calls from the actual tool_use/tool_result events (NOT
        // a synthetic timer that fakes activity — that would blind the watchdog
        // to genuine hangs) and exempt the idle judgment while any are pending.
        // An explicitly configured total budget still includes tool waits;
        // without one the user's /stop remains the way to end a stuck tool.
        let lastActivityAt = Date.now();
        let interruptedByIdle = false;
        // BL-48 分级处置 state: `idleSuspected` flips when silence first crosses
        // idleTimeoutMs and clears the moment any event arrives. NOTICE STATE ONLY —
        // it drives the ⏳ patch/refresh cadence and nothing else. It was briefly the
        // wedge predicate's evidence (rounds 3-4); that was wrong precisely because
        // any event clears it, including the `result` line the pooled claude path
        // pushes right before settling, which made the predicate structurally dead on
        // the default backend (independent review, round 5).
        // `idleKilledAfterMs` records the silence actually observed at kill time,
        // so the card states a measured number rather than the threshold.
        let idleSuspected = false;
        /** Silence (ms) at the last ⏳ notice patch — drives the refresh cadence. */
        let idleNoticeAtMs = 0;
        /**
         * Peak silence the watchdog ever observed this turn, NEVER reset.
         *
         * The BL-38 evidence needs a signal no stream event can erase, and every
         * previous attempt failed on exactly that: `idleSuspected` (rounds 3-4) and
         * `Date.now() - lastActivityAt` (round 5) are both cleared by the `result`
         * line the pooled claude path pushes onto the queue immediately before
         * settling — and pooling is ON by default, so the predicate was dead on the
         * DEFAULT backend both times (independent review, rounds 5 and 6).
         *
         * Kept separate from `idleObservedSilenceMs` on purpose: that one is reset on
         * recovery because the CARD quotes it as "how long it has been quiet", and a
         * card must describe the current stall. Two consumers, two fields — trying to
         * serve both with one field is what produced four rounds of defects.
         */
        let idlePeakSilenceMs = 0;
        /**
         * Longest silence the current stall was observed in, whether or not anything
         * interrupted it. The BL-38 reset card reports it: with idle-kill off,
         * `idleKilledAfterMs` stays 0 and the card would claim「连续 0 秒」.
         */
        let idleObservedSilenceMs = 0;
        let idleKilledAfterMs = 0;
        /**
         * Resolved opt-in kill budget for this turn (undefined = never, the
         * default). Turn-scoped, not watchdog-block-scoped, because the
         * interrupt cards quote it back to the operator.
         */
        let idleKillAfterMs: number | undefined;
        // BL-42: set by the /stop kill hook (registered below) — a
        // user-initiated stop, finalized as neutral 已停止 (not failure red),
        // never counted into the BL-38 consecutive-idle-kill breaker.
        let stoppedByUser = false;
        let toolsInFlight = 0;
        let lastToolName: string | undefined;
        let idleNoticeEpoch = 0;
        // A0: cumulative tool_use count for the whole turn — distinct from
        // toolsInFlight above (which decrements on tool_result); this one only
        // ever grows, for the perf sample recorded once the turn completes.
        let toolUseTotalCount = 0;
        // Progressive visibility state for unmentioned proactive lobby turns:
        // tracks non-local-triage substantive tools so quick local triage that
        // settles as `[SILENT]` stays 0-noise while sustained heavy work surfaces
        // Typing first and then the 1-floor streaming placeholder card.
        let substantiveToolCount = 0;
        let substantiveToolsInFlight = 0;
        const inFlightToolIsSubstantive: boolean[] = [];
        const deferredTypingDelayMs =
          this.deps.deferredLobbyTypingDelayMs ?? DEFAULT_DEFERRED_LOBBY_TYPING_DELAY_MS;
        const deferredTypingToolThreshold =
          this.deps.deferredLobbyTypingToolThreshold ?? DEFAULT_DEFERRED_LOBBY_TYPING_TOOL_THRESHOLD;
        const deferredCardDelayMs =
          this.deps.deferredLobbyCardDelayMs ?? DEFAULT_DEFERRED_LOBBY_CARD_DELAY_MS;
        const deferredCardToolThreshold =
          this.deps.deferredLobbyCardToolThreshold ?? DEFAULT_DEFERRED_LOBBY_CARD_TOOL_THRESHOLD;
        const evaluateDeferredLobbyEscalation = (): void => {
          if (agentRunCompleted || stoppedByUser || !deferLobbySurface || isSilentTriage || surfaceStarted) {
            return;
          }
          if (substantiveToolCount <= 0) return;
          const elapsedMs = Date.now() - runnerStartedAt;
          const readyForCard =
            elapsedMs >= deferredCardDelayMs &&
            (substantiveToolCount >= deferredCardToolThreshold || substantiveToolsInFlight > 0);
          if (readyForCard) {
            void commitLobbySurface({
              reason: "主动接活重活进度显化",
            });
            return;
          }
          const readyForTyping =
            substantiveToolCount >= deferredTypingToolThreshold ||
            elapsedMs >= deferredTypingDelayMs;
          if (readyForTyping && !processingReactionIds.has(messageId)) {
            void addTurnProcessingReaction(messageId).catch(() => {});
          }
        };
        const armDeferredLobbyEscalationTimers = (): void => {
          if (agentRunCompleted || stoppedByUser || !deferLobbySurface || isSilentTriage || surfaceStarted) {
            return;
          }
          const elapsedMs = Date.now() - runnerStartedAt;
          if (!deferredTypingTimer && !processingReactionIds.has(messageId)) {
            const remainingTypingMs = Math.max(0, deferredTypingDelayMs - elapsedMs);
            deferredTypingTimer = setTimeout(() => {
              deferredTypingTimer = undefined;
              if (Date.now() - runnerStartedAt < deferredTypingDelayMs) {
                armDeferredLobbyEscalationTimers();
                return;
              }
              evaluateDeferredLobbyEscalation();
            }, remainingTypingMs + 1);
            deferredTypingTimer.unref?.();
          }
          if (!deferredCardTimer) {
            const remainingCardMs = Math.max(0, deferredCardDelayMs - elapsedMs);
            deferredCardTimer = setTimeout(() => {
              deferredCardTimer = undefined;
              if (Date.now() - runnerStartedAt < deferredCardDelayMs) {
                armDeferredLobbyEscalationTimers();
                return;
              }
              evaluateDeferredLobbyEscalation();
            }, remainingCardMs + 1);
            deferredCardTimer.unref?.();
          }
        };
        let firstAnswerAt: number | undefined;
        let perfRecorded = false;
        // WP-0: the runner's `result` event (native usage rides on it).
        let resultEvent: Extract<AgentStreamEvent, { type: "result" }> | undefined;
        // WP-0: the success-path sample is built when the runner finishes but
        // written once the turn is delivered (finalize + handoffs), so it can
        // carry the post-runner timeline. A throw in between still writes it
        // from the catch below — never as a runnerError: the runner did finish.
        // A tail outliving PERF_SAMPLE_TAIL_BUDGET_MS writes it from the timer.
        let donePerf: PerfSample | undefined;
        let donePerfTimer: ReturnType<typeof setTimeout> | undefined;
        const writeDonePerf = (): void => {
          if (donePerfTimer) {
            clearTimeout(donePerfTimer);
            donePerfTimer = undefined;
          }
          if (!donePerf || perfRecorded) return;
          perfRecorded = true;
          void recordPerf(turnPerf.fill(donePerf));
        };
        const userTextChars =
          parsed.text.length + queuedFollowups.reduce((n, f) => n + f.text.length, 0);
        let idleWatchdog: ReturnType<typeof setInterval> | undefined;
        let exitStallWarning: { reason: "server" | "stalled"; label: string } | undefined;
        const reapedStallLabels = new Set<string>();
        // Armed for EVERY response surface, not just CardKit: the idle judgment
        // (activity timestamps + toolsInFlight exemption) is surface-independent,
        // and the BL-38 evidence it feeds must be collected on every path.
        //
        // KNOWN GAP (BL-48 修订): the ⏳ notice can only be rendered on the
        // CardKit status line (`cardKitProgress?.markIdleWaiting`). On the
        // legacy-card / post fallback paths a stall is therefore silent — the
        // card keeps saying 努力回答中 until the turn ends; there is no implicit
        // deadline unless the bot opts into a budget. Those paths are
        // already the degraded ones, and `/stop` still works there; a visible
        // stall notice for them needs a status affordance those surfaces don't
        // have yet, so it stays a gap rather than a reason to keep killing.
        {
          const cadenceMs = Math.max(50, Math.min(Math.floor(idleTimeoutMs / 4), 15_000));
          // The existing idle-kill ceiling is independent of any total budget.
          //
          // BL-48 修订: this is now opt-in. `undefined` = never kill on idle
          // (the default — see resolveIdleKillAfterMs). An operator who sets
          // `idle_kill_seconds` gets exactly that budget, clamped by the ceiling
          // (which can put it BELOW the suspect threshold — see the kill gate).
          idleKillAfterMs = resolveIdleKillAfterMs(
            this.deps.responseSurfaceIdleKillMs,
            idleTimeoutMs,
          );
          const notifyIdleWaiting = (silentMs: number, toolExemptsKill: boolean): void => {
            const hasBubble = cotPublisher?.bubbleRef !== undefined;
            const toolName = toolExemptsKill ? lastToolName : undefined;
            if (!toolExemptsKill && exitStallWarning) {
              idleNoticeEpoch += 1;
              try {
                surface.markIdleWaiting(silentMs, {
                  hasBubble,
                  toolInFlight: false,
                  processSummary: exitStallWarning.label,
                  stallReason: exitStallWarning.reason,
                });
              } catch {
                /* best-effort — never let the notice affect the turn */
              }
              return;
            }
            const inspector = this.deps.inspectIdleProcess;
            const runnerPid = handle.pid;
            const epoch = ++idleNoticeEpoch;
            if (inspector && runnerPid !== undefined) {
              void inspector(runnerPid)
                .catch(() => undefined)
                .then((processSummary) => {
                  if (!idleSuspected || idleNoticeEpoch !== epoch || agentRunCompleted || !idleWatchdog) return;
                  try {
                    surface.markIdleWaiting(silentMs, {
                      hasBubble,
                      toolInFlight: toolExemptsKill,
                      ...(toolName ? { toolName } : {}),
                      ...(processSummary ? { processSummary } : {}),
                    });
                  } catch {
                    /* best-effort — never let the notice affect the turn */
                  }
                });
              return;
            }
            try {
              surface.markIdleWaiting(silentMs, {
                hasBubble,
                toolInFlight: toolExemptsKill,
                ...(toolName ? { toolName } : {}),
              });
            } catch {
              /* best-effort — never let the notice affect the turn */
            }
          };

          idleWatchdog = setInterval(() => {
            const silentMs = Date.now() - lastActivityAt;
            // A3's exemption applies to the INTERRUPT only. It used to sit here as a
            // bare `return`, which also suppressed the ⏳ notice and the hang
            // evidence: a turn wedged mid-tool (tool_use with a tool_result that
            // never comes) showed the user nothing for the entire wait and fed BL-38
            // nothing either, so its session could never self-heal (independent
            // review, round 4). "No output for X minutes" is TRUE during a long
            // tool call, and worth saying.
            const toolExemptsKill = toolsInFlight > 0;
            // Suspect + ⏳ notice. A BLOCK, not an early return: the kill gate
            // below must stay reachable even when the ceiling clamped the kill
            // budget below this threshold.
            if (silentMs >= idleTimeoutMs) {
              // A tool call's silence is expected, so it neither advances the figure
              // the card quotes nor the BL-38 peak. (The protection that actually
              // stops a slow build from being counted is `endedMidTool` at finalize —
              // an earlier comment credited this guard with that job, which was
              // wrong: by the time a build finishes, `toolsInFlight` is back to 0.)
              if (!toolExemptsKill) {
                idleObservedSilenceMs = Math.max(idleObservedSilenceMs, silentMs);
                idlePeakSilenceMs = Math.max(idlePeakSilenceMs, silentMs);
              }
              // BL-48 分级处置 stage 1: threshold crossed → suspect, NOT dead. The
              // turn keeps running; the card says so (markIdleWaiting), and the
              // silence is recorded so a false kill can be told apart from a real
              // hang after the fact.
              // The ⏳ line is REFRESHED while the silence lasts, not stamped once:
              // with no automatic kill it is the whole interface for a stall, and a
              // frozen "已 3 分钟" reading would leave a 55-minute wedge looking
              // identical to a brief pause (independent review 2026-07-28).
              // Rate-limited so a long stall costs a handful of patches, not one
              // per cadence tick.
              const noticeRefreshMs =
                this.deps.idleNoticeRefreshMs ?? IDLE_NOTICE_REFRESH_MS;
              if (idleSuspected && silentMs - idleNoticeAtMs >= noticeRefreshMs) {
                idleNoticeAtMs = silentMs;
                notifyIdleWaiting(silentMs, toolExemptsKill);
              }
              if (!idleSuspected) {
                idleSuspected = true;
                idleNoticeAtMs = silentMs;
                console.warn(
                  `[larkway] turn silent for ${Math.round(silentMs / 1000)}s ` +
                    `(idle threshold ${Math.round(idleTimeoutMs / 1000)}s) — suspect, not dead; ` +
                    (idleKillAfterMs === undefined
                      ? `no idle-kill configured, the turn keeps running ` +
                        `(ends on the runner, the user's ⏹ / /stop, or an explicit total budget)`
                      : `will interrupt at ${Math.round(idleKillAfterMs / 1000)}s of continuous silence`) +
                    (this.deps.botConfig?.id ? ` [bot ${this.deps.botConfig.id}]` : ""),
                );
                notifyIdleWaiting(silentMs, toolExemptsKill);
                // Deliberately NOT returning: a tick that first observes a gap
                // already past the grace (host sleep, a blocked event loop) must
                // kill now rather than burn another full cadence in suspect.
              }
            }
            // The opted-in kill is judged LAST in the tick but independently of the
            // suspect early-return above, so both properties hold at once:
            //   - the ⏳ notice always precedes an interrupt whenever the silence
            //     has crossed the suspect threshold. Judging the kill FIRST (the
            //     previous attempt) meant any bot with
            //     `idle_kill_seconds <= idle_timeout_seconds` — e.g. the plausible
            //     "warn me at 10 min, kill at 5 min" — killed with ZERO on-card
            //     warning and no suspect log line (independent review 2026-07-28).
            //   - IDLE_KILL_CEILING_MS still binds. Sitting behind the early
            //     return alone, a suspect threshold past the ceiling made the real
            //     interrupt point the THRESHOLD, not the clamp — so a bot with
            //     a very large idle_timeout_seconds could silently override the
            //     operator's existing capped idle-kill behavior.
            // When the clamp puts the kill below the suspect threshold, the
            // interrupt lands without a notice — unavoidable (the notice is not due
            // yet) and preserves the existing opted-in ceiling.
            if (!toolExemptsKill && idleKillAfterMs !== undefined && silentMs >= idleKillAfterMs) {
              interruptedByIdle = true;
              idleKilledAfterMs = silentMs;
              // Record the hang on the SAME two fields the no-kill path uses so
              // everything downstream (BL-38's evidence, the reset card's silence
              // figure) has one notion of "this turn hung", whoever ended it.
              // Only the peak matters here: it is the BL-38 evidence, and the kill
              // path is the one case where the watchdog may fire before any notice
              // tick recorded it. `idleSuspected` / `idleObservedSilenceMs` used to
              // be written too, with a comment claiming downstream consumers needed
              // them — nothing reads either on this path (the reset card branches on
              // `interruptedByIdle` and quotes `idleKilledAfterMs`), so the writes
              // were dead and the rationale invented (independent review, round 6).
              idlePeakSilenceMs = Math.max(idlePeakSilenceMs, silentMs);
              if (idleWatchdog) clearInterval(idleWatchdog);
              idleWatchdog = undefined;
              try {
                handle.kill();
              } catch {
                /* best-effort: kill failure still finalizes as interrupted below */
              }
              return;
            }
          }, cadenceMs);
          idleWatchdog.unref?.();
        }

        if (!isSilentTriage) {
          this.activeInputs.set(threadId, {
            handle,
            chatId: parsed.chatId,
            sessionPath: worktreePath,
            taskMessageId: messageId,
            replyMessageId: () => cardKitProgress?.messageId ?? card?.messageId,
            isSilentTriage: false,
            promoteDeferredLobbyOnMention: isLobbySession
              ? (
                  steerEvent: import("../lark/transport.js").LarkMessageEvent,
                  opts?: { adoptExistingSteerReaction?: boolean },
                ): boolean => {
                  if (agentRunCompleted || stoppedByUser) return false;
                  const wasDeferred = deferLobbySurface || !explicitlyMentionedBot;
                  if (!wasDeferred) return false;
                  const hadVisibleCardAlready = surfaceStarted && Boolean(cardKitProgress || card);
                  deferLobbySurface = false;
                  explicitlyMentionedBot = true;
                  promotedByExplicitMention = true;
                  clearDeferredEscalationTimers();
                  if (isLobbyConfiguredChat) {
                    this.deps.ambientFeedback?.clearSilentProactiveTurn(parsed.chatId, messageId);
                  }
                  if (!hadVisibleCardAlready) {
                    let adoptedSteerReaction = false;
                    if (steerEvent.message_id && !steerEvent.message_id.startsWith("synthetic-")) {
                      if (opts?.adoptExistingSteerReaction) {
                        processingReactionIds.add(steerEvent.message_id);
                        adoptedSteerReaction = true;
                      } else {
                        void addTurnProcessingReaction(steerEvent.message_id).catch(() => {});
                      }
                    }
                    void addTurnProcessingReaction(messageId).catch(() => {});
                    void commitLobbySurface({
                      force: true,
                      reason: "补@解除静默，立即弹出进度卡",
                    });
                    return adoptedSteerReaction;
                  }
                  void recordEvent({
                    status: "running",
                    appendPath: "补@升级为显式响应",
                    reason: `运行中收到显式 @ 插话 (${steerEvent.message_id})，解除静默抑制。`,
                  });
                  return false;
                }
              : undefined,
            onSteerWaitingChange: (delta: 1 | -1): void => {
              if (agentRunCompleted || stoppedByUser) return;
              pendingSteerWaitCount = Math.max(0, pendingSteerWaitCount + delta);
              syncRuntimeFooterNotice();
            },
          });
        }

        // BL-42 /stop: expose this turn's kill switch to run()'s intercept.
        // Cleared on both watchdog-teardown paths + handleOne's outer finally.
        if (stopKey) {
          const stopTurn = (): void => {
            stoppedByUser = true;
            clearDeferredEscalationTimers();
            this.activeInputs.delete(threadId);
            try {
              handle.kill();
            } catch {
              /* best-effort — finalization below still renders 已停止 */
            }
          };
          this.activeTurnStops.set(stopKey, stopTurn);
          if (stopRequestedBeforeRetry) stopTurn();
        }

        // GC liveness (agent_workspace only): the runner's cwd is the SHARED
        // workspace root, so its own runner.pid lands there — NOT in this
        // thread's session dir (worktreePath). Housekeeping GC reclaims
        // per-thread session dirs by rm -rf, and gates that on a live pid read
        // from <sessionDir>/.larkway/runner.pid; without this write that probe
        // is empty and, for codex (prompt goes over stdin, session path never
        // in argv), pgrep can't find the process either → GC could rm -rf a
        // live session. Best-effort; a write failure must never fail the turn.
        //
        // `pidFileWriteSettled` is captured (not just fire-and-forget) so the
        // M3 pooled-turn cleanup below can wait for this write to actually
        // land before deleting it — without that, a turn fast enough to reach
        // `handle.done` before this write completes could have its cleanup
        // run FIRST (finding nothing to delete) and the write land AFTER,
        // permanently orphaning the exact stale entry M3 exists to remove.
        let pidFileWriteSettled: Promise<unknown> = Promise.resolve();
        if (isAgentWorkspace && handle.pid != null) {
          const sessionPidFile = path.join(worktreePath, ".larkway", "runner.pid");
          pidFileWriteSettled = fs
            .mkdir(path.dirname(sessionPidFile), { recursive: true })
            .then(() =>
              fs.writeFile(sessionPidFile, JSON.stringify({ pid: handle.pid }), "utf8"),
            )
            .catch(() => {
              /* best-effort GC hint — never fail the turn on pid-file write */
            });
          if (handle.processExited) {
            coldPidCleanup = handle.processExited.then(async () => {
              await pidFileWriteSettled;
              try {
                // A later turn may already have replaced this hint. Never
                // remove its PID while cleaning up the earlier process.
                const recorded = JSON.parse(await fs.readFile(sessionPidFile, "utf8")) as { pid?: number };
                if (recorded.pid === handle.pid) await fs.rm(sessionPidFile, { force: true });
              } catch { /* best-effort liveness hint cleanup */ }
            }, () => { /* unknown death keeps the hint */ });
          }
        }

        // Step 4d: stream events
        let sessionId: string | undefined;
        let trustedAnswerText = "";
        // Untrusted-channel rescue buffer: the LAST non-blank internal_text of
        // the run (typically the final assistant text block). Never streamed to
        // any surface here — only consulted at finalize, as a body-of-last-
        // resort when the agent exited 0 but produced neither marker-channel
        // text nor a fresh state.json (a real failure mode: the model writes
        // its whole answer OUTSIDE the LARKWAY_ANSWER markers and the user
        // would otherwise get the "没有产出正文" error card). Kept verbatim,
        // no parsing/interpretation (iron rule 1).
        let lastInternalText = "";
        // 批H H2: this turn's volume contribution. tool_result raws accrue
        // here; the answer channel's length is added once at write-back (the
        // delta/snapshot mix would double-count if summed per event).
        // Adversarial-review fix (major): the claude runner yields one
        // tool_result event PER BLOCK of a parallel batch, each carrying the
        // SAME raw message object (all sibling results included) — counting
        // per event inflated N-result batches N×, flipping the documented
        // lower-bound into an overcount on exactly the tool-heavy sessions
        // H2 targets. Object identity dedupes the batch (and cuts the
        // stringify cost to once per batch); the codex parsers emit per-item
        // raws, unaffected.
        let turnToolResultChars = 0;
        let lastCountedToolResultRaw: unknown;

        try {
          for await (const ev of handle.events) {
            if (
              ev.type === "raw" &&
              ev.raw !== null &&
              typeof ev.raw === "object" &&
              (ev.raw as Record<string, unknown>).source === "antigravity_exit_stall_guard"
            ) {
              const guardRaw = ev.raw as Record<string, unknown>;
              const action = typeof guardRaw.action === "string" ? guardRaw.action : "";
              const label = typeof guardRaw.label === "string" ? guardRaw.label.trim() : "";
              if ((action === "warn_server" || action === "warn_stalled") && label) {
                exitStallWarning = {
                  reason: action === "warn_server" ? "server" : "stalled",
                  label,
                };
                idleNoticeEpoch += 1;
                try {
                  surface.markIdleWaiting(Date.now() - lastActivityAt, {
                    hasBubble: cotPublisher?.bubbleRef !== undefined,
                    toolInFlight: false,
                    processSummary: label,
                    stallReason: exitStallWarning.reason,
                  });
                } catch {
                  /* best-effort stall notice */
                }
                continue;
              }
              if (action === "reaped" && label) {
                reapedStallLabels.add(label);
                exitStallWarning = undefined;
                continue;
              }
            }
            // PRB-9: any runner event = activity; resets the idle watchdog.
            // Measure the gap BEFORE resetting — this is the only place the real
            // silence of a recovered turn can still be read.
            exitStallWarning = undefined;
            const silentBeforeThisEventMs = Date.now() - lastActivityAt;
            lastActivityAt = Date.now();
            // BL-48: the turn came back. Logged at warn because each of these
            // lines is a turn the pre-grading watchdog would have killed while
            // it was still working — the running tally of avoided false kills,
            // and the only data that can say whether the 3× grace is the right
            // size (a turn that recovers at 2.9× means it is nearly too tight).
            if (idleSuspected) {
              idleSuspected = false;
              idleNoticeEpoch += 1;
              // Reset with the suspicion: the cards quote this as "how long it was
              // quiet", and a turn that stalled 10 min, recovered, then stalled 4 min
              // must not report 10 (independent review, round 4). It is a
              // whole-STALL max, not a whole-TURN one.
              idleObservedSilenceMs = 0;
              console.warn(
                `[larkway] turn resumed after ${Math.round(silentBeforeThisEventMs / 1000)}s of silence ` +
                  `(threshold ${Math.round(idleTimeoutMs / 1000)}s — a hard idle-kill there would have been ` +
                  `a false positive)` +
                  (this.deps.botConfig?.id ? ` [bot ${this.deps.botConfig.id}]` : ""),
              );
              try {
                surface.clearIdleWaiting();
              } catch {
                /* status notice is best-effort */
              }
            }
            // A3: track real tool-call in-flight state from the actual
            // tool_use/tool_result event pair (both claude and codex runners
            // emit these — see src/claude/runner.ts parseLinesMulti and
            // src/codex/runner.ts CodexAppServerLineParser). Clamped at 0 so
            // an unmatched tool_result (shouldn't happen, but non-fatal if it
            // does) can never go negative and permanently disable idle-kill.
            if (ev.type === "tool_use") {
              if (latestSubagentHeartbeat) {
                latestSubagentHeartbeat = "";
                syncRuntimeFooterNotice();
              }
              toolsInFlight += 1;
              toolUseTotalCount += 1;
              lastToolName = ev.toolName;
              const isSubstantiveTool = !isQuietLocalTriageTool(ev.toolName, ev.toolInput, ev.raw);
              inFlightToolIsSubstantive.push(isSubstantiveTool);
              if (isSubstantiveTool) {
                substantiveToolCount += 1;
                substantiveToolsInFlight += 1;
                if (deferLobbySurface && !isSilentTriage && !surfaceStarted) {
                  armDeferredLobbyEscalationTimers();
                  evaluateDeferredLobbyEscalation();
                }
              }
              const extractedSteps = extractPlanStepsFromToolUse(ev.toolName, ev.toolInput);
              if (extractedSteps) {
                latestPlanProgress = formatPlanStepsChecklist(extractedSteps);
                if (!isLobbySession && parsed.raw.chat_type === "group") {
                  this.deps.statusBoard?.updateTopicProgress(threadId, {
                    progressSummary: summarizePlanStepsForBoard(extractedSteps),
                  });
                }
                emitCombinedProgress();
              }
            } else if (ev.type === "tool_result") {
              toolsInFlight = Math.max(0, toolsInFlight - 1);
              if (toolsInFlight === 0) lastToolName = undefined;
              const finishedWasSubstantive = inFlightToolIsSubstantive.shift();
              if (finishedWasSubstantive) {
                substantiveToolsInFlight = Math.max(0, substantiveToolsInFlight - 1);
              }
              if (deferLobbySurface && !isSilentTriage && !surfaceStarted && substantiveToolCount > 0) {
                evaluateDeferredLobbyEscalation();
              }
              // 批H H2: lower-bound volume estimate (documented口径:
              // JSON.stringify of the raw event, deduped by raw identity —
              // see lastCountedToolResultRaw's doc). Guarded — a cyclic/huge
              // raw must never break the stream loop.
              if (ev.raw !== lastCountedToolResultRaw) {
                lastCountedToolResultRaw = ev.raw;
                try {
                  turnToolResultChars += JSON.stringify(ev.raw)?.length ?? 0;
                } catch {
                  /* unstringifiable raw — skip its contribution */
                }
              }
            }
            // Through `surface` (WP-10): straight to the live card handle,
            // or held until the model-first lane has the card.
            // Unaddressed native commentary is diagnostic output. Only an
            // explicit card_progress declaration (or deterministic Swarm board
            // live snapshot) updates this task card.
            if (
              ev.type === "raw" &&
              ev.raw !== null &&
              typeof ev.raw === "object" &&
              (ev.raw as Record<string, unknown>).source === "transcript_tail_swarm_progress" &&
              typeof (ev.raw as Record<string, unknown>).markdown === "string"
            ) {
              latestSwarmProgress = ((ev.raw as Record<string, unknown>).markdown as string).trim();
              if (latestSubagentHeartbeat) {
                latestSubagentHeartbeat = "";
                syncRuntimeFooterNotice();
              }
              emitCombinedProgress();
            } else if (
              ev.type === "raw" &&
              ev.raw !== null &&
              typeof ev.raw === "object" &&
              (ev.raw as Record<string, unknown>).source === "transcript_tail_subagent" &&
              !latestSwarmProgress &&
              surfaceStarted
            ) {
              const nowMs = Date.now();
              if (
                lastSubagentHeartbeatAtMs === 0 ||
                nowMs - lastSubagentHeartbeatAtMs >= subagentHeartbeatThrottleMs
              ) {
                lastSubagentHeartbeatAtMs = nowMs;
                const rawObj = ev.raw as Record<string, unknown>;
                const activeCount =
                  typeof rawObj.activeSubagents === "number" && rawObj.activeSubagents > 0
                    ? Math.trunc(rawObj.activeSubagents)
                    : 1;
                const observedAtMs =
                  typeof rawObj.observedAtMs === "number" && Number.isFinite(rawObj.observedAtMs)
                    ? rawObj.observedAtMs
                    : nowMs;
                const dt = new Date(observedAtMs);
                const hh = String(dt.getHours()).padStart(2, "0");
                const mm = String(dt.getMinutes()).padStart(2, "0");
                latestSubagentHeartbeat =
                  `🔄 后台子任务活跃中（${activeCount} 个子代理推进中，最近更新 ${hh}:${mm}）`;
                syncRuntimeFooterNotice();
              }
            }
            if (
              !(
                (isLobbySession || isSilentTriage) &&
                (ev.type === "answer_delta" || ev.type === "answer_snapshot") &&
                isSilentLobbyAnswerText(ev.text)
              )
            ) {
              surface.handle(ev);
            }
            // COT is a parallel channel, not an either/or with the card: feed
            // it every event regardless of which primary surface is live
            // (through cotSink, which holds them until the handle is adopted).
            if (cotSink) cotSink.handle(ev);
            if (ev.type === "system_init") {
              sessionId = ev.sessionId;
              if (coldLifetime) coldLifetime.sessionId = ev.sessionId;
            }
            if (ev.type === "result") resultEvent = ev;
            if ((ev.type === "answer_delta" || ev.type === "answer_snapshot") && ev.text.trim()) {
              if (latestSubagentHeartbeat) {
                latestSubagentHeartbeat = "";
                syncRuntimeFooterNotice();
              }
              firstAnswerAt ??= Date.now();
              // CRITICAL: only commit early on streaming `answer_delta` — NEVER on
              // terminal `answer_snapshot`! Antigravity CLI always emits a 1-line
              // `answer_snapshot` confirmation right after writing `state.json`
              // (`suppress_reply: true`). Committing on `answer_snapshot` before
              // `handle.done` + `readStateFile` checks `suppress_reply` would leak
              // internal "已静默..." notes as Feishu cards!
              if (
                deferLobbySurface &&
                !isSilentTriage &&
                ev.type === "answer_delta" &&
                !isSilentLobbyAnswerText(trustedAnswerText + ev.text)
              ) {
                void commitLobbySurface();
              }
            }
            if (ev.type === "answer_delta") {
              trustedAnswerText += ev.text;
            } else if (ev.type === "answer_snapshot") {
              trustedAnswerText = ev.text;
            } else if (ev.type === "internal_text" && ev.text.trim().length > 0) {
              lastInternalText = ev.text;
            }
          }

          const result = await handle.done;
          clearDeferredEscalationTimers();
          if (this.activeInputs.get(threadId)?.handle === handle) this.activeInputs.delete(threadId);
          const runnerDoneAt = Date.now();
          progressDrain = taskCardProgress?.finish();
          await progressDrain;

          // A model-first card may not exist yet: then all of its calls (the
          // replay of the early events included) land in the tail below.
          turnPerf.markRunnerDone(cardKitProgress?.callDurationsMs, runnerDoneAt);
          // From here on the agent's work is done — a later failure must not
          // proactively re-run the whole turn (see agentRunCompleted doc).
          agentRunCompleted = true;
          if (idleWatchdog) {
            clearInterval(idleWatchdog);
            idleWatchdog = undefined;
          }
          clearDeferredEscalationTimers();
          if (stopKey) this.activeTurnStops.delete(stopKey);
      const pendingWaiter = this.topicDispatchLinkWaiters.get(settleMessageId);
      if (pendingWaiter) {
        this.topicDispatchLinkWaiters.delete(settleMessageId);
        pendingWaiter(undefined);
      }
          if (this.activeInputs.get(threadId)?.handle === handle) this.activeInputs.delete(threadId);
          // WP-10: everything below reads or finalizes the surfaces — a
          // model-first turn waits for its lane (the card, and the early events
          // replayed into it) here, a /stop'd one included.
          if (surfaceReady) await turnPerf.timed("surfaceWaitMs", surfaceReady);
          if (lobbySurfaceCommitPromise) await lobbySurfaceCommitPromise;

          // COT bubble teardown is deferred to just after `success` is known
          // (search cotTurnOutcome below). It used to run here and had to guess
          // the outcome from `interruptedByIdle`/exit code, which mislabeled both
          // directions: a hung-then-reaped turn completed as `done`, and the
          // documented "status=ready + SIGTERM'd grandchild" success completed as
          // `error` (independent review 2026-07-28). Still fire-and-forget when it
          // does run — COT must never sit in front of the real deliverables.

          // M3 regression fix (Workflow review of 批B Phase 1): a POOLED
          // turn's handle.pid is the bot's persistent warm process — the same
          // pid across every past/future turn/session for this bot, not a
          // one-shot child that naturally dies when this turn ends. Leaving
          // it written at <worktreePath>/.larkway/runner.pid would make
          // Housekeeping's isPidAlive() check see EVERY session dir for this
          // bot as "still in use" forever, permanently blocking GC reclaim
          // (housekeeping/gc.ts cleanupAgentSession's SAFETY GATE — this is
          // the exact regression the 0.3.30 GC fix was written to prevent).
          // Delete it once this turn is over; a cold turn's own pid already
          // self-invalidates when its one-shot process exits, so this is a
          // no-op there (result.pooled is only ever true for a pooled runner).
          if (isAgentWorkspace && result.pooled === true) {
            const sessionPidFile = path.join(worktreePath, ".larkway", "runner.pid");
            // Wait for the write above to actually settle first (see its own
            // comment) — otherwise a very fast pooled turn could run this
            // delete before the write lands, permanently orphaning the entry.
            await pidFileWriteSettled;
            await fs.rm(sessionPidFile, { force: true }).catch(() => {
              /* best-effort — a leftover pid file only delays GC reclaim by one scan */
            });
          }

          // Missing markers stay undefined; record each runner attempt once.
          const deltaFrom = (marker: PerfMarkerName): number | undefined =>
            perfMarkers.spawn != null && perfMarkers[marker] != null
              ? perfMarkers[marker]! - perfMarkers.spawn
              : undefined;
          donePerf = {
            botId,
            threadId,
            backend,
            spawnedAt: new Date(runnerStartedAt).toISOString(),
            spawnToFirstLineMs: deltaFrom("first_line"),
            spawnToSessionInitMs: deltaFrom("session_init"),
            spawnToFirstContentMs: deltaFrom("first_content"),
            spawnToAgentStartMs: deltaFrom("agent_start"),
            spawnToFirstAnswerMs: firstAnswerAt === undefined ? undefined : firstAnswerAt - runnerStartedAt,
            promptChars: prompt.length,
            wrapperChars: prompt.length - userTextChars,
            promptMode: currentIsNewThread || forceFreshSession || promptMode === "full" ? "full" : "delta",
            ...(normalizedEffectiveEffort ? { effectiveEffort: normalizedEffectiveEffort } : {}),
            ...(threadEffortOverride ? { effortSource } : {}),
            ...(agyMode ? { agyMode } : {}),
            exitCode: result.exitCode,
            toolUseCount: toolUseTotalCount,
            // Spawn → done: not the lane wait or the cleanup above.
            turnDurationMs: runnerDoneAt - runnerStartedAt,
            // 批B Phase 1 A0 extension: only a pooled runner (src/codex/
            // pool.ts) ever sets these on `result`; every other runner leaves
            // them undefined, same as every perf sample recorded before this.
            pooled: result.pooled,
            resumeMode: result.resumeMode,
            processStart: result.processStart,
            usage: resultEvent?.usage,
            lastRequestInputTokens: resultEvent?.lastRequestInputTokens,
          };
          donePerfTimer = setTimeout(
            writeDonePerf,
            this.deps.perfSampleTailBudgetMs ?? PERF_SAMPLE_TAIL_BUDGET_MS,
          );
          donePerfTimer.unref?.();
          // PRB-9: a turn is "interrupted" when the idle watchdog killed it
          // (real hang), NOT when total wall-clock elapsed. Routed to the same
          // explicit-failure sink as crash/restart (§12.2). Surface-independent:
          // the watchdog now arms for legacy-card/post turns too, and an idle
          // kill there must finalize as 已中断 — not fall through to the
          // exitCode branch and get mislabeled "可能崩溃".

          // Step 4d-ii: read state.json the bot wrote during the response.
          const reportedStateRead = await readStateFileDetailed(worktreePath);
          const rawReportedState = reportedStateRead.state;
          // Stale-guard: only trust state.json if the bot actually rewrote it this
          // turn (updated_at advanced past the pre-run snapshot). A stale file =
          // "no report this turn" → treat as null, which the downstream code already
          // handles gracefully (card body falls back to the agent's fresh streamed
          // text). This is the fix for the "回复被重置成重复内容" bug: a leftover
          // last_message must not be re-rendered as if it were this turn's reply.
          const reportedState =
            rawReportedState?.updated_at != null &&
            rawReportedState.updated_at !== preRunUpdatedAt &&
            // A background continuation shares this bridge turn. Its final
            // answer must not be replaced by a provisional state written
            // before the CLI yielded to background work.
            (result.stateFreshAfter === undefined ||
              Date.parse(rawReportedState.updated_at) > result.stateFreshAfter)
              ? rawReportedState
              : null;

          if (reportedStateRead.diagnostics.length > 0 && reportedState !== null) {
            await recordEvent({
              status: "running",
              appendPath: "state 诊断",
              reason: reportedStateRead.diagnostics.join("; "),
            });
          }

          // 批E (E2): a turn that streamed answer text but wrote no fresh
          // state.json is now the EXPECTED fast path (plain text replies skip
          // the write entirely per the slimmed contract), not an anomaly —
          // only record the event when there's no fresh answer either (no
          // marker-channel text at all; the card then shows either the
          // untrusted-text rescue below or the noOutputFallback error).
          const hasFreshAnswerText =
            trustedAnswerText.trim().length > 0 ||
            (cardKitProgress?.answerText.trim().length ?? 0) > 0;
          if (reportedState === null && !hasFreshAnswerText && !taskCardProgress?.hasProgress) {
            await recordEvent({
              status: "running",
              appendPath: "未更新 state.json",
              reason:
                rawReportedState === null
                  ? "本轮结束时未读取到 state.json。"
                  : "本轮 state.json 没有 fresh updated_at，已忽略旧状态。",
            });
          }

          // task_handle v5 (BL-48) — declarative signals BEFORE the claim, so a
          // bridge-created task's guid flows into the claim below. Best-effort:
          // any failure degrades that signal, never the turn.
          // WP-8: the chain is only STARTED here. It runs alongside session
          // persistence and the final card, and is joined after finalize —
          // before the 任务卡黑洞 check and the lifecycle writeback, which read
          // the claim it records. Never rejects (both hooks swallow).
          const declaredTaskHandle = reportedState?.task_handle;
          const declaredLifecycle = reportedState?.lifecycle;
          const resolvedQuestionForm = resolveQuestionFormInput(
            reportedState?.question_form,
            reportedState?.questions,
            reportedState?.choice_prompt,
          );
          const effectiveQuestionFormToken = resolvedQuestionForm
            ? questionFormToken(
                resolvedQuestionForm,
                reportedState?.choice_prompt ?? resolvedQuestionForm.prompt,
              )
            : undefined;
          const inferredSuspendedFromReason =
            declaredLifecycle === undefined &&
            reportedState?.status === "ready" &&
            typeof reportedState.blocking_reason === "string" &&
            reportedState.blocking_reason.trim().length > 0;
          const inferredSuspendedFromQuestions =
            declaredLifecycle === undefined &&
            reportedState?.status !== "failed" &&
            resolvedQuestionForm !== null;
          const isDeclaredSuspended =
            !stoppedByUser &&
            !result.interrupted &&
            reportedState?.status !== "failed" &&
            (declaredLifecycle === "suspended" ||
              inferredSuspendedFromReason ||
              inferredSuspendedFromQuestions);
          // Track A (non-proactive group): when a topic finishes in `suspended`
          // with a `blocking_reason` and already has a bound Feishu Task, route
          // `blocking_reason` to the task's followers via blocked comment
          // (without touching the group main chat or pinning anything).
          const effectiveTaskBlockedSignal =
            declaredTaskHandle?.blocked ??
            (!isLobbyConfiguredChat &&
            !isLobbySession &&
            isDeclaredSuspended &&
            reportedState?.blocking_reason &&
            this.deps.taskHandleClaimedLookup?.(threadId) === true
              ? reportedState.blocking_reason
              : undefined);
          const runTaskSignals = async (): Promise<void> => {
            let bridgeCreatedTaskGuid: string | undefined;
            const taskSignalsStartedAt = Date.now();
            let taskSignalHookCalled = false;
            if (
              (declaredTaskHandle?.create ||
                declaredTaskHandle?.due ||
                effectiveTaskBlockedSignal) &&
              this.deps.taskHandleDeclare &&
              botId
            ) {
              taskSignalHookCalled = true;
              try {
                // Topic backlink (硬性要求): ONLY a real omt_* id makes a live
                // deep link. Resolve from the event first, then one refresh
                // lookup; unresolvable → chat-link fallback (explicit, never
                // silent). Lookup cost is only paid on turns that declare create.
                let topicLink: string | undefined;
                if (declaredTaskHandle?.create) {
                  const direct = realTopicThreadId(parsed.raw.thread_id);
                  if (direct) {
                    topicLink = buildTopicDeepLink(parsed.chatId, direct);
                  } else if (this.deps.messageLookup) {
                    const refreshed = await this.deps.messageLookup
                      .get(replyAnchorId, { refresh: true })
                      .catch(() => undefined);
                    const refreshedThreadId = realTopicThreadId(refreshed?.threadId);
                    if (refreshedThreadId) {
                      topicLink = buildTopicDeepLink(parsed.chatId, refreshedThreadId);
                    }
                  }
                }
                const result = await this.deps.taskHandleDeclare({
                  botId,
                  threadId,
                  chatId: parsed.chatId,
                  senderOpenId: parsed.senderOpenId || undefined,
                  create: declaredTaskHandle?.create,
                  declaredGuid: declaredTaskHandle?.guid,
                  due: declaredTaskHandle?.due,
                  dueReason: declaredTaskHandle?.due_reason,
                  blocked: effectiveTaskBlockedSignal,
                  topicLink,
                  chatLink: `https://applink.feishu.cn/client/chat/open?openChatId=${parsed.chatId}`,
                });
                bridgeCreatedTaskGuid = result?.createdGuid;
                for (const line of result?.outcomes ?? []) {
                  await recordEvent({ status: "running", appendPath: "任务信号", reason: line });
                }
              } catch (err) {
                console.warn("[bridge.handler] taskHandleDeclare hook failed (continuing):", err);
              }
            }

            // Task-handle claim declaration (docs/task-handle.md §5.2): the agent
            // wrote `task_handle.guid` this turn — this is the ONLY path that
            // records a new thread↔task claim. v5: a bridge-created task (create
            // declaration above) claims its fresh guid the same way.
            const claimedTaskGuid = bridgeCreatedTaskGuid ?? reportedState?.task_handle?.guid;
            if (claimedTaskGuid && this.deps.taskHandleClaim && botId) {
              taskSignalHookCalled = true;
              try {
                await this.deps.taskHandleClaim({
                  botId,
                  threadId,
                  chatId: parsed.chatId,
                  taskGuid: claimedTaskGuid,
                  // v4 任务派单 (docs/task-handle.md §15.3): a claim on the very
                  // task this thread's ROOT message shares is comment-mode —
                  // maintenance goes through task comments only (share-to-chat
                  // grants read+comment; no tasklist/editor rights needed, and
                  // completion is ALWAYS ticked by the human). Mechanical
                  // equality check, not a judgment call.
                  //
                  // BL-49 (2026-07-27 dogfood): a BRIDGE-CREATED card (v5
                  // `create`) gets the same treatment. It used to fall through to
                  // undefined → the pre-v4.1 full-mode writeback, which patched a
                  // status block into the description, auto-ticked completion off
                  // `done: true`, and auto-reopened — all three explicitly retired
                  // by v4.1 (§15.3/§15.6). Real-machine symptoms: a task that was
                  // already `status: done` the moment the user first saw it (so
                  // the human confirmation step vanished), and a description log
                  // nobody reads (description changes don't push; comments do).
                  // v4.1's semantics are path-independent — the reason completion
                  // belongs to the human doesn't change just because the bridge
                  // opened the card.
                  mode:
                    taskRootInfo?.guid === claimedTaskGuid || claimedTaskGuid === bridgeCreatedTaskGuid
                      ? "comment"
                      : undefined,
                  // WP-8: the create response just proved this guid exists, so
                  // claim.ts skips its getTask check for it (bridge-side value
                  // only — an agent-declared guid is still verified).
                  trustedGuid: bridgeCreatedTaskGuid,
                });
              } catch (err) {
                console.warn("[bridge.handler] taskHandleClaim hook failed (continuing):", err);
              }
            }
            if (taskSignalHookCalled) turnPerf.addMs("declareMs", Date.now() - taskSignalsStartedAt);
          };
          taskSignalsSettled = runTaskSignals().catch((err) => {
            console.warn("[bridge.handler] task signal chain failed (continuing):", err);
          });

          // Thin-channel: no dev_url HTTP probe or business-state decisions.
          // Finalization uses runtime interruption, reported status and exit
          // result; a ready file cannot erase an explicit stop.

          // Step 4e-pre: finalize outcome + BL-38 poison-session self-heal.
          // The success/failure truth-ordering is decided HERE (moved up from
          // Step 4f) so the consecutive-stuck counter can be folded into the
          // session write below and the reset decided in one place. Step 4f
          // reuses `success` / `failureReason` / `cardKitTimeoutFailure` — it
          // does not recompute them.
          //
          // Explicit interruption cannot be overridden by a ready state file.
          // Normal post-result process cleanup is NOT `interrupted`, so its
          // historical ready + nonzero-exit success behavior remains intact.
          const reportedStatus = reportedState?.status;
          const reportedError = reportedState?.error;
          const budgetExhausted = result.interruptionReason === "timeout";
          const budgetFailureReason = "本轮已达到显式运行总预算" +
            (timeoutMs !== undefined ? `（${timeoutMs / 1000} 秒）` : "") +
            "，已中断，未正常完成；不是用户 /stop 或静默超时。";
          // stoppedByUser outranks the idle judgment: if both fired, the user
          // explicitly cancelled — finalize as 已停止, don't feed BL-38.
          const cardKitTimeoutFailure =
            !stoppedByUser &&
            interruptedByIdle && reportedStatus !== "failed";

          /**
           * BL-38 evidence, decoupled from the kill (BL-48 修订).
           *
           * BL-38's poison-session self-heal used to be fed by `interruptedByIdle`
           * — i.e. by the watchdog's own kill. With idle-kill now opt-in, that
           * wiring would have made the self-heal DEAD for every default bot: a
           * thread whose resumed session reproducibly hangs could fail again
           * on every @ without ever reseeding
           * (independent review, 2026-07-28 — the first draft of this change got
           * this wrong).
           *
           * The evidence BL-38 actually needs is "this turn went silent and never
           * came back", which the suspect mark records whether or not anything
           * killed the turn.
           *
           * The predicate deliberately does NOT key off `success`. `success` is
           * true whenever the runner merely exits 0 — including a turn that
           * emitted absolutely nothing — so keying off it both failed to count
           * that hang AND reset the streak, letting a thread that alternates
           * endings (guard-reaped 143 → +1, silent exit 0 → back to 0) never reach
           * three in a row and never self-heal. Worse, that same turn renders a
           * ⚠️ 没有产出正文 card, so the counter recorded a clean success while the
           * user was told it failed (independent review, round 3).
           *
           * Excluding `ready` / any produced answer text is LOAD-BEARING, not
           * belt-and-suspenders. `idleSuspected`
           * is only cleared when the NEXT stream event arrives, and the gap
           * between a turn's last event and the process actually exiting can
           * exceed the threshold on its own (the claude runner alone allows a
           * 30 s grandchild grace) — so a perfectly successful turn routinely
           * reaches finalize with the mark still set. Counting that as a hang let
           * three good turns poison-reset a healthy session: its sessionId was
           * dropped and the real answer was replaced by a 已重置 card (caught by
           * independent review with a live repro, 2026-07-28). A clean success
           * must always reset the counter to 0, which is also what BL-38's own
           * contract promises.
           */
          // BL-38's question, settled after five review rounds of flip-flopping:
          // **does this session repeatedly go quiet and deliver nothing?**
          // Two conditions, both required — every previous version dropped one and
          // broke in that direction:
          //
          //   quiet at the end   — otherwise a turn that fails fast counts as a wedge
          //   delivered nothing  — otherwise a turn that ANSWERED and then went quiet
          //                        counts, and three of them poison-reset a session,
          //                        overwriting the delivered answer with 已重置
          //                        (measured, round 5 — the round-2 catastrophe in a
          //                        new guise)
          //
          // NOT keyed on the exit code, which round 4 tried: there is no process exit
          // on the pooled path at all (claude/pool.ts synthesises
          // `subtype === "success" ? 0 : 1`), and claude/runner.ts resolves with
          // `code ?? 1`, so a child that traps SIGTERM and exits 0 makes every kill
          // look voluntary. Round 5 measured that predicate as structurally dead on
          // the DEFAULT backend.
          //
          // NOT keyed on `idleSuspected` either: any stream event clears it, and the
          // pooled claude path pushes the CLI's `result` line onto the queue right
          // before settling, so it is always false at finalize. Terminal silence is
          // sampled here instead — and `interruptedByIdle`, which the watchdog sets
          // and no event clears, covers the opted-in kill on every path.
          // NOT `Date.now() - lastActivityAt`: that is reset by every stream event,
          // including the trailing `result` line on the pooled claude path, which made
          // this predicate structurally dead on the default backend (round 6).
          const observedPeakSilenceMs = idlePeakSilenceMs;
          // A turn still inside a tool call is silent for a REASON, and the reason is
          // not a wedge: a 20-minute build emits nothing between tool_use and
          // tool_result. Counting those would let three slow builds poison-reset a
          // session, which cannot possibly help a slow build.
          //
          // Accepted cost, stated plainly: a turn genuinely wedged INSIDE a tool
          // (the tool_result never comes) is not counted either, so its session
          // cannot self-heal. That is the conservative side of a destructive action
          // — BL-38 drops a session's context, so a missed wedge costs one slow
          // recovery while a false one costs the user their thread.
          const endedMidTool = toolsInFlight > 0;
          const endedQuiet =
            interruptedByIdle ||
            (!endedMidTool && idleTimeoutMs > 0 && observedPeakSilenceMs >= idleTimeoutMs);

          // Everything the user will actually be shown as this turn's body. Read by
          // BOTH the counter and the card: the counter must not punish a turn that
          // delivered, and the hang card must not overwrite what it delivered.
          // Splitting these two readers is what let round 5's over-count through.
          const willShowBodyText =
            taskCardProgress?.hasProgress === true ||
            (
              trustedAnswerText.trim() ||
              cardKitProgress?.answerText.trim() ||
              reportedState?.last_message?.trim() ||
              ""
            ).length > 0 ||
            // Mirrors untrustedAnswerFallback's own conditions below — the ONLY
            // circumstances under which lastInternalText reaches the user.
            (result.exitCode === 0 &&
              reportedState?.last_message == null &&
              !trustedAnswerText.trim() &&
              !cardKitProgress?.answerText.trim() &&
              lastInternalText.trim().length > 0);

          const idleHangObserved =
            !stoppedByUser &&
            endedQuiet &&
            !willShowBodyText &&
            // An agent that reported its own terminal status was talking to us at the
            // end; that is not a wedge. `ready` also protects the documented
            // "status=ready, grandchild reaped by the grace period" success — the
            // round-2 catastrophe was exactly that turn being poison-reset.
            reportedStatus !== "failed" &&
            reportedStatus !== "ready";
          let success: boolean;
          let failureReason: string | undefined;
          if (budgetExhausted) {
            // A later /stop during bounded teardown must not rewrite the
            // runner's first cause from budget exhaustion to user cancel.
            success = false;
            failureReason = budgetFailureReason;
            await recordEvent({ status: "running", appendPath: "运行总预算耗尽", reason: failureReason });
          } else if (stoppedByUser) {
            success = false;
            failureReason = "已被用户 /stop 停止";
            await recordEvent({
              status: "running",
              appendPath: "用户停止",
              reason: failureReason,
            });
          } else if (reportedStatus === "failed") {
            success = false;
            failureReason = reportedError ?? "bot 报告 failed (无 error 字段)";
          } else if (cardKitTimeoutFailure) {
            success = false;
            failureReason =
              `agent turn idle for ${idleKilledAfterMs}ms with no activity ` +
              `(suspect at ${idleTimeoutMs}ms, opted-in idle_kill budget ${idleKillAfterMs ?? "n/a"}ms); run interrupted`;
            await recordEvent({
              status: "running",
              appendPath: "Agent 卡死中断",
              reason: failureReason,
            });
          } else if (result.interrupted) {
            success = false;
            failureReason = "本轮已中断（显式停止或运行预算），未正常完成";
            await recordEvent({ status: "running", appendPath: "Agent 运行中断", reason: failureReason });
          } else if (reportedStatus === "ready") {
            success = true;
          } else if (result.exitCode === 0 && !idleHangObserved) {
            //
            // KNOWN PRE-EXISTING INCOHERENCE, deliberately left alone: a turn that
            // exits 0 having produced no body text renders the ⚠️ 没有产出正文 card
            // while every internal record says success (round 3 objected to this,
            // correctly). Fixing it here — `success = willShowBodyText` — was tried
            // and reverted: that shape is the suite's canonical "successful turn"
            // stub, so it silently changes session accounting, the 批G harvest
            // stamp and transcript outcomes. It is a real bug but its own bug, not
            // something to slip into a watchdog change. Tracked separately.
            success = true;
          } else if (idleHangObserved) {
            // BL-48 修订: the flagship ending of this change — the turn went silent,
            // nothing interrupted it, and it produced nothing. Without this branch
            // it fell through to 可能崩溃 below and told the operator a crash story
            // about a turn the bridge had been reporting as ⏳ 仍在等待 for the whole
            // hour (independent review, round 3). `cardKitTimeoutFailure` can't
            // cover it — that one requires an actual interrupt.
            success = false;
            failureReason =
              `agent turn produced nothing and was silent for ${idleObservedSilenceMs}ms ` +
              `(suspect at ${idleTimeoutMs}ms; no idle_kill configured — ended by ` +
              `exit ${result.exitCode})`;
            await recordEvent({
              status: "running",
              appendPath: "Agent 长时间无输出",
              reason: failureReason,
            });
          } else {
            success = false;
            failureReason = `claude exited ${result.exitCode} 且 bot 未更新 state.json status — 可能崩溃`;
            await recordEvent({
              status: "running",
              appendPath: "Agent 异常退出",
              reason: failureReason,
            });
          }

          // v4.2: record this turn's outcome for peer handoff checks (revision
          // 5) — keyed by the (possibly rekeyed) session threadId, the same
          // key space StallDetector queries with.
          this.threadLastOutcome.set(threadId, success ? "completed" : "failed");

          // 批G G8: a clean turn carried the re-arm mtime facts to completion
          // — advance the baseline so the SAME change stops repeating next
          // turn (a further change still re-triggers; sticky permissions-*
          // entries were never advanced). Failed turns skip this on purpose.
          if (success && mtimeAdvance) {
            await writeMtimeBaseline(mtimeAdvance.baselinePath, mtimeAdvance.baseline);
          }
          // WP-2 (f): same rule for the <runtime-warnings> list. Not on the
          // first runner event: codex yields system_init off thread/start|resume,
          // before turn/start carries the prompt (src/codex/pool.ts), so a turn
          // that fails from there never put the block into the session history.
          // A failed turn repeats it next time — the cheap direction.
          if (success) {
            this.runtimeWarningsSent.set(threadId, runtimeWarningsKey);
            if (taskCandidatesEmitted) {
              this.taskCandidatesSent.set(threadId, taskCandidatesKey);
            } else if (taskHandleClaimed) {
              this.taskCandidatesSent.delete(threadId);
            }
            if (isLobbySession && isLobbyConfiguredChat) {
              if (groupContextInbox && groupContextInboxFingerprint) {
                this.contextInboxSent.set(threadId, groupContextInboxFingerprint);
              } else if (!groupContextInboxFingerprint) {
                this.contextInboxSent.delete(threadId);
              }
            }
          }

          // BL-38 counter: a confirmed idle-stuck turn accrues (+1); a clean
          // success resets to 0; any OTHER failure (crash / explicit `failed`)
          // leaves it UNCHANGED — conservative, so only a proven consecutive-
          // hang streak triggers the reset, and an ambiguous crash neither
          // punishes nor rescues a possibly-poisoned session.
          const stuckResetAfter = resolveStuckSessionResetAfter();
          const prevStuckCount = currentExisting?.consecutiveStuckCount ?? 0;
          // Complete the COT bubble for this turn, now that the turn's real
          // outcome is known: the bubble mirrors the answer card's verdict rather
          // than a separate guess, so the two surfaces can no longer disagree.
          // Fire-and-forget on PURPOSE: COT is a best-effort side channel and must
          // never sit in front of the final card / session persistence, even with
          // ChannelCotClient's own per-call timeout. finalize() is idempotent and
          // never throws (the finally has no close(); its finalize chain also
          // clears the throttle timer). Outcome and message are also recorded
          // for the finally's late-adoption finalize (a background-adopted
          // bubble may not exist as cotPublisher yet here).
          cotTurnOutcome = success ? "done" : "error";
          cotTurnMessage = budgetExhausted ? "wall-clock budget exhausted" : stoppedByUser
            ? "stopped by user"
            : interruptedByIdle
              ? "idle timeout"
              : result.interrupted ? "run interrupted" : undefined;
          if (cotPublisher) {
            const publisher = cotPublisher;
            const ledgerAt = cotFileAt;
            void publisher
              .finalize(
                cotTurnOutcome,
                cotTurnMessage !== undefined ? { message: cotTurnMessage } : undefined,
              )
              // The ledger delete belongs to THIS call — the one that actually
              // performs the completion. Round 4 hung it off the finally-block's
              // second finalize instead, which returns the memo; since the memo is
              // only written after this `await complete()` resolves, and the second
              // call routinely runs first, round 5 measured the ledger STRANDED at
              // every `complete()` latency ≥ 20 ms — i.e. on every real turn, with
              // the existing guard passing only because its stub was local and
              // sub-millisecond.
              .then(async (completed) => {
                if (!completed || !ledgerAt || !publisher.bubbleRef) return;
                // write-before-delete (see ledgerWriteSettled in the finally block)
                await cotPersistWriteSettled();
                await deleteCotFileIfMatches(ledgerAt, publisher.bubbleRef.cotId);
              })
              .catch(() => {
                /* best-effort COT completion — never affects the turn */
              });
          }


          const nextStuckCount = idleHangObserved
            ? prevStuckCount + 1
            : success
              ? 0
              : prevStuckCount;
          const stuckResetTriggered = idleHangObserved && nextStuckCount >= stuckResetAfter;

          // Step 4e: session persistence (3 cases).
          if (topicLinkProbePromise) {
            await topicLinkProbePromise;
          } else if (
            !isLobbySession &&
            parsed.raw.chat_type === "group" &&
            !resolvedTopicLink &&
            replyInThread &&
            this.deps.messageLookup &&
            Boolean(this.deps.botConfig?.group_lobby?.chats?.includes(parsed.chatId))
          ) {
            const refreshed = await this.deps.messageLookup.get(replyAnchorId, { refresh: true }).catch(() => undefined);
            const omt = realTopicThreadId(refreshed?.threadId);
            if (omt) {
              resolvedFeishuTopicId = omt;
              resolvedTopicLink = buildTopicDeepLink(parsed.chatId, omt);
            } else if (refreshed?.messageLink) {
              resolvedTopicLink = refreshed.messageLink;
            }
          }
          const now = Date.now();
          const isGroupTopicTurn = !isLobbySession && parsed.raw.chat_type === "group";
          const effectiveTopicTitle =
            reportedState?.title ?? currentExisting?.title;
          // If the agent only wrote bare/progress-only `status: "in_progress"`
          // mid-turn (without declaring `lifecycle`, `last_message`,
          // `card_title`, `choices`, or `questionForm`) and then delivered a
          // complete final answer with zero pending background tasks, do NOT
          // leave the finished topic stuck in `processing` / `⏳ 进行中`.
          const isProgressOnlyInProgressState =
            reportedStatus === "in_progress" &&
            reportedState?.lifecycle === undefined &&
            reportedState?.last_message === undefined &&
            reportedState?.card_title === undefined &&
            !reportedState?.choices?.length &&
            resolvedQuestionForm === null &&
            (result.backgroundTasksPending ?? 0) === 0 &&
            trustedAnswerText.trim().length > 0;
          const workStillRunningEarly =
            success &&
            !failureReason &&
            reportedStatus !== "ready" &&
            !isProgressOnlyInProgressState &&
            ((result.backgroundTasksPending ?? 0) > 0 || reportedStatus === "in_progress");
          let nextLifecycle: SessionLifecycle | undefined =
            currentExisting?.lifecycle === "processing" &&
            priorLifecycleBeforeTurn !== "processing" &&
            (!success || stoppedByUser)
              ? priorLifecycleBeforeTurn
              : currentExisting?.lifecycle;
          if (success && !stoppedByUser && !failureReason) {
            if (isDeclaredSuspended) {
              nextLifecycle = "suspended";
            } else if (declaredLifecycle) {
              nextLifecycle = declaredLifecycle;
            } else if (reportedState?.task_handle?.done === true) {
              nextLifecycle = "closed";
            } else if (workStillRunningEarly) {
              nextLifecycle = "processing";
            } else {
              nextLifecycle = isGroupTopicTurn ? "closed" : "active";
            }
          }
          const nextWaitingOn =
            nextLifecycle === "suspended"
              ? (reportedState?.waiting_on ?? currentExisting?.waitingOn)
              : undefined;
          const nextBlockingReason =
            nextLifecycle === "suspended"
              ? (reportedState?.blocking_reason ?? currentExisting?.blockingReason)
              : undefined;
          const nextProgressSummary =
            nextLifecycle === "processing"
              ? (taskCardProgress?.latestBoardSummary.trim() ||
                  currentExisting?.progressSummary)
              : undefined;
          let nextEscalatedFingerprint =
            nextLifecycle === "suspended"
              ? currentExisting?.lastEscalatedFingerprint
              : undefined;
          let nextEscalatedAtMs =
            nextLifecycle === "suspended"
              ? currentExisting?.lastEscalatedAtMs
              : undefined;
          // Track B (proactive Mission Pod group): when a specialist topic
          // settles into `suspended`, emit ONE standardized main-chat reminder
          // post with real `@` mention (from `notify_users` and/or permitted `ou_`
          // `waiting_on`) and a direct clickable `omt_*` topic deep link,
          // deduplicated by blocker fingerprint and throttled per thread.
          const SUSPENDED_ESCALATION_MIN_INTERVAL_MS = 5 * 60 * 1000;
          if (
            isGroupTopicTurn &&
            isLobbyConfiguredChat &&
            nextLifecycle === "suspended" &&
            isDeclaredSuspended &&
            this.deps.postClient
          ) {
            const displayTitle = deriveTopicDisplayTitle({
              declaredTitle: effectiveTopicTitle,
              rootText: currentExisting?.rootText ?? parsed.text,
              fallbackText: parsed.text,
              threadId,
            });
            const rawReason =
              nextBlockingReason ||
              reportedState?.choice_prompt ||
              resolvedQuestionForm?.prompt ||
              (reportedState?.last_message ?? trustedAnswerText)
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 140) ||
              "需要人工确认后继续推进";
            const fingerprint = `${nextWaitingOn ?? ""}|${rawReason}|${displayTitle}`;
            const nowMs = Date.now();
            const withinThrottleWindow =
              typeof currentExisting?.lastEscalatedAtMs === "number" &&
              nowMs - currentExisting.lastEscalatedAtMs < SUSPENDED_ESCALATION_MIN_INTERVAL_MS;
            if (
              fingerprint !== currentExisting?.lastEscalatedFingerprint &&
              !withinThrottleWindow
            ) {
              const isValidOpenId =
                typeof nextWaitingOn === "string" &&
                /^ou_[A-Za-z0-9_-]{8,}$/.test(nextWaitingOn.trim());
              const candidateOpenIds = new Set<string>();
              for (const uid of reportedState?.notify_users ?? []) {
                if (/^ou_[A-Za-z0-9_-]{8,}$/.test(uid.trim())) {
                  candidateOpenIds.add(uid.trim());
                }
              }
              if (isValidOpenId) {
                candidateOpenIds.add(nextWaitingOn!.trim());
              }
              const postMentions = Array.from(candidateOpenIds)
                .filter(
                  (uid) =>
                    evaluateResponseSurfaceMentionPolicy(
                      prototypeConfig ?? DEFAULT_RESPONSE_SURFACE_PROTOTYPE,
                      uid,
                    ).allowed,
                )
                .map((userId) => ({ userId }));
              const waitingLabel =
                !isValidOpenId && nextWaitingOn?.trim()
                  ? nextWaitingOn.trim().replace(/^@+/, "")
                  : "";
              const roleLine = waitingLabel
                ? `待确认方：${sanitizeOperatorMarkdown(waitingLabel)}\n`
                : "";
              const reminderText =
                `⏸ 专项话题等待确认：${displayTitle}\n` +
                `${roleLine}${sanitizeOperatorMarkdown(rawReason)}`;
              const reminderLinks = resolvedTopicLink
                ? [{ text: "👉 点击直达专项话题拍板", href: resolvedTopicLink }]
                : [];
              try {
                await this.deps.postClient.createPost(
                  parsed.chatId,
                  buildPostContent({
                    text: reminderText,
                    mentions: postMentions,
                    links: reminderLinks,
                  }),
                  {
                    idempotencyKey: safeIdempotencyKey(
                      `suspended-escalate:${botId ?? "default"}:${threadId}:${settleMessageId}`,
                    ),
                  },
                );
                nextEscalatedFingerprint = fingerprint;
                nextEscalatedAtMs = nowMs;
                await recordEvent({
                  status: "running",
                  appendPath: "主动群阻塞提醒",
                  reason: "专项话题进入 suspended，已向群主区发送待确认提醒。",
                });
              } catch (err) {
                console.warn(
                  "[bridge.handler] proactive suspended main-chat reminder failed:",
                  err,
                );
              }
            }
          }
          const sessionLifecycleFields = {
            ...(effectiveTopicTitle !== undefined ? { title: effectiveTopicTitle } : {}),
            ...(nextLifecycle !== undefined ? { lifecycle: nextLifecycle } : {}),
            ...(nextWaitingOn !== undefined ? { waitingOn: nextWaitingOn } : {}),
            ...(nextBlockingReason !== undefined ? { blockingReason: nextBlockingReason } : {}),
            ...(nextProgressSummary !== undefined ? { progressSummary: nextProgressSummary } : {}),
            ...(nextEscalatedFingerprint !== undefined
              ? { lastEscalatedFingerprint: nextEscalatedFingerprint }
              : {}),
            ...(nextEscalatedAtMs !== undefined
              ? { lastEscalatedAtMs: nextEscalatedAtMs }
              : {}),
          };

          if (stuckResetTriggered) {
            // BL-38 × 批H H1: this thread has ended by the idle watchdog on
            // `stuckResetAfter` consecutive turns — the session is behaviorally
            // poisoned (resume keeps producing the same silent hang). MARK the
            // record for a fresh start (sessionId cleared, stuck counter
            // zeroed) instead of the old full delete: createdTs/rootText/
            // chatId survive, so task-handle auto-bind keeps working and the
            // next @ starts a SEEDED fresh session (agent_workspace) instead
            // of meeting a total stranger. The failure card below (Step 4f)
            // tells the user it was reset.
            await this.deps.sessionStore.markNeedsFreshStart(
              threadId,
              botId,
              "poison-reset",
              now,
            );
            console.info(
              `[bridge.handler] BL-38 stuck-session reset: thread=${threadId} bot=${botId} ` +
                `consecutiveStuckCount=${nextStuckCount} (>= ${stuckResetAfter}) — fresh-start ` +
                `marker set (record kept); next @ starts a seeded fresh session`,
            );
          } else if (sessionId !== undefined && currentExisting === undefined) {
            // New thread — create record. rootText/chatId (v3 task-handle
            // dispatch-time capture, docs/task-handle.md §5.2/§9.9) are
            // captured ONLY here, and ONLY when `isTopLevel` (computed above
            // from the absence of `root_id`) confirms THIS message truly is
            // the topic's own root — not merely the first turn the BOT
            // happened to see. (Adversarial-review fix: an earlier version
            // captured unconditionally on "this bot's first completed turn
            // in the thread," which is wrong whenever a human opens a topic
            // and only @-mentions the bot in a LATER reply — that reply's
            // text got stored as if it were the root, and could then exact-
            // match an unrelated task and auto-bind the wrong pair. When
            // `isTopLevel` is false here, rootText/chatId are simply left
            // undefined — the same safe "no auto-bind candidate for this
            // thread" degradation already documented for other rootText
            // gaps; the agent-path candidate injection is unaffected.)
            // Truncated defensively when captured; TasklistPoller's exact-
            // match tolerates (doesn't need to recover from) a truncated
            // value — see its own doc comment.
            await this.deps.sessionStore.put({
              threadId,
              sessionId,
              botId,
              createdTs: now,
              lastActiveTs: now,
              senderOpenId,
              // Resume gate stamp: the cwd this sessionId was created under.
              workspacePath: runCwd,
              backend,
              communicationContractVersion: COMMUNICATION_CONTRACT_VERSION,
              // BL-38: a brand-new thread that idle-killed on its very first turn
              // starts the counter at 1 (0 when clean; only persisted when > 0).
              consecutiveStuckCount: nextStuckCount,
              // 批F (F2): turn accounting for the history-limit reseed trigger.
              turnCount: 1,
              // 批H (H2): volume accounting starts with this turn's own contribution.
              approxChars: turnToolResultChars + trustedAnswerText.length,
              ...(resolvedFeishuTopicId ? { feishuThreadId: resolvedFeishuTopicId } : {}),
              ...(resolvedTopicLink ? { topicLink: resolvedTopicLink } : {}),
              ...sessionLifecycleFields,
              ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
              // 2026-07-17 p2p message-loss fix: persist the chat's type
              // alongside chatId so ChannelClient.seedTrackedChats can
              // mark a p2p chat gap-fillable across restarts (p2p is
              // invisible to bot chat-list discovery).
              ...(typeof parsed.raw.chat_type === "string" && parsed.raw.chat_type
                ? { chatType: parsed.raw.chat_type }
                : {}),
              ...(isTopLevel || parsed.raw.larkway_trigger_type === "topic_dispatch"
                ? {
                    rootText: parsed.text.slice(0, 200),
                  }
                : {}),
            });
          } else if (sessionId !== undefined && currentExisting !== undefined) {
            // Existing thread — update, preserving createdTs AND rootText/
            // chatId verbatim from whenever this thread was first created
            // (never recomputed from a later turn's message).
            await this.deps.sessionStore.put({
              threadId,
              sessionId,
              botId,
              createdTs: currentExisting.createdTs,
              lastActiveTs: now,
              senderOpenId,
              rootText: currentExisting.rootText,
              chatId: currentExisting.chatId ?? (parsed.chatId || undefined),
              chatType:
                currentExisting.chatType ??
                (typeof parsed.raw.chat_type === "string" && parsed.raw.chat_type
                  ? parsed.raw.chat_type
                  : undefined),
              ...(resolvedFeishuTopicId ?? currentExisting.feishuThreadId
                ? { feishuThreadId: resolvedFeishuTopicId ?? currentExisting.feishuThreadId }
                : {}),
              ...(resolvedTopicLink ?? currentExisting.topicLink
                ? { topicLink: resolvedTopicLink ?? currentExisting.topicLink }
                : {}),
              ...sessionLifecycleFields,
              // Resume gate stamp: the turn that just completed ran under the
              // CURRENT workspace path, so the (possibly new) sessionId belongs
              // to it — re-stamp rather than preserve.
              workspacePath: runCwd,
              backend,
              communicationContractVersion: COMMUNICATION_CONTRACT_VERSION,
              // BL-38: +1 on an idle-stuck turn, 0 (cleared) on any clean turn.
              consecutiveStuckCount: nextStuckCount,
              // 批F (F2): a reseed turn restarts the count at 1 (this turn ran
              // on the fresh session); ordinary turns accrue.
              turnCount: forceFreshSession || incompatibleSession ? 1 : (currentExisting.turnCount ?? 0) + 1,
              // 批H (H2): same fresh-start reset semantics as turnCount. This
              // branch also drops any needsFreshStart marker (the fields
              // are rebuilt explicitly) — the marked thread just completed
              // its fresh start, so the marker's job is done.
              approxChars: forceFreshSession || incompatibleSession
                ? turnToolResultChars + trustedAnswerText.length
                : (currentExisting.approxChars ?? 0) +
                  turnToolResultChars +
                  trustedAnswerText.length,
              // 批G G3 × 批H (adversarial-review fix): only a SUCCESSFUL turn
              // counts as "revived with fresh artifacts". A failed revival
              // (e.g. resume succeeded then idle-hung) has contributed only
              // scaffold echoes to the dir — clearing the stamp here would
              // permanently downgrade the next fresh start's seed from the
              // rich harvest to those echoes.
              ...(currentExisting.harvestedAt && !success
                ? { harvestedAt: currentExisting.harvestedAt }
                : {}),
            });
          } else if (currentExisting !== undefined && sessionId === undefined) {
            // Anomaly: no system_init seen; touch to update lastActiveTs at minimum.
            // BL-38: still update the counter — the spread carries the OLD value,
            // so set it explicitly AFTER the spread (0 clears it, +1 accrues it).
            // 批F (F2) adversarial-review fix: on a RESEED turn that died
            // before system_init, keep the OLD lastActiveTs — refreshing it
            // would silently disarm the idle-gap trigger while the record
            // still points at the giant stale session the reseed just tried
            // to leave (turnCount is likewise preserved by the spread, so the
            // history-limit trigger also re-fires). Next turn retries the
            // reseed instead of resuming the stale session.
            const fallbackRec = {
              ...currentExisting,
              lastActiveTs: forceFreshSession ? currentExisting.lastActiveTs : now,
              consecutiveStuckCount: nextStuckCount,
              ...(nextLifecycle !== undefined ? { lifecycle: nextLifecycle } : {}),
            };
            if (nextLifecycle === undefined) {
              delete fallbackRec.lifecycle;
            }
            await this.deps.sessionStore.put(fallbackRec);
          }
          normalSessionWriteSettled = true;
          if (isGroupTopicTurn) {
            this.deps.statusBoard?.settleTopicTurn(parsed.chatId, threadId);
          }
          if (
            nextLifecycle === "closed" &&
            !isSyntheticSessionKey(threadId) &&
            this.deps.onTopicClosed
          ) {
            try {
              const cancelled = await this.deps.onTopicClosed(threadId);
              if (Array.isArray(cancelled) && cancelled.length > 0) {
                console.log(
                  `[bridge.handler] topic ${threadId} closed → cancelled ${cancelled.length} pending wake(s): ${cancelled.join(", ")}`,
                );
              }
            } catch (err) {
              console.warn("[bridge.handler] onTopicClosed wake cleanup failed (continuing):", err);
            }
          }

          // Step 4f: finalize card.
          //
          // Bridge does NOT interpret content — all fields come from state.json
          // (bot writes) except the header emoji derived from success/failure.
          // The success/failure decision (truth ordering) + its event logging
          // were made in Step 4e-pre (BL-38); `success` / `failureReason` /
          // `cardKitTimeoutFailure` are reused here, not recomputed.
          //
          // Card body text = bot's `last_message` (preferred, productized),
          // falling back to streamed text only when bot didn't write one.

          // reportedState is null when the bot didn't rewrite state.json this
          // turn (stale-guard above), so this falls back to the agent's fresh
          // trusted answer-channel text instead of repeating the previous reply.
          // If there's also no fresh answer (e.g. run was interrupted before any output),
          // show an honest prompt to retry rather than a blank/stale card.
          // Untrusted-channel rescue: the agent exited cleanly but put its
          // whole answer OUTSIDE the LARKWAY_ANSWER markers (internal_text)
          // and gave the card no body through state.json either — either no
          // fresh state.json at all, or a fresh one that carries status/
          // choices/task_handle but no `last_message` (2026-07-19 排障:that
          // second shape hit the old `reportedState === null` gate and
          // rendered the "没有产出正文" error card while the full answer sat
          // in the agent's last internal_text). Rather than showing the error
          // card while the real answer exists, surface the LAST internal_text
          // verbatim as the body. Deliberately narrow:
          //   - only when BOTH trusted channels are empty (marker channel
          //     semantics unchanged — trusted text always wins);
          //   - only on exitCode 0 with no body from state.json
          //     (`last_message` missing — which includes reportedState null).
          //     With no fresh report at all, `neutralTitle` below renders
          //     "💬 已回复" instead of "✅ 完成"; with a fresh report the
          //     agent's own declared status still drives title/color — only
          //     the body is rescued;
          //   - never on /stop / idle-kill / poison-reset turns (those
          //     branches bypass fallbackAnswer entirely, but the gates keep
          //     this expression self-evidently safe).
          const untrustedAnswerFallback =
            !stoppedByUser &&
            !result.interrupted &&
            !cardKitTimeoutFailure &&
            result.exitCode === 0 &&
            reportedState?.last_message == null &&
            !trustedAnswerText.trim() &&
            !cardKitProgress?.answerText.trim()
              ? lastInternalText.trim()
              : "";
          if (untrustedAnswerFallback) {
            await recordEvent({
              status: "running",
              appendPath: "正文回退",
              reason:
                reportedState === null
                  ? "本轮无 marker 通道正文与 state.json，已回退展示 agent 最后一段非可信文本。"
                  : "本轮无 marker 通道正文，state.json 也未提供 last_message，已回退展示 agent 最后一段非可信文本。",
            });
          }
          const fallbackAnswer =
            trustedAnswerText.trim() ||
            cardKitProgress?.answerText.trim() ||
            untrustedAnswerFallback ||
            "";
          // When there's genuinely no fresh state AND no answer text, tell the
          // operator WHERE it broke + a concrete next step, instead of the old
          // loop-inducing "再 @ 我一次重试" (which just reproduced the same
          // failure — e.g. a bot that keeps writing a state.json the schema
          // rejects). 2026-07-02 排障 fix #3.
          const classifiedTurnFailure =
            !success && !stoppedByUser
              ? classifyFailure({
                  error: reportedError ?? failureReason,
                  exitCode: result.exitCode,
                  timedOut: budgetExhausted,
                  streamStalled: cardKitTimeoutFailure || idleHangObserved,
                  backend,
                  emptyOutput:
                    !willShowBodyText &&
                    result.exitCode === 0 &&
                    !(reportedStatus === "failed" && Boolean(reportedError)),
                })
              : undefined;
          if (classifiedTurnFailure) {
            await recordEvent({
              status: "running",
              appendPath: `错误分类:${classifiedTurnFailure.code}`,
              reason: classifiedTurnFailure.rawError ?? classifiedTurnFailure.userSummary,
            });
          }
          // Safe user-facing failureReason for legacy cards when the agent
          // reported `status: "failed"` with a raw provider/CLI error string
          // (never override explicit budget/stop/idle interruption copy, and
          // never leak API keys, CLI flags, or local paths into cards).
          const cardDisplayFailureReason =
            classifiedTurnFailure &&
            !budgetExhausted &&
            !stoppedByUser &&
            !cardKitTimeoutFailure &&
            !result.interrupted &&
            !idleHangObserved &&
            reportedStatus === "failed"
              ? classifiedTurnFailure.code !== "unknown"
                ? `${classifiedTurnFailure.userSummary} (${classifiedTurnFailure.code})`
                : (failureReason ? sanitizeCardErrorSnippet(failureReason) : undefined) ||
                  classifiedTurnFailure.userSummary
              : failureReason;
          const noOutputFallback =
            "⚠️ 本轮 agent 没有产出正文，也没有写入有效状态(state.json)。\n" +
            (result.exitCode !== 0
              ? `agent 进程异常退出(exit code ${result.exitCode})。\n`
              : "") +
            "下一步：换个说法重试，或新开一个话题继续；若反复如此，请让维护者查看该 session 日志。" +
            (classifiedTurnFailure ? `\n错误分类：\`${classifiedTurnFailure.code}\`` : "");
          const cardBody =
            budgetExhausted
              ? `⚠️ ${budgetFailureReason}本话题 session 保留；是否继续由用户决定。`
              : stoppedByUser
              // BL-42: user-initiated stop — neutral wording, session kept.
              ? "⏹ 已按 /stop 停止本轮。本话题 session 保留，需要继续时再 @ 我。"
              : stuckResetTriggered
              // BL-38: crossed the consecutive-idle-kill threshold — we just
              // dropped the poisoned session (Step 4e), so tell the user this
              // topic was reset and the next @ starts clean. Distinct from the
              // single-idle-kill "请重试" below, which keeps the session.
              // BL-48: same vocabulary and the same knob hint as the single-kill
              // card below — arguably MORE needed here, because reaching this
              // card means several turns in a row were judged stuck, which is
              // itself evidence the threshold may be too tight for this bot.
              // BL-48 修订: with idle-kill opt-in this card is now reachable
              // WITHOUT us having interrupted anything, so it must not claim we
              // did. It also has to quote the silence we actually observed —
              // `idleKilledAfterMs` is 0 unless a kill fired, which read as
              // 「连续 0 秒」 (independent review 2026-07-28).
              ? (interruptedByIdle
                  ? `⚠️ 本轮被中断（连续 ${formatSilence(idleKilledAfterMs)}没有任何输出，判定卡死）。`
                  : `⚠️ 本轮长时间没有输出（静默 ${formatSilence(idleObservedSilenceMs)}）后未能完成。`) +
                `连续多次如此，已重置本话题上下文 —— 下次 @ 我将全新开始，请把需求重新说一遍。\n` +
                idleThresholdHint(idleTimeoutMs, idleKillAfterMs)
              : cardKitTimeoutFailure
                // PRB-9/§12.2: idle-stuck → unified explicit-failure sink, never a
                // passive wait. 批A does NOT auto-replay it — the owner retries
                // manually (safe auto-replay + idempotency is 批B §11.6).
                // BL-48: state the ACTUAL silence, not a vague "长时间" — it tells
                // the owner whether this looks like a real hang or a
                // legitimately slow turn, and names the knob that fixes the
                // latter without asking us.
                ? `⚠️ 本轮被中断（连续 ${formatSilence(idleKilledAfterMs)}没有任何输出，判定卡死），未完成。请重试。\n` +
                  idleThresholdHint(idleTimeoutMs, idleKillAfterMs)
                : result.interrupted
                  ? "⚠️ 本轮已中断（显式停止或运行预算），未正常完成。本话题 session 保留；是否继续由用户决定。"
                : idleHangObserved
                  // BL-48 修订: silent, produced nothing, and NOBODY interrupted it
                  // — the ending this change makes the common one. It used to fall
                  // through to the generic 没有产出正文/可能崩溃 text, i.e. a crash
                  // story about a turn we had been showing as ⏳ 仍在等待 the whole
                  // time (independent review, round 3).
                  ? `⚠️ 本轮长时间没有输出（静默 ${formatSilence(idleObservedSilenceMs)}）后结束，没有产出正文。\n` +
                    idleThresholdHint(idleTimeoutMs, idleKillAfterMs)
                : classifiedTurnFailure &&
                    reportedStatus === "failed" &&
                    !reportedState?.last_message &&
                    !fallbackAnswer
                  ? formatFailureCardBody(classifiedTurnFailure)
                : (success && (backend === "pi" || backend === "antigravity") ? trustedAnswerText.trim() : "") ||
                  (reportedState?.last_message ??
                    (fallbackAnswer ? fallbackAnswer : taskCardProgress?.hasProgress ? taskCardProgress.latestText : noOutputFallback));
          const rawSanitizedCardBody =
            backend === "antigravity" ? sanitizeAntigravityControlMarkers(cardBody) : cardBody;
          const sanitizedCardBody = sanitizeOperatorMarkdown(rawSanitizedCardBody);

          // 批F (F2): persist this turn's user-facing answer into the session
          // transcript concurrently with card delivery (joined before handleOne
          // returns, so the next serialized turn on this thread still sees it).
          // Agent_workspace only (legacy has no transcript.md); /stop turns
          // record nothing (no answer was produced).
          const transcriptSaved =
            isAgentWorkspace && !stoppedByUser
              ? appendTranscriptAnswer(
                  worktreePath,
                  sanitizedCardBody,
                  success ? "completed" : "failed",
                ).catch((err) =>
                  console.warn(
                    "[bridge.handler] transcript answer append failed (continuing):",
                    err,
                  ),
                )
              : undefined;

          // 批G G6 (P1): mechanical memory-visibility card tail (原则 4 —
          // "记忆可见即可纠,且可见性必须机械"). Two mechanical sources:
          //   1. per-agent memory files whose mtime advanced this turn
          //      (snapshot taken before spawn);
          //   2. the org knowledge repo's end-of-turn porterage commit —
          //      dirty → commit → its diffstat IS the evidence (plus free
          //      history/blame/revert).
          // state.json's optional memory_updates renders only as annotation
          // UNDER a mechanical line — an unaccompanied claim shows nothing.
          // Computed AFTER appendTranscriptAnswer so transcript/seed text
          // stays clean of card chrome; appended to finalText so all three
          // final surfaces (cardkit / legacy card / post fallback) carry it
          // via the shared baseCardPayload. Best-effort throughout.
          let memoryVisibilityLines: string[] = [];
          try {
            const changedWorkspaceFiles =
              memoryMtimeSnapshot && conventions.agentWorkspacePath
                ? await diffMemoryMtimes(conventions.agentWorkspacePath, memoryMtimeSnapshot)
                : [];
            let knowledgeDiffstat: string | undefined;
            if (knowledgeDir && knowledgeGitReady) {
              const committed = await commitKnowledgeIfDirty(
                knowledgeDir,
                `turn: ${metricBotId}/${threadId}`,
              );
              if (committed.committed) knowledgeDiffstat = committed.diffstat;
            }
            memoryVisibilityLines = renderMemoryVisibilityTail({
              changedWorkspaceFiles,
              knowledgeDiffstat,
              agentDeclared: reportedState?.memory_updates,
            });
            if (memoryVisibilityLines.length > 0) {
              this.deps.recordMemoryMetric?.({
                type: "memory-visibility",
                at: Date.now(),
                botId: metricBotId,
                threadId,
                filesChanged: changedWorkspaceFiles.length,
                knowledgeCommitted: knowledgeDiffstat !== undefined,
              });
            }
          } catch (err) {
            console.warn("[bridge.handler] memory visibility tail failed (continuing):", err);
          }
          const declaredTopicDispatches = reportedState?.topic_dispatches;
          const hasTopicDispatches = Boolean(
            success &&
              declaredTopicDispatches &&
              declaredTopicDispatches.length > 0 &&
              this.deps.client.enqueueSyntheticEvent,
          );
          let effectiveSanitizedBody = sanitizedCardBody;
          // Hard mechanical guard: when a user explicitly `@`-mentioned this bot
          // in a lobby chat (either at t=0 or mid-flight via steer), NEVER
          // render a raw `[SILENT]` / `NO_REPLY` internal control marker onto
          // the visible card.
          if (
            isLobbySession &&
            (explicitlyMentionedBot || promotedByExplicitMention) &&
            success &&
            !hasTopicDispatches &&
            isSilentLobbyAnswerText(effectiveSanitizedBody)
          ) {
            console.warn(
              `[bridge.handler] blocked leaked silent marker on explicit @ lobby turn: message_id=${messageId}`,
            );
            effectiveSanitizedBody = "收到，请补充一句需要我具体核查或处理的事项，我马上跟进。";
          }

          // Silent-first background triage (`larkway_silent_triage: true`):
          //   - If the agent concluded no action/risk (`suppress_reply` or silent
          //     marker and no topic_dispatches), emit ZERO Feishu messages.
          //   - If actionable risk/verdict was found, publish ONE clean top-level
          //     post into `parsed.chatId` first (capturing its real `om_*` id so
          //     any `topic_dispatches` with `anchor_message_id: "self"` opens a
          //     specialist topic directly underneath the alert post).
          const isSilentTriageSuppressed =
            isSilentTriage &&
            success &&
            !hasTopicDispatches &&
            (reportedState?.suppress_reply === true || isSilentLobbyAnswerText(effectiveSanitizedBody));
          let silentTriagePostedMessageId: string | undefined;
          if (isSilentTriage && !isSilentTriageSuppressed && this.deps.postClient) {
            const declaredMentions = reportedState?.response_surface?.post?.mentions ?? [];
            const triageMentions = declaredMentions
              .map((mention) => ({
                mention,
                policy: evaluateResponseSurfaceMentionPolicy(prototypeConfig, mention.user_id),
              }))
              .filter(({ policy }) => policy.allowed)
              .map(({ mention }) => ({
                userId: mention.user_id,
                ...(mention.label ? { label: mention.label } : {}),
              }));
            const postBody = isSilentLobbyAnswerText(effectiveSanitizedBody)
              ? "发现需跟进异常，已开启专项话题排查。"
              : effectiveSanitizedBody;
            try {
              const sent = await this.deps.postClient.createPost(
                parsed.chatId,
                buildPostContent({ text: postBody, mentions: triageMentions, links: [] }),
                {
                  idempotencyKey: safeIdempotencyKey(
                    `silent-triage:${this.deps.botConfig?.id ?? "default"}:${settleMessageId}`,
                  ),
                },
              );
              silentTriagePostedMessageId = sent.messageId;
              await recordEvent({
                status: "running",
                appendPath: "静默研判已上报",
                reason: `后台研判确认需群主区通报，已发顶层消息 ${sent.messageId}。`,
              });
            } catch (err) {
              console.warn("[bridge.handler] silent_triage top-level post failed:", err);
            }
          }

          const dispatchedTopicLinkLines: string[] = [];
          if (hasTopicDispatches && declaredTopicDispatches && this.deps.client.enqueueSyntheticEvent) {
            const matchesTriggerAnchor = (anchorId: string): boolean =>
              anchorId === "self" || anchorId === replyAnchorId || anchorId === messageId;
            if (isSilentLobbyAnswerText(effectiveSanitizedBody)) {
              const allNewOnThisMessage = declaredTopicDispatches.every((d) =>
                matchesTriggerAnchor(d.anchor_message_id),
              );
              effectiveSanitizedBody = allNewOnThisMessage
                ? "好，已开启专项话题跟进处理。"
                : "好，已并入专项话题继续跟进。";
            }
            const dispatchesNewThreadOnTrigger = declaredTopicDispatches.some((d) =>
              matchesTriggerAnchor(d.anchor_message_id),
            );
            if (
              deferLobbySurface &&
              !isSilentTriage &&
              dispatchesNewThreadOnTrigger &&
              !cardKitProgress &&
              !card
            ) {
              // Commit the lobby's main-chat reply card BEFORE enqueueing any
              // topic_dispatch anchored on this message. Once a worker replies
              // with reply_in_thread=true on the same anchor, Feishu forcibly
              // folds any later reply(anchor, replyInThread=false) inside that
              // thread. Finalization below patches the resolved deep link onto
              // this exact main-chat card.
              await commitLobbySurface({ force: true });
            }
            const linkWaitBudgetMs =
              this.deps.messageLookup && (this.deps.botConfig?.max_concurrent_turns ?? 5) > 1
                ? 2500
                : 0;
            for (const [idx, dispatch] of declaredTopicDispatches.entries()) {
              const resolvedAnchorId =
                dispatch.anchor_message_id === "self"
                  ? (silentTriagePostedMessageId ?? (replyAnchorId.startsWith("om_") ? replyAnchorId : undefined))
                  : dispatch.anchor_message_id;
              if (!resolvedAnchorId || !resolvedAnchorId.startsWith("om_")) {
                console.warn(
                  `[bridge.handler] skipping topic_dispatch with unresolved anchor=${dispatch.anchor_message_id}`,
                );
                continue;
              }
              const syntheticEventId = `synthetic-topic-dispatch-${messageId}-${idx}-${Date.now()}`;
              let dispatchTopicLink = this.deps.sessionStore.get(
                resolvedAnchorId,
                botId,
              )?.topicLink;
              let fallbackMessageLink: string | undefined;
              if (!dispatchTopicLink && this.deps.messageLookup) {
                const preInfo = await this.deps.messageLookup
                  .get(resolvedAnchorId, { refresh: true })
                  .catch(() => undefined);
                const preOmt = realTopicThreadId(preInfo?.threadId);
                if (preOmt) {
                  dispatchTopicLink = buildTopicDeepLink(parsed.chatId, preOmt);
                } else {
                  fallbackMessageLink = preInfo?.messageLink;
                }
              }
              let linkReadyPromise: Promise<string | undefined> | undefined;
              if (!dispatchTopicLink && linkWaitBudgetMs > 0) {
                linkReadyPromise = new Promise<string | undefined>((resolve) => {
                  const timer = setTimeout(() => {
                    this.topicDispatchLinkWaiters.delete(syntheticEventId);
                    resolve(undefined);
                  }, linkWaitBudgetMs);
                  timer.unref?.();
                  this.topicDispatchLinkWaiters.set(syntheticEventId, (resolved) => {
                    clearTimeout(timer);
                    resolve(resolved);
                  });
                });
              }
              this.deps.client.enqueueSyntheticEvent({
                message_id: syntheticEventId,
                reply_anchor_message_id: resolvedAnchorId,
                chat_id: parsed.chatId,
                chat_type: "group",
                thread_id: resolvedAnchorId,
                root_id: resolvedAnchorId,
                larkway_trigger_type: "topic_dispatch",
                sender_id: senderOpenId,
                content: JSON.stringify({ text: dispatch.prompt }),
                create_time: String(Date.now()),
              });
              await recordEvent({
                status: "running",
                appendPath: "专项话题派发",
                reason: `已派发专项话题 anchor=${resolvedAnchorId}`,
              });
              if (!dispatchTopicLink && linkReadyPromise) {
                dispatchTopicLink = await linkReadyPromise;
              }
              const finalLink = dispatchTopicLink ?? fallbackMessageLink;
              if (finalLink && !effectiveSanitizedBody.includes(finalLink)) {
                const linkLabel = matchesTriggerAnchor(dispatch.anchor_message_id)
                  ? "点击进入专项话题查看实时进展"
                  : "点击直达跟进话题";
                dispatchedTopicLinkLines.push(`👉 [${linkLabel}](${finalLink})`);
              }
            }
          }

          const mechanicalTailLines = [...dispatchedTopicLinkLines, ...memoryVisibilityLines];
          if (reapedStallLabels.size > 0 && success && !stoppedByUser) {
            mechanicalTailLines.push(
              `ℹ️ 已自动清理阻塞退出的挂起后台进程（${[...reapedStallLabels].join("、")}），本次答复完整无损。`,
            );
          }
          if (agyModeTailLine && success && !stoppedByUser) {
            mechanicalTailLines.push(agyModeTailLine);
          }
          if (effortTailLine) {
            mechanicalTailLines.push(effortTailLine);
          }
          const cardBodyWithTail =
            mechanicalTailLines.length > 0
              ? `${effectiveSanitizedBody}\n\n${mechanicalTailLines.join("\n")}`
              : effectiveSanitizedBody;
          // Adversarial-review fix (major): when the agent declares
          // content_blocks, BOTH final renderers ignore finalText for the
          // body — the visibility tail would silently vanish on exactly the
          // turns an injected agent could exploit. Carry it as an extra
          // markdown block instead (skipped only at the schema's 12-block
          // cap — rare, and the metric below reflects computed-not-shown by
          // design, documented in knowledge-base.md).
          const declaredContentBlocks = reportedState?.content_blocks?.map((b) =>
            b.type === "markdown" ? { ...b, content: sanitizeOperatorMarkdown(b.content) } : b,
          );
          const contentBlocksWithTail =
            declaredContentBlocks &&
            declaredContentBlocks.length > 0 &&
            mechanicalTailLines.length > 0 &&
            declaredContentBlocks.length < 12
              ? [
                  ...declaredContentBlocks,
                  { type: "markdown" as const, content: mechanicalTailLines.join("\n") },
                ]
              : declaredContentBlocks;

          // The turn ended but work it kicked off is still running in the
          // agent process (pooled claude: background shells / Agent forks), or
          // the agent itself said it isn't done. "✅ 完成" would be a false
          // claim; ready/failed from the agent still win.
          const workStillRunning = workStillRunningEarly;
          const neutralTitle =
            nextLifecycle === "suspended" && success && !failureReason
              ? "⏸ 等待确认"
              : workStillRunning
                ? "⏳ 进行中"
                : undefined;

          const decisionRecord: DecisionFileRecord =
            resolvedQuestionForm && effectiveQuestionFormToken
              ? {
                  version: effectiveQuestionFormToken,
                  kind: "question_form",
                  questionForm: resolvedQuestionForm,
                  ...(reportedState?.choice_prompt
                    ? { choicePrompt: reportedState.choice_prompt }
                    : {}),
                }
              : {
                  version: reportedState?.choices?.length
                    ? decisionVersion(reportedState.choices, reportedState.choice_prompt)
                    : null,
                  ...(reportedState?.choices?.length ? { kind: "choices" } : {}),
                };
          await writeDecisionFileAtomic(
            path.join(worktreePath, ".larkway", "decision.json"),
            decisionRecord,
          );
          // Thin-channel Feishu Cloud Doc (`docx`) overflow safeguard (`BL-58.3`):
          // triggers ONLY near Feishu CardKit's 30KB physical limit (default
          // `24,000` chars) or when explicitly requested via `deliverable_doc` /
          // `deliverable_doc_title` in `state.json`. Regular Cloud Doc authoring
          // and visual formatting belong to the agent's own skills.
          let effectiveCardBodyWithTail = cardBodyWithTail;
          const docThreshold =
            this.deps.deliverableDocThresholdChars ??
            DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS;
          const wantsDeliverableDoc =
            Boolean(this.deps.deliverableDocClient) &&
            success &&
            !failureReason &&
            !stoppedByUser &&
            !result.interrupted &&
            !cardKitTimeoutFailure &&
            !isSilentTriage &&
            !isLobbySession &&
            reportedState?.deliverable_doc !== false &&
            !declaredContentBlocks?.length &&
            (reportedState?.deliverable_doc === true ||
              Boolean(reportedState?.deliverable_doc_title) ||
              effectiveSanitizedBody.length >= docThreshold);
          if (wantsDeliverableDoc && this.deps.deliverableDocClient) {
            const derivedTopicTitle = deriveTopicDisplayTitle({
              declaredTitle: reportedState?.title ?? currentExisting?.title,
              rootText: currentExisting?.rootText ?? parsed.text,
              fallbackText: parsed.text,
              threadId,
            });
            const semanticTopicTitle = derivedTopicTitle.startsWith("专项话题 ")
              ? undefined
              : derivedTopicTitle;
            const docTitle = deriveDeliverableDocTitle({
              explicitTitle: reportedState?.deliverable_doc_title,
              topicTitle: semanticTopicTitle,
              markdown: effectiveSanitizedBody,
            });
            const publishedDoc = await this.deps.deliverableDocClient
              .publishMarkdownDoc({
                chatId: parsed.chatId,
                chatType: parsed.raw.chat_type,
                senderOpenId,
                title: docTitle,
                markdown: effectiveSanitizedBody,
              })
              .catch(() => null);
            if (publishedDoc) {
              const summaryBody = buildDeliverableDocSummaryCardBody({
                title: publishedDoc.title,
                docUrl: publishedDoc.url,
                fullMarkdown: effectiveSanitizedBody,
              });
              effectiveCardBodyWithTail =
                mechanicalTailLines.length > 0
                  ? `${summaryBody}\n\n${mechanicalTailLines.join("\n")}`
                  : summaryBody;
            }
          }

          const isSuspendedApprovalCard =
            nextLifecycle === "suspended" && success && !failureReason;
          const resolvedCardTitleOverride =
            budgetExhausted ? "预算耗尽" : stoppedByUser ? "已停止" : result.interrupted || cardKitTimeoutFailure ? "已中断" :
              reportedState?.card_title ?? neutralTitle;
          let baseCardPayload = {
            finalText: effectiveCardBodyWithTail,
            success,
            failureReason: cardDisplayFailureReason,
            titleOverride: resolvedCardTitleOverride,
            colorOverride:
              budgetExhausted ? undefined : stoppedByUser ? "neutral" : result.interrupted || cardKitTimeoutFailure ? undefined :
                reportedState?.card_color ?? (neutralTitle ? "neutral" : undefined),
            // V2 dynamic-choice buttons / multi-question form — agent-declared,
            // rendered verbatim. reportedState is null when state.json wasn't
            // freshly written (stale-guard), so stale leftover controls never reappear.
            choices: resolvedQuestionForm ? undefined : reportedState?.choices,
            choicePrompt: reportedState?.choice_prompt ?? resolvedQuestionForm?.prompt,
            questionForm: resolvedQuestionForm ?? undefined,
            questionFormToken: effectiveQuestionFormToken,
            threadId,
            chatType: parsed.raw.chat_type,
            imageBlocks: reportedState?.image_blocks,
            contentBlocks: contentBlocksWithTail,
          };

          turnPerf.mark("finalizeStartAt");
          // WP-8: the final card no longer waits for the task-signal chain
          // started above; both run concurrently and are joined below.
          const finalizeCard = async (): Promise<void> => {
            if (isSilentTriage) {
              await removeProcessingReactionPreRunner();
              if (isLobbyConfiguredChat) {
                if (isSilentTriageSuppressed) {
                  const sessionsRoot =
                    this.deps.conventions.workspaceSessionsDir ??
                    this.deps.conventions.worktreesDir;
                  const patrolNote =
                    reportedState?.patrol_note?.trim() || "静默研判正常，无异常";
                  await recordSilentPatrolCheckin(
                    resolveLobbyPatrolHealthPath(sessionsRoot, parsed.chatId),
                    {
                      note: patrolNote,
                      ok: success && !failureReason,
                      incrementSilentFiltered: true,
                    },
                  ).catch((err) => {
                    console.warn(
                      "[bridge.handler] recordSilentPatrolCheckin failed (continuing):",
                      err,
                    );
                  });
                }
                void this.deps.statusBoard?.notePatrolHeartbeat({
                  chatId: parsed.chatId,
                  silentSuppressed: isSilentTriageSuppressed,
                  ...(isSilentTriageSuppressed
                    ? (reportedState?.patrol_note
                        ? { summary: reportedState.patrol_note }
                        : {})
                    : { summary: effectiveSanitizedBody }),
                });
                this.deps.statusBoard?.scheduleRefresh(parsed.chatId);
              }
              if (isSilentTriageSuppressed) {
                await recordEvent({
                  status: "running",
                  appendPath: "静默研判无风险",
                  reason: "后台静默研判确认无需打扰群主区，0 消息结束本轮。",
                });
              } else if (!silentTriagePostedMessageId) {
                await recordEvent({
                  status: "running",
                  appendPath: "静默研判无顶层通道",
                  reason: "后台静默研判完成，但未配置顶层 postClient 或发送失败，跳过回复卡。",
                });
              }
              turnPerf.markFinalizeEnd(undefined);
              return;
            }
            if (reportedState?.react_emoji) {
              await this.deps.client.addMessageReaction?.(messageId, reportedState.react_emoji);
            }
            const lobbyWantsSilentSettlement =
              (deferLobbySurface || isLobbySession) &&
              !explicitlyMentionedBot &&
              !promotedByExplicitMention &&
              success &&
              !hasTopicDispatches &&
              (reportedState?.suppress_reply === true || isSilentLobbyAnswerText(sanitizedCardBody));
            if (lobbyWantsSilentSettlement) {
              if (!cardKitProgress && !card) {
                await removeProcessingReactionPreRunner();
                if (isLobbySession && isLobbyConfiguredChat) {
                  this.deps.ambientFeedback?.clearSilentProactiveTurn(parsed.chatId, messageId);
                }
                await recordEvent({
                  status: "running",
                  appendPath: reportedState?.react_emoji ? "表情轻反馈" : "静默旁听",
                  reason: reportedState?.react_emoji
                    ? `群主区仅添加表情 ${reportedState.react_emoji}，不发回复卡片。`
                    : "群主区判定无需插话，静默完成本轮。",
                });
                turnPerf.markFinalizeEnd(undefined);
                return;
              }
              // A deferred lobby turn popped a placeholder card during sustained
              // substantive work (or explicit progress), yet still concluded silently.
              // Prefer recalling the placeholder card via Feishu delete API so zero
              // stale card remains; if recall is unavailable or fails, finalize cleanly
              // with a neutral quiet status instead of ever leaking `[SILENT]` or an
              // eternal "努力回答中..." card.
              if (cardKitProgress) {
                await cardKitProgress.drain().catch(() => {});
              }
              const liveCardMessageId = cardKitProgress?.messageId ?? card?.messageId;
              const recalled =
                liveCardMessageId && this.deps.client.deleteMessage
                  ? await this.deps.client.deleteMessage(liveCardMessageId).catch(() => false)
                  : false;
              if (recalled) {
                cardKitProgress?.close();
                await card?.cancel?.();
                await deleteCardKitFile(worktreePath);
                await deleteCardFile(worktreePath);
                await removeProcessingReactionPreRunner();
                if (isLobbySession && isLobbyConfiguredChat) {
                  this.deps.ambientFeedback?.clearSilentProactiveTurn(parsed.chatId, messageId);
                }
                await recordEvent({
                  status: "running",
                  appendPath: reportedState?.react_emoji ? "表情轻反馈（已撤回占位卡）" : "静默旁听（已撤回占位卡）",
                  reason: "重活阶段曾弹出占位卡，最终判定无需群主区回复，已撤回占位卡保持零残留。",
                });
                turnPerf.markFinalizeEnd(undefined);
                return;
              }
              baseCardPayload = {
                ...baseCardPayload,
                finalText: "已核查完毕，当前无需额外处理。",
                choices: undefined,
                choicePrompt: undefined,
                questionForm: undefined,
                questionFormToken: undefined,
                imageBlocks: undefined,
                contentBlocks: undefined,
              };
            }
            if (deferLobbySurface && !cardKitProgress && !card) {
              await commitLobbySurface({ force: true });
            }
            if (isLobbySession && isLobbyConfiguredChat && !explicitlyMentionedBot && !isSilentTriage) {
              const replyMessageId = cardKitProgress?.messageId ?? card?.messageId;
              if (replyMessageId) {
                this.deps.ambientFeedback?.noteProactiveReplyDelivered({
                  chatId: parsed.chatId,
                  triggerMessageId: messageId,
                  replyMessageId,
                  triggerSenderId: senderOpenId,
                  text: parsed.text,
                });
              }
            }
            if (cardKitProgress) {
              const declaredMentions = reportedState?.response_surface?.post?.mentions ?? [];
              const responseSurfacePostDeclared = reportedState?.response_surface?.post !== undefined;
              const mentionPolicyResults = declaredMentions.map((mention) => ({
                mention,
                policy: evaluateResponseSurfaceMentionPolicy(prototypeConfig, mention.user_id),
              }));
              const mentions = mentionPolicyResults
                .filter(({ policy }) => policy.allowed)
                .map(({ mention }) => mention);
              const blockedMentionRules = mentionPolicyResults
                .filter(({ policy }) => !policy.allowed)
                .map(({ policy }) => policy.rule);
              if (responseSurfacePostDeclared && declaredMentions.length === 0) {
                const reason = "response_surface.post was declared with an empty mentions array.";
                console.warn("[bridge.handler] response_surface post has no mentions");
                await recordEvent({
                  status: "running",
                  appendPath: "mention 诊断",
                  reason,
                });
              } else if (declaredMentions.length > mentions.length) {
                const reason =
                  `response_surface mentions filtered by policy: ` +
                  `${mentions.length}/${declaredMentions.length} allowed; ` +
                  `blocked rules: ${summarizeMentionPolicyRules(blockedMentionRules)}.`;
                console.warn("[bridge.handler] response_surface mention policy filtered targets");
                await recordEvent({
                  status: "running",
                  appendPath: "mention 诊断",
                  reason,
                });
              }
              try {
                // COT-in-card: a failed turn (bot-reported failure OR idle-timeout
                // interrupt — both set success=false) settles the reasoning panel
                // with the errored title. No-op when no panel was created.
                if (!success) cardKitProgress.markCotError();
                const finalizeRes = await cardKitProgress.finalize({
                  executionStatus: stoppedByUser ? "本轮已停止" : budgetExhausted ? "本轮预算耗尽" : result.interrupted ? "本轮已中断" : success ? "本轮已结束" : "本轮执行失败",
                  title: baseCardPayload.titleOverride,
                  ...(isSuspendedApprovalCard
                    ? {
                        headerTitle: baseCardPayload.titleOverride ?? "⏸ 等待确认",
                        headerTemplate: "orange" as const,
                      }
                    : {}),
                  threadId,
                  chatType: parsed.raw.chat_type,
                  finalText: baseCardPayload.finalText,
                  mentions,
                  choices: baseCardPayload.choices,
                  choicePrompt: baseCardPayload.choicePrompt,
                  questionForm: baseCardPayload.questionForm,
                  questionFormToken: baseCardPayload.questionFormToken,
                  imageBlocks: baseCardPayload.imageBlocks,
                  contentBlocks: baseCardPayload.contentBlocks,
                });
                const pendingOverflowChunks = finalizeRes?.overflowText
                  ? prepareCardKitOverflowChunks({
                      botId: this.deps.botConfig?.id ?? "v1-default",
                      threadId,
                      triggerMessageId: settleMessageId,
                      overflowText: finalizeRes.overflowText,
                    })
                  : [];
                if (pendingOverflowChunks.length > 0 && this.deps.postClient) {
                  // Persist unsent overflow chunks in cardkit.json BEFORE posting
                  // so a crash or partial failure can resume cleanly on restart
                  // using the exact same idempotency keys.
                  await updateCardKitRecord({
                    status: "finalized",
                    sequence: cardKitProgress.sequence,
                    pendingOverflow: {
                      triggerMessageId: settleMessageId,
                      chunks: pendingOverflowChunks,
                    },
                  });
                  const delivery = await sendCardKitOverflowChunks({
                    postClient: this.deps.postClient,
                    replyToMessageId: replyAnchorId,
                    replyInThread,
                    chunks: pendingOverflowChunks,
                    onChunkSent: async (idx) => {
                      pendingOverflowChunks[idx]!.sent = true;
                      await updateCardKitRecord({
                        pendingOverflow: {
                          triggerMessageId: settleMessageId,
                          chunks: pendingOverflowChunks,
                        },
                      }).catch((saveErr) => {
                        console.warn("[bridge.handler] checkpoint overflow chunk failed:", saveErr);
                      });
                    },
                  });
                  if (delivery.sent === delivery.total) {
                    await deleteCardKitFile(worktreePath);
                  } else {
                    await recordEvent({
                      status: "running",
                      appendPath: "超长续发部分失败",
                      reason:
                        `CardKit 超长续发仅成功 ${delivery.sent}/${delivery.total} 段` +
                        (delivery.error ? `（${delivery.error}）` : "") +
                        `，未发段落已保留在 cardkit.json 等待恢复。`,
                    });
                  }
                } else {
                  await updateCardKitRecord({
                    status: "finalized",
                    sequence: cardKitProgress.sequence,
                  });
                  await deleteCardKitFile(worktreePath);
                  if (pendingOverflowChunks.length > 0 && !this.deps.postClient) {
                    await recordEvent({
                      status: "running",
                      appendPath: "超长续发跳过",
                      reason: "CardKit 正文超出 30KB，但未配置 postClient，无法发送续发消息。",
                    });
                  }
                }
              } catch (err) {
                const fallbackReason =
                  `CardKit finalize failed; visible legacy card fallback used: ${String(err)}`;
                console.warn("[bridge.handler] CardKit finalize failed; using card fallback:", err);
                cardKitProgress.close();
                try {
                  card = await this.deps.cardRenderer.start(replyAnchorId, { replyInThread, threadId });
                  await writeCardFile(worktreePath, {
                    messageId: card.messageId,
                    chatId: parsed.chatId,
                    threadId,
                    botId: this.deps.botConfig?.id ?? "",
                    replyInThread,
                    createdAt: new Date().toISOString(),
                  }).catch((writeErr) => {
                    console.warn("[bridge.handler] writeCardFile(cardkit fallback) failed:", writeErr);
                  });
                  await card.finalize({
                    ...baseCardPayload,
                    success: false,
                    // Only the mirrors already out: an in-process peer's waits
                    // for this delivery, so it is not named here.
                    failureReason: withHandoffSentNote(fallbackReason, handoffsSentTo),
                  });
                  await updateCardKitRecord({
                    status: "fallback_visible",
                    sequence: cardKitProgress.sequence,
                    lastVisibleFallbackMessageId: card.messageId,
                  });
                  await deleteCardFile(worktreePath);
                } catch (legacyErr) {
                  const postFallback = await createOnlyPostFallback({
                    postClient: this.deps.postClient,
                    replyToMessageId: replyAnchorId,
                    replyInThread,
                    botId: this.deps.botConfig?.id ?? "v1-default",
                    threadId,
                    triggerMessageId: settleMessageId,
                    finalText: baseCardPayload.finalText,
                    failureReason: withHandoffSentNote(
                      `${fallbackReason}; legacy visible card fallback also failed: ${String(legacyErr)}`,
                      handoffsSentTo,
                    ),
                    title: baseCardPayload.titleOverride ?? "Larkway fallback",
                    logPrefix: "[bridge.handler]",
                  });
                  if (postFallback) {
                    await updateCardKitRecord({
                      status: "fallback_visible",
                      sequence: cardKitProgress.sequence,
                      lastVisibleFallbackMessageId: postFallback.messageId,
                    });
                    await deleteCardFile(worktreePath);
                    await deleteCardKitFile(worktreePath);
                  }
                }
              }
            } else {
              if (!card) {
                try {
                  card = await this.deps.cardRenderer.start(replyAnchorId, { replyInThread, threadId });
                  try {
                    await writeCardFile(worktreePath, {
                      messageId: card.messageId,
                      chatId: parsed.chatId,
                      threadId,
                      botId: this.deps.botConfig?.id ?? "",
                      replyInThread,
                      createdAt: new Date().toISOString(),
                    });
                  } catch (err) {
                    console.warn("[bridge.handler] writeCardFile(late) failed (continuing):", err);
                  }
                } catch (err) {
                  console.error(
                    "[bridge.handler] late visible card fallback start failed; creating post fallback:",
                    err,
                  );
                  const failureReason = [
                    legacyCardStartFailed
                      ? `initial legacy visible card start failed: ${legacyCardStartFailureReason ?? "unknown"}`
                      : undefined,
                    `late legacy visible card fallback start failed: ${String(err)}`,
                  ]
                    .filter((part): part is string => !!part)
                    .join("; ");
                  const postFallback = await createOnlyPostFallback({
                    postClient: this.deps.postClient,
                    replyToMessageId: replyAnchorId,
                    replyInThread,
                    botId: this.deps.botConfig?.id ?? "v1-default",
                    threadId,
                    triggerMessageId: settleMessageId,
                    finalText: baseCardPayload.finalText,
                    failureReason: withHandoffSentNote(failureReason, handoffsSentTo),
                    title: baseCardPayload.titleOverride ?? "Larkway fallback",
                    logPrefix: "[bridge.handler]",
                  });
                  if (!postFallback) throw err;
                }
              }

              if (card) {
                await card.finalize(baseCardPayload);

                // Card was finalized successfully — drop its card.json so boot
                // reconcile doesn't re-finalize an already-finalized card.
                await deleteCardFile(worktreePath);
              }
            }
            turnPerf.markFinalizeEnd(cardKitProgress?.callDurationsMs);
          };
          const cardDelivered = finalizeCard();

          // Peer-handoff fast path (local dispatch + Feishu mirror) — before
          // terminal bookkeeping. Best-effort by design: a handoff problem must
          // never fail an otherwise-successful turn (each entry degrades to a
          // recorded diagnostic; WS delivery remains the fallback whenever local
          // dispatch doesn't apply).
          // WP-8: runs alongside the final card instead of after it.
          //   - Peer in ANOTHER process: its mirror post goes out right away.
          //     The mirror's WS copy is that peer's only path, so it can wake
          //     before this card is final or this turn's claim has landed.
          //   - Peer hosted in THIS process: the mirror and the local dispatch
          //     both wait for the card (it must not read this card mid-stream)
          //     and for the task-signal chain (this turn's claim lands before
          //     that peer's turn starts; its pre-runner claim check reads this
          //     bot's store). Both, because the mirror's WS copy wakes that
          //     peer just as the local dispatch does.
          // A rejected card still lets the handoffs through (allSettled): the
          // agent's handoff stands, and the turn then fails as before.
          const inProcessHandoffAfter = Promise.allSettled([cardDelivered, taskSignalsSettled]);
          const declaredHandoffs = reportedState?.handoffs;
          const handoffsSettled =
            declaredHandoffs && declaredHandoffs.length > 0
              ? (async (): Promise<void> => {
                  const handoffsStartedAt = Date.now();
                  try {
                    // Topic order card → bubble → mirror: a post-card bubble
                    // still being created is waited for, within a bound.
                    if (bubbleCreate) {
                      await Promise.race([
                        bubbleCreate.catch(() => undefined),
                        new Promise((resolve) => {
                          const t = setTimeout(resolve, this.deps.handoffBubbleWaitMs ?? HANDOFF_BUBBLE_WAIT_MS);
                          t.unref?.();
                        }),
                      ]);
                    }
                    const outcomes = await processHandoffs({
                      handoffs: declaredHandoffs,
                      // WP-2 (b): a delta turn rendered without the live roster, so
                      // settle it for the @ targets now (a full turn's is already in,
                      // unless it went model-first on a cold lookup, WP-10).
                      // A turn-start answer served "stale" came with a refresh; by now
                      // it has usually landed, so ask again (a lookup that finds
                      // nothing keeps the turn-start peers).
                      peers:
                        (rosterTask
                          ? rosterLookup.cache === "stale" && lookUpPeers
                            ? await lookUpPeers({}, { fallback: await rosterTask, record: false })
                            : await rosterTask
                          : effectivePeers) ?? [],
                      roster: this.deps.taskHandleMentionRoster ?? [],
                      selfBotId: this.deps.botConfig?.id ?? "v1-default",
                      postClient: this.deps.postClient,
                      registry: this.deps.localHandoffRegistry,
                      replyAnchorId,
                      chatId: parsed.chatId,
                      threadId,
                      triggerMessageId: settleMessageId,
                      localDispatchEnabled: process.env["LARKWAY_LOCAL_HANDOFF"] !== "off",
                      inProcessHandoffAfter,
                      onMirrorPosted: (peerName) => handoffsSentTo.push(peerName),
                    });
                    for (const o of outcomes) {
                      await recordEvent({
                        status: "running",
                        appendPath: "peer handoff",
                        reason: `→ ${o.to}: ${o.detail}`,
                      });
                    }
                  } catch (err) {
                    console.warn("[bridge.handler] processHandoffs failed (turn unaffected):", err);
                  }
                  turnPerf.addMs("handoffMs", Date.now() - handoffsStartedAt);
                })()
              : undefined;

          // WP-8 join. The card delivery's error is the turn's error (same as
          // when it was awaited inline); the handoffs, task signals, and
          // transcript append never reject and settle before handleOne returns.
          const [cardDelivery] = await Promise.allSettled([cardDelivered, handoffsSettled, taskSignalsSettled, transcriptSaved]);
          if (cardDelivery.status === "rejected") throw cardDelivery.reason;

          // BL-49 "任务卡黑洞" diagnostic. The v5 main path has no equivalent of
          // the 辅路径's candidate black-hole alert (§14.1): if the agent simply
          // never declares `task_handle.create`, a long-running thread silently
          // has no tracking handle and NOBODY finds out — which is precisely why
          // the low create rate went unnoticed until the 2026-07-27 dogfood.
          // This is observability only: a runtime-event line for the operator
          // dashboard, no user-visible output, no nudge, no bridge-side judgment
          // about whether a card SHOULD exist (that stays the agent's call).
          {
            const turnsSoFar = (existing?.turnCount ?? 0) + 1;
            const stillNoCard = !(this.deps.taskHandleClaimedLookup?.(threadId) ?? false);
            if (!isLobbySession && stillNoCard && turnsSoFar >= TASK_CARD_BLACKHOLE_TURNS) {
              await recordEvent({
                status: "running",
                appendPath: "任务卡黑洞",
                reason:
                  `本话题已进行 ${turnsSoFar} 轮仍无任务卡(agent 未声明 task_handle.create)。` +
                  `跨轮次的活没有任务卡 = 用户没有追踪入口/推送。仅诊断,不影响本轮。`,
              });
            }
          }

          // WP-0: the turn is delivered — write its perf sample (see donePerf).
          turnPerf.mark("finishedAt");
          writeDonePerf();

          // Terminal SUCCESS: promote the message out of in-flight into the
          // persisted seen set so it is never re-dispatched (live WS or gap-fill,
          // this process or post-restart). This is the single terminal call on
          // the success path (Fix B / Bug #10 + self-heal in-flight tracking).
          settle(true);
          turnTerminalRecorded = true;
          await recordEvent(
            {
              status: "completed",
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - eventStartedAt,
              appendPath: "已完成",
              reason: "Agent 已结束，消息已确认。",
            },
            { sync: true },
          );
          // `success` here is the state.json/exitCode-derived business outcome
          // (may be false even though the bridge dispatch itself completed
          // cleanly, e.g. bot reported status=failed) — maps 1:1 onto the
          // task-handle "completed"/"failed" writeback (docs/task-handle.md §5.1).
          // `agentDeclaredDone` is passed through verbatim from the agent's own
          // `task_handle.done` declaration (dogfood fix V1) — the bridge makes
          // no judgment of its own about whether a successful turn means the
          // task is actually delivered; see src/tasklist/writeback.ts.
          // Adversarial-review fix: the task writeback + peer-mention matcher
          // consume the PRE-TAIL body (`cardBody`), not finalText — otherwise
          // the G6 visibility tail (diffstat lines) leaks into Feishu task
          // descriptions via writeback's note-fallback, and a diffstat path /
          // agent note containing a peer's display name would raise a
          // spurious handoff-mention signal.
          await invokeTaskHandleLifecycle(
            success
              ? {
                  status: "completed",
                  finalText: cardBody,
                  agentDeclaredDone: reportedState?.task_handle?.done === true,
                  note: reportedState?.task_handle?.note,
                  mentionedPeerBotIds: this.#matchMentionedPeers(cardBody),
                  turnReceivedAt,
                }
              : {
                  status: "failed",
                  failureReason: failureReason ?? cardBody,
                  note: reportedState?.task_handle?.note,
                },
          );

          // Success — exit the retry loop
          break;
        } catch (spawnErr) {
          writeDonePerf();
          if (!perfRecorded) {
            perfRecorded = true;
            const errorSample: PerfSample = {
              botId, threadId, backend,
              spawnedAt: new Date(runnerStartedAt).toISOString(),
              promptChars: prompt.length,
              wrapperChars: prompt.length - userTextChars,
              promptMode: currentIsNewThread || forceFreshSession || promptMode === "full" ? "full" : "delta",
              spawnToFirstAnswerMs: firstAnswerAt === undefined ? undefined : firstAnswerAt - runnerStartedAt,
              toolUseCount: toolUseTotalCount,
              turnDurationMs: Date.now() - runnerStartedAt,
              runnerError: true,
            };
            // WP-10: a model-first lane may still be opening the surfaces —
            // fill the sample once it is done, so it carries their timings.
            // Not awaited: the retry and the outer catch wait for the lane.
            const writeErrorSample = (): void => void recordPerf(turnPerf.fill(errorSample));
            if (surfaceReady) void surfaceReady.then(writeErrorSample);
            else writeErrorSample();
          }
          // The watchdog interval is created BEFORE this try; the success path
          // clears it after handle.done, but this path used to leak it — worst
          // when toolsInFlight>0 froze the tick (a tool_use whose subprocess
          // died never sends tool_result), leaving a permanent interval.
          if (idleWatchdog) {
            clearInterval(idleWatchdog);
            idleWatchdog = undefined;
          }
          clearDeferredEscalationTimers();
          if (stopKey) this.activeTurnStops.delete(stopKey);
      const pendingWaiter = this.topicDispatchLinkWaiters.get(settleMessageId);
      if (pendingWaiter) {
        this.topicDispatchLinkWaiters.delete(settleMessageId);
        pendingWaiter(undefined);
      }
          if (this.activeInputs.get(threadId)?.handle === handle) this.activeInputs.delete(threadId);
          // Stale-session fallback: if the backend rejected --resume/thread
          // resume with a ghost session, purge the record and retry once
          // without resume (fresh session).
          const errMsg = String((spawnErr as Error).message ?? spawnErr);
          // Backend-specific ghost-session signatures:
          //   claude: `--resume` of a purged session → "No conversation found"
          //   codex:  thread/resume of a purged/rotated ~/.codex thread →
          //           "codex app-server thread/resume failed: no rollout found
          //           for thread id …" (empirically verified against codex-cli
          //           0.140.0 app-server: bogus threadId → JSON-RPC error
          //           -32600 "no rollout found …").
          // The codex arm requires BOTH substrings: matching any thread/resume
          // failure would let a TRANSIENT error (locked rollout file during a
          // codex self-upgrade, app-server hiccup) irreversibly purge a valid
          // session mapping. A transient still fails this turn — recoverable —
          // while the record survives. Without the codex arm at all, a bot
          // whose owner cleaned ~/.codex failed EVERY @ on old threads forever.
          const isStaleSessionErr =
            errMsg.includes("No conversation found") ||
            (errMsg.includes("thread/resume failed") &&
              errMsg.includes("no rollout found"));
          if (attempt === 1 && currentExisting != null && isStaleSessionErr) {
            // 批H H1: ghost purge joins the unified fresh-start pipeline.
            // Mark (never delete) the record — createdTs/rootText/chatId
            // survive — and, on agent_workspace, retry WITH a seed built by
            // the shared builder (re-entrant by design: pure reads). The old
            // behavior (delete + context-free new thread) remains only as the
            // legacy-runtime degradation, minus the delete.
            console.warn(
              `[bridge.handler] stale session ${currentExisting.sessionId} for thread ${threadId}` +
                ` — fresh-start marker (ghost-purge), retrying without resume`,
            );
            await this.deps.sessionStore
              .markNeedsFreshStart(threadId, botId, "ghost-purge", Date.now())
              .catch((err) =>
                console.warn("[bridge.handler] ghost-purge marker write failed (continuing):", err),
              );
            const ghostMarker = { reason: "ghost-purge" as const, at: Date.now() };
            // Keep the record in-memory (write-back preserves identity fields;
            // the anomaly branch would carry the marker if the retry dies
            // before system_init, so the NEXT turn retries the fresh start).
            // consecutiveStuckCount is dropped to mirror markNeedsFreshStart's
            // on-disk zeroing (adversarial-review fix: the retry's finalize
            // reads prevStuckCount from THIS object — carrying the old streak
            // could poison-reset a brand-new session on its very first hang).
            currentExisting = {
              ...currentExisting,
              sessionId: "",
              needsFreshStart: ghostMarker,
              consecutiveStuckCount: undefined,
            };
            forceFreshSession = true;
            reseedReason = "ghost-purge";
            if (isAgentWorkspace) {
              let harvestFallbackPath: string | undefined;
              if (currentExisting.harvestedAt) {
                try {
                  harvestFallbackPath = await findSessionHarvest(metricBotId, threadId, this.deps.botConfig?.sharedKnowledge === true);
                } catch {
                  /* unsafe path segment — no fallback */
                }
              }
              const seed = await buildFreshStartSeed({
                sessionPath: worktreePath,
                harvestPath: harvestFallbackPath,
              });
              sessionReseed = { reason: "ghost-purge", ...seed };
              this.deps.recordMemoryMetric?.({
                type: "reseed",
                at: Date.now(),
                botId: metricBotId,
                threadId,
                reason: "ghost-purge",
                summaryWasPlaceholder: seed.summaryExcerpt === undefined,
              });
            }
            await recordEvent({
              status: "running",
              appendPath: "session 换血(ghost-purge)",
              reason:
                `旧后端 session resume 失败(${errMsg.slice(0, 120)});` +
                `记录保留、带种子重试全新 session。`,
            });
            continue;
          }
          // Not a stale-session error, or already on retry — propagate to outer catch
          throw spawnErr;
        }
      }
    } catch (err) {
      console.error("[bridge.handler] handleOne failed for thread", threadId, err);
      // WP-10: a model-first turn can fail (run() throwing, the stream dying,
      // a setup step) while its lane is still opening the card; the failure
      // card below needs it, and nothing may outlive the turn as an orphan
      // 努力回答中 card. Never rejects.
      if (surfaceReady) await surfaceReady;
      // v4.2 round-2 fix: exception exits (spawn throw, pre-finalize throw)
      // bypass the success-path outcome write — without this, a STALE
      // "completed" from an earlier turn masks a peer whose post-mention turn
      // died before finalize (handoff revision 5 degrades to the grace tier).
      this.threadLastOutcome.set(threadId, "failed");
      // Close the COT bubble as errored. Fire-and-forget (same rationale as the
      // success path): the error teardown below — reaction removal, event log,
      // markUnhandled self-heal — must not wait on a best-effort COT call.
      // finalize() is idempotent + never throws (the finally has no close();
      // its finalize chain also clears the throttle timer, and carries this
      // message to a bubble adopted after this point).
      cotTurnOutcome = "error";
      cotTurnMessage = String(err);
      if (cotPublisher) {
        const publisher = cotPublisher;
        const ledgerAt = cotFileAt;
        void publisher
          .finalize("error", { message: cotTurnMessage })
          // The ledger delete belongs on THIS chain too. Round 5 moved it onto the
          // success path's finalize and left the catch without one, so every
          // rejecting turn — the documented cold-claude contract for a self-initiated
          // non-zero exit, and the pooled mid-stream-death contract — stranded
          // cot.json. The finally's backstop cannot cover it: it reads the memo,
          // which this call has not written yet (independent review, round 6).
          .then(async (completed) => {
            if (!completed || !ledgerAt || !publisher.bubbleRef) return;
            await cotPersistWriteSettled();
            await deleteCotFileIfMatches(ledgerAt, publisher.bubbleRef.cotId);
          })
          .catch(() => {
          /* best-effort COT completion — never affects error teardown */
        });
      }
      clearDeferredEscalationTimers();
      const hadPrimaryReaction = processingReactionIds.has(messageId);
      await removeProcessingReactionPreRunner(false);
      if (!hadPrimaryReaction && !deferLobbySurface) {
        await this.deps.client.removeProcessingReaction?.(messageId);
      }
      // WP-8: a throw after state.json was read (session write, card delivery)
      // can leave the task-signal chain running. Its claim precedes the failed
      // writeback, and its running-status events precede the terminal record.
      if (taskSignalsSettled) await taskSignalsSettled;
      // Revert turn-start persisted `lifecycle: "processing"` so an exception
      // exit never leaves a previously `closed` or `suspended` topic stuck in
      // "进行中" (or missing from the orange "待拍板" spotlight) on the board.
      if (turnStartProcessingRecord && !normalSessionWriteSettled) {
        const revertedRec = {
          ...turnStartProcessingRecord,
          ...(turnStartPriorLifecycle !== undefined ? { lifecycle: turnStartPriorLifecycle } : {}),
        };
        if (turnStartPriorLifecycle === undefined) {
          delete revertedRec.lifecycle;
        }
        await this.deps.sessionStore.put(revertedRec).catch((revertErr) => {
          console.warn(
            "[bridge.handler] failed to revert turn-start processing lifecycle on exception (continuing):",
            revertErr,
          );
        });
      }
      if (!isLobbySession && parsed.raw.chat_type === "group") {
        this.deps.statusBoard?.settleTopicTurn(parsed.chatId, threadId);
      }
      const preClassified =
        err && typeof err === "object" && "classifiedFailure" in err
          ? (err as { classifiedFailure?: ClassifiedFailure }).classifiedFailure
          : undefined;
      const rawErrMsg = extractErrorMessage(err);
      const classifiedHardFailure =
        preClassified ??
        classifyFailure({
          error: rawErrMsg,
          backend: this.deps.botConfig?.backend,
          cleanupBlocked: processLivenessRefused,
        });
      const safeDiagnosticReason = `[${classifiedHardFailure.code}] ${classifiedHardFailure.rawError ?? sanitizeRawError(rawErrMsg)}`;
      turnTerminalRecorded = true;
      await recordEvent(
        {
          status: "failed",
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - eventStartedAt,
          appendPath: `异常:${classifiedHardFailure.code}`,
          reason: safeDiagnosticReason,
        },
        { sync: true },
      );
      await invokeTaskHandleLifecycle({
        status: "failed",
        failureReason: `${classifiedHardFailure.userSummary} (${classifiedHardFailure.code})`,
      });

      // Terminal FAILURE/ABORT: release the message from in-flight WITHOUT
      // marking it seen, so the next gap-fill window can re-dispatch it. This is
      // the core self-heal — a transient blip (e.g. TLS timeout creating the
      // card, an aborted run) no longer swallows the @ forever; the operator
      // need not re-send. (Replaces the old acknowledge-on-failure, which
      // permanently buried failed turns.)
      settle(false);

      // Best-effort failure card — swallow any finalize error
      const wtPath = this.deps.conventions.runtime === "agent_workspace" &&
        this.deps.conventions.workspaceSessionsDir
        ? path.join(this.deps.conventions.workspaceSessionsDir, threadId)
        : path.join(this.deps.conventions.worktreesDir, threadId);
      // A card delivery that failed is thrown only after the handoffs settled,
      // so every mirror already sent is named here; a failure before them
      // (runner, setup) names none.
      await taskCardProgress?.finish();
      const handoffNoteText =
        handoffsSentTo.length > 0 ? `已交接给 ${handoffsSentTo.join("、")}` : undefined;
      const hardFailureText = formatFailureCardBody(classifiedHardFailure, {
        handoffNote: handoffNoteText,
      });
      const hasValidFeishuReplyAnchor = !isSilentTriage && replyAnchorId.startsWith("om_");
      const createHardFailurePostFallback = async (failureReason: string) => {
        if (!hasValidFeishuReplyAnchor) {
          console.warn(
            `[bridge.handler] skipping hard-failure post fallback for non-Feishu/silent-triage anchor ` +
              `(thread=${threadId} anchor=${replyAnchorId} code=${classifiedHardFailure.code}): ${failureReason}`,
          );
          return undefined;
        }
        const fallback = await createOnlyPostFallback({
          postClient: this.deps.postClient,
          replyToMessageId: replyAnchorId,
          replyInThread,
          botId: this.deps.botConfig?.id ?? "v1-default",
          threadId,
          triggerMessageId: settleMessageId,
          finalText: hardFailureText,
          failureReason,
          title: "Larkway failure fallback",
          logPrefix: "[bridge.handler]",
        });
        if (fallback) {
          await deleteCardFile(wtPath);
          await deleteCardKitFile(wtPath);
        }
        return fallback;
      };
      if (!card && cardKitProgress) {
        try {
          // COT-in-card: this is the hard-crash path — settle the reasoning
          // panel with the errored title. No-op when no panel was created.
          cardKitProgress.markCotError();
          await cardKitProgress.finalize({
            executionStatus: "本轮执行失败",
            finalText: hardFailureText,
          });
          await deleteCardKitFile(wtPath);
        } catch (cardKitFinalizeErr) {
          console.error(
            "[bridge.handler] CardKit failure finalize failed; creating card fallback:",
            cardKitFinalizeErr,
          );
          if (hasValidFeishuReplyAnchor) {
            try {
              card = await this.deps.cardRenderer.start(replyAnchorId, { replyInThread, threadId });
            } catch (cardStartErr) {
              console.error("[bridge.handler] failure card start also failed:", cardStartErr);
              await createHardFailurePostFallback(
                `CardKit failure finalize failed: ${String(cardKitFinalizeErr)}; ` +
                `legacy visible card fallback also failed: ${String(cardStartErr)}`,
              );
            }
          }
        }
      }
      if (!card && !cardKitProgress && !startFailurePostFallbackSent) {
        await createHardFailurePostFallback(
          legacyCardStartFailed
            ? `legacy visible card was unavailable before agent failure: ${legacyCardStartFailureReason ?? "unknown"}`
            : "no visible response surface was available before agent failure",
        );
      }
      if (card) {
        try {
          await card.finalize({
            success: false,
            finalText: formatFailureCardBody(classifiedHardFailure),
            failureReason: withHandoffSentNote(
              `${classifiedHardFailure.userSummary} (${classifiedHardFailure.code})`,
              handoffsSentTo,
            ),
            // No choices on the hard-crash path: reportedState isn't in scope
            // here, and a crashed turn offering pick-an-option buttons is wrong.
          });
        } catch (finalizeErr) {
          console.error("[bridge.handler] finalize(failure) also failed:", finalizeErr);
          await createHardFailurePostFallback(
            `legacy visible failure card finalize failed: ${String(finalizeErr)}`,
          );
        }

        // Drop card.json now the card is finalized (even on failure), so boot
        // reconcile doesn't re-finalize it. worktreePath is recomputed here
        // because it's scoped to the inner try; this catch can't see it.
        // Best-effort (deleteCardFile never throws).
        await deleteCardFile(wtPath);
      }
    }
    } finally {
      clearDeferredEscalationTimers();
      if (processingReactionIds.size > 0) {
        await removeTurnProcessingReactions(settleMessageId, false).catch(() => {});
      }
      await taskCardProgress?.finish();
      // COT safety net. There is deliberately no close() here any more (WP-2):
      // every bubble this turn created goes through the idempotent finalize
      // chained below, which also clears its throttle timer. A close() here
      // raced background adoption — a handle adopted AFTER the success/error
      // finalize site had passed (routine once the post-card create stopped
      // being awaited) was closed first, which turned the chained finalize
      // into a no-op and left the bubble spinning `Working`.
      // Anti-orphan for the background-adopted bubble: a create slower than the
      // 3s budget (or any post-card create, WP-2) can resolve after the turn's
      // finalize site, so cotPublisher was still undefined there — the bubble
      // would be created (RUN_STARTED sent) but never completed. Attach an
      // idempotent finalize to the create promise itself: an already-finalized
      // (early-adopted) handle no-ops via its closed guard; a late one gets
      // completed when it resolves, with the outcome and RUN_ERROR text the
      // success / error site recorded. Never throws.
      if (bubbleCreate) {
        void Promise.resolve(bubbleCreate!)
          .then((handle) =>
          handle
            .finalize(cotTurnOutcome, cotTurnMessage !== undefined ? { message: cotTurnMessage } : undefined)
            .catch(() => false as boolean)
            // `completed` is true only when THIS call performed the completion (a
            // late-adopted bubble the primary path never saw). When the primary
            // already completed it, the memo says so and the delete has already
            // happened there.
            // BL-48: drop cot.json so boot reconcile doesn't re-complete a finished
            // bubble — but ONLY when the platform actually accepted the completion.
            // Deleting unconditionally (the first version) also dropped it when
            // `complete` had been attempted and REJECTED — a transient 500 / expired
            // token / WS blip — leaving the bubble spinning `Working` with the one
            // record that could have recovered it already gone (independent review,
            // round 4). A crash between finalize and delete likewise leaves the file,
            // which is the whole point of the ordering.
            .then(async (completed) => {
              if (!completed || !cotFileAt || !handle.bubbleRef) return;
              await cotPersistWriteSettled();
              await deleteCotFileIfMatches(cotFileAt, handle.bubbleRef.cotId);
            })
            .catch(() => {}),
        );
      }
      // BL-42: drop this turn's /stop kill hook on every exit path (no-op if
      // the happy path already deleted it).
      if (stopKey) this.activeTurnStops.delete(stopKey);
      const pendingWaiter = this.topicDispatchLinkWaiters.get(settleMessageId);
      if (pendingWaiter) {
        this.topicDispatchLinkWaiters.delete(settleMessageId);
        pendingWaiter(undefined);
      }
      // Safety net for EVERY exit path of handleOne. The success site calls
      // settle(true) and the failure catch calls settle(false); both make
      // settled=true so this is a no-op for them. But if anything threw BEFORE
      // reaching either site (e.g. addProcessingReaction rejecting at the top,
      // the card-start finally throwing) it escapes the inner catch and lands
      // here — releasing the message as UNHANDLED instead of stranding it
      // in-flight forever. Idempotent: only the FIRST settle() wins.
      settle(false);
      if (settledThreadId) {
        this.deps.statusBoard?.settleTopicTurn(event.chat_id, settledThreadId);
      }
      // WP-8: handleOne never resolves ahead of its task-signal chain (the
      // success and error paths already joined it; this covers any other exit).
      if (taskSignalsSettled) await taskSignalsSettled;
      await eventWriteChain;
    }
  }
}
