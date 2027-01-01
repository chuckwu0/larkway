/**
 * src/codex/pool.ts
 *
 * docs/larkway-perf-plan.md §4, 批 B Phase 1 — a persistent per-bot
 * `codex app-server` process. One CodexProcessPool = one warm child process
 * shared by every topic/thread this bot serves ("bot-level pool", naturally
 * sticky routing — see §4's spike-corrected design conclusion). Turns are
 * multiplexed onto the single JSON-RPC connection and demultiplexed back to
 * their own per-turn AsyncIterable<AgentStreamEvent> using the `threadId`
 * the app-server stamps on every per-thread notification (spike-verified:
 * events never cross-talk between threads sharing one process).
 *
 * Feature-flagged and additive (src/config/botLoader.ts `warmProcess`, wired
 * in src/main.ts): a bot that doesn't opt in never constructs one of these.
 * When a pool IS wired in, `run()` returns the same RunHandle shape runCodex()
 * (src/codex/runner.ts) already returns, so src/bridge/handler.ts's
 * consumption loop (the `for await (ev of handle.events)` / `await
 * handle.done` / `handle.kill()` call sites) needs zero changes.
 *
 * kill() semantics deliberately differ from the cold-start runner: killing a
 * *pooled* turn must never take down the process every other thread on this
 * bot is relying on (perf plan A3's "kill 语义分裂" note). See
 * #interruptTurn() below — it sends the app-server's `turn/interrupt`
 * JSON-RPC method (confirmed present in the installed codex-cli's generated
 * protocol bindings as of this writing) instead of SIGTERM/SIGKILL. Every
 * turn still honors `opts.timeoutMs`/`opts.abortSignal` exactly like the cold
 * runner does. Total budgets are opt-in; explicit cancellation always works.
 *
 * Crash/init-failure scope decision (recorded, not a gap): "transparent cold
 * fallback" only applies to a turn that has not yet received its thread/start
 * response (i.e. before this turn's `system_init` would have been yielded —
 * enforced defensively inside #fallbackToCold itself, not just trusted at
 * each call site). A turn that dies *mid-stream*, after the caller has
 * already started consuming its events, surfaces as a `done` rejection
 * instead — identical to how the existing cold runner already behaves if its
 * own child crashes mid-turn. Silently swapping a live async generator onto a
 * brand-new process after the caller has already observed partial output
 * risks duplicate/inconsistent side effects (thin-bridge correctness
 * concern), so this is a deliberate boundary, not an oversight.
 *
 * Hardening (post-Workflow-review additions):
 *  - A stale exit/error event for a CHILD THAT HAS ALREADY BEEN REPLACED
 *    (respawned) is ignored via an identity check — otherwise a delayed event
 *    for a dead process could reject a brand-new, healthy child's state.
 *  - Repeated spawn failures (the child dying before `initialize` ever
 *    responds) within a rolling window disable the pool — every subsequent
 *    turn cold-starts instead of re-attempting a doomed warm process on every
 *    single @ mention.
 *  - The live child's pid is persisted to a small pid file (main.ts wires the
 *    path) so a hard kill (SIGKILL / watchdog / OOM — anything that skips
 *    this process's own exit-time cleanup) can be detected and reaped at the
 *    next bridge boot via {@link reapOrphanedWarmProcess}.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readProcessCommandLine } from "../agent/processInspect.js";
import { spawnPiped } from "../platform/spawn.js";
import { resolveRunTimeoutMs } from "../agent/runTimeout.js";
import { CodexSteering } from "./steering.js";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isPidAlive } from "../housekeeping/gc.js";
import type {
  AgentRunner,
  AgentStreamEvent,
  PerfMarkerName,
  RunHandle,
  RunOptions,
} from "../agent/runner.js";
import { createPerfMarker, markPerfForEventType } from "../agent/runner.js";
import { TurnEventQueue } from "../agent/turnEventQueue.js";
import {
  asRecord,
  buildCodexCommand,
  buildCodexEnv,
  CodexAppServerLineParser,
  codexApprovalPolicy,
  codexEffortFromLarkway,
  codexThreadRequest,
  codexTurnSandboxPolicy,
  extractThreadIdFromThreadResponse,
  isExcludeTurnsRejection,
  runCodex,
} from "./runner.js";

type JsonRecord = Record<string, unknown>;
type DoneResult = { exitCode: number; interrupted?: boolean; interruptionReason?: "cancel" | "timeout"; sessionId?: string; pooled?: boolean; resumeMode?: "same-process" | "cold" };

/** @default 10 min — perf plan §4: "进程 10min 无在途 turn 则 SIGTERM". */
export const DEFAULT_WARM_PROCESS_IDLE_MS = 10 * 60 * 1000;
/** Max wait for a cold-starting app-server's `initialize` handshake during admission/diagnostics. */
export const DEFAULT_CODEX_READY_TIMEOUT_MS = 45_000;
/** Max wait for a single diagnostic RPC (`config/read`, `account/read`, etc.) once initialized. */
export const DEFAULT_CODEX_DIAGNOSTIC_TIMEOUT_MS = 15_000;

const SIGKILL_GRACE_MS = 5_000;

// ---------------------------------------------------------------------------
// Per-turn state
//
// TurnEventQueue itself (several turns' notifications interleave on ONE
// shared stdout stream; each turn needs its own ordered event sink
// independent of the others) now lives in src/agent/turnEventQueue.ts — moved
// there unchanged when src/claude/pool.ts needed the identical class (DRY).
// ---------------------------------------------------------------------------

interface TurnState {
  readonly turnKey: number;
  readonly opts: RunOptions;
  readonly queue: TurnEventQueue;
  readonly parser: CodexAppServerLineParser;
  readonly markPerf: (marker: PerfMarkerName) => void;
  readonly done: Promise<DoneResult>;
  resolveDone: (result: DoneResult) => void;
  rejectDone: (err: Error) => void;
  settled: boolean;
  threadId?: string;
  turnId?: string;
  /** This native thread was already loaded by the current child before this turn. */
  reusedProcess?: boolean;
  /** Set only when this specific turn fell back to a cold one-shot runner. */
  coldHandle?: RunHandle;
  /** Optional wall-clock budget, independent of idle process reclamation. */
  timeoutHandle?: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
  waitingForCancellation?: boolean;
  /** Retained during the retry RPC too, until resume succeeds or the wait ends. */
  writerRetry?: ReturnType<typeof setTimeout>;
  interruptionReason?: "cancel" | "timeout";
}

type PendingKind = "init" | "thread" | "turn" | "interrupt" | "steer";
interface PendingRequest {
  turnKey: number;
  kind: PendingKind;
  threadId?: string;
  /** WP-7: this thread/resume carried excludeTurns — see #handleRequestError's one retry. */
  excludeTurns?: boolean;
}

interface ColdWriter {
  threadId?: string;
  sessionIds: Set<string>;
  settled: boolean;
}

/** A locally settled stop is not proof that the native turn has stopped. */
interface CancelledTurn {
  threadId: string;
  turnKey: number;
  turnId?: string;
  child: ChildProcess;
  interruptSent: boolean;
  released: Promise<void>;
  release: () => void;
}

export interface CodexProcessPoolOptions {
  codexBinPath?: string;
  /** Rotating pools must never silently cold-start under a different login. */
  allowColdFallback?: boolean;
  botGitIdentity?: { name: string; email: string };
  gitlabToken?: string;
  /** BL-50: per-bot LARKSUITE_CLI_CONFIG_DIR for identity isolation. */
  larkCliConfigDir?: string;
  /** @default DEFAULT_WARM_PROCESS_IDLE_MS */
  idleMs?: number;
  /** @default DEFAULT_CODEX_READY_TIMEOUT_MS */
  readyTimeoutMs?: number;
  /** @default DEFAULT_CODEX_DIAGNOSTIC_TIMEOUT_MS */
  diagnosticTimeoutMs?: number;
  /**
   * M2 (Workflow review): absolute path to persist the live child's pid to
   * (e.g. `<larkwayHome>/<botId>/warm-codex.pid`), so a hard-killed process
   * that skipped this pool's own exit cleanup can be reaped at next boot via
   * {@link reapOrphanedWarmProcess}. Omitted → no pid file, no orphan
   * protection (fine for tests; main.ts always sets this in production).
   */
  pidFilePath?: string;
}

// ---------------------------------------------------------------------------
// CodexProcessPool
// ---------------------------------------------------------------------------

/**
 * One instance = one bot's warm codex app-server process. Construct exactly
 * once per pooled bot (main.ts) and register it (via `registerRunner`) under
 * a per-bot key so every turn for that bot's thread reaches the SAME
 * instance — see src/main.ts wiring for why a per-bot registry key is used
 * instead of the shared "codex" key.
 */
export class CodexProcessPool implements AgentRunner {
  #steering = new CodexSteering((params) => this.#send("turn/steer", params, { kind: "steer", turnKey: -1 }), 15_000, (id) => this.#pending.delete(id));
  readonly #codexBinPath: string | undefined;
  readonly #botGitIdentity?: { name: string; email: string };
  readonly #gitlabToken?: string;
  readonly #larkCliConfigDir?: string;
  readonly #idleMs: number;
  readonly #readyTimeoutMs: number;
  readonly #diagnosticTimeoutMs: number;
  readonly #pidFilePath: string | undefined;

  readonly #allowColdFallback: boolean;
  readonly #nativeActive = new Set<string>();
  readonly #ownedSessionIds = new Set<string>();
  readonly #nativeParents = new Map<string, string | null>();
  readonly #unexitedChildren = new Set<ChildProcess>();
  readonly #diagnostics = new Map<number, { resolve: (v: JsonRecord) => void; reject: (e: Error) => void }>();
  #pendingReadyDiagnostics = 0;

  /** Includes unowned native child-agent turns and pending cancellations. */
  get hasLiveWork(): boolean {
    return this.#turns.size > 0 || this.#cancelledThreads.size > 0 ||
      this.#diagnostics.size > 0 || this.#pendingReadyDiagnostics > 0 ||
      this.#coldWriters.size > 0 || this.#nativeActive.size > 0 ||
      [...this.#unexitedChildren].some((child) => child !== this.#child);
  }

  ownsSession(id: string): boolean { return this.#ownedSessionIds.has(id); }

  hasSessionWork(id: string): boolean {
    if (!this.ownsSession(id)) return false;
    if ([...this.#unexitedChildren].some((child) => child !== this.#child)) return true;
    if (this.#cancelledThreads.has(id)) return true;
    if ([...this.#turns.values()].some((turn) => turn.threadId === id || turn.opts.resumeSessionId === id)) return true;
    if ([...this.#coldWriters].some((writer) => writer.sessionIds.has(id))) return true;
    for (const active of this.#nativeActive) {
      let ancestor: string | null = active;
      const visited = new Set<string>();
      while (ancestor !== null) {
        if (ancestor === id) return true;
        // Unknown ancestry/cycles: keep the old process as the sole writer.
        if (visited.has(ancestor) || !this.#nativeParents.has(ancestor)) return true;
        visited.add(ancestor);
        ancestor = this.#nativeParents.get(ancestor)!;
      }
    }
    return false;
  }

  async #diagnosticRequest(method: string, params: JsonRecord): Promise<JsonRecord> {
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    let rpcTimer: ReturnType<typeof setTimeout> | undefined;
    let id: number | undefined;
    let waitingForReady = true;
    this.#pendingReadyDiagnostics++;
    try {
      if (!this.#currentSpawnReadyResolved) {
        const ready = this.#ready;
        if (!ready) throw new Error("Codex runtime disconnected");
        await Promise.race([
          ready,
          new Promise<never>((_, reject) => {
            readyTimer = setTimeout(
              () => reject(new Error("Codex runtime startup timed out")),
              this.#readyTimeoutMs,
            );
            readyTimer.unref?.();
          }),
        ]);
      }
      waitingForReady = false;
      this.#pendingReadyDiagnostics--;
      return await Promise.race([
        new Promise<JsonRecord>((resolve, reject) => {
          const stdin = this.#child?.stdin;
          if (!stdin || stdin.destroyed) { reject(new Error("Codex runtime disconnected")); return; }
          id = this.#nextRequestId++;
          this.#diagnostics.set(id, { resolve, reject });
          stdin.write(JSON.stringify({ id, method, params }) + "\n");
        }),
        new Promise<never>((_, reject) => {
          rpcTimer = setTimeout(
            () => reject(new Error("Codex runtime settings timed out")),
            this.#diagnosticTimeoutMs,
          );
          rpcTimer.unref?.();
        }),
      ]);
    } finally {
      if (waitingForReady) this.#pendingReadyDiagnostics--;
      clearTimeout(readyTimer);
      clearTimeout(rpcTimer);
      if (id !== undefined) this.#diagnostics.delete(id);
      if (
        this.#turns.size === 0 &&
        this.#cancelledThreads.size === 0 &&
        this.#diagnostics.size === 0 &&
        this.#pendingReadyDiagnostics === 0
      ) {
        this.#idleSince = Date.now();
      }
    }
  }

  #nativeRevision = 0;

  /** Verify activity, then request unloading only this idle session. Resume still verifies writer release. */
  async prepareSessionHandoff(id: string): Promise<boolean> {
    if (!this.ownsSession(id)) return true;
    // A bridge-owned turn or cancellation is never superseded by a metadata read.
    if ([...this.#turns.values()].some((turn) => turn.threadId === id || turn.opts.resumeSessionId === id) ||
      this.#cancelledThreads.has(id) || [...this.#coldWriters].some((writer) => writer.sessionIds.has(id)) ||
      [...this.#unexitedChildren].some((child) => child !== this.#child)) return false;
    const child = this.#child;
    if (!child) return false;
    const revision = this.#nativeRevision;
    // Include idle children: interaction notifications are not authoritative turn
    // completion, and parent completion need not subscribe us to child endings.
    const ids = [...this.#ownedSessionIds];
    const snapshots: JsonRecord[] = [];
    for (let offset = 0; offset < ids.length; offset += 8) {
      const batch = await Promise.all(ids.slice(offset, offset + 8).map(async (threadId) => {
        const result = await this.#diagnosticRequest("thread/read", { threadId, includeTurns: false });
        const thread = asRecord(result["thread"]);
        if (thread?.["id"] !== threadId) throw new Error("Codex handoff could not verify the old session");
        // A system error can outlive the turn that failed. Check its latest
        // turn before releasing the writer, including for native child agents.
        if (asRecord(thread["status"])?.["type"] === "systemError") {
          const turns = await this.#diagnosticRequest("thread/turns/list", { threadId, limit: 1 })
            .catch(() => undefined);
          const data = turns?.["data"];
          const latest = Array.isArray(data) ? asRecord(data[0])?.["status"] : undefined;
          if (latest === "completed" || latest === "interrupted" || latest === "failed") {
            return { ...thread, status: { type: "idle" } };
          }
        }
        return thread;
      }));
      snapshots.push(...batch);
    }
    // Do not let a slow read erase a newer native start/completion notification.
    if (this.#child !== child || this.#nativeRevision !== revision) return false;
    for (const thread of snapshots) {
      const threadId = thread["id"] as string;
      const parent = thread["parentThreadId"];
      if (parent === null || typeof parent === "string") this.#nativeParents.set(threadId, parent);
      const status = asRecord(thread["status"])?.["type"];
      // Unverified work blocks its own ancestry, like an active turn.
      if (status === "idle" || status === "notLoaded") this.#nativeActive.delete(threadId);
      else this.#nativeActive.add(threadId);
    }
    if (this.hasSessionWork(id)) return false;
    const result = await this.#diagnosticRequest("thread/unsubscribe", { threadId: id });
    if (!["unsubscribed", "notLoaded"].includes(String(result["status"]))) {
      throw new Error("Codex handoff did not release the old session writer");
    }
    this.#loadedThreadIds.delete(id);
    this.#ownedSessionIds.delete(id);
    return true;
  }

  /** Ask the native provider whether it needs an OpenAI account, without requesting tokens. */
  async readAccount(): Promise<{ account: string | null; authMode: "chatgpt" | "apiKey" | null; requiresOpenaiAuth?: boolean }> {
    this.prewarm();
    const result = await this.#diagnosticRequest("account/read", { refreshToken: false });
    const account = asRecord(result["account"]);
    return {
      authMode: account?.["type"] === "apiKey" ? "apiKey" : account?.["type"] === "chatgpt" ? "chatgpt" : null,
      account: typeof account?.["email"] === "string" ? account["email"] : null,
      ...(typeof result["requiresOpenaiAuth"] === "boolean" ? { requiresOpenaiAuth: result["requiresOpenaiAuth"] } : {}),
    };
  }

  /** Read only the effective settings and account from this actual process. */
  async runtimeSettings(cwd?: string) {
    this.prewarm();
    const child = this.#child;
    const configResult = await this.#diagnosticRequest("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) });
    if (this.#child !== child) throw new Error("Codex runtime disconnected while reading settings");
    const account = await this.readAccount();
    const config = asRecord(configResult["config"]);
    let model = typeof config?.["model"] === "string" ? config["model"] : undefined;
    let effort = typeof config?.["model_reasoning_effort"] === "string" ? config["model_reasoning_effort"] : undefined;
    if (account.requiresOpenaiAuth !== false && (!model || !effort)) {
      const catalog = await this.#diagnosticRequest("model/list", {});
      const models = Array.isArray(catalog["data"]) ? catalog["data"].map(asRecord) : [];
      const selected = models.find((m) => model ? m?.["id"] === model || m?.["model"] === model : m?.["isDefault"] === true);
      if (!model && typeof selected?.["model"] === "string") model = selected["model"];
      if (!effort && typeof selected?.["defaultReasoningEffort"] === "string") effort = selected["defaultReasoningEffort"];
    }
    return {
      model, effort,
      // Native config calls priority processing "fast"; turn/start uses "priority".
      // Explicit null resets a resumed session when the host removes its tier.
      serviceTier: config?.["service_tier"] === "fast" ? "priority" :
        typeof config?.["service_tier"] === "string" ? config["service_tier"] : null,
      ...account,
    };
  }

  #child: ChildProcess | undefined;
  /** WP-0: when the current child was spawned — for the idle-reap log line. */
  #childSpawnedAt: number | undefined;
  #nextRequestId = 1;
  #nextTurnKey = 1;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #turns = new Map<number, TurnState>();
  readonly #threadOwners = new Map<string, number>();
  readonly #cancelledThreads = new Map<string, CancelledTurn>();
  readonly #coldWriters = new Set<ColdWriter>();
  /** Completed thread/start|resume requests on the current app-server child. */
  readonly #loadedThreadIds = new Set<string>();
  /**
   * WP-7: the current child rejected thread/resume's `excludeTurns` (an
   * app-server build older than the field) — stop sending it. Per child, not
   * per pool: a respawn may well be running an upgraded binary.
   */
  #excludeTurnsUnsupported = false;

  /** Resolves once `initialize`'s response is observed on the current child; rejects if the child dies first. */
  #ready: Promise<void> | undefined;
  #readyResolve: (() => void) | undefined;
  #readyReject: ((err: Error) => void) | undefined;
  /** B6/M6: did the CURRENT child's `initialize` ever actually succeed? Reset per spawn. */
  #currentSpawnReadyResolved = false;

  #idleTimer: ReturnType<typeof setInterval> | undefined;
  #idleSince: number | undefined = Date.now();
  #shuttingDown = false;

  // M6: crash backoff — a broken codex binary/env shouldn't eat every future
  // @ with a doomed warm-process attempt (each one still costs a full cold
  // fallback on top). Disable the pool after repeated spawn failures.
  readonly #spawnFailureLimit = 3;
  readonly #spawnFailureWindowMs = 5 * 60 * 1000;
  readonly #spawnFailureTimestamps: number[] = [];
  #poolDisabled = false;

  constructor(opts: CodexProcessPoolOptions = {}) {
    this.#codexBinPath = opts.codexBinPath;
    this.#allowColdFallback = opts.allowColdFallback !== false;
    this.#botGitIdentity = opts.botGitIdentity;
    this.#gitlabToken = opts.gitlabToken;
    this.#larkCliConfigDir = opts.larkCliConfigDir;
    this.#idleMs = opts.idleMs ?? DEFAULT_WARM_PROCESS_IDLE_MS;
    this.#readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_CODEX_READY_TIMEOUT_MS;
    this.#diagnosticTimeoutMs = opts.diagnosticTimeoutMs ?? DEFAULT_CODEX_DIAGNOSTIC_TIMEOUT_MS;
    this.#pidFilePath = opts.pidFilePath;
  }

  /** Only for tests/diagnostics — never gate production logic on this. */
  get childPid(): number | undefined {
    return this.#child?.pid ?? undefined;
  }

  /**
   * 批D: spawn the app-server eagerly at bridge boot instead of lazily on the
   * first turn, so even the bot's first message hits a running process.
   * Idempotent; no-op while shutting down or after the spawn circuit breaker
   * (#poolDisabled) tripped. Unlike ClaudeProcessPool's blank standby there
   * is no post-idle-reap replenish here: after the 10-min idle reap the next
   * turn re-spawns on demand exactly as before (the reap exists to bound the
   * app-server's per-thread memory growth — auto-respawning would defeat it).
   */
  prewarm(): void {
    if (this.#shuttingDown || this.#poolDisabled) return;
    if (this.#child == null) this.#spawnChild();
  }

  run(opts: RunOptions): RunHandle {
    const timeoutMs = resolveRunTimeoutMs(opts.timeoutMs);
    if (this.#hasUnexitedColdWriter(opts)) {
      const queue = new TurnEventQueue();
      queue.end();
      return { events: queue, done: Promise.reject(this.#unexitedColdWriterError()), kill: () => {}, pid: undefined };
    }
    const turnKey = this.#nextTurnKey++;
    const queue = new TurnEventQueue();
    const markPerf = createPerfMarker(opts.onPerfMarker);
    // M4 (A0): mark t0 for THIS turn regardless of whether an OS-level spawn
    // actually happens underneath — a warm turn needs a spawn/first_line/etc.
    // baseline too, or every spawnTo*Ms delta comes back undefined forever.
    markPerf("spawn");

    let resolveDone!: (result: DoneResult) => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<DoneResult>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const state: TurnState = {
      turnKey,
      opts,
      queue,
      parser: new CodexAppServerLineParser(),
      markPerf,
      done,
      resolveDone,
      rejectDone,
      settled: false,
    };
    this.#turns.set(turnKey, state);
    this.#idleSince = undefined; // at least one in-flight turn now

    // Only an explicit total budget interrupts an otherwise live turn.
    // Pool-idle reclamation is separately suppressed while any turn is active.
    if (timeoutMs !== undefined) {
      state.timeoutHandle = setTimeout(() => this.#interruptTurn(turnKey, "timeout"), timeoutMs);
      state.timeoutHandle.unref?.();
    }
    if (opts.abortSignal != null) {
      if (opts.abortSignal.aborted) {
        this.#interruptTurn(turnKey);
      } else {
        state.abortListener = () => this.#interruptTurn(turnKey);
        opts.abortSignal.addEventListener("abort", state.abortListener, { once: true });
      }
    }

    const kill = (): void => this.#interruptTurn(turnKey);
    const steer: NonNullable<RunHandle["steer"]> = (prompt) => {
      if (state.settled || state.interruptionReason) return Promise.resolve({ status: "rejected", reason: "Native turn has ended or is stopping" });
      if (state.coldHandle) return state.coldHandle.steer?.(prompt) ?? Promise.resolve({ status: "rejected", reason: "Cold runner does not support steering" });
      return this.#steering.steer(state.threadId, state.turnId, prompt);
    };

    // M1: never spawn or fall back to cold while the pool is shutting down —
    // fail this turn fast instead of racing a brand-new orphan into being.
    if (this.#shuttingDown) {
      this.#settleReject(state, new Error("[codex-pool] pool is shutting down — rejecting new turn"));
      return { events: queue, done, kill, steer, pid: undefined, get processExited() { return state.coldHandle?.processExited; } };
    }

    // M6: a pool that keeps failing to even boot shouldn't keep trying —
    // every turn cold-starts instead until the bridge restarts.
    if (this.#poolDisabled) {
      this.#fallbackToCold(
        state,
        new Error("[codex-pool] warm pool disabled after repeated spawn failures — using cold start"),
      );
      return { events: queue, done, kill, steer, pid: undefined, get processExited() { return state.coldHandle?.processExited; } };
    }

    if (this.#child == null) {
      this.#spawnChild();
    }
    // Best-effort, synchronous: available immediately for the common "process
    // already warm" case; may lag by a tick on the very first-ever turn (spawn
    // just started) or point at a process this turn later falls back away
    // from on init failure — acceptable per RunHandle.pid's existing
    // best-effort contract (GC liveness hint, not correctness-critical).
    const pidAtReturn = this.#child?.pid;

    void this.#startTurn(state);

    return { events: queue, done, kill, steer, pid: pidAtReturn, get processExited() { return state.coldHandle?.processExited; } };
  }

  /** Graceful drain + shutdown — call from the owning bot's process shutdown path. */
  async shutdown(drainTimeoutMs = 30_000): Promise<void> {
    this.#shuttingDown = true;
    // Native-stop gates never hold a locally queued handle open on shutdown.
    for (const state of this.#turns.values()) {
      if (state.writerRetry) this.#interruptTurn(state.turnKey);
      if (state.waitingForCancellation) this.#settleReject(state, new Error("[codex-pool] pool is shutting down while waiting for a cancelled turn"));
    }
    if (this.#idleTimer) {
      clearInterval(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    const inFlight = [...this.#turns.values()].map((t) =>
      t.done.catch(() => undefined),
    );
    await Promise.race([
      Promise.all(inFlight),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, drainTimeoutMs);
        t.unref?.();
      }),
    ]);
    // A startup fallback is owned by this pool too, even though it is not the
    // shared child. With no implicit total deadline, shutdown must explicitly
    // stop those live handles rather than leave them running indefinitely.
    const activeStates = [...this.#turns.values()].filter((state) => !state.settled);
    const coldHandles = activeStates.filter((state) => state.coldHandle != null).map((state) => state.coldHandle!);
    // A shutdown is an explicit cancellation, not a successful completion or
    // an exhausted wall-clock budget, for both warm turns and owned fallbacks.
    for (const state of activeStates) this.#interruptTurn(state.turnKey);
    this.#killChildNow();
    if (coldHandles.length > 0) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(coldHandles.map((cold) => cold.done.catch(() => undefined))),
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, SIGKILL_GRACE_MS + 2_000);
          grace.unref?.();
        }),
      ]);
      clearTimeout(grace);
      // processExited, not this bounded wait, releases cold writer records.
    }
  }

  // -- turn lifecycle ---------------------------------------------------------

  async #startTurn(state: TurnState): Promise<void> {
    try {
      await this.#ready;
    } catch (err) {
      this.#fallbackToCold(state, err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (state.settled || state.coldHandle) return; // cancelled or already sent cold after child exit
    if (state.opts.resumeSessionId && this.#deferUntilCancelledTurnEnds(state, state.opts.resumeSessionId, () => void this.#startTurn(state))) return;

    state.reusedProcess = state.opts.resumeSessionId != null &&
      this.#loadedThreadIds.has(state.opts.resumeSessionId);
    this.#sendThreadRequest(state, !this.#excludeTurnsUnsupported);
  }

  /** thread/start|resume for this turn — see codexThreadRequest for `excludeTurns`. */
  #sendThreadRequest(state: TurnState, excludeTurns: boolean): void {
    const [threadMethod, threadParams] = codexThreadRequest(state.opts, excludeTurns);
    const pending: PendingRequest = { turnKey: state.turnKey, kind: "thread" };
    if (threadParams["excludeTurns"] === true) pending.excludeTurns = true;
    try {
      this.#send(threadMethod, threadParams, pending);
    } catch (err) {
      this.#fallbackToCold(state, err instanceof Error ? err : new Error(String(err)));
    }
  }

  #sendTurnStart(state: TurnState, threadId: string): void {
    if (this.#deferUntilCancelledTurnEnds(state, threadId, () => this.#sendTurnStart(state, threadId))) return;
    const mode = state.opts.permissionMode ?? "acceptEdits";
    const turnParams: JsonRecord = {
      threadId,
      input: [{ type: "text", text: state.opts.prompt, text_elements: [] }],
      approvalPolicy: codexApprovalPolicy(mode),
      sandboxPolicy: codexTurnSandboxPolicy(mode),
    };
    if (state.opts.cwd != null) turnParams["cwd"] = state.opts.cwd;
    if (state.opts.model) turnParams["model"] = state.opts.model;
    if (state.opts.effort) turnParams["effort"] = codexEffortFromLarkway(state.opts.effort);
    if (state.opts.serviceTier !== undefined) {
      turnParams["serviceTier"] = state.opts.serviceTier;
      // Newer native runtimes distinguish this turn from the thread default.
      turnParams["serviceTierForTurn"] = state.opts.serviceTier ?? "default";
    }
    try {
      this.#send("turn/start", turnParams, { turnKey: state.turnKey, kind: "turn", threadId });
    } catch (err) {
      // M5 fix: threadId is already set at this point (system_init already
      // pushed to the caller) — #fallbackToCold's own defensive guard now
      // redirects this to a done rejection instead of spawning a second
      // process into an already-live queue.
      this.#fallbackToCold(state, err instanceof Error ? err : new Error(String(err)));
    }
  }

  #hasUnexitedColdWriter(opts: RunOptions): boolean {
    return [...this.#coldWriters].some((writer) => writer.settled && (
      (opts.threadId != null && writer.threadId === opts.threadId) ||
      (opts.resumeSessionId != null && writer.sessionIds.has(opts.resumeSessionId))
    ));
  }

  #unexitedColdWriterError(): Error {
    return new Error("[codex-pool] previous cold process has not confirmed exit for this thread/session; refusing to start another native writer");
  }

  /**
   * Perf plan §4 crash-fallback scope (see module doc): only reachable before
   * this turn's thread/start response has arrived. Defensively re-checks that
   * boundary itself (M5) rather than trusting every call site forever, and
   * refuses to spawn while shutting down (M1).
   */
  #fallbackToCold(state: TurnState, causeErr: Error): void {
    if (state.settled || state.coldHandle) return;
    clearTimeout(state.writerRetry);
    state.writerRetry = undefined;
    if (!this.#allowColdFallback) { this.#settleReject(state, causeErr); return; }

    if (state.threadId != null) {
      // This turn already reached the wire — its system_init was already
      // pushed to the caller. Falling back here would interleave a second
      // process's events into an already-live queue. Surface as a plain
      // failure instead (matches the mid-stream crash contract elsewhere).
      this.#settleReject(state, causeErr);
      return;
    }

    if (this.#shuttingDown) {
      this.#settleReject(
        state,
        new Error(`[codex-pool] pool is shutting down — not falling back to cold start (${causeErr.message})`),
      );
      return;
    }

    if (this.#hasUnexitedColdWriter(state.opts)) {
      this.#settleReject(state, this.#unexitedColdWriterError());
      return;
    }
    // A child 'error' may precede its real exit. Even the cold fallback must
    // honor a cancelled native writer's session gate until exit is confirmed.
    if (state.opts.resumeSessionId && this.#deferUntilCancelledTurnEnds(state, state.opts.resumeSessionId, () => this.#fallbackToCold(state, causeErr))) return;
    console.warn(
      `[codex-pool] pool unavailable for this turn (${causeErr.message}) — falling back to a cold one-shot start.`,
    );
    const cold = runCodex(state.opts, this.#codexBinPath);
    state.coldHandle = cold;
    const writer: ColdWriter = {
      threadId: state.opts.threadId,
      sessionIds: new Set(state.opts.resumeSessionId ? [state.opts.resumeSessionId] : []),
      settled: false,
    };
    if (cold.processExited) {
      this.#coldWriters.add(writer);
      void cold.processExited.then(() => { this.#coldWriters.delete(writer); });
    }
    void (async () => {
      try {
        for await (const ev of cold.events) {
          if (ev.type === "system_init") writer.sessionIds.add(ev.sessionId);
          markPerfForEventType(state.markPerf, ev.type);
          state.queue.push(ev);
        }
      } finally {
        state.queue.end();
      }
    })();
    cold.done.then(
      (result) => {
        writer.settled = true;
        if (result.sessionId) writer.sessionIds.add(result.sessionId);
        this.#settleResolve(state, {
          ...result,
          pooled: false,
          // M4 fix: "cold" only means something for a resume attempt that
          // didn't get the same-process win — a brand-new turn was never going
          // to resume anything, so it has no resumeMode at all.
          resumeMode: state.opts.resumeSessionId != null ? "cold" : undefined,
        });
      },
      (err) => {
        writer.settled = true;
        this.#settleReject(state, err instanceof Error ? err : new Error(String(err)));
      },
    );
  }

  #interruptTurn(turnKey: number, reason: "cancel" | "timeout" = "cancel"): void {
    const state = this.#turns.get(turnKey);
    if (state == null || state.settled) return;
    state.interruptionReason ??= reason;

    if (state.coldHandle) {
      state.coldHandle.kill();
      return;
    }

    if (state.threadId != null && this.#child != null && !state.waitingForCancellation) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const cancelled: CancelledTurn = {
        threadId: state.threadId, turnKey, turnId: state.turnId,
        child: this.#child, interruptSent: false, released, release,
      };
      this.#cancelledThreads.set(state.threadId, cancelled);
      this.#sendCancelledTurnInterrupt(cancelled);
    }
    // The caller can finalize immediately, but a pending turn/start response
    // must still be observed and its eventual turnId interrupted specifically.
    this.#abandonTurn(state);
  }

  #sendCancelledTurnInterrupt(cancelled: CancelledTurn): void {
    if (cancelled.interruptSent || cancelled.turnId == null || cancelled.child !== this.#child) return;
    try {
      this.#send("turn/interrupt", { threadId: cancelled.threadId, turnId: cancelled.turnId }, {
        turnKey: cancelled.turnKey, kind: "interrupt", threadId: cancelled.threadId,
      });
      cancelled.interruptSent = true;
    } catch {
      // Do not unlock the session on a failed write: the turn may still run.
    }
  }

  #releaseCancelledTurn(cancelled: CancelledTurn): void {
    if (this.#cancelledThreads.get(cancelled.threadId) !== cancelled) return;
    this.#cancelledThreads.delete(cancelled.threadId);
    cancelled.release();
    if (this.#turns.size === 0) this.#idleSince = Date.now();
  }

  #deferUntilCancelledTurnEnds(state: TurnState, threadId: string, resume: () => void): boolean {
    const cancelled = this.#cancelledThreads.get(threadId);
    if (!cancelled) return false;
    state.waitingForCancellation = true;
    void cancelled.released.then(() => {
      state.waitingForCancellation = false;
      if (!state.settled && !state.coldHandle) resume();
    });
    return true;
  }

  #abandonTurn(state: TurnState): void {
    if (state.settled) return;
    if (state.threadId) this.#threadOwners.delete(state.threadId);
    // M4 fix: only claim pooled:true if this turn
    // genuinely reached the wire (threadId set) — a turn killed before that
    // never ran on the pool at all, and shouldn't be misreported as if it did.
    const reachedPool = state.threadId != null;
    // Mirrors the cold runner's kill() contract (src/codex/runner.ts
    // doKill()): a deliberate kill resolves `done`, it does not reject.
    this.#settleResolve(state, {
      exitCode: 1,
      interrupted: true,
      sessionId: state.threadId,
      pooled: reachedPool,
      resumeMode: reachedPool && state.opts.resumeSessionId != null
        ? state.reusedProcess ? "same-process" : "cold"
        : undefined,
    });
  }

  #settleResolve(state: TurnState, result: DoneResult): void {
    if (state.settled) return;
    state.settled = true;
    clearTimeout(state.writerRetry);
    if (state.timeoutHandle) clearTimeout(state.timeoutHandle);
    if (state.abortListener) state.opts.abortSignal?.removeEventListener("abort", state.abortListener);
    state.queue.end();
    this.#turns.delete(state.turnKey);
    if (this.#turns.size === 0) this.#idleSince = Date.now();
    // The outer budget includes startup/fallback; a cold.kill() reports
    // cancel locally, but must not overwrite the pool's original timeout.
    state.resolveDone(state.interruptionReason
      ? { ...result, interrupted: true, interruptionReason: state.interruptionReason }
      : result);
  }

  #settleReject(state: TurnState, err: Error): void {
    if (state.settled) return;
    state.settled = true;
    clearTimeout(state.writerRetry);
    if (state.timeoutHandle) clearTimeout(state.timeoutHandle);
    if (state.abortListener) state.opts.abortSignal?.removeEventListener("abort", state.abortListener);
    state.queue.end();
    this.#turns.delete(state.turnKey);
    if (this.#turns.size === 0) this.#idleSince = Date.now();
    state.rejectDone(err);
  }

  // -- process lifecycle -------------------------------------------------------

  #spawnChild(): void {
    const [bin, args] = buildCodexCommand({ prompt: "" }, this.#codexBinPath);
    const env = buildCodexEnv(this.#botGitIdentity, this.#gitlabToken, this.#larkCliConfigDir);
    const child = spawnPiped(bin, args, { env });
    // An unread stderr pipe can fill and block the app-server's RPC workers.
    child.stderr.resume();
    this.#child = child;
    if (child.pid !== undefined) this.#unexitedChildren.add(child);
    this.#childSpawnedAt = Date.now();
    // Reset the idle clock for the new child; otherwise a prewarm/runtimeSettings
    // cold-start after a long idle period inherits the stale #idleSince from the
    // previous turn and gets reaped on the very first idle-timer tick (~60s).
    this.#idleSince = this.#turns.size === 0 ? this.#childSpawnedAt : undefined;
    this.#pending.clear();
    this.#threadOwners.clear();
    this.#loadedThreadIds.clear();
    this.#excludeTurnsUnsupported = false;
    this.#currentSpawnReadyResolved = false;

    // A write after the child has died (e.g. a turn racing the process's own
    // exit) would otherwise surface as an unhandled 'error' on the stdin
    // stream and crash the whole bridge process (same guard as claude/pool.ts).
    child.stdin?.on("error", () => {
      /* surfaced via the child's own 'error'/'exit' handlers below */
    });

    void this.#writePidFileBestEffort(child.pid);

    this.#ready = new Promise<void>((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    // A rejected #ready must never surface as an unhandled rejection — every
    // real consumer is via `await this.#ready` inside #startTurn, which
    // already handles it, but Node's unhandledRejection detector runs before
    // that attach in some interleavings.
    this.#ready.catch(() => {});

    // B2 fix: capture THIS specific child in closure and pass it to
    // #onChildDown explicitly, so a stale/delayed event for an
    // already-replaced child can be told apart from a real event for the
    // CURRENT child (see #onChildDown's identity guard).
    child.on("error", (err) => {
      this.#onChildDown(child, err instanceof Error ? err : new Error(String(err)));
    });
    child.on("exit", () => {
      this.#onChildDown(child, new Error("codex app-server process exited"));
    });
    // M2: independent of the above — always try to clean up THIS child's own
    // pid-file entry when it exits, regardless of whether the pool still
    // considers it "current" (a respawn may already have replaced it).
    child.once("exit", () => {
      this.#unexitedChildren.delete(child);
      void this.#deletePidFileIfMine(child.pid);
      for (const cancelled of this.#cancelledThreads.values()) {
        if (cancelled.child === child) this.#releaseCancelledTurn(cancelled);
      }
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    void (async () => {
      try {
        for await (const line of rl) this.#handleLine(line);
      } catch {
        /* readline closed on shutdown/respawn — not an error */
      }
    })();

    this.#send("initialize", { clientInfo: { name: "larkway", version: "0.3" }, capabilities: {} }, {
      turnKey: 0,
      kind: "init",
    });
    this.#armIdleTimer();
  }

  #onChildDown(deadChild: ChildProcess, err: Error): void {
    // B2 fix: a stale exit/error event for a child that's already been
    // replaced (respawned) must be ignored — otherwise it would clear the
    // NEW child's #pending/#ready/#turns state and effectively orphan the
    // (perfectly healthy) new process.
    if (deadChild !== this.#child) return;

    if (this.#idleTimer) {
      clearInterval(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    this.#child = undefined;
    this.#steering.disconnected();
    this.#nativeActive.clear();
    for (const request of this.#diagnostics.values()) request.reject(err);
    this.#diagnostics.clear();
    this.#pending.clear();
    this.#loadedThreadIds.clear();
    this.#readyReject?.(err);
    const readyEverResolvedForThisChild = this.#currentSpawnReadyResolved;
    this.#ready = undefined;

    // M6: only count this as a "spawn failure" if `initialize` never even
    // succeeded on this child — a process that served turns for a while
    // before eventually dying is a normal lifecycle event, not evidence of a
    // broken binary/env.
    if (!readyEverResolvedForThisChild) {
      this.#recordSpawnFailure(err);
    }

    const turns = [...this.#turns.values()];
    this.#threadOwners.clear();
    for (const state of turns) {
      if (state.settled) continue;
      if (state.threadId == null) {
        // Never observed this turn's thread/start response — nothing was
        // ever yielded to the caller. Safe to swap onto a cold start.
        this.#fallbackToCold(state, err);
      } else {
        // Already mid-stream: surface as a failure (see module doc's scope
        // decision), matching the cold runner's own crash contract.
        this.#settleReject(state, err);
      }
    }
    if (this.#turns.size === 0) this.#idleSince = Date.now();
  }

  #recordSpawnFailure(err: Error): void {
    if (this.#poolDisabled) return;
    const now = Date.now();
    this.#spawnFailureTimestamps.push(now);
    while (
      this.#spawnFailureTimestamps.length > 0 &&
      now - this.#spawnFailureTimestamps[0]! > this.#spawnFailureWindowMs
    ) {
      this.#spawnFailureTimestamps.shift();
    }
    if (this.#spawnFailureTimestamps.length >= this.#spawnFailureLimit) {
      this.#poolDisabled = true;
      console.warn(
        `[codex-pool] disabling the warm process pool after ${this.#spawnFailureTimestamps.length} ` +
          `spawn failures within ${this.#spawnFailureWindowMs}ms (last error: ${err.message}). ` +
          "Every turn will use a cold one-shot start instead until the bridge restarts.",
      );
    }
  }

  #armIdleTimer(): void {
    const cadenceMs = Math.max(1_000, Math.min(Math.floor(this.#idleMs / 4), 60_000));
    this.#idleTimer = setInterval(() => {
      if (this.#shuttingDown) return;
      if (this.hasLiveWork) return;
      if (this.#idleSince == null) return;
      if (Date.now() - this.#idleSince >= this.#idleMs) {
        this.#reapIdleChild();
      }
    }, cadenceMs);
    this.#idleTimer.unref?.();
  }

  #reapIdleChild(): void {
    if (this.#idleTimer) {
      clearInterval(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    // WP-0 (CDX-6): make reaps countable in bridge logs — whether always-on
    // hosts actually cold-resume after idling is an open question (D5).
    if (this.#child != null) {
      const now = Date.now();
      console.warn(
        `[codex-pool] reaping idle warm app-server pid=${this.#child.pid ?? "?"} ` +
          `childAgeMs=${this.#childSpawnedAt != null ? now - this.#childSpawnedAt : "?"} ` +
          `idleMs=${this.#idleSince != null ? now - this.#idleSince : "?"} — the next turn cold-starts it`,
      );
    }
    this.#killChildNow();
  }

  #killChildNow(): void {
    const child = this.#child;
    this.#child = undefined;
    this.#ready = undefined;
    this.#loadedThreadIds.clear();
    if (child == null) return;
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => {
      // B4 fix: `child.killed` flips true synchronously the instant .kill()
      // is called (regardless of whether the process has actually exited
      // yet), so checking it here can never detect "still alive after the
      // grace period" — that was dead code. Track the real 'exit' event.
      if (!exited) child.kill("SIGKILL");
    }, SIGKILL_GRACE_MS);
    killTimer.unref?.();
  }

  // -- pid-file persistence (M2: hard-kill orphan protection) ------------------

  async #writePidFileBestEffort(pid: number | undefined): Promise<void> {
    if (this.#pidFilePath == null || pid == null) return;
    try {
      await mkdir(path.dirname(this.#pidFilePath), { recursive: true });
      await writeFile(this.#pidFilePath, JSON.stringify({ pid, startedAt: Date.now() }), "utf8");
    } catch {
      /* best-effort — worst case the boot-time orphan sweep has nothing to check next time */
    }
  }

  async #deletePidFileIfMine(pid: number | undefined): Promise<void> {
    if (this.#pidFilePath == null || pid == null) return;
    try {
      const raw = await readFile(this.#pidFilePath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: unknown };
      // Content-checked: a respawned replacement child may have already
      // overwritten this file with ITS OWN (fresher) pid by the time this
      // (possibly delayed) exit handler runs — never delete someone else's entry.
      if (parsed.pid === pid) await unlink(this.#pidFilePath);
    } catch {
      /* best-effort: file absent / already replaced / malformed — nothing to clean up */
    }
  }

  // -- wire protocol ------------------------------------------------------------

  #send(method: string, params: unknown, pending: PendingRequest): number {
    const stdin = this.#child?.stdin;
    if (stdin == null) {
      throw new Error(`[codex-pool] cannot send ${method}: no live child stdin`);
    }
    const id = this.#nextRequestId++;
    this.#pending.set(id, pending);
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return id;
  }

  #handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return; // not JSON — nothing routable
    }
    const record = asRecord(obj);
    if (record == null) return;

    if (typeof record["id"] === "number") {
      this.#handleResponse(record["id"], record, obj);
      return;
    }
    if (typeof record["method"] === "string") {
      this.#handleNotification(record, obj);
    }
  }

  #handleResponse(id: number, record: JsonRecord, raw: unknown): void {
    const diagnostic = this.#diagnostics.get(id);
    if (diagnostic) {
      this.#diagnostics.delete(id);
      if (record["error"]) diagnostic.reject(new Error("Codex runtime settings request rejected"));
      else diagnostic.resolve(asRecord(record["result"]) ?? {});
      return;
    }
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    if (pending == null) return;
    if (pending.kind === "steer") { this.#steering.response(id, record); return; }

    const cancelled = pending.threadId ? this.#cancelledThreads.get(pending.threadId) : undefined;
    const cancelledStart = pending.kind === "turn" && cancelled?.turnKey === pending.turnKey ? cancelled : undefined;
    const error = asRecord(record["error"]);
    if (error) {
      // A rejected turn/start cannot leave a native turn running.
      if (cancelledStart) { this.#releaseCancelledTurn(cancelledStart); return; }
      const message = typeof error["message"] === "string" ? error["message"] : JSON.stringify(error);
      this.#handleRequestError(pending, new Error(`codex app-server request failed: ${message}`));
      return;
    }

    switch (pending.kind) {
      case "init":
        this.#currentSpawnReadyResolved = true;
        if (this.#turns.size === 0 && this.#cancelledThreads.size === 0) {
          this.#idleSince = Date.now();
        }
        this.#readyResolve?.();
        return;
      case "thread": {
        const state = this.#turns.get(pending.turnKey);
        if (state == null || state.settled) return;
        state.writerRetry = undefined;
        const threadId = extractThreadIdFromThreadResponse(raw);
        if (threadId == null) {
          this.#fallbackToCold(state, new Error("thread/start|resume response missing thread.id"));
          return;
        }
        state.threadId = threadId;
        this.#loadedThreadIds.add(threadId);
        this.#ownedSessionIds.add(threadId);
        if (!this.#nativeParents.has(threadId)) this.#nativeParents.set(threadId, null);
        this.#threadOwners.set(threadId, state.turnKey);
        markPerfForEventType(state.markPerf, "system_init");
        state.queue.push({ type: "system_init", sessionId: threadId, raw });
        this.#sendTurnStart(state, threadId);
        return;
      }
      case "turn": {
        const result = asRecord(record["result"]);
        const turn = asRecord(result?.["turn"]);
        const turnId = turn?.["id"];
        if (cancelledStart) {
          if (typeof turnId === "string") cancelledStart.turnId = turnId;
          this.#sendCancelledTurnInterrupt(cancelledStart);
          return;
        }
        const state = this.#turns.get(pending.turnKey);
        if (state == null || state.settled) return;
        if (typeof turnId === "string") state.turnId = turnId;
        return;
      }
      case "interrupt":
        return; // already abandoned synchronously in #interruptTurn — nothing left to do
    }
  }

  #handleRequestError(pending: PendingRequest, err: Error): void {
    switch (pending.kind) {
      case "steer": return;
      case "init":
        this.#readyReject?.(err);
        return;
      case "thread":
      case "turn": {
        const state = this.#turns.get(pending.turnKey);
        if (state == null || state.settled) return;
        if (pending.kind === "thread" && state.threadId == null && state.opts.resumeSessionId &&
          err.message === `codex app-server request failed: thread ${state.opts.resumeSessionId} already has an active writer`) {
          // unsubscribe acknowledges a shutdown request before the native writer
          // lock is necessarily dropped. Only retry an explicitly rejected resume;
          // no turn/start (and hence no user input) has been submitted yet.
          if (this.#shuttingDown) {
            this.#interruptTurn(state.turnKey);
            return;
          }
          // Try promptly once, then poll slowly under the turn's own timeout/cancellation.
          const delay = state.writerRetry ? 5_000 : 250;
          state.writerRetry = setTimeout(() => this.#sendThreadRequest(state, !this.#excludeTurnsUnsupported), delay);
          state.writerRetry.unref?.();
          return;
        }
        if (pending.excludeTurns && isExcludeTurnsRejection(err.message)) {
          console.warn(
            `[codex-pool] app-server rejected thread/resume excludeTurns (${err.message}) — retrying once ` +
              "without it; this child will not be sent the field again.",
          );
          this.#excludeTurnsUnsupported = true;
          this.#sendThreadRequest(state, false);
          return;
        }
        if (state.threadId == null) this.#fallbackToCold(state, err);
        else this.#settleReject(state, err);
        return;
      }
      case "interrupt":
        return; // already abandoned locally regardless of server-side outcome
    }
  }

  #handleNotification(record: JsonRecord, raw: unknown): void {
    const params = asRecord(record["params"]);
    if (["thread/started", "thread/closed", "thread/status/changed", "turn/started", "turn/completed"].includes(String(record["method"])) ||
      ["subAgentActivity", "collabAgentToolCall"].includes(String(asRecord(params?.["item"])?.["type"]))) this.#nativeRevision++;
    if (record["method"] === "thread/started") {
      const thread = asRecord(params?.["thread"]);
      if (typeof thread?.["id"] === "string") {
        const id = thread["id"];
        this.#ownedSessionIds.add(id);
        // Missing metadata on old runtimes remains unknown (conservative).
        if (thread["parentThreadId"] === null || typeof thread["parentThreadId"] === "string") {
          this.#nativeParents.set(id, thread["parentThreadId"]);
        }
        if (asRecord(thread["status"])?.["type"] === "active") this.#nativeActive.add(id);
      }
    }
    const threadId = typeof params?.["threadId"] === "string" ? params["threadId"] : undefined;
    if (threadId == null) return; // nothing to route it to — spike confirms turn-scoped events always carry threadId
    if (record["method"] === "turn/started") this.#nativeActive.add(threadId);
    if (record["method"] === "turn/completed" || record["method"] === "thread/closed") this.#nativeActive.delete(threadId);
    if (record["method"] === "thread/status/changed") {
      const status = asRecord(params?.["status"]);
      if (status?.["type"] === "idle" || status?.["type"] === "notLoaded") this.#nativeActive.delete(threadId);
      else this.#nativeActive.add(threadId);
    }
    // Recent runtimes report child lifecycle on the parent's subscription,
    // without necessarily subscribing this client to the child thread itself.
    const item = asRecord(params?.["item"]);
    if (item?.["type"] === "subAgentActivity" && typeof item["agentThreadId"] === "string") {
      const childId = item["agentThreadId"];
      this.#ownedSessionIds.add(childId);
      // Interaction can target a parent or sibling; it never changes ancestry.
      if (item["kind"] === "started" && !this.#nativeParents.has(childId)) this.#nativeParents.set(childId, threadId);
      if (item["kind"] === "started" || item["kind"] === "interacted") this.#nativeActive.add(childId);
      if (item["kind"] === "completed") this.#nativeActive.delete(childId);
    }
    if (item?.["type"] === "collabAgentToolCall") {
      const states = asRecord(item["agentsStates"]);
      for (const [childId, value] of Object.entries(states ?? {})) {
        const status = asRecord(value)?.["status"];
        this.#ownedSessionIds.add(childId);
        if (item["tool"] === "spawnAgent" && !this.#nativeParents.has(childId)) this.#nativeParents.set(childId, threadId);
        if (status === "running" || status === "pendingInit") this.#nativeActive.add(childId);
        if (status === "completed" || status === "errored" || status === "shutdown") this.#nativeActive.delete(childId);
      }
    }
    const cancelled = this.#cancelledThreads.get(threadId);
    if (cancelled) {
      const turnId = asRecord(params?.["turn"])?.["id"];
      if (typeof turnId === "string" && (cancelled.turnId === undefined || cancelled.turnId === turnId)) {
        if (record["method"] === "turn/started") {
          cancelled.turnId = turnId;
          this.#sendCancelledTurnInterrupt(cancelled);
        } else if (record["method"] === "turn/completed") {
          this.#releaseCancelledTurn(cancelled);
        }
      }
      return; // stopped turn's late output never leaks into its successor
    }
    const turnKey = this.#threadOwners.get(threadId);
    if (turnKey == null) return; // abandoned/settled turn's stray late notification — drop
    const state = this.#turns.get(turnKey);
    if (state == null || state.settled) return;
    const eventTurnId = typeof params?.["turnId"] === "string" ? params["turnId"] : asRecord(params?.["turn"])?.["id"];
    if (state.turnId && typeof eventTurnId === "string" && state.turnId !== eventTurnId) return;
    if (record["method"] === "turn/started") {
      const turnId = asRecord(params?.["turn"])?.["id"];
      if (typeof turnId === "string") state.turnId = turnId;
    }

    for (const ev of state.parser.parseMessage(raw)) {
      markPerfForEventType(state.markPerf, ev.type);
      if (ev.type === "result") {
        this.#threadOwners.delete(threadId);
        state.queue.push(ev);
        const completion = state.parser.lastTurnCompletion;
        if (completion?.outcome === "failed") {
          this.#settleReject(state, new Error(`codex turn failed: ${completion.errorMessage}`));
          return;
        }
        if (completion?.outcome === "interrupted") {
          this.#settleResolve(state, {
            exitCode: 1,
            interrupted: true,
            sessionId: threadId,
            pooled: true,
            resumeMode: state.opts.resumeSessionId != null
              ? state.reusedProcess ? "same-process" : "cold"
              : undefined,
          });
          return;
        }
        this.#settleResolve(state, {
          exitCode: 0,
          sessionId: threadId,
          pooled: true,
          resumeMode: state.opts.resumeSessionId != null
            ? state.reusedProcess ? "same-process" : "cold"
            : undefined,
        });
        return;
      }
      state.queue.push(ev);
    }
  }
}

// ---------------------------------------------------------------------------
// reapOrphanedWarmProcess — boot-time hard-kill orphan sweep (M2)
// ---------------------------------------------------------------------------

/**
 * A hard kill (kill -9, a watchdog, an OOM) never gives CodexProcessPool a
 * chance to run its own exit-triggered pid-file cleanup, so a stale
 * `<botId>/warm-codex.pid` can survive a crash and keep pointing at an
 * orphaned-but-still-running codex app-server process that nothing else will
 * ever reap. Call this once at bridge boot, before constructing a
 * `CodexProcessPool`, for every `warmProcess`-enabled bot (see src/main.ts).
 *
 * Verifies BOTH that the pid is alive (via housekeeping/gc.ts's isPidAlive —
 * same EPERM/ESRCH liveness semantics used everywhere else in this codebase)
 * AND that its command line actually looks like `codex app-server` before
 * touching it, so pid reuse by an unrelated process after a reboot can never
 * cause this to kill the wrong thing. Always removes the (now-stale) pid
 * file afterward regardless of which branch ran.
 *
 * Best-effort and non-fatal: never throws, never blocks startup for long.
 */
export async function reapOrphanedWarmProcess(pidFilePath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(pidFilePath, "utf8");
  } catch {
    return; // no leftover pid file — nothing to do
  }

  let pid: number | undefined;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      pid = parsed.pid;
    }
  } catch {
    /* malformed pid file — fall through, still clean it up below */
  }

  if (pid != null && isPidAlive(pid)) {
    const cmdline = await readProcessCommandLine(pid);
    if (cmdline.includes("codex") && cmdline.includes("app-server")) {
      console.warn(
        `[codex-pool] reaping an orphaned warm codex process (pid=${pid}) left over from a prior ` +
          "hard kill/crash — sending SIGTERM.",
      );
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* best-effort */
      }
    } else {
      console.warn(
        `[codex-pool] ${pidFilePath} points at pid=${pid}, which is alive but its command line doesn't ` +
          "look like `codex app-server` (pid likely reused by an unrelated process) — leaving it running.",
      );
    }
  }

  await unlink(pidFilePath).catch(() => {
    /* best-effort cleanup regardless of which branch above ran */
  });
}
