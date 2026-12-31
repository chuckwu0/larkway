/**
 * src/antigravity/supplement.ts
 *
 * Per-run live steering session for Antigravity CLI (`agy`) print mode.
 *
 * How it works:
 *   `agy --input-format stream-json --output-format stream-json` reads only the
 *   initial prompt frame from stdin. To steer an active turn mid-flight without
 *   spawning a second session, Larkway installs a managed `.agents/hooks.json`
 *   `PreInvocation` hook pointing at Larkway's internal `agy-hook-relay` CLI
 *   subcommand, backed by a per-run token-protected loopback HTTP server
 *   (`127.0.0.1:0`).
 *
 * Safety & correctness invariants:
 *   1. Strict BYO workspace safety: NEVER overwrite, merge into, or delete a
 *      pre-existing user-authored `.agents/hooks.json` (or symlink). Only
 *      install when the file does not exist or matches Larkway's exact managed
 *      marker format; reference-count concurrent runs sharing a workspace; and
 *      cleanly remove the managed file on run end, abort, or process exit.
 *   2. Strict delivery receipt (docs/live-collaboration.md): each steered
 *      message is prefixed with a unique random marker and settles as
 *      `"accepted"` ONLY when `agy`'s event stream or conversation transcript
 *      confirms a `user_input` / `USER_INPUT` step carrying that exact marker.
 *      Unclaimed messages at turn end settle as `"rejected"` (safe to queue);
 *      claimed messages without confirmed receipt ALWAYS settle as `"unknown"`
 *      (never falsely `"accepted"`, never auto-replayed).
 *   3. Conversation isolation: hooks only inject into requests whose
 *      `conversationId` matches this run's active conversation (subagent calls
 *      receive `{}` and never steal parent steers).
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { SteerResult } from "../agent/runner.js";
import {
  AGY_HOOK_ENDPOINT_FILE_ENV,
  AGY_HOOK_RELAY_SUBCOMMAND,
  AGY_HOOK_TOKEN_ENV,
  AGY_HOOK_URL_ENV,
} from "../cli/commands/agyHookRelay.js";
import { resolveAntigravityTranscriptPath } from "./transcriptTail.js";

export const AGY_HOOKS_REL_PATH = ".agents/hooks.json";
export const AGY_MANAGED_HOOK_NAME = "larkway-steering";
export const AGY_STEER_MARKER_PREFIX = "[larkway-steer:";
export const AGY_HOOK_TIMEOUT_SECONDS = 10;
export const AGY_HOOK_REQUEST_LIMIT_BYTES = 64 * 1024;
export const AGY_HOOK_GUIDANCE_LIMIT_BYTES = 264 * 1024;

const DEFAULT_RECEIPT_TIMEOUT_MS = 15_000;
const DEFAULT_RECEIPT_POLL_INTERVAL_MS = 100;
const MAX_TRANSCRIPT_SCAN_BYTES = 64 * 1024 * 1024;

export interface AgyHookRequest {
  conversationId: string;
  hookEventName?: string;
  transcriptPath?: string;
  invocationNum?: number;
}

export interface AgyHookReply {
  injectSteps?: Array<{ userMessage: string }>;
}

export interface AntigravitySupplementOptions {
  /** Workspace root where `.agents/hooks.json` would be installed. */
  cwd?: string;
  /** Enable hook-based live steering. Defaults to `true` when `cwd` is set. */
  enabled?: boolean;
  /** Explicit relay command argv; defaults to Larkway's `agy-hook-relay` CLI. */
  hookCommand?: readonly string[];
  /**
   * Skip binding a real loopback TCP socket (for pure unit tests).
   * In-process tests can drive the session directly via
   * `handleAuthorizedHookRequest(...)` or `handleHookPayload(...)`.
   */
  inProcessOnly?: boolean;
  /** Skip installing `.agents/hooks.json` (only for isolated unit tests). */
  skipHooksFile?: boolean;
  /** Max time (ms) to wait for USER_INPUT confirmation after a hook claims a steer. Default 15_000. */
  receiptTimeoutMs?: number;
  /** Optional max time (ms) to wait for a hook to claim a pending steer before rejecting. */
  claimTimeoutMs?: number;
  /** Transcript receipt poll cadence (ms) while awaiting receipt. Default 100. */
  receiptPollIntervalMs?: number;
  /** Override transcript path lookup in unit tests. */
  resolveTranscriptPath?: (conversationId: string) => Promise<string | undefined> | string | undefined;
  /** Home dir fallback for default transcript path lookup. */
  homeDir?: string;
  /** Optional warning sink (defaults to `console.warn`). */
  warn?: (message: string) => void;
}

interface ManagedHooksRef {
  refCount: number;
  expectedContent: string;
  createdAgentsDir: boolean;
}

const activeManagedHooksRefs = new Map<string, ManagedHooksRef>();

function canonicalizeWorkspaceDir(cwd: string): string {
  const trimmed = cwd.trim();
  try {
    return realpathSync(trimmed);
  } catch {
    return resolve(trimmed);
  }
}

/** Quote argv for POSIX `sh -c` or Windows `cmd /c` hook execution. */
export function formatHookShellCommand(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return argv
      .map((arg) => {
        if (arg.length > 0 && !/[\s"&|<>^%]/.test(arg)) return arg;
        return `"${arg.replace(/"/g, '\\"')}"`;
      })
      .join(" ");
  }
  return argv
    .map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)
    .join(" ");
}

/** Resolve the fastest reliable command invoking Larkway's `agy-hook-relay`. */
export function resolveDefaultAgyHookCommand(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "cli", "index.js"),
    resolve(here, "..", "..", "dist", "cli", "index.js"),
    resolve(here, "..", "bin", "larkway.mjs"),
    resolve(here, "..", "..", "bin", "larkway.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return [process.execPath, candidate, AGY_HOOK_RELAY_SUBCOMMAND];
    }
  }
  return ["larkway", AGY_HOOK_RELAY_SUBCOMMAND];
}

/** Build the canonical JSON content of Larkway's managed `.agents/hooks.json`. */
export function buildManagedHooksFileContent(command: string): string {
  const payload = {
    [AGY_MANAGED_HOOK_NAME]: {
      PreInvocation: [
        {
          type: "command",
          command,
          timeout: AGY_HOOK_TIMEOUT_SECONDS,
        },
      ],
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Reports whether `raw` is strictly a hooks.json file generated by Larkway
 * (matching both our explicit hook key + `agy-hook-relay` marker and exact
 * canonical serialization). Any user addition or edit returns `false`.
 */
export function isLarkwayManagedHooksContent(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const top = parsed as Record<string, unknown>;
  const topKeys = Object.keys(top);
  if (topKeys.length !== 1 || topKeys[0] !== AGY_MANAGED_HOOK_NAME) {
    return false;
  }
  const entry = top[AGY_MANAGED_HOOK_NAME];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  const entryObj = entry as Record<string, unknown>;
  const entryKeys = Object.keys(entryObj);
  if (entryKeys.length !== 1 || entryKeys[0] !== "PreInvocation") {
    return false;
  }
  const preInvocation = entryObj.PreInvocation;
  if (!Array.isArray(preInvocation) || preInvocation.length !== 1) {
    return false;
  }
  const hook = preInvocation[0];
  if (hook === null || typeof hook !== "object" || Array.isArray(hook)) {
    return false;
  }
  const hookObj = hook as Record<string, unknown>;
  if (
    hookObj.type !== "command" ||
    typeof hookObj.command !== "string" ||
    !hookObj.command.includes(AGY_HOOK_RELAY_SUBCOMMAND) ||
    hookObj.timeout !== AGY_HOOK_TIMEOUT_SECONDS
  ) {
    return false;
  }
  return raw === buildManagedHooksFileContent(hookObj.command);
}

/**
 * Non-mutating BYO workspace preflight: confirms `.agents/hooks.json` in `cwd`
 * is either absent or carries Larkway's exact managed marker.
 */
export function checkAgyHooksInstallable(
  cwd: string,
): { ok: true; hooksPath: string } | { ok: false; reason: string } {
  const trimmedCwd = cwd.trim();
  if (!trimmedCwd) {
    return { ok: false, reason: "Antigravity live steering requires a working directory" };
  }
  const canonicalCwd = canonicalizeWorkspaceDir(trimmedCwd);
  const agentsDir = join(canonicalCwd, ".agents");
  try {
    const dirInfo = lstatSync(agentsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return {
        ok: false,
        reason: `Cannot install managed hooks: ${agentsDir} exists and is not a regular directory`,
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return { ok: false, reason: `Cannot inspect ${agentsDir}: ${String(err)}` };
    }
  }

  const hooksPath = join(agentsDir, "hooks.json");
  try {
    const info = lstatSync(hooksPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return {
        ok: false,
        reason: "Workspace has a non-regular or symlinked .agents/hooks.json; live steering disabled",
      };
    }
    const existing = readFileSync(hooksPath, "utf8");
    if (!isLarkwayManagedHooksContent(existing)) {
      return {
        ok: false,
        reason: "Workspace already has a user-authored .agents/hooks.json; live steering disabled",
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return { ok: false, reason: `Cannot read ${hooksPath}: ${String(err)}` };
    }
  }

  return { ok: true, hooksPath };
}

function acquireManagedHooksFile(
  cwd: string,
  hooksData: string,
): { ok: true; canonicalPath: string } | { ok: false; reason: string } {
  const check = checkAgyHooksInstallable(cwd);
  if (!check.ok) return check;

  const canonicalPath = resolve(check.hooksPath);
  const agentsDir = dirname(canonicalPath);
  const existingRef = activeManagedHooksRefs.get(canonicalPath);
  if (existingRef && existingRef.refCount > 0) {
    // Re-check disk in case user edited the file while another turn ran.
    try {
      const disk = readFileSync(canonicalPath, "utf8");
      if (!isLarkwayManagedHooksContent(disk)) {
        return {
          ok: false,
          reason: "Workspace already has a user-authored .agents/hooks.json; live steering disabled",
        };
      }
    } catch {
      // File disappeared; recreate below.
      try {
        mkdirSync(agentsDir, { recursive: true });
        writeFileSync(canonicalPath, hooksData, { encoding: "utf8", mode: 0o600 });
        existingRef.expectedContent = hooksData;
      } catch (err) {
        return { ok: false, reason: `Failed to restore managed hooks file: ${String(err)}` };
      }
    }
    existingRef.refCount += 1;
    return { ok: true, canonicalPath };
  }

  let agentsDirExisted = true;
  try {
    lstatSync(agentsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      agentsDirExisted = false;
    }
  }

  try {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(canonicalPath, hooksData, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    return { ok: false, reason: `Failed to write managed hooks file: ${String(err)}` };
  }

  activeManagedHooksRefs.set(canonicalPath, {
    refCount: 1,
    expectedContent: hooksData,
    createdAgentsDir: !agentsDirExisted,
  });
  return { ok: true, canonicalPath };
}

function releaseManagedHooksFile(
  canonicalPath: string,
  expectedContent: string,
  warn?: (msg: string) => void,
): void {
  const ref = activeManagedHooksRefs.get(canonicalPath);
  let createdAgentsDir = false;
  if (ref) {
    ref.refCount -= 1;
    if (ref.refCount > 0) return;
    createdAgentsDir = ref.createdAgentsDir;
    activeManagedHooksRefs.delete(canonicalPath);
  }

  try {
    const info = lstatSync(canonicalPath);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const current = readFileSync(canonicalPath, "utf8");
    if (current !== expectedContent && !isLarkwayManagedHooksContent(current)) {
      // User modified the file mid-run — never delete their work.
      return;
    }
    unlinkSync(canonicalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      warn?.(`[agy-supplement] failed to remove managed hooks file ${canonicalPath}: ${String(err)}`);
    }
    return;
  }

  if (createdAgentsDir) {
    // Only removes `.agents/` if we created it AND it is still empty.
    try {
      rmdirSync(dirname(canonicalPath));
    } catch {
      /* non-empty or already removed — leave untouched */
    }
  }
}

function constantTimeTokenMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(header, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

interface PendingSteer {
  marker: string;
  text: string;
  claimed: boolean;
  settled: boolean;
  resolve: (result: SteerResult) => void;
  claimTimer?: ReturnType<typeof setTimeout>;
  receiptTimer?: ReturnType<typeof setTimeout>;
}

// Shared process-exit cleanup registry so concurrent Antigravity sessions
// (e.g. max_concurrent_turns >= 11) never trigger Node's MaxListenersExceededWarning.
const processExitCleanups = new Set<() => void>();
let processExitListenerAttached = false;

function runProcessExitCleanups(): void {
  processExitListenerAttached = false;
  for (const fn of Array.from(processExitCleanups)) {
    try {
      fn();
    } catch {
      /* best-effort */
    }
  }
  processExitCleanups.clear();
}

function registerProcessExitCleanup(fn: () => void): void {
  processExitCleanups.add(fn);
  if (!processExitListenerAttached) {
    processExitListenerAttached = true;
    process.once("exit", runProcessExitCleanups);
  }
}

function unregisterProcessExitCleanup(fn: () => void): void {
  processExitCleanups.delete(fn);
  if (processExitCleanups.size === 0 && processExitListenerAttached) {
    processExitListenerAttached = false;
    process.off("exit", runProcessExitCleanups);
  }
}

export class AntigravitySupplementSession {
  readonly token: string;
  readonly hooksPath?: string;

  private readonly opts: AntigravitySupplementOptions;
  private readonly warn: (msg: string) => void;
  private readonly receiptTimeoutMs: number;
  private readonly claimTimeoutMs: number | undefined;
  private readonly receiptPollIntervalMs: number;
  private readonly hooksData?: string;
  private readonly onProcessExit: () => void;

  private server?: Server;
  private url?: string;
  private endpointFilePath?: string;
  private listeningPromise?: Promise<string | undefined>;
  private unavailableReason?: string;
  private managedHooksAcquired = false;

  private conversationId?: string;
  private hookTranscriptPath?: string;
  private active = false;
  private ended = false;
  private closed = false;
  private everClaimed = false;

  private readonly pending: PendingSteer[] = [];
  private readonly inflight: PendingSteer[] = [];
  private receiptPollTimer?: ReturnType<typeof setInterval>;
  private scanningTranscript = false;

  constructor(opts: AntigravitySupplementOptions = {}) {
    this.opts = opts;
    this.warn = opts.warn ?? ((msg) => console.warn(msg));
    this.receiptTimeoutMs = Math.max(10, opts.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS);
    this.claimTimeoutMs = opts.claimTimeoutMs !== undefined ? Math.max(10, opts.claimTimeoutMs) : undefined;
    this.receiptPollIntervalMs = Math.max(10, opts.receiptPollIntervalMs ?? DEFAULT_RECEIPT_POLL_INTERVAL_MS);
    this.token = randomBytes(32).toString("hex");
    this.onProcessExit = () => this.cleanupFilesSync();

    const enabled = opts.enabled ?? Boolean(opts.cwd?.trim());
    if (!enabled) {
      this.unavailableReason = opts.cwd?.trim()
        ? "Antigravity live steering is disabled"
        : "Antigravity live steering requires a working directory";
      return;
    }

    if (!opts.skipHooksFile) {
      const cwd = opts.cwd?.trim() ?? "";
      const argv = opts.hookCommand && opts.hookCommand.length > 0
        ? opts.hookCommand
        : resolveDefaultAgyHookCommand();
      const command = formatHookShellCommand(argv);
      const hooksData = buildManagedHooksFileContent(command);
      const acquired = acquireManagedHooksFile(cwd, hooksData);
      if (!acquired.ok) {
        this.unavailableReason = acquired.reason;
        return;
      }
      this.hooksPath = acquired.canonicalPath;
      this.hooksData = hooksData;
      this.managedHooksAcquired = true;
    }

    if (!opts.inProcessOnly) {
      this.endpointFilePath = join(
        tmpdir(),
        `larkway-agy-hook-${process.pid}-${randomBytes(8).toString("hex")}.url`,
      );
      this.startLoopbackServer();
    }

    if (this.managedHooksAcquired || this.endpointFilePath) {
      registerProcessExitCleanup(this.onProcessExit);
    }
  }

  get isAvailable(): boolean {
    return this.unavailableReason === undefined && !this.closed;
  }

  get reasonUnavailable(): string | undefined {
    return this.unavailableReason;
  }

  get listeningUrl(): string | undefined {
    return this.url;
  }

  /** Wait until the loopback HTTP server has bound its ephemeral port (or failed/skipped). */
  waitUntilListening(): Promise<string | undefined> {
    return this.listeningPromise ?? Promise.resolve(this.url);
  }

  /** Environment variables to pass to the `agy` child process. */
  getEnv(): Record<string, string> {
    if (!this.isAvailable) return {};
    const out: Record<string, string> = {
      [AGY_HOOK_TOKEN_ENV]: this.token,
    };
    if (this.url) {
      out[AGY_HOOK_URL_ENV] = this.url;
    }
    if (this.endpointFilePath) {
      out[AGY_HOOK_ENDPOINT_FILE_ENV] = this.endpointFilePath;
    }
    return out;
  }

  /** Open steering delivery once `agy` announces the active conversation ID. */
  activate(conversationId: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed || !this.isAvailable || this.ended || this.closed) return;
    if (this.conversationId && this.conversationId !== trimmed) return;
    this.conversationId = trimmed;
    this.active = true;
  }

  /**
   * Reset active conversation binding before spawning a pre-answer retry
   * attempt (only valid when no steer has been claimed).
   */
  resetForRetry(): void {
    this.conversationId = undefined;
    this.hookTranscriptPath = undefined;
    this.active = false;
    this.rejectAllPending("Antigravity turn is retrying before initialization");
  }

  /** True if any steer was claimed by a hook during this attempt. */
  hasClaimedInput(): boolean {
    return this.everClaimed;
  }

  /** True while one or more claimed steers still await `USER_INPUT` confirmation. */
  awaitingReceipt(): boolean {
    return this.inflight.length > 0;
  }

  /** Enqueue a live steering prompt for the active `agy` turn. */
  steer(prompt: string): Promise<SteerResult> {
    if (this.unavailableReason) {
      return Promise.resolve({ status: "rejected", reason: this.unavailableReason });
    }
    if (this.ended || this.closed) {
      return Promise.resolve({ status: "rejected", reason: "Antigravity turn has ended or is stopping" });
    }
    if (!this.active || !this.conversationId) {
      return Promise.resolve({
        status: "rejected",
        reason: "Antigravity turn has not initialized a conversation yet",
      });
    }
    if (!prompt || !prompt.trim()) {
      return Promise.resolve({ status: "rejected", reason: "Steering prompt is empty" });
    }

    const nonce = randomBytes(8).toString("hex");
    const marker = `${AGY_STEER_MARKER_PREFIX}${nonce}]`;
    const text = `${marker}\n${prompt}`;
    if (Buffer.byteLength(text, "utf8") > AGY_HOOK_GUIDANCE_LIMIT_BYTES) {
      return Promise.resolve({
        status: "rejected",
        reason: `Steering prompt exceeds ${AGY_HOOK_GUIDANCE_LIMIT_BYTES} byte limit`,
      });
    }

    return new Promise<SteerResult>((resolvePromise) => {
      const item: PendingSteer = {
        marker,
        text,
        claimed: false,
        settled: false,
        resolve: resolvePromise,
      };
      if (this.claimTimeoutMs !== undefined) {
        item.claimTimer = setTimeout(() => {
          if (item.claimed || item.settled) return;
          const idx = this.pending.indexOf(item);
          if (idx >= 0) this.pending.splice(idx, 1);
          this.settle(item, {
            status: "rejected",
            reason: "Timed out waiting for Antigravity PreInvocation hook before delivery",
          });
        }, this.claimTimeoutMs);
        item.claimTimer.unref?.();
      }
      this.pending.push(item);
    });
  }

  /**
   * Process a validated hook payload from `agy-hook-relay`.
   * Only `PreInvocation` hooks matching this run's `conversationId` may claim
   * pending steers; subagents and other events always receive `{}`.
   */
  handleHookPayload(req: AgyHookRequest): AgyHookReply {
    const eventName = req.hookEventName?.trim();
    if (eventName && eventName !== "PreInvocation") {
      return {};
    }
    if (
      !this.active ||
      this.ended ||
      this.closed ||
      !this.conversationId ||
      req.conversationId !== this.conversationId
    ) {
      return {};
    }
    if (typeof req.transcriptPath === "string" && req.transcriptPath.trim()) {
      this.hookTranscriptPath = req.transcriptPath.trim();
    }
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      if (item.settled) continue;
      if (item.claimTimer) {
        clearTimeout(item.claimTimer);
        item.claimTimer = undefined;
      }
      item.claimed = true;
      this.everClaimed = true;
      this.inflight.push(item);
      this.armReceiptTimer(item);
      this.ensureReceiptPoller();
      return {
        injectSteps: [{ userMessage: item.text }],
      };
    }
    return {};
  }

  /**
   * Token-verified HTTP handler core shared between the real loopback HTTP
   * server and pure in-process unit tests.
   */
  handleAuthorizedHookRequest(
    authHeader: string | undefined,
    rawBody: string,
  ): { status: number; body: string } {
    if (!constantTimeTokenMatch(authHeader, this.token)) {
      return { status: 401, body: "unauthorized" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: "invalid hook request" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: 400, body: "invalid hook request" };
    }
    const obj = parsed as Record<string, unknown>;
    const req: AgyHookRequest = {
      conversationId: typeof obj.conversationId === "string" ? obj.conversationId : "",
      ...(typeof obj.hookEventName === "string" ? { hookEventName: obj.hookEventName } : {}),
      ...(typeof obj.transcriptPath === "string" ? { transcriptPath: obj.transcriptPath } : {}),
      ...(typeof obj.invocationNum === "number" ? { invocationNum: obj.invocationNum } : {}),
    };
    const reply = this.handleHookPayload(req);
    return { status: 200, body: JSON.stringify(reply) };
  }

  /**
   * Observe text from a `user_input` stream event or `USER_INPUT` transcript
   * record. Settles any in-flight steer whose exact unique marker is present.
   */
  observeUserInputText(text: string, stepIndex?: number): boolean {
    if (!text || this.inflight.length === 0) return false;
    let matchedAny = false;
    for (let i = this.inflight.length - 1; i >= 0; i -= 1) {
      const item = this.inflight[i]!;
      if (item.settled) {
        this.inflight.splice(i, 1);
        continue;
      }
      if (text.includes(item.marker)) {
        this.inflight.splice(i, 1);
        matchedAny = true;
        const threadId = this.conversationId ?? "";
        const turnId = stepIndex !== undefined ? `agy-step-${stepIndex}` : `agy-turn-${threadId}`;
        this.settle(item, { status: "accepted", threadId, turnId });
      }
    }
    if (this.inflight.length === 0) {
      this.stopReceiptPoller();
    }
    return matchedAny;
  }

  /**
   * Scan the conversation's `transcript.jsonl` for `USER_INPUT` records
   * containing any in-flight steering marker. Safe against in-place compaction
   * rewrites because it inspects matching records from the current file.
   */
  async scanTranscriptForReceipts(): Promise<boolean> {
    if (this.inflight.length === 0 || this.scanningTranscript) return false;
    this.scanningTranscript = true;
    try {
      const transcriptPath = await this.resolveTranscriptFilePath();
      if (!transcriptPath) return false;
      const info = await stat(transcriptPath);
      if (!info.isFile() || info.size > MAX_TRANSCRIPT_SCAN_BYTES) {
        return false;
      }
      const content = await readFile(transcriptPath, "utf8");
      const activeMarkers = this.inflight.filter((i) => !i.settled).map((i) => i.marker);
      if (activeMarkers.length === 0) return false;

      let matched = false;
      for (const rawLine of content.split("\n")) {
        if (this.inflight.length === 0) break;
        const line = rawLine.trim();
        if (!line) continue;
        if (!activeMarkers.some((m) => line.includes(m))) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        const recType = typeof rec.type === "string" ? rec.type.trim().toUpperCase() : "";
        if (recType !== "USER_INPUT") continue;
        if (typeof rec.content !== "string") continue;
        const stepIdx = typeof rec.step_index === "number" ? rec.step_index : undefined;
        if (this.observeUserInputText(rec.content, stepIdx)) {
          matched = true;
        }
      }
      return matched;
    } catch {
      return false;
    } finally {
      this.scanningTranscript = false;
    }
  }

  /**
   * Perform one final transcript receipt scan, then end delivery so any
   * remaining unclaimed steers reject and any unconfirmed claimed steers
   * settle as `"unknown"`.
   */
  async flushAndEnd(): Promise<void> {
    if (this.inflight.length > 0) {
      await this.scanTranscriptForReceipts().catch(() => undefined);
    }
    this.end();
  }

  /** Close steering delivery immediately at turn end / abort / cancellation. */
  end(): void {
    this.ended = true;
    this.active = false;
    this.stopReceiptPoller();
    this.rejectAllPending("Antigravity turn ended before hook claimed the steering input");
    for (const item of this.inflight.splice(0)) {
      this.settle(item, {
        status: "unknown",
        reason: "Antigravity hook returned steering input, but turn ended without USER_INPUT confirmation",
      });
    }
  }

  /** End steering, stop the loopback server, and remove managed files cleanly. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.end();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        /* best-effort */
      }
      this.server = undefined;
    }
    unregisterProcessExitCleanup(this.onProcessExit);
    this.cleanupFilesSync();
  }

  private startLoopbackServer(): void {
    const server = createServer((req, res) => this.handleHttpRequest(req, res));
    this.server = server;

    this.listeningPromise = new Promise<string | undefined>((resolveListen) => {
      let resolved = false;
      const doneListen = (value: string | undefined): void => {
        if (resolved) return;
        resolved = true;
        resolveListen(value);
      };

      server.once("error", (err) => {
        this.warn(`[agy-supplement] loopback server failed to bind: ${String(err)}`);
        this.unavailableReason = "Antigravity live steering loopback server failed to start";
        this.rejectAllPending(this.unavailableReason);
        this.cleanupFilesSync();
        try {
          server.close();
        } catch {
          /* best-effort */
        }
        this.server = undefined;
        doneListen(undefined);
      });

      server.listen(0, "127.0.0.1", () => {
        if (this.closed) {
          try {
            server.close();
          } catch {
            /* best-effort */
          }
          doneListen(undefined);
          return;
        }
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          this.unavailableReason = "Antigravity live steering failed to resolve loopback port";
          this.cleanupFilesSync();
          doneListen(undefined);
          return;
        }
        this.url = `http://127.0.0.1:${addr.port}/hook`;
        if (this.endpointFilePath) {
          try {
            writeFileSync(this.endpointFilePath, `${this.url}\n`, { encoding: "utf8", mode: 0o600 });
          } catch (err) {
            this.warn(`[agy-supplement] failed to write endpoint file: ${String(err)}`);
          }
        }
        server.unref();
        doneListen(this.url);
      });
    });
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "POST" || req.url !== "/hook") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let oversize = false;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > AGY_HOOK_REQUEST_LIMIT_BYTES) {
        oversize = true;
        res.statusCode = 413;
        res.end("payload too large");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (oversize || res.writableEnded || res.destroyed) return;
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const authHeader = typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : undefined;
      const result = this.handleAuthorizedHookRequest(authHeader, rawBody);
      res.statusCode = result.status;
      if (result.status === 200) {
        res.setHeader("Content-Type", "application/json");
      }
      res.end(result.body);
    });

    req.on("error", () => {
      if (!res.writableEnded) {
        res.statusCode = 400;
        res.end("request error");
      }
    });
  }

  private armReceiptTimer(item: PendingSteer): void {
    item.receiptTimer = setTimeout(() => {
      if (item.settled) return;
      void this.scanTranscriptForReceipts()
        .catch(() => false)
        .finally(() => {
          if (item.settled) return;
          const idx = this.inflight.indexOf(item);
          if (idx >= 0) this.inflight.splice(idx, 1);
          if (this.inflight.length === 0) this.stopReceiptPoller();
          this.settle(item, {
            status: "unknown",
            reason: "Antigravity hook returned steering input, but USER_INPUT confirmation timed out",
          });
        });
    }, this.receiptTimeoutMs);
    item.receiptTimer.unref?.();
  }

  private ensureReceiptPoller(): void {
    if (this.receiptPollTimer || this.ended || this.closed) return;
    this.receiptPollTimer = setInterval(() => {
      if (this.inflight.length === 0 || this.ended || this.closed) {
        this.stopReceiptPoller();
        return;
      }
      void this.scanTranscriptForReceipts();
    }, this.receiptPollIntervalMs);
    this.receiptPollTimer.unref?.();
  }

  private stopReceiptPoller(): void {
    if (this.receiptPollTimer) {
      clearInterval(this.receiptPollTimer);
      this.receiptPollTimer = undefined;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const item of this.pending.splice(0)) {
      this.settle(item, { status: "rejected", reason });
    }
  }

  private settle(item: PendingSteer, result: SteerResult): void {
    if (item.settled) return;
    item.settled = true;
    if (item.claimTimer) {
      clearTimeout(item.claimTimer);
      item.claimTimer = undefined;
    }
    if (item.receiptTimer) {
      clearTimeout(item.receiptTimer);
      item.receiptTimer = undefined;
    }
    item.resolve(result);
  }

  private async resolveTranscriptFilePath(): Promise<string | undefined> {
    if (this.hookTranscriptPath) return this.hookTranscriptPath;
    if (!this.conversationId) return undefined;
    if (this.opts.resolveTranscriptPath) {
      return await this.opts.resolveTranscriptPath(this.conversationId);
    }
    return resolveAntigravityTranscriptPath(this.conversationId, this.opts.homeDir);
  }

  private cleanupFilesSync(): void {
    if (this.endpointFilePath) {
      const file = this.endpointFilePath;
      this.endpointFilePath = undefined;
      try {
        unlinkSync(file);
      } catch {
        /* ignore ENOENT */
      }
    }
    if (this.managedHooksAcquired && this.hooksPath && this.hooksData !== undefined) {
      this.managedHooksAcquired = false;
      releaseManagedHooksFile(this.hooksPath, this.hooksData, this.warn);
    }
  }
}
