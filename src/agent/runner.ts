/**
 * src/agent/runner.ts
 *
 * Normalised AgentRunner interface + backend registry.
 *
 * This is the extension point for multiple agent backends (Claude, Codex, …).
 * The downstream consumers (card.ts, handler.ts) depend only on this module —
 * they never import a concrete runner directly.
 *
 * Registered backends: ClaudeRunner (src/claude/runner.ts) and CodexRunner
 * (src/codex/runner.ts), wired up via registerRunner() in src/main.ts.
 */

// ---------------------------------------------------------------------------
// Normalised event union  (identical shape to the original ClaudeStreamEvent)
// ---------------------------------------------------------------------------

export type AgentStreamEvent =
  | { type: "system_init"; sessionId: string; raw: unknown }
  /** Completed, explicitly user-facing native commentary; never reasoning or a final result. */
  | { type: "progress_message"; itemId: string; text: string; raw: unknown }
  /** Presentation snapshot of completed progress messages; distinct from the final answer buffer. */
  | { type: "progress_snapshot"; text: string; raw: unknown }
  /**
   * Untrusted assistant/progress prose from the backend. This can include
   * thinking narration, tool-adjacent notes, or final text without channel
   * proof. UI surfaces must not render it.
   */
  | { type: "internal_text"; text: string; raw: unknown }
  /**
   * Trusted final-answer text channel. `answer_delta` appends to the visible
   * answer buffer; `answer_snapshot` replaces it. CardKit streams only these.
   */
  | { type: "answer_delta"; text: string; raw: unknown; seq?: number }
  | { type: "answer_snapshot"; text: string; raw: unknown; seq?: number }
  /** @deprecated Backend text without answer-channel proof. Treat as internal. */
  | { type: "text_delta"; text: string; raw: unknown }
  /**
   * The model's reasoning / chain-of-thought narration — Claude "thinking"
   * content blocks, Codex reasoning items. Distinct from `internal_text`: it
   * is surfaced only in the collapsible COT (思维链) bubble, never in the
   * answer card. `thinking_delta` appends to the reasoning buffer;
   * `thinking_snapshot` carries a complete thinking block, used only as a
   * catch-up when a run streamed no deltas (partial-message streaming off).
   */
  | { type: "thinking_delta"; text: string; raw: unknown }
  | { type: "thinking_snapshot"; text: string; raw: unknown }
  | { type: "tool_use"; toolName: string; toolInput: unknown; raw: unknown }
  | { type: "tool_result"; raw: unknown }
  | {
      type: "result";
      stopReason: string;
      raw: unknown;
      /** WP-0: the turn's native token usage, when the backend reports it. */
      usage?: TurnUsage;
      /**
       * WP-0: total input (cached included) of the turn's LAST model request —
       * i.e. how large the native context had grown. Absent when unknown.
       */
      lastRequestInputTokens?: number;
    }
  | { type: "raw"; raw: unknown };

/**
 * WP-0: one turn's native token usage, summed over every model request the
 * turn made. Normalised across backends so perf.jsonl rows compare:
 *   - inputTokens: input neither read from nor written to the prompt cache
 *     (claude `input_tokens`; codex Δ(`inputTokens` − `cachedInputTokens`);
 *     pi `input`).
 *   - cacheCreationTokens: claude `cache_creation_input_tokens`; codex
 *     Δ`cacheWriteInputTokens` (whether codex also counts these inside
 *     `inputTokens` is unverified — 0 on OpenAI models); pi `cacheWrite`.
 *   - cacheReadTokens: claude `cache_read_input_tokens`; codex
 *     Δ`cachedInputTokens`; pi `cacheRead`.
 *   - outputTokens / reasoningTokens: as the backend reports them (claude's
 *     `thinking_tokens` is a breakdown of `output_tokens`).
 *   - requests: model requests observed this turn, when countable.
 * Codex reports thread-cumulative totals, so its runner takes the DIFFERENCE
 * across the turn (notifications may be replayed — never summed).
 */
export interface TurnUsage {
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  requests?: number;
}

// ---------------------------------------------------------------------------
// Run options  (mirrors RunOptions from src/claude/runner.ts — single source of truth)
// ---------------------------------------------------------------------------

export interface RunOptions {
  prompt: string;
  resumeSessionId?: string;
  /**
   * 批F (F2 session reseed): this turn must start a genuinely FRESH backend
   * session for its thread. Meaningful only to ClaudeProcessPool, whose
   * warm-process cache key deliberately excludes the session id — without
   * this flag a live warm entry would silently continue the OLD session even
   * though the bridge passed no resumeSessionId. The pool retires the
   * thread's live entry first (the fresh turn may then adopt the blank
   * standby). Cold runners and CodexProcessPool need no signal: for them,
   * `resumeSessionId: undefined` alone already means a brand-new session.
   * Callers setting this must also omit resumeSessionId.
   */
  forceFreshSession?: boolean;
  /**
   * Permission posture for the agent subprocess. The words are CLAUDE
   * semantics; each runner translates for its backend — note codex maps
   * everything except "ask" to danger-full-access (there is no codex
   * equivalent of acceptEdits), so "acceptEdits" is NOT a tightening there.
   *
   * Runner-level default is 'acceptEdits', but the bridge (handler.ts)
   * explicitly passes 'bypassPermissions' unless config.permissions.mode
   * overrides it — that is the EFFECTIVE production default (v0.3.18+,
   * see README "Security model").
   */
  permissionMode?: "acceptEdits" | "ask" | "bypassPermissions";
  /** Only passed as --cwd if explicitly provided; omit to let agent cd itself */
  cwd?: string;
  /**
   * Additional working directories for backends that support them. The claude
   * runner maps each entry that ships a Claude skill (a non-empty
   * `.claude/skills/<name>/SKILL.md`) to a repeated `--add-dir` flag — which
   * makes that directory's skills discoverable, the mechanism that surfaces
   * skills shipped inside a repo the agent cloned under the workspace — and
   * likewise each entry whose realpath lies outside `cwd` (a repo symlinked
   * in from elsewhere), for which the flag is also the file-access grant.
   * Other entries are dropped, so they never reach its argv or warm-pool
   * signature. pi instead passes each entry's `.agents/skills` (when present) as
   * `--skill`. Backends without an equivalent (codex: `--add-dir` is
   * sandbox-write-only, no config discovery) ignore this — multica-style
   * wide-options contract: consume what you support, ignore the rest.
   */
  addDirs?: string[];
  /** PID hint location. null disables cwd writes; the bridge tracks managed sessions separately. */
  pidFilePath?: string | null;
  /**
   * The Feishu thread this turn belongs to. Only consumed by a per-thread
   * pooled runner (src/claude/pool.ts) as part of its warm-process cache key
   * — every other runner (cold ClaudeRunner/CodexRunner, CodexProcessPool's
   * bot-level pool) ignores it. Omitted in V1 (no bots/*.yaml) and by any
   * caller that hasn't opted into per-thread pooling; harmless when unset.
   * @default undefined
   */
  threadId?: string;
  /**
   * Optional per-turn wall-clock budget, including startup and tool waits.
   * Undefined or 0 disables it (default); activity does not renew a positive
   * budget. Positive integers must fit Node's timer range (<= 2_147_483_647).
   * Cancellation and process cleanup remain active without a budget.
   */
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** @default 'claude' */
  agentBinPath?: string;
  /**
   * BL-50: when set, the agent subprocess gets
   * LARKSUITE_CLI_CONFIG_DIR=<dir> so its lark-cli calls only see this bot's
   * private profile (identity isolation). Absent → shared global config dir.
   */
  larkCliConfigDir?: string;
  /**
   * Git author/committer identity for commits made in this session.
   * V2: sourced from bots/*.yaml `git_identity` field.
   * If absent, the child uses the host repo/global git config naturally.
   */
  botGitIdentity?: { name: string; email: string };
  /**
   * GitLab PAT to inject as GITLAB_TOKEN env into the agent subprocess.
   * V2: per-bot value resolved by main.ts from `bots/*.yaml gitlab_token_env`.
   * If absent, the child inherits the host Git auth environment unchanged.
   */
  gitlabToken?: string;
  /**
   * Optional per-bot model override (perf plan 批C). Passed through verbatim
   * to the backend CLI — larkway does not validate model ids.
   * @default undefined — unset preserves the backend/host default model.
   */
  model?: string;
  /** True when `model` is an explicit per-session override (e.g. `group_lobby.model`). */
  modelOverride?: boolean;
  /**
   * Optional per-bot reasoning-effort override (perf plan 批C). The claude
   * CLI supports `--effort <low|medium|high|max>` (confirmed, incl. in
   * non-interactive `-p` mode). Codex app-server also supports a per-turn
   * override via `turn/start.effort` (confirmed against the live app-server
   * protocol + model catalog — see codexEffortFromLarkway in
   * src/codex/runner.ts for the low/medium/high/max → low/medium/high/xhigh
   * mapping).
   * @default undefined
   */
  /**
   * Optional per-turn effort/thinking level passed to the backend CLI.
   * For `LiveCodexRunner`, this is normally the boot-time bot default and is
   * superseded by live-reloaded `prepared.settings.effort`; set
   * `effortOverride: true` when this value came from an explicit thread-level
   * `/effort` command so it takes precedence over the bot/host default.
   */
  effort?: string;
  /** True when `effort` is an explicit per-thread `/effort` override. */
  effortOverride?: boolean;
  /**
   * Antigravity-only: pass `--disable-slash-commands` to `agy` so ordinary
   * messages mentioning `/goal` or `/swarm` mid-sentence never accidentally
   * trigger slash-command expansion. Omitted/false when the user explicitly
   * invoked a leading `/swarm` or `/goal` command.
   */
  disableSlashCommands?: boolean;
  /**
   * Antigravity-only: enable eager zero-token Swarm live board polling in the
   * transcript tailer so the Feishu card displays live member/board progress
   * while the coordinator waits on parallel workers.
   */
  enableSwarmProgress?: boolean;
  /** Codex native per-turn tier; null clears a previously selected tier. */
  serviceTier?: string | null;
  /**
   * A0 (docs/larkway-perf-plan.md §3): optional perf-marker sink. Runners
   * invoke this at up to 4 points, each ONCE, with a monotonic timestamp
   * (`performance.now()` — only deltas between markers are meaningful, never
   * treat this as wall-clock/epoch time):
   *   - "spawn": right after the CLI subprocess is spawned.
   *   - "first_line": first stdout line/response observed from the subprocess
   *     (claude: first NDJSON line; codex: the `initialize` JSON-RPC response
   *     — both are simply "the first line read off stdout").
   *   - "session_init": the normalised `system_init` event is about to be
   *     yielded (claude: system/init line; codex: thread.started/thread/started).
   *   - "first_content": the first content-bearing event (answer_delta /
   *     answer_snapshot / internal_text / text_delta) is about to be yielded.
   *   - "agent_start" (pi only, WP-0): pi's own `agent_start` line — the
   *     agent loop began, after process + extension startup.
   * Best-effort only: a throwing callback must never break the runner —
   * see {@link createPerfMarker}, which already swallows for callers.
   * @default undefined — no perf overhead when not wired up.
   */
  onPerfMarker?: (marker: PerfMarkerName, atMs: number) => void;
}

/** A0 perf marker names — see {@link RunOptions.onPerfMarker}. */
export type PerfMarkerName = "spawn" | "first_line" | "session_init" | "first_content" | "agent_start";

/**
 * Build a dedup'd, swallow-on-throw marker function shared by both runners.
 * Each marker name fires at most once per run (later calls for the same name
 * are no-ops) — a runner's generateEvents() loop calls this on every event,
 * so dedup keeps the sink call cheap and the first-occurrence semantics
 * correct without each call site tracking its own "have I marked this yet" flag.
 */
export function createPerfMarker(
  onPerfMarker: RunOptions["onPerfMarker"],
): (marker: PerfMarkerName) => void {
  const seen = new Set<PerfMarkerName>();
  return (marker: PerfMarkerName): void => {
    if (seen.has(marker)) return;
    seen.add(marker);
    try {
      onPerfMarker?.(marker, performance.now());
    } catch {
      /* perf marker callback must never break the runner */
    }
  };
}

/**
 * Fires "session_init" or "first_content" when `eventType` is the
 * corresponding AgentStreamEvent kind; a no-op for every other event type.
 * Shared by both runners so the "which event types count as first content"
 * definition lives in exactly one place (DRY).
 */
export function markPerfForEventType(
  mark: (marker: PerfMarkerName) => void,
  eventType: AgentStreamEvent["type"],
): void {
  if (eventType === "system_init") {
    mark("session_init");
  } else if (
    eventType === "answer_delta" ||
    eventType === "answer_snapshot" ||
    eventType === "progress_message" ||
    eventType === "internal_text" ||
    eventType === "text_delta"
  ) {
    mark("first_content");
  }
}

// ---------------------------------------------------------------------------
// Run handle  (what AgentRunner.run() returns)
// ---------------------------------------------------------------------------

export type SteerResult =
  | { status: "accepted"; threadId: string; turnId: string }
  | { status: "rejected"; reason: string }
  | { status: "unknown"; reason: string };

export interface RunHandle {
  events: AsyncIterable<AgentStreamEvent>;
  /** Append input to THIS native turn. Rejected is safe to queue; unknown must never auto-replay. */
  steer?: (prompt: string) => Promise<SteerResult>;
  /**
   * Cold one-shot process liveness, independent of bounded turn settlement.
   * Resolves only on actual process exit/close or confirmed spawn failure.
   * Warm shared processes omit it. A settled done does not imply this resolved.
   */
  processExited?: Promise<void>;
  /**
   * Set by pooled runners; absent for one-shot runners. `pooled` means this
   * turn ran in a pool-managed child, including that child's first turn;
   * false means the pool fell back to a one-shot child or never dispatched.
   * `resumeMode` is only meaningful when `RunOptions.resumeSessionId` is set:
   * "same-process" means this native thread was already loaded in the
   * current child; "cold" means its history had to be loaded into that
   * child, including a new pool child or one-shot fallback. Thus a pooled
   * resume may still be cold. A new native session has no resumeMode.
   * `backgroundTasksPending` is set (> 0) by a pooled runner whose child
   * still runs background tasks when the turn ended — the
   * agent's work continues after `done`.
   */
  done: Promise<{
    exitCode: number;
    /** Explicit kill/abort/budget expiry, never normal post-result cleanup. */
    interrupted?: boolean;
    /** First explicit stop cause; absent for normal completion/cleanup. */
    interruptionReason?: "cancel" | "timeout";
    sessionId?: string;
    pooled?: boolean;
    resumeMode?: "same-process" | "cold";
    /**
     * How the runner acquired the process for this turn (BL-58 #6):
     *   - "standby": adopted a pre-warmed blank standby process (zero cold start).
     *   - "reused": reused an already-warm process that served a prior turn.
     *   - "spawned": spawned a fresh process for this turn (pool miss or cold fallback).
     */
    processStart?: "standby" | "reused" | "spawned";
    backgroundTasksPending?: number;
    /** Ignore state reports written before the last native background yield (epoch ms). */
    stateFreshAfter?: number;
  }>;
  kill(): void;
  /**
   * OS pid of the spawned agent CLI child, when available. The bridge writes a
   * session-scoped pid file from this so housekeeping GC can detect an
   * in-flight turn (liveness) regardless of backend — codex sends its prompt
   * over stdin, so the session path never appears in its argv and pgrep alone
   * cannot find it.
   */
  pid?: number;
}

// ---------------------------------------------------------------------------
// AgentRunner interface
// ---------------------------------------------------------------------------

export interface AgentRunner {
  run(opts: RunOptions): RunHandle;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const _registry = new Map<string, () => AgentRunner>();

/**
 * Register a backend factory under a string key.
 * Call once at startup (before any handler invocations).
 *
 * @example
 *   registerRunner("claude", () => new ClaudeRunner());
 */
export function registerRunner(backend: string, factory: () => AgentRunner): void {
  _registry.set(backend, factory);
}

/**
 * Instantiate a runner for the given backend.
 * Throws with a clear list of registered backends if `backend` is unknown.
 */
export function createRunner(backend: string): AgentRunner {
  const factory = _registry.get(backend);
  if (!factory) {
    const known = [..._registry.keys()].join(", ") || "(none)";
    throw new Error(
      `Unknown agent backend "${backend}". Registered backends: ${known}.`
    );
  }
  return factory();
}
