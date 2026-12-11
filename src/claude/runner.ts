/**
 * src/claude/runner.ts
 *
 * Spawns the `claude` CLI as a child process, parses its stream-json NDJSON
 * output line-by-line, and yields typed events via an AsyncIterable.
 *
 * Design constraints:
 *  - No @anthropic-ai/sdk or similar deps — only Node built-ins
 *  - ANTHROPIC_API_KEY is filtered out from env (subscription mode, not API key)
 *  - --cwd is NOT passed unless opts.cwd is explicitly provided
 *  - Cleanup: SIGTERM → 5 s grace → SIGKILL, no zombie processes
 */

import { spawn } from "node:child_process";
import { spawnPipedOutput } from "../platform/spawn.js";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { writeFile, unlink, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { AgentRunner } from "../agent/runner.js";
import {
  type AgentStreamEvent,
  type RunOptions,
  type RunHandle,
  type TurnUsage,
  createPerfMarker,
  markPerfForEventType,
} from "../agent/runner.js";
import { AnswerChannelExtractor } from "../agent/answerChannel.js";
import { applyNonInteractiveDefaults } from "../agent/childEnv.js";
import { resolveRunTimeoutMs } from "../agent/runTimeout.js";

// ---------------------------------------------------------------------------
// Public types — re-exported for backward compatibility
// ---------------------------------------------------------------------------

/**
 * @deprecated Use `AgentStreamEvent` from `src/agent/runner.ts` instead.
 * Kept as a type alias so existing imports continue to compile without changes.
 */
export type ClaudeStreamEvent = AgentStreamEvent;

export type { RunOptions, RunHandle };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const SIGKILL_GRACE_MS = 5_000;

/**
 * WP-7: session-identity variables a Claude Code session exports to the
 * processes it launches. A bridge started from inside one (a terminal opened
 * by the desktop app, an agent running `larkway start`) would otherwise pass
 * them on to every agent turn, and the child CLI keys host-surface behaviour
 * off them — e.g. a desktop entrypoint or `ENVIRONMENT_KIND=bridge` turns on
 * a per-turn summary classifier — instead of running as a plain headless
 * print session. Explicit names only, never a `CLAUDE_CODE_` wildcard:
 * `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and friends are
 * operator configuration, and auth variables (ANTHROPIC_BASE_URL, …) must
 * pass through as well. Bridges started by launchd/systemd carry none of
 * these, so this is a no-op there.
 */
const INHERITED_SESSION_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_ENVIRONMENT_KIND",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_HOST_SESSION_ID",
] as const;
/** The host session's messaging channel (`_SOCKET`, `_TOKEN`, …) — never the child's to use. */
const INHERITED_SESSION_ENV_PREFIX = "CLAUDE_CODE_MESSAGING_";

/**
 * Build env for the child process:
 *  - inherit everything from process.env, including the host's normal Git auth
 *    surface (SSH agent, credential helper, GITLAB_TOKEN/GITHUB_TOKEN, etc.)
 *  - strip ANTHROPIC_API_KEY (subscription account, API key would switch billing)
 *  - strip a parent Claude Code session's identity (see INHERITED_SESSION_ENV)
 *  - only override git author/committer identity when the bot explicitly
 *    configures `git_identity`; otherwise git uses the host repo/global config.
 *
 * Shared by the cold runner and every warm pool child (src/claude/pool.ts).
 *
 * @param botGitIdentity  Optional override from bots/*.yaml `git_identity` field.
 *                        If absent, uses the V1 default "larkway-bot" identity.
 */
function buildEnv(
  botGitIdentity?: { name: string; email: string },
  gitlabToken?: string,
  larkCliConfigDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  applyNonInteractiveDefaults(env);
  delete env["ANTHROPIC_API_KEY"];
  for (const key of INHERITED_SESSION_ENV) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith(INHERITED_SESSION_ENV_PREFIX)) delete env[key];
  }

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

  // V2: explicit per-bot Git token overrides any inherited GITLAB_TOKEN.
  // V1: gitlabToken undefined → child inherits process.env.GITLAB_TOKEN as-is.
  if (gitlabToken !== undefined) {
    env["GITLAB_TOKEN"] = gitlabToken;
  }

  return env;
}

/**
 * WP-7: does `dir` ship at least one Claude skill — a non-empty
 * `.claude/skills/<name>/SKILL.md` (both the skills dir and each skill entry
 * may be symlinks; stat follows them)?
 */
export function repoShipsClaudeSkills(dir: string): boolean {
  const skillsDir = join(dir, ".claude", "skills");
  let names: string[];
  try {
    names = readdirSync(skillsDir);
  } catch {
    return false;
  }
  return names.some((name) => {
    try {
      const st = statSync(join(skillsDir, name, "SKILL.md"));
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  });
}

/**
 * WP-7: does `dir` resolve — symlinks followed — outside `cwd` (the child's
 * cwd; the bridge's own when unset, which the child then inherits)? false
 * when either path cannot be resolved: a missing dir has nothing to grant,
 * and a missing cwd fails the spawn anyway.
 */
function resolvesOutsideCwd(dir: string, cwd: string | undefined): boolean {
  let rel: string;
  try {
    rel = relative(realpathSync(cwd ?? process.cwd()), realpathSync(dir));
  } catch {
    return false;
  }
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * WP-7: does an `opts.addDirs` entry need claude's `--add-dir`? Only when
 * the flag buys it something: skill discovery (it ships Claude skills), or
 * the working-directory grant — discoverWorkspaceRepoDirs accepts symlinked
 * repos, and a BYO workspace may link one in from outside the cwd. Such a
 * repo keeps the flag it always had, so a permission mode other than
 * bypassPermissions never depends on how claude resolves the link. A repo
 * under the cwd without skills needs neither and is dropped.
 */
export function claudeNeedsAddDir(dir: string, cwd: string | undefined): boolean {
  return repoShipsClaudeSkills(dir) || resolvesOutsideCwd(dir, cwd);
}

/** Which `opts.addDirs` entries reach `--add-dir`; the warm pool passes a per-operation snapshot. */
export type ClaudeAddDirProbe = (dir: string, cwd: string | undefined) => boolean;

/**
 * The `--add-dir` subset of `opts.addDirs` (see claudeNeedsAddDir). Dropping
 * the rest keeps a clone/removal of an ordinary in-workspace repo out of the
 * warm pool's spawn signature (src/claude/pool.ts), which would otherwise
 * cold-start every hot thread's next turn. Both builders below go through
 * this, so prewarm and per-turn signatures agree by construction. Not
 * applied in discoverWorkspaceRepoDirs: pi looks for `.agents/skills`.
 */
function claudeAddDirs(opts: RunOptions, needsAddDir: ClaudeAddDirProbe): string[] {
  return (opts.addDirs ?? []).filter((dir) => needsAddDir(dir, opts.cwd));
}

/**
 * Build CLI args from RunOptions.
 * Returns [bin, ...args].
 */
function buildCommand(
  opts: RunOptions,
  needsAddDir: ClaudeAddDirProbe = claudeNeedsAddDir,
): [string, string[]] {
  const bin = opts.agentBinPath ?? "claude";
  const mode = opts.permissionMode ?? "acceptEdits";

  const args: string[] = [
    "--permission-mode",
    mode,
    "--output-format",
    "stream-json",
    // claude CLI requires --verbose alongside --output-format=stream-json
    // when running with --print/-p (otherwise exits with "requires --verbose").
    "--verbose",
    "--include-partial-messages",
  ];

  if (opts.resumeSessionId != null) {
    args.push("--resume", opts.resumeSessionId);
  }

  // Per-bot model/effort override (perf plan 批C). Both confirmed-supported
  // by the claude CLI, including in non-interactive `-p` mode:
  // `claude --model <alias>` / `claude --effort low|medium|high|max`.
  // Omitted opts → no flags added → byte-identical to pre-existing behavior.
  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.effort) {
    args.push("--effort", opts.effort);
  }
  for (const dir of claudeAddDirs(opts, needsAddDir)) {
    args.push("--add-dir", dir);
  }

  // Note: claude CLI does NOT support a --cwd flag (verified: exits with
  // "error: unknown option '--cwd'"). The actual sandbox boundary is the
  // child process's cwd, set via spawn() options below.
  // opts.cwd is therefore consumed only by spawn(), not as a flag.

  args.push("-p", opts.prompt);

  return [bin, args];
}

/**
 * Build [bin, args] for a WARM pool child (src/claude/pool.ts) — same flags
 * as buildCommand() above, EXCEPT:
 *  - `--input-format stream-json` is added (turns arrive over stdin, one
 *    `{"type":"user",...}` JSON line per turn, instead of a single `-p
 *    <prompt>` CLI argument), and
 *  - the prompt itself is NOT an argv entry — the pool writes it to stdin
 *    per turn, since a warm child outlives many turns and each needs its own
 *    prompt text (spike-verified: `-p` used as a bare flag + stream-json
 *    stdin keeps the CLI in non-interactive print mode across turns).
 * `opts.resumeSessionId`/`model`/`effort` are spawn-time-only (like
 * buildCommand()) — a warm process cannot change these mid-life; a change in
 * any of them means a new key in ClaudeProcessPool's process map, i.e. a
 * brand-new child, never an in-place mutation of this one.
 */
export function buildWarmCommand(
  opts: RunOptions,
  needsAddDir: ClaudeAddDirProbe = claudeNeedsAddDir,
): [string, string[]] {
  const bin = opts.agentBinPath ?? "claude";
  const mode = opts.permissionMode ?? "acceptEdits";

  const args: string[] = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    mode,
  ];

  if (opts.resumeSessionId != null) {
    args.push("--resume", opts.resumeSessionId);
  }
  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.effort) {
    args.push("--effort", opts.effort);
  }
  // Spawn-time-only, like model/effort. The pool takes a fresh --add-dir
  // snapshot for each run(), so a repo that starts or stops needing the flag
  // after this warm child started (clone, removal, branch switch, a skill
  // added, a symlink retargeted) changes the pool's signature and the next
  // turn respawns with the new set. Within one operation the pool reuses
  // that snapshot, so the argv and the signature it records agree.
  for (const dir of claudeAddDirs(opts, needsAddDir)) {
    args.push("--add-dir", dir);
  }

  return [bin, args];
}

/**
 * WP-0: per-turn state for {@link parseLinesMulti}'s usage extraction. The
 * `result` line carries the turn's summed usage; only the per-request
 * `assistant` lines know how many model requests the turn made and how large
 * the last one's input (the native context) was. One per turn, like the
 * answer extractor.
 */
export interface ClaudeTurnUsageState {
  lastMessageId?: string;
  requests: number;
  lastRequestInputTokens?: number;
}

export function newClaudeTurnUsageState(): ClaudeTurnUsageState {
  return { requests: 0 };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The CLI's own locally-built assistant messages (API-error / "Prompt is too
 * long" notices, launch failures) carry this model and all-zero usage — no
 * model request behind them.
 */
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";

/**
 * One API response streams as several `assistant` lines (one per content
 * block, same message id, same input usage) — count distinct ids. Subagent
 * traffic carries `parent_tool_use_id` and is not this turn's own context.
 * Synthetic messages (and any line reporting zero input) made no request:
 * they neither count nor overwrite the last request's input size.
 */
function noteClaudeAssistantUsage(record: Record<string, unknown>, state: ClaudeTurnUsageState): void {
  if (record["parent_tool_use_id"] != null) return;
  const message = record["message"] as Record<string, unknown> | undefined;
  if (message?.["model"] === CLAUDE_SYNTHETIC_MODEL) return;
  const usage = message?.["usage"];
  if (typeof usage !== "object" || usage === null) return;
  const u = usage as Record<string, unknown>;
  const inputTokens =
    (finiteNumber(u["input_tokens"]) ?? 0) +
    (finiteNumber(u["cache_creation_input_tokens"]) ?? 0) +
    (finiteNumber(u["cache_read_input_tokens"]) ?? 0);
  if (inputTokens === 0) return;
  const id = typeof message?.["id"] === "string" ? message["id"] : undefined;
  if (id !== undefined && id !== state.lastMessageId) {
    state.requests += 1;
    state.lastMessageId = id;
  }
  state.lastRequestInputTokens = inputTokens;
}

/**
 * WP-0: normalise a claude `result` line's `usage` (the whole turn, every
 * model request summed) into {@link TurnUsage}. Keys are omitted — never set
 * to undefined — when unknown, so the result event keeps its old shape.
 */
export function claudeResultUsage(
  record: Record<string, unknown>,
  state?: ClaudeTurnUsageState,
): Pick<Extract<AgentStreamEvent, { type: "result" }>, "usage" | "lastRequestInputTokens"> {
  const out: Pick<Extract<AgentStreamEvent, { type: "result" }>, "usage" | "lastRequestInputTokens"> = {};
  const raw = record["usage"];
  const u = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  const inputTokens = finiteNumber(u?.["input_tokens"]);
  const outputTokens = finiteNumber(u?.["output_tokens"]);
  if (u && inputTokens !== undefined && outputTokens !== undefined) {
    const usage: TurnUsage = {
      inputTokens,
      cacheCreationTokens: finiteNumber(u["cache_creation_input_tokens"]) ?? 0,
      cacheReadTokens: finiteNumber(u["cache_read_input_tokens"]) ?? 0,
      outputTokens,
    };
    const details = u["output_tokens_details"];
    const thinking =
      typeof details === "object" && details !== null
        ? finiteNumber((details as Record<string, unknown>)["thinking_tokens"])
        : undefined;
    if (thinking !== undefined) usage.reasoningTokens = thinking;
    if (state && state.requests > 0) usage.requests = state.requests;
    out.usage = usage;
  }
  if (state?.lastRequestInputTokens !== undefined) {
    out.lastRequestInputTokens = state.lastRequestInputTokens;
  }
  return out;
}

/**
 * Like parseLine but yields *all* events from a single NDJSON line.
 * An `assistant` message with multiple content blocks (e.g. text + tool_use)
 * would emit one event per block.
 */
function* parseLinesMulti(
  line: string,
  answerExtractor = new AnswerChannelExtractor(),
  usageState?: ClaudeTurnUsageState,
): Generator<AgentStreamEvent> {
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
  const eventType = record["type"];

  if (
    eventType === "system" &&
    record["subtype"] === "init" &&
    typeof record["session_id"] === "string"
  ) {
    yield { type: "system_init", sessionId: record["session_id"], raw: obj };
    return;
  }

  if (eventType === "result") {
    // The turn is over: the answer text the extractor still holds goes out
    // first (a /stop'd warm turn ends here without the cut block's snapshot).
    yield* answerExtractor.flush(obj);
    const stopReason =
      typeof record["stop_reason"] === "string" ? record["stop_reason"] : "unknown";
    yield { type: "result", stopReason, raw: obj, ...claudeResultUsage(record, usageState) };
    return;
  }

  if (eventType === "assistant") {
    if (usageState) noteClaudeAssistantUsage(record, usageState);
    const message = record["message"];
    if (
      typeof message === "object" &&
      message !== null &&
      Array.isArray((message as Record<string, unknown>)["content"])
    ) {
      const content = (message as Record<string, unknown>)["content"] as unknown[];
      let emitted = false;

      for (const item of content) {
        if (typeof item !== "object" || item === null) continue;
        const block = item as Record<string, unknown>;

        if (block["type"] === "text" && typeof block["text"] === "string") {
          yield* answerExtractor.ingestGrowingSnapshot(block["text"], obj);
          emitted = true;
        } else if (block["type"] === "thinking" && typeof block["thinking"] === "string") {
          // Reasoning content block. Distinct from the answer channel — no
          // marker gate. Emitted as a full-block snapshot; the COT consumer
          // treats it as a catch-up only when no thinking_delta streamed this
          // run (see src/bridge/cotProgress.ts), so with --include-partial-
          // messages on (always, see buildCommand) this never double-renders.
          yield { type: "thinking_snapshot", text: block["thinking"], raw: obj };
          emitted = true;
        } else if (block["type"] === "tool_use") {
          yield {
            type: "tool_use",
            toolName: typeof block["name"] === "string" ? block["name"] : "unknown",
            toolInput: block["input"] ?? null,
            raw: obj,
          };
          emitted = true;
        }
      }

      if (!emitted) yield { type: "raw", raw: obj };
      return;
    }
    yield { type: "raw", raw: obj };
    return;
  }

  if (eventType === "stream_event") {
    const event = record["event"];
    if (typeof event === "object" && event !== null) {
      const streamEvent = event as Record<string, unknown>;
      const delta = streamEvent["delta"];
      if (typeof delta === "object" && delta !== null) {
        const deltaRecord = delta as Record<string, unknown>;
        if (
          streamEvent["type"] === "content_block_delta" &&
          deltaRecord["type"] === "text_delta" &&
          typeof deltaRecord["text"] === "string"
        ) {
          yield* answerExtractor.ingestDelta(deltaRecord["text"], obj);
          return;
        }
        // Incremental reasoning. A thinking content block streams its text as
        // content_block_delta events carrying delta.type "thinking_delta" +
        // delta.thinking — the reasoning counterpart of text_delta above.
        // Surfaced only in the COT bubble, never the answer card.
        if (
          streamEvent["type"] === "content_block_delta" &&
          deltaRecord["type"] === "thinking_delta" &&
          typeof deltaRecord["thinking"] === "string"
        ) {
          yield { type: "thinking_delta", text: deltaRecord["thinking"], raw: obj };
          return;
        }
      }
    }
    yield { type: "raw", raw: obj };
    return;
  }

  if (eventType === "user") {
    const message = record["message"];
    if (
      typeof message === "object" &&
      message !== null &&
      Array.isArray((message as Record<string, unknown>)["content"])
    ) {
      const content = (message as Record<string, unknown>)["content"] as unknown[];
      // A3 fix: a parallel tool-call batch puts MULTIPLE tool_result blocks
      // in one "user" message (mirroring the "assistant" branch above, which
      // already yields one tool_use event per block). Yielding only the
      // first and returning early — the previous bug — under-counts
      // tool_result events relative to tool_use, so handler.ts's
      // toolsInFlight counter (incremented per tool_use, decremented per
      // tool_result) would drift positive and never reach zero again for the
      // rest of the turn, permanently exempting it from the idle watchdog.
      let emittedToolResult = false;
      for (const item of content) {
        if (typeof item !== "object" || item === null) continue;
        const block = item as Record<string, unknown>;
        if (block["type"] === "tool_result") {
          yield { type: "tool_result", raw: obj };
          emittedToolResult = true;
        }
      }
      if (emittedToolResult) return;
    }
    yield { type: "raw", raw: obj };
    return;
  }

  yield { type: "raw", raw: obj };
}

// ---------------------------------------------------------------------------
// Main export — runClaude function (implementation unchanged)
// ---------------------------------------------------------------------------

export function runClaude(opts: RunOptions): RunHandle {
  const timeoutMs = resolveRunTimeoutMs(opts.timeoutMs);
  const [bin, args] = buildCommand(opts);
  const env = buildEnv(opts.botGitIdentity, opts.gitlabToken, opts.larkCliConfigDir);

  // A0 (perf plan): dedup'd marker sink — see createPerfMarker/markPerfForEventType.
  const markPerf = createPerfMarker(opts.onPerfMarker);

  // ── spawn ─────────────────────────────────────────────────────────────────
  // cwd selects native project configuration and session storage; it is not
  // an operating-system sandbox boundary.
  const child = spawnPipedOutput(bin, args, {
    env,
    // Shell is NOT used — args are passed as array, safe for prompt content
    ...(opts.cwd != null ? { cwd: opts.cwd } : {}),
  });
  markPerf("spawn");

  // ── pid file ──────────────────────────────────────────────────────────────
  // Written immediately after spawn so gc.ts can locate the claude main process
  // by reading <cwd>/.larkway/runner.pid — pgrep -f can't find it because the
  // worktree path only goes into spawn cwd, never into argv (R1 fix).
  //
  // Fire-and-forget: write failure must never crash the runner.
  // Skipped when opts.cwd is undefined (no sandbox cwd configured).
  const pidFilePath =
    opts.pidFilePath !== undefined ? opts.pidFilePath :
      opts.cwd != null ? join(opts.cwd, ".larkway", "runner.pid") : null;

  let pidWrite: Promise<void> = Promise.resolve();
  if (pidFilePath !== null && child.pid != null) {
    const pidPayload = JSON.stringify({
      pid: child.pid,
      spawnedAt: new Date().toISOString(),
      binPath: bin,
    });
    pidWrite = mkdir(dirname(pidFilePath), { recursive: true })
      .then(() => writeFile(pidFilePath, pidPayload, "utf8"))
      .catch((err: unknown) => {
        console.warn("[runner] failed to write pid file:", err);
      });
  } else if (opts.cwd == null) {
    console.debug("[runner] opts.cwd is undefined — skipping pid file write");
  }

  // Run completion and process death are different facts. A bounded stop
  // can settle `done` while the OS still has not confirmed the writer exited.
  let confirmProcessExit!: () => void;
  const processExited = new Promise<void>((resolve) => {
    let confirmed = false;
    confirmProcessExit = () => {
      if (confirmed) return;
      confirmed = true;
      if (pidFilePath !== null && child.pid != null) {
        // A fast exit must not race an in-flight PID write and leave it stale.
        // Finish cleanup before allowing a guarded replacement to write its PID.
        void pidWrite.then(() => unlink(pidFilePath)).catch(() => { /* absent is OK */ }).then(resolve);
      } else {
        resolve();
      }
    };
  });
  child.once("exit", confirmProcessExit);
  child.once("close", confirmProcessExit);
  child.on("error", () => {
    // An error sending a signal to a process with a PID is NOT proof of death.
    if (child.pid == null) confirmProcessExit();
  });

  // Track discovered sessionId for the done promise
  let discoveredSessionId: string | undefined;

  // ── kill helper (SIGTERM → grace → SIGKILL) ───────────────────────────────
  let killScheduled = false;
  let interrupted = false;
  let interruptionReason: "cancel" | "timeout" | undefined;
  let settled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let killFallbackHandle: ReturnType<typeof setTimeout> | undefined;
  let exitFallbackHandle: ReturnType<typeof setTimeout> | undefined;
  // A stop must finish even without a wall-clock budget and even if the child
  // never acknowledges SIGKILL. Bound teardown, not the running native turn.
  const KILL_FALLBACK_MS = SIGKILL_GRACE_MS + 2_000;
  let forceFinalizeForKill: () => void = () => { /* set by the done constructor */ };

  function doKill(interrupt = true, reason: "cancel" | "timeout" = "cancel"): void {
    if (settled) return;
    if (interrupt) {
      interrupted = true;
      interruptionReason ??= reason;
    }
    if (child.killed || killScheduled) return;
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
    // Unref so the timer does not prevent Node from exiting if nothing else holds
    killTimer.unref();
    killFallbackHandle = setTimeout(() => forceFinalizeForKill(), KILL_FALLBACK_MS);
    killFallbackHandle.unref();
  }

  // ── grandchild-block workaround: force-kill after result seen ─────────────
  //
  // When `claude` spawns a long-running grandchild process (e.g. a Next.js
  // dev server) without detaching it, the main `claude` process will not exit
  // until the grandchild terminates — even after stop_reason=end_turn. This
  // causes the bridge stream to hang indefinitely, preventing finalize().
  //
  // Workaround: once we observe a `result` event in the stream, we start a
  // 30-second grace timer. During the grace period the stream continues to
  // receive any remaining events normally. If the process still hasn't exited
  // after the grace period, we SIGTERM it (doKill). The proper fix is to have
  // the prompt instruct the agent to spawn dev servers with start_new_session=True
  // (detached), which prevents grandchildren from blocking the parent exit.
  let grandchildGraceTimer: ReturnType<typeof setTimeout> | undefined;
  const GRANDCHILD_GRACE_MS = 30_000;

  function scheduleGrandchildGrace(): void {
    if (grandchildGraceTimer !== undefined) return; // already armed
    grandchildGraceTimer = setTimeout(() => {
      grandchildGraceTimer = undefined;
      if (!child.killed && !killScheduled) {
        console.warn(
          "[runner] claude still running 30 s after result event — " +
            "likely blocked by a non-detached grandchild process (e.g. dev server). " +
            "Sending SIGTERM. Fix: use start_new_session=True when spawning dev servers."
        );
        doKill(false);
      }
    }, GRANDCHILD_GRACE_MS);
    grandchildGraceTimer.unref();
  }

  // ── optional wall-clock budget ──────────────────────────────────────────
  // Unset / zero means no deadline. Never pass a disabled value to setTimeout:
  // Node turns zero and overflowing values into an immediate timer.
  const interrupt = (): void => doKill();
  const timeoutHandle = timeoutMs === undefined ? undefined : setTimeout(() => doKill(true, "timeout"), timeoutMs);
  timeoutHandle?.unref();

  // ── abortSignal ───────────────────────────────────────────────────────────
  if (opts.abortSignal != null) {
    if (opts.abortSignal.aborted) {
      doKill();
    } else {
      opts.abortSignal.addEventListener("abort", interrupt, { once: true });
    }
  }

  // ── stderr collection ──────────────────────────────────────────────────────
  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  // ── readline abort controller ─────────────────────────────────────────────
  //
  // Used to forcibly close the readline interface (and thus unblock the
  // `for await (line of rl)` loop in generateEvents) when the child process
  // exits but stdout hasn't drained yet — typically because a non-detached
  // grandchild is still holding the stdio pipe open.
  //
  // Without this, the fallback finalizeResolve() in the 'exit' handler would
  // resolve `done` but the `for await (ev of handle.events)` loop in handler.ts
  // would still be blocked waiting for generateEvents() to return, so the
  // handler never reaches `card.finalize()` and the card stays at 🔧 处理中.
  const rlAbortController = new AbortController();

  // ── done promise ──────────────────────────────────────────────────────────
  const done = new Promise<{ exitCode: number; sessionId?: string; interrupted?: boolean; interruptionReason?: "cancel" | "timeout" }>(
    (resolve, reject) => {
      // Guard so 'close' and 'exit' don't double-resolve. Whichever fires first
      // and finishes processing flips this to true.
      const finalizeResolve = (exitCode: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(killTimer);
        clearTimeout(grandchildGraceTimer);
        clearTimeout(killFallbackHandle);
        clearTimeout(exitFallbackHandle);
        opts.abortSignal?.removeEventListener("abort", interrupt);
        // Abort the readline interface so the generateEvents() `for await`
        // loop receives an AbortError and exits — this unblocks handler.ts's
        // `for await (ev of handle.events)` even when child.stdout hasn't
        // closed yet (grandchild holding stdio). Without this, done resolves
        // but handler never reaches card.finalize(), card stays at 🔧 处理中.
        rlAbortController.abort();
        if (exitCode !== 0 && !killScheduled) {
          const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
          reject(
            new Error(
              `claude exited with code ${exitCode}` +
                (stderr ? `\nstderr: ${stderr}` : "")
            )
          );
          return;
        }
        resolve({
          exitCode: interrupted ? 1 : exitCode,
          sessionId: discoveredSessionId,
          ...(interrupted ? { interrupted: true, interruptionReason } : {}),
        });
      };

      // Shared by explicit budget expiry, kill(), AbortSignal and the
      // post-result grace path; never armed while an ordinary turn is running.
      forceFinalizeForKill = () => {
        if (settled) return;
        console.warn(
          `[runner] child pid=${child.pid} did not exit within ${KILL_FALLBACK_MS}ms ` +
            `after termination was requested. Force-resolving done.`,
        );
        finalizeResolve(1);
      };

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (settled) return;
        if (interrupted) {
          finalizeResolve(1);
          return;
        }
        settled = true;
        clearTimeout(timeoutHandle);
        clearTimeout(killTimer);
        clearTimeout(grandchildGraceTimer);
        clearTimeout(killFallbackHandle);
        clearTimeout(exitFallbackHandle);
        opts.abortSignal?.removeEventListener("abort", interrupt);
        // Abort readline so generateEvents() exits — same contract as
        // finalizeResolve(). The error path must also unblock the events loop.
        rlAbortController.abort();
        if (err.code === "ENOENT") {
          reject(
            new Error(
              `Claude CLI not found: "${bin}". ` +
                `Install Claude Code and ensure the binary is on PATH, ` +
                `or set opts.agentBinPath explicitly.`
            )
          );
        } else {
          reject(err);
        }
      });

      child.on("close", (code: number | null) => {
        finalizeResolve(code ?? 1);
      });

      // Fallback: if the child process 'exit' fires (process gone) but
      // 'close' (stdio fully drained) doesn't follow within 5s — likely
      // because a grandchild is holding stdio — force-resolve so handler
      // can proceed to card.finalize(). Without this, handler.handleOne
      // would await done forever and the card stays at 🔧 处理中 even
      // though the agent has actually finished + state.json is ready.
      //
      // Critical: finalizeResolve() now also calls rlAbortController.abort()
      // so the generateEvents() `for await (line of rl)` loop exits
      // immediately — previously this path resolved `done` but left the
      // readline loop blocked, so handler.ts never reached card.finalize().
      child.on("exit", (code: number | null) => {
        if (settled) return;
        const EXIT_TO_CLOSE_GRACE_MS = 5_000;
        exitFallbackHandle = setTimeout(() => {
          if (settled) return;
          console.warn(
            `[runner] child pid=${child.pid} exited (code=${code ?? "signal"}) ` +
              `but 'close' didn't fire within ${EXIT_TO_CLOSE_GRACE_MS / 1000}s — ` +
              `force-resolving done + aborting readline. Grandchild likely holding stdio. ` +
              `handler will now proceed to finalize the card.`
          );
          finalizeResolve(code ?? 1);
        }, EXIT_TO_CLOSE_GRACE_MS);
        exitFallbackHandle.unref();
      });
    }
  );

  // ── async generator for events ────────────────────────────────────────────
  async function* generateEvents(): AsyncGenerator<AgentStreamEvent> {
    const rl = createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
      // Pass the abort signal so that rlAbortController.abort() causes the
      // `for await (line of rl)` loop below to throw an AbortError immediately
      // instead of waiting for child.stdout to close. This is the mechanism
      // that lets finalizeResolve() (called by the 'exit' 5s fallback) also
      // unblock the events loop so handler.ts can reach card.finalize().
      signal: rlAbortController.signal,
    });

    // Consume lines until the readline interface closes (normal path: child
    // stdout drains) OR the abort signal fires (fallback path: child exited
    // but a grandchild is holding stdout open — rlAbortController.abort() is
    // called by finalizeResolve() so this loop exits and handler.ts can
    // proceed to card.finalize() without waiting for stdout to drain).
    const answerExtractor = new AnswerChannelExtractor();
    const usageState = newClaudeTurnUsageState();
    // stdout ended without a `result` (claude killed mid-turn): the answer
    // text the extractor still holds. Adds nothing after a `result`.
    function* flushAnswerAtStreamEnd(): Generator<AgentStreamEvent> {
      for (const event of answerExtractor.flush({ type: "larkway_stream_end" })) {
        markPerfForEventType(markPerf, event.type);
        yield event;
      }
    }

    try {
      for await (const line of rl) {
        // A0: first stdout line observed, regardless of content (marks once).
        markPerf("first_line");
        for (const event of parseLinesMulti(line, answerExtractor, usageState)) {
          // Track sessionId as we see it
          if (event.type === "system_init") {
            discoveredSessionId = event.sessionId;
          }
          // Arm the grandchild grace timer once we see the result event.
          // The process *should* exit soon after; if it doesn't (grandchild
          // blocking), the timer fires SIGTERM after GRANDCHILD_GRACE_MS.
          if (event.type === "result") {
            scheduleGrandchildGrace();
          }
          markPerfForEventType(markPerf, event.type);
          yield event;
        }
      }
      yield* flushAnswerAtStreamEnd();
    } catch (err) {
      // AbortError from rlAbortController.abort() — normal shutdown signal,
      // not a real error. Close the readline interface and exit the generator.
      // Any other error is re-thrown so caller can surface it.
      const isAbort =
        err instanceof Error && (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR");
      if (!isAbort) throw err;
      console.debug("[runner] readline aborted (child exited with stdout still open) — exiting generateEvents");
      yield* flushAnswerAtStreamEnd();
    } finally {
      // Always close readline on generator exit to free the stdout listener.
      // This is idempotent — safe to call even if readline already closed.
      rl.close();
    }
  }

  return {
    events: generateEvents(),
    done,
    processExited,
    kill: interrupt,
    pid: child.pid ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// ClaudeRunner — AgentRunner implementation wrapping runClaude
// ---------------------------------------------------------------------------

/**
 * Concrete AgentRunner that delegates to the existing `runClaude` function.
 * Register at startup:
 *   registerRunner("claude", () => new ClaudeRunner());
 */
export class ClaudeRunner implements AgentRunner {
  run(opts: RunOptions): RunHandle {
    return runClaude(opts);
  }
}

// Re-export for unit-testing convenience (not part of the public API contract)
export {
  parseLinesMulti as _parseLinesMulti,
  buildEnv as _buildEnv,
  buildCommand as _buildCommand,
};

// Real (non-underscore) exports for src/claude/pool.ts: the pool speaks the
// same NDJSON event shape and env-building rules as runClaude() above and
// must not fork a second copy of these small pure helpers (DRY) — same
// precedent as src/codex/runner.ts's exports for src/codex/pool.ts.
export { buildEnv, parseLinesMulti };
