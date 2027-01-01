/**
 * src/codex/runner.ts
 *
 * Spawns `codex app-server --stdio` as a child process, speaks the JSON-RPC
 * app-server protocol, and yields normalised AgentStreamEvents — same contract
 * as ClaudeRunner in src/claude/runner.ts.
 *
 * Design constraints (mirroring ClaudeRunner):
 *  - No Codex SDK — only Node built-ins + the `codex` CLI binary
 *  - OPENAI_API_KEY is stripped from env (subscription mode, not API key)
 *  - ANTHROPIC_API_KEY is also stripped (belt-and-suspenders)
 *  - cwd is passed as the spawn cwd and as app-server thread/turn params
 *  - done Promise resolves on any exit path (normal / error / kill / timeout)
 *  - Grandchild-holds-stdout handled identically to ClaudeRunner via
 *    rlAbortController + 5 s exit fallback
 */

import { spawn } from "node:child_process";
import { spawnPiped } from "../platform/spawn.js";
import { applyNonInteractiveDefaults } from "../agent/childEnv.js";
import { resolveRunTimeoutMs } from "../agent/runTimeout.js";
import { createInterface } from "node:readline";
import { CodexSteering } from "./steering.js";
import type { AgentRunner } from "../agent/runner.js";
import {
  type AgentStreamEvent,
  type RunOptions,
  type RunHandle,
  type TurnUsage,
  createPerfMarker,
  markPerfForEventType,
} from "../agent/runner.js";
import {
  AnswerChannelExtractor,
} from "../agent/answerChannel.js";

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

const SIGKILL_GRACE_MS = 5_000;

// ---------------------------------------------------------------------------
// failure classification — productized messages for Feishu cards
// ---------------------------------------------------------------------------

function codexRuntimeRepairHint(): string {
  return [
    "Codex 本地运行环境不可写,无法启动。",
    "这通常是 ~/.codex 目录或 state_*.sqlite 被错误权限/只读锁定导致的。请在这台机器上执行:",
    '  sudo chown -R "$USER":staff ~/.codex',
    "  chmod -R u+rwX ~/.codex",
    "然后重启 larkway 再试。原始诊断已写入 bridge 日志。",
  ].join("\n");
}

/**
 * Convert known Codex bootstrap failures into concise product messages.
 * Unknown failures intentionally keep the normal runner error shape.
 */
export function productizeCodexFailure(stderr: string): string | undefined {
  const text = stderr.toLowerCase();
  const readonlyState =
    text.includes("attempt to write a readonly database") ||
    text.includes("failed to open state db") ||
    text.includes("failed to initialize state runtime");
  const osPermission =
    text.includes("failed to initialize in-process app-server client: operation not permitted") ||
    text.includes("could not update path: operation not permitted");

  if (readonlyState || osPermission) {
    return codexRuntimeRepairHint();
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// buildEnv — strip API keys, inject git identity + GitLab token
// ---------------------------------------------------------------------------

/**
 * Build env for the Codex child process:
 *  - Inherit everything from process.env, including the host's normal Git auth
 *    surface (SSH agent, credential helper, GITLAB_TOKEN/GITHUB_TOKEN, etc.)
 *  - Strip OPENAI_API_KEY (subscription account — prevent API key billing)
 *  - Strip ANTHROPIC_API_KEY (belt-and-suspenders)
 *  - Only inject GIT_AUTHOR_x/GIT_COMMITTER_x when botGitIdentity is explicit
 *  - Optionally override GITLAB_TOKEN from per-bot config
 */
export function buildCodexEnv(
  botGitIdentity?: { name: string; email: string },
  gitlabToken?: string,
  larkCliConfigDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  applyNonInteractiveDefaults(env);
  delete env["OPENAI_API_KEY"];
  delete env["ANTHROPIC_API_KEY"];

  // BL-50: point this bot's lark-cli at its private config dir.
  if (larkCliConfigDir !== undefined) {
    env["LARKSUITE_CLI_CONFIG_DIR"] = larkCliConfigDir;
  }

  if (botGitIdentity) {
    env["GIT_AUTHOR_NAME"] = botGitIdentity.name;
    env["GIT_AUTHOR_EMAIL"] = botGitIdentity.email;
    env["GIT_COMMITTER_NAME"] = botGitIdentity.name;
    env["GIT_COMMITTER_EMAIL"] = botGitIdentity.email;
  }

  if (gitlabToken !== undefined) {
    env["GITLAB_TOKEN"] = gitlabToken;
  }

  return env;
}

// ---------------------------------------------------------------------------
// buildCodexCommand — construct argv from RunOptions
// ---------------------------------------------------------------------------

/**
 * Build [bin, args] for spawning codex.
 *
 * Session lifecycle and the user prompt are sent over JSON-RPC after startup.
 */
export function buildCodexCommand(
  opts: RunOptions,
  codexBinPath = "codex",
): [string, string[]] {
  void opts;
  // Inherit the host's reasoning-summary setting. Liveness reporting must
  // not silently change model output or force additional summary tokens.
  return [codexBinPath, ["app-server", "--stdio"]];
}

type JsonRecord = Record<string, unknown>;

function codexThreadSandboxMode(mode: NonNullable<RunOptions["permissionMode"]>): string {
  return mode === "ask" ? "read-only" : "danger-full-access";
}

function codexTurnSandboxPolicy(mode: NonNullable<RunOptions["permissionMode"]>): JsonRecord {
  if (mode === "ask") return { type: "readOnly", networkAccess: false };
  return { type: "dangerFullAccess" };
}

function codexApprovalPolicy(mode: NonNullable<RunOptions["permissionMode"]>): string {
  return mode === "ask" ? "on-request" : "never";
}

/**
 * [method, params] of the request that opens a turn's native thread:
 * `thread/resume` when there is a session to continue, else `thread/start`.
 * Shared by the cold runner and the warm pool (src/codex/pool.ts).
 *
 * WP-7: a resume sets `excludeTurns`. Larkway reads nothing but `thread.id`
 * off the response, while the default one hydrates the thread's entire turn
 * history — larger with every turn, and deprecated by the app-server itself
 * for paginated threads. Callers pass `excludeTurns: false` only to retry an
 * app-server too old to know the field (see isExcludeTurnsRejection).
 * `thread/start` has no such field and never gets it.
 */
function codexThreadRequest(opts: RunOptions, excludeTurns = true): [string, JsonRecord] {
  const mode = opts.permissionMode ?? "acceptEdits";
  const resume = opts.resumeSessionId != null;
  const params: JsonRecord = resume
    ? { threadId: opts.resumeSessionId, ...(excludeTurns ? { excludeTurns: true } : {}) }
    : { ephemeral: false, sessionStartSource: "startup" };
  if (opts.cwd != null) params["cwd"] = opts.cwd;
  params["approvalPolicy"] = codexApprovalPolicy(mode);
  params["sandbox"] = codexThreadSandboxMode(mode);
  return [resume ? "thread/resume" : "thread/start", params];
}

/**
 * WP-7: did the app-server reject the request over `excludeTurns` itself — a
 * build whose ThreadResumeParams predates the field (serde reports "unknown
 * field `excludeTurns`, expected one of …")? Worth exactly one retry without
 * the field; any other error is the turn's real failure.
 */
function isExcludeTurnsRejection(message: string): boolean {
  return /excludeTurns|unknown field/i.test(message);
}

// ---------------------------------------------------------------------------
// codexEffortFromLarkway — larkway effort vocab → codex ReasoningEffort
// ---------------------------------------------------------------------------

/**
 * Maps larkway's canonical effort vocabulary (low/medium/high/max — see
 * KNOWN_EFFORT_VALUES in src/config/botLoader.ts) to the codex app-server's
 * `ReasoningEffort` values.
 *
 * Confirmed live (2026-07-04) via `model/list` against every model currently
 * in the catalog (gpt-5.5, gpt-5.4, gpt-5.4-mini, gpt-5.3-codex, gpt-5.2):
 * each exposes exactly `low` / `medium` / `high` / `xhigh` in
 * `supportedReasoningEfforts` — the same four tiers as the official Codex
 * desktop client's "Reasoning: Light / Medium / High / Extra High" picker.
 * Codex has no "max" tier, so larkway's "max" (its ceiling) maps to codex's
 * ceiling, "xhigh".
 *
 * `effort` is set on `TurnStartParams` (confirmed field, per-turn override —
 * `ThreadStartParams` has no such field, so this is NOT settable at
 * thread/start time).
 *
 * Unrecognized larkway values pass through unchanged (forward-compatible,
 * best-effort) — botLoader's advisory warn already flags anything outside
 * the known set before it gets here.
 */
const CODEX_EFFORT_FROM_LARKWAY: Record<string, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  max: "xhigh",
};

export function codexEffortFromLarkway(effort: string): string {
  return CODEX_EFFORT_FROM_LARKWAY[effort] ?? effort;
}

// ---------------------------------------------------------------------------
// parseCodexLine — normalise a single NDJSON line from codex --json
// ---------------------------------------------------------------------------

/**
 * Yields 0-or-more normalised AgentStreamEvents from a single NDJSON line.
 *
 * Codex JSONL schema (spike-verified against codex-cli 0.136.0):
 *
 *   {"type":"thread.started","thread_id":"019e..."}
 *     → {type:"system_init", sessionId: thread_id, raw}
 *
 *   {"type":"turn.started"}
 *     → (skipped — not useful downstream, would pollute text accumulation)
 *
 *   {"type":"item.started","item":{"type":"command_execution","command":"...",...}}
 *     → {type:"tool_use", toolName:"shell", toolInput:{command}, raw}
 *
 *   {"type":"item.completed","item":{"type":"command_execution",...,"aggregated_output":"...","exit_code":0,...}}
 *     → {type:"tool_result", raw}
 *
 *   {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
 *     → internal_text by default, or answer_snapshot if the text contains the
 *       explicit LARKWAY_ANSWER_BEGIN / LARKWAY_ANSWER_END markers.
 *
 *   {"type":"turn.completed","usage":{...}}
 *     → {type:"result", stopReason:"end_turn", raw}
 *
 *   Everything else (turn.started, unknown item types, error events, etc.)
 *     → {type:"raw", raw}  — never throws
 */
class CodexLineParser {
  private readonly answerExtractor = new AnswerChannelExtractor();

  *parseLine(line: string): Generator<AgentStreamEvent> {
  const trimmed = line.trim();
  if (trimmed === "") return;

  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    yield { type: "raw", raw: trimmed };
    return;
  }

  if (typeof obj !== "object" || obj === null) {
    yield { type: "raw", raw: obj };
    return;
  }

  const record = obj as Record<string, unknown>;
  const topType = record["type"];

  // ── thread.started → system_init ────────────────────────────────────────
  if (topType === "thread.started" && typeof record["thread_id"] === "string") {
    yield { type: "system_init", sessionId: record["thread_id"], raw: obj };
    return;
  }

  // ── turn.completed → result ──────────────────────────────────────────────
  if (topType === "turn.completed") {
    yield { type: "result", stopReason: "end_turn", raw: obj };
    return;
  }

  const agentMessageText = agentMessageTextFrom(record);
  if (agentMessageText !== undefined) {
    const phase = asRecord(record["item"])?.["phase"];
    if (typeof phase === "string") {
      yield phase === "final_answer"
        ? { type: "answer_snapshot", text: agentMessageText, raw: obj }
        : { type: "raw", raw: obj };
      return;
    }
    if (topType === "item.completed") {
      yield* this.answerExtractor.ingestSnapshot(agentMessageText, obj);
      return;
    }

    yield* this.answerExtractor.ingestGrowingSnapshot(agentMessageText, obj);
    return;
  }

  // ── item.started → tool_use (command_execution only) ────────────────────
  if (topType === "item.started") {
    const item = record["item"];
    if (typeof item === "object" && item !== null) {
      const itemRecord = item as Record<string, unknown>;
      if (
        itemRecord["type"] === "command_execution" &&
        typeof itemRecord["command"] === "string"
      ) {
        yield {
          type: "tool_use",
          toolName: "shell",
          toolInput: { command: itemRecord["command"] },
          raw: obj,
        };
        return;
      }
    }
    // Unknown item type started — degrade to raw
    yield { type: "raw", raw: obj };
    return;
  }

  // ── item.completed → tool_result ────────────────────────────────────────
  if (topType === "item.completed") {
    const item = record["item"];
    if (typeof item === "object" && item !== null) {
      const itemRecord = item as Record<string, unknown>;

      if (itemRecord["type"] === "command_execution") {
        yield { type: "tool_result", raw: obj };
        return;
      }

    }
    // Unknown item.completed — degrade to raw
    yield { type: "raw", raw: obj };
    return;
  }

  // ── reasoning → thinking_delta (COT) — extension point ──────────────────
  // NOTE: this parser handles the legacy `codex exec --json` surface, which
  // is NOT the live path — buildCodexCommand always spawns `app-server`, whose
  // reasoning IS mapped (see CodexAppServerLineParser: item/reasoning/
  // summaryTextDelta → thinking_delta, completed reasoning summary →
  // thinking_snapshot). The `codex exec --json` reasoning item schema is
  // unconfirmed, so it is deliberately NOT guessed here; reasoning falls
  // through to `raw` (dropped), byte-identical to pre-COT behavior.

  // ── everything else (turn.started, error, reasoning, file_change, …) ────
  yield { type: "raw", raw: obj };
  }

}

/**
 * codex ThreadItem types that wrap a genuinely long-running operation, and so
 * must reach the bridge as a tool_use / tool_result PAIR rather than as inert
 * traffic.
 *
 * Why this list exists (field failure 2026-07-27): the idle watchdog in
 * bridge/handler.ts learns "the runner is alive" only from events this parser
 * yields, and suspends its judgment only while some tool_use has no matching
 * tool_result yet. Every item type this parser used to swallow was therefore a
 * blind window — `item/started` and `item/completed` both returned WITHOUT
 * yielding anything. Measured against a real app-server: a 25 s MCP tool call
 * produced 26.6 s with not a single byte on the wire and no in-flight exemption.
 * The silence tracks the tool's own duration with no upper bound, so a call that
 * outlasts the idle threshold (default 180 s, handler.ts's
 * DEFAULT_CARDKIT_IDLE_TIMEOUT_MS) gets the whole turn interrupted — the 25 s
 * measurement demonstrates the mechanism, not a kill by itself.
 * commandExecution was the only protected kind, which is exactly why the failure
 * only ever reproduced on MCP-heavy bots.
 *
 * Membership rule — an unclosed tool_use is WORSE than an unmapped item (it
 * pins toolsInFlight above zero and disables idle-kill for the rest of the
 * turn, i.e. fails open on a real hang), so a type earns a place here only with
 * evidence that codex closes it:
 *  - it carries a status enum with a terminal state (`inProgress | completed |
 *    failed`, exactly like commandExecution) in the generated protocol schema
 *    (`codex app-server generate-json-schema`, codex-cli 0.145.0) → mcpToolCall,
 *    dynamicToolCall, collabAgentToolCall; or
 *  - a paired item/started + item/completed was observed live → webSearch
 *    (no status field in the schema, so this one rests on observation only).
 *
 * Deliberately EXCLUDED, each for a reason:
 *  - `subAgentActivity`: schema says its only states are started | interacted |
 *    interrupted — there is no completion to pair with.
 *  - `imageGeneration`: has a status, but as a bare string with no enumerated
 *    terminal value — not evidence enough.
 *  - `sleep` / `imageView` / `contextCompaction` / review-mode items: no status
 *    field and no observed pairing. `contextCompaction` in particular wraps a
 *    whole model round-trip and stays a known dark window — that residue is
 *    BL-48's graded-handling job, not something to paper over with a tool_use
 *    that might never close.
 *  - `fileChange`: observed to start and complete within the same millisecond,
 *    so it buys no exemption, and mapping it would push the entire patch into
 *    the COT "detailed" tier for nothing.
 *
 * Excluded types still degrade to `raw`, which pokes the watchdog at both item
 * boundaries — strictly better than the old silence.
 *
 * Accepted trade-off (F6): an MCP tool that truly hangs holds its idle-kill
 * exemption for the whole turn, just like commandExecution. There is no
 * default total deadline: stopping it requires user cancellation or an
 * explicitly configured wall-clock budget. The idle notice still works;
 * bounding a single tool exemption is a separate policy, not a hidden timer.
 */
const CODEX_TOOL_ITEM_TYPES = new Set([
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
]);

/**
 * Display name for a tool-ish ThreadItem. Cosmetic only (COT bubble + card
 * progress line) — the watchdog cares about the event, not the label.
 */
function codexToolItemName(itemType: string, item: JsonRecord): string {
  const str = (key: string): string | undefined =>
    typeof item[key] === "string" ? (item[key] as string) : undefined;
  switch (itemType) {
    case "mcpToolCall": {
      const server = str("server");
      const tool = str("tool");
      if (server && tool) return `${server}.${tool}`;
      return tool ?? "mcp";
    }
    case "dynamicToolCall": {
      const namespace = str("namespace");
      const tool = str("tool");
      if (namespace && tool) return `${namespace}.${tool}`;
      return tool ?? "dynamic_tool";
    }
    case "collabAgentToolCall":
      return str("tool") ?? "collab_agent";
    case "webSearch":
      return "web_search";
    default:
      return itemType;
  }
}

/**
 * Identifying inputs for a tool-ish ThreadItem — only the fields that name
 * WHAT is being called, never the result payload (which can be arbitrarily
 * large and is what the COT "detailed" tier would then push to Lark).
 */
function codexToolItemInput(itemType: string, item: JsonRecord): JsonRecord {
  switch (itemType) {
    case "mcpToolCall":
      return { server: item["server"], tool: item["tool"], arguments: item["arguments"] };
    case "dynamicToolCall":
      return { namespace: item["namespace"], tool: item["tool"], arguments: item["arguments"] };
    case "collabAgentToolCall":
      return { tool: item["tool"], model: item["model"] };
    case "webSearch":
      return { query: item["query"] };
    default:
      return {};
  }
}

/**
 * `raw` for a non-shell tool item's tool_result: the notification with the
 * item's PAYLOAD fields dropped (`result`, `results`, `changes`,
 * `contentItems`, `agentsStates`).
 *
 * Not cosmetic — two live consumers make the full payload actively harmful:
 *  1. handler.ts's 批H H2 session-volume accounting sums JSON.stringify(raw)
 *     over tool_result events and forces a fresh session past a fixed
 *     char budget. That budget was calibrated when codex emitted tool_result
 *     for shell ONLY; a single MCP completion measured 55 KB on the wire, so
 *     carrying payloads here would blow the budget in one or two turns and
 *     force MCP-heavy bots — exactly the bots this fix is for — to restart
 *     their session on nearly every @.
 *  2. the COT "detailed" tier pushes tool payloads into the Lark bubble
 *     (cotProgress.ts / cardkitProgress.ts).
 *
 * The tool's own output still reaches the model through codex; larkway is a
 * thin bridge and never needed a copy of it. Field selection only — no
 * interpretation of what remains.
 */
function codexToolItemResultRaw(obj: unknown, item: JsonRecord): unknown {
  const notification = asRecord(obj);
  const params = asRecord(notification?.["params"]);
  if (!notification || !params) return obj;
  const HEAVY = ["result", "results", "changes", "contentItems", "agentsStates"];
  const trimmedItem: JsonRecord = { ...item };
  let dropped = false;
  for (const key of HEAVY) {
    if (key in trimmedItem) {
      delete trimmedItem[key];
      dropped = true;
    }
  }
  if (!dropped) return obj;
  return { ...notification, params: { ...params, item: trimmedItem } };
}

/** WP-0: one `ThreadTokenUsage` breakdown (`total` or `last`) off the wire. */
interface CodexTokenBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

function codexTokenBreakdown(value: unknown): CodexTokenBreakdown | undefined {
  const r = asRecord(value);
  const n = (key: string): number | undefined =>
    typeof r?.[key] === "number" && Number.isFinite(r[key]) ? (r[key] as number) : undefined;
  const totalTokens = n("totalTokens");
  const inputTokens = n("inputTokens");
  if (totalTokens === undefined || inputTokens === undefined) return undefined;
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens: n("cachedInputTokens") ?? 0,
    cacheWriteInputTokens: n("cacheWriteInputTokens") ?? 0,
    outputTokens: n("outputTokens") ?? 0,
    reasoningOutputTokens: n("reasoningOutputTokens") ?? 0,
  };
}

function subtractBreakdown(a: CodexTokenBreakdown, b: CodexTokenBreakdown): CodexTokenBreakdown {
  const d = (key: keyof CodexTokenBreakdown): number => Math.max(0, a[key] - b[key]);
  return {
    totalTokens: d("totalTokens"),
    inputTokens: d("inputTokens"),
    cachedInputTokens: d("cachedInputTokens"),
    cacheWriteInputTokens: d("cacheWriteInputTokens"),
    outputTokens: d("outputTokens"),
    reasoningOutputTokens: d("reasoningOutputTokens"),
  };
}

class CodexAppServerLineParser {
  private readonly answerExtractor = new AnswerChannelExtractor();
  private readonly messagePhases = new Map<string, string>();
  private activeFinalItemId: string | undefined;
  private visibleAnswer = "";
  private lastTerminalError: string | undefined;
  private turnCompletion: CodexTurnCompletion | undefined;

  get lastTurnCompletion(): CodexTurnCompletion | undefined {
    return this.turnCompletion;
  }

  /**
   * WP-0 token accounting. `thread/tokenUsage/updated` carries THREAD totals
   * (`total`) plus the latest request (`last`), and the app-server replays
   * them (e.g. right after a cold thread/resume, tagged with the PREVIOUS
   * turn's id, and again after turn/completed) — so the turn's usage is the
   * difference between its last total and the total before it, never a sum.
   */
  private turnId: string | undefined;
  private usageBaseline: CodexTokenBreakdown | undefined;
  private usageFirst: { total: CodexTokenBreakdown; last?: CodexTokenBreakdown } | undefined;
  private usageLatest: { total: CodexTokenBreakdown; last?: CodexTokenBreakdown } | undefined;
  private usageRequests = 0;

  private noteTokenUsage(params: JsonRecord | undefined): void {
    const tokenUsage = asRecord(params?.["tokenUsage"]);
    const total = codexTokenBreakdown(tokenUsage?.["total"]);
    if (!total) return;
    const last = codexTokenBreakdown(tokenUsage?.["last"]);
    const updateTurnId = params?.["turnId"];
    const inTurn = this.turnId !== undefined && (updateTurnId === this.turnId || updateTurnId == null);
    if (!inTurn) {
      // A snapshot from before this turn's own requests: the baseline.
      if (this.usageFirst === undefined) this.usageBaseline = total;
      return;
    }
    // A replay repeats the same total; only a changed total is a new request.
    if (this.usageLatest?.total.totalTokens !== total.totalTokens) this.usageRequests += 1;
    this.usageFirst ??= { total, last };
    this.usageLatest = { total, last };
  }

  private turnUsage(): Pick<Extract<AgentStreamEvent, { type: "result" }>, "usage" | "lastRequestInputTokens"> {
    const first = this.usageFirst;
    const latest = this.usageLatest;
    // Without a replayed pre-turn total, the thread total before this turn is
    // the first in-turn total minus that request's own `last`.
    const baseline = this.usageBaseline ?? (first?.last ? subtractBreakdown(first.total, first.last) : undefined);
    this.usageBaseline = latest?.total ?? this.usageBaseline;
    this.usageFirst = undefined;
    this.usageLatest = undefined;
    this.turnId = undefined;
    const requests = this.usageRequests;
    this.usageRequests = 0;
    if (!latest || !baseline) return {};
    const delta = subtractBreakdown(latest.total, baseline);
    const usage: TurnUsage = {
      inputTokens: Math.max(0, delta.inputTokens - delta.cachedInputTokens),
      cacheCreationTokens: delta.cacheWriteInputTokens,
      cacheReadTokens: delta.cachedInputTokens,
      outputTokens: delta.outputTokens,
      reasoningTokens: delta.reasoningOutputTokens,
      requests,
    };
    return latest.last ? { usage, lastRequestInputTokens: latest.last.inputTokens } : { usage };
  }

  private *nativeFinalSnapshot(text: string, itemId: string | undefined, raw: unknown): Generator<AgentStreamEvent> {
    this.activeFinalItemId = itemId;
    if (text !== this.visibleAnswer) {
      this.visibleAnswer = text;
      yield { type: "answer_snapshot", text, raw };
    } else {
      yield { type: "raw", raw };
    }
  }
  /**
   * Item ids opened as tool_use and not yet closed by a tool_result. Exists so
   * the pairing is EXACT: a tool_result is emitted only for an id this parser
   * itself opened, which keeps handler.ts's toolsInFlight counter from drifting
   * in either direction (drift up = watchdog suspended forever, drift down =
   * exemption lost mid-call).
   *
   * Both current callers already give each turn its own parser (runner.ts spawns
   * one per run, pool.ts builds one per TurnState), so the turn-boundary resets
   * below are belt-and-suspenders for a future caller that reuses an instance —
   * not a live code path.
   */
  private readonly openToolItems = new Set<string>();

  *parseMessage(obj: unknown): Generator<AgentStreamEvent> {
    if (typeof obj !== "object" || obj === null) {
      yield { type: "raw", raw: obj };
      return;
    }

    const record = obj as JsonRecord;
    const method = record["method"];
    if (typeof method !== "string") {
      yield { type: "raw", raw: obj };
      return;
    }

    const params = asRecord(record["params"]);

    if (method === "thread/started") {
      const thread = asRecord(params?.["thread"]);
      const threadId = typeof thread?.["id"] === "string" ? thread["id"] : undefined;
      this.openToolItems.clear();
      this.messagePhases.clear();
      this.activeFinalItemId = undefined;
      this.visibleAnswer = "";
      this.lastTerminalError = undefined;
      this.turnCompletion = undefined;
      if (threadId) yield { type: "system_init", sessionId: threadId, raw: obj };
      return;
    }

    if (method === "error") {
      if (params?.["willRetry"] === false) {
        const formatted = formatCodexTurnError(params["error"]);
        if (formatted) this.lastTerminalError = formatted;
      }
      yield { type: "raw", raw: obj };
      return;
    }

    if (method === "turn/completed") {
      this.openToolItems.clear();
      this.messagePhases.clear();
      const completion = classifyCodexTurnCompletion(obj, this.lastTerminalError);
      this.lastTerminalError = undefined;
      this.turnCompletion = completion;
      const stopReason = completion.outcome === "completed" ? "end_turn" : completion.outcome;
      yield { type: "result", stopReason, raw: obj, ...this.turnUsage() };
      return;
    }

    // WP-0: bookkeeping only — both still surface as `raw` (watchdog activity),
    // exactly as they did when they fell through to the default below.
    if (method === "turn/started") {
      const turnId = asRecord(params?.["turn"])?.["id"];
      if (typeof turnId === "string") this.turnId = turnId;
      this.lastTerminalError = undefined;
      this.turnCompletion = undefined;
      yield { type: "raw", raw: obj };
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      this.noteTokenUsage(params);
      yield { type: "raw", raw: obj };
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params?.["delta"] === "string" ? params["delta"] : "";
      const itemId = typeof params?.["itemId"] === "string" ? params["itemId"] : undefined;
      // Phase belongs to the native item, not its text. Unknown phase waits
      // for completion: a marker cannot override a later commentary verdict.
      if (delta && itemId && this.messagePhases.get(itemId) === "final_answer") {
        if (this.activeFinalItemId !== itemId) {
          this.activeFinalItemId = itemId;
          if (this.visibleAnswer) yield { type: "answer_snapshot", text: "", raw: obj };
          this.visibleAnswer = "";
        }
        this.visibleAnswer += delta;
        yield { type: "answer_delta", text: delta, raw: obj };
      } else if (delta) {
        yield { type: "raw", raw: obj };
      }
      return;
    }

    // ── reasoning summary deltas → thinking_delta (COT) ──────────────────
    // Forward whatever summary the host runtime elects to provide; the
    // bridge does not enable summaries or override their verbosity.
    // Mirrors item/agentMessage/delta exactly: incremental text in
    // params.delta. params.summaryIndex segments the summary into parts; a
    // new part is announced by summaryPartAdded below. Confirmed live shape,
    // codex-cli 0.140.0.
    if (method === "item/reasoning/summaryTextDelta") {
      const delta = typeof params?.["delta"] === "string" ? params["delta"] : "";
      if (delta) yield { type: "thinking_delta", text: delta, raw: obj };
      return;
    }

    // A new reasoning summary part begins. Insert a blank line between parts
    // so concatenated segments in the COT bubble stay readable. summaryIndex 0
    // is the first part — no separator before it.
    if (method === "item/reasoning/summaryPartAdded") {
      const summaryIndex =
        typeof params?.["summaryIndex"] === "number" ? params["summaryIndex"] : 0;
      if (summaryIndex > 0) yield { type: "thinking_delta", text: "\n\n", raw: obj };
      return;
    }

    if (method === "item/started") {
      const item = asRecord(params?.["item"]);
      if (item?.["type"] === "agentMessage") {
        const itemId = typeof item["id"] === "string" ? item["id"] : undefined;
        const phase = typeof item["phase"] === "string" ? item["phase"] : undefined;
        if (itemId && phase) this.messagePhases.set(itemId, phase);
        if (phase === "final_answer" && typeof item["text"] === "string" && item["text"]) {
          yield* this.nativeFinalSnapshot(item["text"], itemId, obj);
        } else {
          yield { type: "raw", raw: obj };
        }
        return;
      }
      if (item?.["type"] === "commandExecution" && typeof item["command"] === "string") {
        yield {
          type: "tool_use",
          toolName: "shell",
          toolInput: { command: item["command"] },
          raw: obj,
        };
        return;
      }
      // Long-running non-shell tool call → tool_use, so the idle watchdog
      // suspends its judgment for the whole call (see CODEX_TOOL_ITEM_TYPES).
      // Requires an item id: without one the matching tool_result could never
      // be paired, and an unclosed tool_use disables idle-kill for the rest of
      // the turn — so an id-less item degrades to `raw` (still pokes) instead.
      //
      // A repeat item/started for an id already open is NOT re-counted either:
      // handler.ts increments per tool_use event but this parser can only ever
      // close an id once, so a duplicate would pin toolsInFlight above zero and
      // disable idle-kill for the rest of the turn.
      const itemType = item?.["type"];
      if (typeof itemType === "string" && CODEX_TOOL_ITEM_TYPES.has(itemType)) {
        const id = typeof item?.["id"] === "string" ? (item["id"] as string) : undefined;
        if (id && !this.openToolItems.has(id)) {
          this.openToolItems.add(id);
          yield {
            type: "tool_use",
            toolName: codexToolItemName(itemType, item as JsonRecord),
            toolInput: codexToolItemInput(itemType, item as JsonRecord),
            raw: obj,
          };
          return;
        }
      }
      // Every other started item (userMessage, reasoning, agentMessage, plan,
      // future types, …) degrades to `raw`. Yielding NOTHING here is what made
      // these boundaries invisible to the idle watchdog; `raw` is inert
      // downstream and only costs an activity timestamp.
      yield { type: "raw", raw: obj };
      return;
    }

    if (method === "item/completed") {
      const item = asRecord(params?.["item"]);
      if (item?.["type"] === "commandExecution") {
        yield { type: "tool_result", raw: obj };
        return;
      }
      if (item?.["type"] === "agentMessage" && typeof item["text"] === "string") {
        const itemId = typeof item["id"] === "string" ? item["id"] : undefined;
        const phase = typeof item["phase"] === "string"
          ? item["phase"]
          : itemId ? this.messagePhases.get(itemId) : undefined;
        if (itemId) this.messagePhases.delete(itemId);
        if (phase === "final_answer") {
          yield* this.nativeFinalSnapshot(item["text"], itemId, obj);
        } else if (phase === "commentary" && itemId) {
          yield { type: "progress_message", itemId, text: item["text"], raw: obj };
        } else if (phase !== undefined) {
          // Keep commentary out of internal_text too: the handler's legacy
          // last-text rescue must never surface an explicitly non-final item.
          yield { type: "raw", raw: obj };
        } else {
          // Older runtimes without a phase retain the marker protocol.
          for (const event of this.answerExtractor.ingestSnapshot(item["text"], obj)) {
            if (event.type === "answer_snapshot") this.visibleAnswer = event.text;
            yield event;
          }
        }
        return;
      }
      // Completed reasoning item: the full summary lives in item.summary (a
      // string array, one element per part; item.content is always empty —
      // raw thoughts are never exposed). Emit as a thinking_snapshot catch-up
      // for trivial turns where the model produced no summaryTextDelta at all;
      // cotProgress ignores it when deltas already streamed. Tolerates an
      // empty summary (a short task can complete an empty reasoning shell).
      if (item?.["type"] === "reasoning") {
        const summary = reasoningSummaryText(item["summary"]);
        // An empty summary still means "the model finished a thinking step" —
        // emit `raw` rather than nothing, same reason as item/started below.
        if (summary) yield { type: "thinking_snapshot", text: summary, raw: obj };
        else yield { type: "raw", raw: obj };
        return;
      }
      // Close the tool_use opened by item/started — but only for an id this
      // parser actually opened, so the in-flight count stays balanced. A
      // completion whose start was never seen (mid-turn attach, dropped
      // notification) falls through to `raw`: it still pokes the watchdog
      // without faking a result for a call we never counted.
      const completedId = typeof item?.["id"] === "string" ? (item["id"] as string) : undefined;
      if (completedId && item && this.openToolItems.delete(completedId)) {
        yield { type: "tool_result", raw: codexToolItemResultRaw(obj, item) };
        return;
      }
      yield { type: "raw", raw: obj };
      return;
    }

    yield { type: "raw", raw: obj };
  }
}

/**
 * Join a codex reasoning item's `summary` (a string array, one entry per
 * summary part) into a single reasoning trace. Non-string / empty entries are
 * dropped; returns "" when there is nothing to show.
 */
function reasoningSummaryText(summary: unknown): string {
  if (!Array.isArray(summary)) return "";
  return summary
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join("\n\n");
}

export type CodexTurnCompletion =
  | { outcome: "completed" }
  | { outcome: "failed"; errorMessage: string }
  | { outcome: "interrupted"; errorMessage?: string };

function formatCodexErrorInfo(info: unknown): string | undefined {
  if (typeof info === "string") {
    const trimmed = info.trim();
    return trimmed && trimmed.toLowerCase() !== "other" ? trimmed : undefined;
  }
  const rec = asRecord(info);
  if (!rec) return undefined;
  const entries = Object.entries(rec);
  if (entries.length === 0) return undefined;
  const [variant, detail] = entries[0]!;
  const detailRec = asRecord(detail);
  const httpStatus = detailRec?.["httpStatusCode"] ?? detailRec?.["http_status_code"];
  if (typeof httpStatus === "number" && Number.isFinite(httpStatus)) {
    return `${variant} (HTTP ${httpStatus})`;
  }
  return variant;
}

function formatCodexTurnError(turnError: unknown): string | undefined {
  if (typeof turnError === "string") {
    const trimmed = turnError.trim();
    return trimmed || undefined;
  }
  const rec = asRecord(turnError);
  if (!rec) return undefined;
  const message = typeof rec["message"] === "string" ? rec["message"].trim() : "";
  const code = formatCodexErrorInfo(rec["codexErrorInfo"] ?? rec["codex_error_info"]);
  const details = typeof rec["additionalDetails"] === "string"
    ? rec["additionalDetails"].trim()
    : typeof rec["additional_details"] === "string"
      ? rec["additional_details"].trim()
      : "";
  const parts: string[] = [];
  if (code && !message.toLowerCase().includes(code.toLowerCase())) {
    parts.push(`[${code}]`);
  }
  if (message) parts.push(message);
  if (details && !message.includes(details)) parts.push(details);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function classifyCodexTurnCompletion(
  obj: unknown,
  fallbackError?: string,
): CodexTurnCompletion {
  const record = asRecord(obj);
  const params = asRecord(record?.["params"]);
  const turn = asRecord(params?.["turn"]);
  const rawStatus = typeof turn?.["status"] === "string" ? turn["status"].trim().toLowerCase() : undefined;
  const turnErr =
    formatCodexTurnError(turn?.["error"]) ??
    formatCodexTurnError(params?.["error"]);
  const effectiveError = turnErr ?? (fallbackError?.trim() || undefined);

  if (rawStatus === "failed" || rawStatus === "error") {
    return {
      outcome: "failed",
      errorMessage: effectiveError ?? `codex turn ended with status "${rawStatus}"`,
    };
  }
  if (rawStatus === "interrupted") {
    if (effectiveError) {
      return { outcome: "failed", errorMessage: effectiveError };
    }
    return { outcome: "interrupted" };
  }
  if (rawStatus !== "completed" && turnErr) {
    return { outcome: "failed", errorMessage: turnErr };
  }
  return { outcome: "completed" };
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null ? value as JsonRecord : undefined;
}

function extractThreadIdFromThreadResponse(obj: unknown): string | undefined {
  const record = asRecord(obj);
  const result = asRecord(record?.["result"]);
  const thread = asRecord(result?.["thread"]);
  const threadId = thread?.["id"];
  return typeof threadId === "string" ? threadId : undefined;
}

function agentMessageTextFrom(record: Record<string, unknown>): string | undefined {
  const item = record["item"];
  if (typeof item !== "object" || item === null) return undefined;
  const itemRecord = item as Record<string, unknown>;
  if (itemRecord["type"] !== "agent_message") return undefined;
  const text = itemRecord["text"];
  return typeof text === "string" ? text : undefined;
}

export function* parseCodexLine(line: string): Generator<AgentStreamEvent> {
  yield* new CodexLineParser().parseLine(line);
}

// ---------------------------------------------------------------------------
// runCodex — main spawn-level implementation
// ---------------------------------------------------------------------------

export function runCodex(opts: RunOptions, codexBinPath = "codex"): RunHandle {
  const timeoutMs = resolveRunTimeoutMs(opts.timeoutMs);
  const [bin, args] = buildCodexCommand(opts, codexBinPath);
  const env = buildCodexEnv(opts.botGitIdentity, opts.gitlabToken, opts.larkCliConfigDir);
  const mode = opts.permissionMode ?? "acceptEdits";
  const requestById = new Map<number, string>();
  let nextRequestId = 1;
  /** WP-7: id of the thread/resume that carried excludeTurns, until answered — see isExcludeTurnsRejection. */
  let excludeTurnsRequestId: number | undefined;

  // A0 (perf plan): dedup'd marker sink — see createPerfMarker/markPerfForEventType.
  const markPerf = createPerfMarker(opts.onPerfMarker);

  // ── spawn ─────────────────────────────────────────────────────────────────
  // stdin/stdout carry app-server JSON-RPC. This is the Codex surface that
  // emits item/agentMessage/delta during generation; `codex exec --json`
  // only emits the completed agent message at the end.
  const child = spawnPiped(bin, args, {
    env,
    ...(opts.cwd != null ? { cwd: opts.cwd } : {}),
  });
  markPerf("spawn");

  // done may be forced after cancellation; that is not evidence the native
  // writer has exited. Expose actual process lifetime separately to callers.
  let confirmProcessExited!: () => void;
  const processExited = new Promise<void>((resolve) => { confirmProcessExited = resolve; });
  child.once("exit", confirmProcessExited);
  child.once("close", confirmProcessExited);
  child.once("error", () => {
    if (child.pid == null) confirmProcessExited(); // confirmed spawn failure, no writer
  });

  // A write after the child has died (e.g. app-server exits during startup)
  // would otherwise surface as an unhandled 'error' on the stdin stream and
  // crash the whole bridge process (same guard as claude/pool.ts).
  child.stdin?.on("error", () => {
    /* surfaced via the child's own 'error'/'exit' handlers below */
  });

  function sendRequest(method: string, params: unknown): number {
    const id = nextRequestId++;
    requestById.set(id, method);
    child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return id;
  }

  // Track discovered sessionId for done promise
  let discoveredSessionId: string | undefined;
  let activeTurnId: string | undefined;
  const steering = new CodexSteering((params) => sendRequest("turn/steer", params), 15_000, (id) => requestById.delete(id));
  child.once("close", () => steering.disconnected());
  child.once("error", () => steering.disconnected());

  // ── kill helper (SIGTERM → grace → SIGKILL) ───────────────────────────────
  let settled = false;
  let killScheduled = false;
  let interruptionReason: "cancel" | "timeout" | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let exitFallbackHandle: ReturnType<typeof setTimeout> | undefined;
  const KILL_FINALIZE_GRACE_MS = SIGKILL_GRACE_MS + 2_000;
  let killFallbackHandle: ReturnType<typeof setTimeout> | undefined;
  let forceFinalizeAfterKill: () => void = () => { /* bound before abort can fire */ };

  function doKill(reason: "cancel" | "timeout" = "cancel"): void {
    if (settled || child.killed || killScheduled) return;
    interruptionReason = reason; // first accepted stop wins
    killScheduled = true;
    // `child.killed` flips true synchronously the instant .kill() is called
    // (it means "a signal was sent", not "the process exited"), so it cannot
    // detect "still alive after the grace period" — track the real 'exit'
    // event instead (same as the B4 fix in codex/pool.ts).
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, SIGKILL_GRACE_MS);
    killTimer.unref();
    // Cancellation must release done/the event stream even without a total
    // budget, including a silent child that never emits exit after SIGKILL.
    killFallbackHandle = setTimeout(() => forceFinalizeAfterKill(), KILL_FINALIZE_GRACE_MS);
    killFallbackHandle.unref();
  }

  const onAbort = (): void => doKill();

  function stopAppServerAfterTurn(): void {
    if (child.killed || killScheduled) return;
    child.kill("SIGTERM");
  }

  // Optional wall-clock budget. Undefined/0 means no deadline, not a zero-
  // delay timer. Explicit expiry uses the same bounded shutdown as kill().
  const timeoutHandle = timeoutMs === undefined ? undefined : setTimeout(() => doKill("timeout"), timeoutMs);
  timeoutHandle?.unref();

  // ── stderr collection ─────────────────────────────────────────────────────
  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  // ── readline abort controller ─────────────────────────────────────────────
  // Mirrors ClaudeRunner: rlAbortController.abort() is called by finalizeResolve
  // to unblock the `for await (line of rl)` loop even when stdout hasn't drained
  // (grandchild holding stdio pipe). This ensures handler.ts reaches finalize().
  const rlAbortController = new AbortController();
  let finishAppServerTurn: ((exitCode: number, opts?: { interrupted?: boolean }) => void) | undefined;
  let failAppServerTurn: ((err: Error) => void) | undefined;

  // ── done promise ──────────────────────────────────────────────────────────
  const done = new Promise<{ exitCode: number; sessionId?: string; interrupted?: boolean; interruptionReason?: "cancel" | "timeout" }>(
    (resolve, reject) => {
      const finalizeResolve = (exitCode: number, resolveOpts?: { interrupted?: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(killTimer);
        clearTimeout(exitFallbackHandle);
        clearTimeout(killFallbackHandle);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        // Abort readline so generateEvents() exits immediately — same contract
        // as ClaudeRunner. Without this, done resolves but handler never reaches
        // card.finalize() when a grandchild is holding stdout open.
        rlAbortController.abort();
        if (resolveOpts?.interrupted && !killScheduled) {
          resolve({ exitCode: 1, sessionId: discoveredSessionId, interrupted: true });
          return;
        }
        if (exitCode !== 0 && !killScheduled) {
          const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
          const productized = productizeCodexFailure(stderr);
          if (productized !== undefined && stderr) {
            console.warn(
              `[codex-runner] codex exited with code ${exitCode}; productized known failure.` +
                ` raw stderr:\n${stderr}`,
            );
          }
          reject(
            new Error(
              productized ??
                (`codex exited with code ${exitCode}` +
                  (stderr ? `\nstderr: ${stderr}` : ""))
            )
          );
          return;
        }
        // A cooperative child may exit 0 after SIGTERM; an interrupted turn
        // is still not a successfully completed task.
        resolve({ exitCode: killScheduled ? 1 : exitCode, sessionId: discoveredSessionId, ...(killScheduled ? { interrupted: true, interruptionReason } : {}) });
      };

      const finalizeReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(killTimer);
        clearTimeout(exitFallbackHandle);
        clearTimeout(killFallbackHandle);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        rlAbortController.abort();
        reject(err);
      };

      finishAppServerTurn = finalizeResolve;
      failAppServerTurn = finalizeReject;

      forceFinalizeAfterKill = () => {
        if (settled) return;
        console.warn(
          `[codex-runner] child pid=${child.pid} did not exit within ` +
            `${KILL_FINALIZE_GRACE_MS}ms after stop. Force-resolving done.`,
        );
        finalizeResolve(1);
      };

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(killTimer);
        clearTimeout(exitFallbackHandle);
        clearTimeout(killFallbackHandle);
        opts.abortSignal?.removeEventListener("abort", onAbort);
        rlAbortController.abort();
        if (err.code === "ENOENT") {
          reject(
            new Error(
              `Codex CLI not found: "${bin}". ` +
                `Install the Codex CLI and ensure the binary is on PATH, ` +
                `or set codexBinPath explicitly.`
            )
          );
        } else {
          reject(err);
        }
      });

      child.on("close", (code: number | null) => {
        finalizeResolve(code ?? 1);
      });

      // Fallback: if 'exit' fires but 'close' doesn't within 5s
      // (grandchild holding stdio), force-resolve so handler can finalize.
      child.on("exit", (code: number | null) => {
        if (settled) return;
        const EXIT_TO_CLOSE_GRACE_MS = 5_000;
        exitFallbackHandle = setTimeout(() => {
          if (settled) return;
          console.warn(
            `[codex-runner] child pid=${child.pid} exited (code=${code ?? "signal"}) ` +
              `but 'close' didn't fire within ${EXIT_TO_CLOSE_GRACE_MS / 1000}s — ` +
              `force-resolving done + aborting readline.`
          );
          finalizeResolve(code ?? 1);
        }, EXIT_TO_CLOSE_GRACE_MS);
        exitFallbackHandle.unref();
      });
    }
  );

  // ── abortSignal ───────────────────────────────────────────────────────────
  if (opts.abortSignal != null) {
    if (opts.abortSignal.aborted) {
      doKill();
    } else {
      opts.abortSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  // ── async generator for events ────────────────────────────────────────────
  async function* generateEvents(): AsyncGenerator<AgentStreamEvent> {
    const rl = createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
      signal: rlAbortController.signal,
    });
    const parser = new CodexAppServerLineParser();
    let turnCompleted = false;

    sendRequest("initialize", {
      clientInfo: { name: "larkway", version: "0.3" },
      capabilities: {},
    });

    try {
      for await (const line of rl) {
        // A0: first stdout line observed — for codex this is the `initialize`
        // JSON-RPC response (marks once, regardless of content/trim result).
        markPerf("first_line");
        const trimmed = line.trim();
        if (!trimmed) continue;

        let obj: unknown;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          yield { type: "raw", raw: trimmed };
          continue;
        }

        const response = asRecord(obj);
        if (typeof response?.["id"] === "number") {
          const id = response["id"];
          const method = requestById.get(id);
          requestById.delete(id);
          if (method === undefined) continue;
          if (method === "turn/steer") { steering.response(id, response); continue; }

          const carriedExcludeTurns = id === excludeTurnsRequestId;
          if (carriedExcludeTurns) excludeTurnsRequestId = undefined;

          const error = asRecord(response["error"]);
          if (error) {
            const message = typeof error["message"] === "string"
              ? error["message"]
              : JSON.stringify(error);
            if (carriedExcludeTurns && isExcludeTurnsRejection(message)) {
              console.warn(
                `[codex-runner] app-server rejected thread/resume excludeTurns (${message}) — retrying once without it.`,
              );
              const [threadMethod, threadParams] = codexThreadRequest(opts, false);
              sendRequest(threadMethod, threadParams);
              continue;
            }
            failAppServerTurn?.(new Error(`codex app-server ${method ?? "request"} failed: ${message}`));
            stopAppServerAfterTurn();
            return;
          }

          if (method === "initialize") {
            const [threadMethod, threadParams] = codexThreadRequest(opts);
            const threadRequestId = sendRequest(threadMethod, threadParams);
            if (threadParams["excludeTurns"] === true) excludeTurnsRequestId = threadRequestId;
            continue;
          }

          if (method === "thread/start" || method === "thread/resume") {
            const threadId = extractThreadIdFromThreadResponse(obj);
            if (threadId) {
              discoveredSessionId = threadId;
              markPerfForEventType(markPerf, "system_init");
              yield { type: "system_init", sessionId: threadId, raw: obj };
              const turnParams: JsonRecord = {
                threadId,
                input: [{ type: "text", text: opts.prompt, text_elements: [] }],
                approvalPolicy: codexApprovalPolicy(mode),
                sandboxPolicy: codexTurnSandboxPolicy(mode),
              };
              if (opts.cwd != null) turnParams["cwd"] = opts.cwd;
              // Per-bot model/effort override (perf plan 批C): `turn/start`
              // params confirmed to accept optional `model` and `effort`
              // overrides (see codexEffortFromLarkway above for the mapping
              // + how this was confirmed against the live model catalog).
              if (opts.model) turnParams["model"] = opts.model;
              if (opts.effort) turnParams["effort"] = codexEffortFromLarkway(opts.effort);
              if (opts.serviceTier !== undefined) {
                turnParams["serviceTier"] = opts.serviceTier;
                // Newer native runtimes distinguish this turn from the thread default.
                turnParams["serviceTierForTurn"] = opts.serviceTier ?? "default";
              }
              sendRequest("turn/start", turnParams);
            }
            continue;
          }

          if (method === "turn/start") {
            const turn = asRecord(asRecord(response["result"])?.["turn"]);
            if (typeof turn?.["id"] === "string") activeTurnId = turn["id"];
          }
          continue;
        }

        const notificationParams = asRecord(response?.["params"]);
        const notificationThread = notificationParams?.["threadId"];
        if (discoveredSessionId && typeof notificationThread === "string" && notificationThread !== discoveredSessionId) continue;
        const notificationTurn = notificationParams?.["turnId"] ?? asRecord(notificationParams?.["turn"])?.["id"];
        if (activeTurnId && typeof notificationTurn === "string" && notificationTurn !== activeTurnId) continue;
        if (response?.["method"] === "turn/started") {
          const turn = asRecord(asRecord(response["params"])?.["turn"]);
          if (typeof turn?.["id"] === "string") activeTurnId = turn["id"];
        }

        for (const event of parser.parseMessage(obj)) {
          if (event.type === "system_init") {
            discoveredSessionId = event.sessionId;
          }
          if (event.type === "result") {
            turnCompleted = true;
          }
          markPerfForEventType(markPerf, event.type);
          yield event;
        }

        if (turnCompleted) {
          const completion = parser.lastTurnCompletion;
          stopAppServerAfterTurn();
          if (!killScheduled && completion?.outcome === "failed") {
            failAppServerTurn?.(new Error(`codex turn failed: ${completion.errorMessage}`));
          } else if (!killScheduled && completion?.outcome === "interrupted") {
            finishAppServerTurn?.(1, { interrupted: true });
          } else {
            finishAppServerTurn?.(0);
          }
          return;
        }
      }
    } catch (err) {
      // AbortError from rlAbortController.abort() — normal shutdown, not a bug.
      const isAbort =
        err instanceof Error &&
        (err.name === "AbortError" ||
          (err as NodeJS.ErrnoException).code === "ABORT_ERR");
      if (!isAbort) throw err;
      console.debug(
        "[codex-runner] readline aborted (child exited with stdout still open) — exiting generateEvents"
      );
    } finally {
      rl.close();
    }
  }

  return {
    events: generateEvents(),
    steer: (prompt) => settled || killScheduled
      ? Promise.resolve({ status: "rejected", reason: "Native turn has ended or is stopping" })
      : steering.steer(discoveredSessionId, activeTurnId, prompt),
    done,
    kill: () => doKill(),
    pid: child.pid ?? undefined,
    processExited,
  };
}

// ---------------------------------------------------------------------------
// CodexRunner — AgentRunner implementation wrapping runCodex
// ---------------------------------------------------------------------------

/**
 * Concrete AgentRunner that delegates to runCodex().
 * Register at startup:
 *   registerRunner("codex", () => new CodexRunner());
 */
export class CodexRunner implements AgentRunner {
  run(opts: RunOptions): RunHandle {
    return runCodex(opts);
  }
}

// Re-export internals for unit-testing convenience
export {
  buildCodexEnv as _buildCodexEnv,
  buildCodexCommand as _buildCodexCommand,
  CodexAppServerLineParser as _CodexAppServerLineParser,
  CodexLineParser as _CodexLineParser,
  parseCodexLine as _parseCodexLine,
};

// Real (non-underscore) exports for src/codex/pool.ts (perf plan 批B Phase 1):
// the pool speaks the same app-server wire protocol as runCodex() above and
// must not fork a second copy of these small pure helpers (DRY).
export {
  codexApprovalPolicy,
  codexThreadRequest,
  codexThreadSandboxMode,
  codexTurnSandboxPolicy,
  isExcludeTurnsRejection,
  asRecord,
  extractThreadIdFromThreadResponse,
  CodexAppServerLineParser,
  classifyCodexTurnCompletion,
  formatCodexTurnError,
};
