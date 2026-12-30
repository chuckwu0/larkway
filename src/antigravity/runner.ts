import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { buildAgentEnv } from "../agent/childEnv.js";
import { TurnEventQueue } from "../agent/turnEventQueue.js";
import { runColdJson } from "../agent/coldJsonRunner.js";
import { resolveRunTimeoutMs } from "../agent/runTimeout.js";
import {
  createPerfMarker,
  type AgentRunner, type AgentStreamEvent, type RunHandle, type RunOptions, type TurnUsage,
} from "../agent/runner.js";
import {
  AGY_EMPTY_OUTPUT_RETRY_NOTICE,
  AntigravityTranscriptTailer,
  isAntigravityRetryNotice,
  sliceConcatenatedAntigravityResponse,
  type FinalPlannerSliceHint,
} from "./transcriptTail.js";
import {
  AntigravityExitStallGuard,
  type ExitStallGuardConfig,
} from "./exitStallGuard.js";
import {
  AntigravitySupplementSession,
  type AntigravitySupplementOptions,
} from "./supplement.js";
import { sanitizeAntigravityControlMarkers } from "../bridge/agyModeCommand.js";

export { AGY_EMPTY_OUTPUT_RETRY_NOTICE, isAntigravityRetryNotice };

const DEFAULT_AUTH_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const DEFAULT_NETWORK_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const DEFAULT_TRANSCRIPT_SILENCE_MS = 30_000;
const DEFAULT_TRANSCRIPT_POLL_MS = 5_000;
const DEFAULT_SECRET_SERVICE_PROBE_TIMEOUT_MS = 1_000;

export const AGY_CLI_DISABLE_AUTO_UPDATE_KEY = "AGY_CLI_DISABLE_AUTO_UPDATE";
export const AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";
export const AGY_NETWORK_ISSUE_ERROR =
  "There was a network issue connecting to the server, please try again.";
export const AGY_STREAM_INTERRUPTED_ERROR =
  "The stream was interrupted. Please continue the task you were working on.";
export const AGY_TRUNCATION_NOTICE = " (response may be truncated)";

const SECRET_SERVICE_LOGIN_COLLECTION = "/org/freedesktop/secrets/collection/login";

const NON_RETRYABLE_PROVIDER_ERROR_RE =
  /(?:RESOURCE_EXHAUSTED|\bquota\b|rate[ -]?limit|\b429\b|too many requests|authentication required|authentication failed or timed out|\bunauthorized\b|\bunauthenticated\b|\b401\b|\b403\b|permission denied|\bforbidden\b|invalid api key|content[ -]?filter|safety[ -]?filter|PROHIBITED_CONTENT|RECITATION|BLOCKLIST|policy violation|conversation "[^"]+" not found|model [^\n]+ not found|INVALID_ARGUMENT|context length|token limit)/i;

const TRANSPORT_CAUSE_RE =
  /(?:connection reset by peer|broken pipe|connection refused|connection timed out|i\/o timeout|tls handshake timeout|tls: handshake failure|use of closed network connection|network is unreachable|no such host|server misbehaving|malformed HTTP response|http2: client connection lost|http2: server sent GOAWAY|unexpected EOF)/i;

const UPSTREAM_REQUEST_FAILED_EOF_RE =
  /API error \(attempt \d+\): request failed: (?:Post|Get) "https:\/\/[A-Za-z0-9.-]+\.googleapis\.com\/[^"]*": .*\bEOF\b/i;

export function isRetryableStartupAuthError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /authentication failed or timed out/i.test(message);
}

/**
 * Strip `agy 1.5+` empty-output retry notice lines (`⚠ Model produced invalid
 * output.`) so they never leak into final deliverable text.
 */
export function stripAntigravityRetryNotices(text: string): string {
  if (!text || !text.includes(AGY_EMPTY_OUTPUT_RETRY_NOTICE)) return text;
  const kept = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== AGY_EMPTY_OUTPUT_RETRY_NOTICE);
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Reports whether an `agy` tool step `state` is terminal. `agy` ends failed
 * tool steps with `ERROR` and never follows with `DONE`.
 */
export function isAntigravityStepTerminal(state: unknown): boolean {
  if (typeof state !== "string") return false;
  const upper = state.trim().toUpperCase();
  return upper === "DONE" || upper === "ERROR";
}

/**
 * Reports whether a step kind supersedes any earlier `agent_response` text
 * (tool calls, subagents, system wakeups, injected/new user input, or error
 * steps).
 */
export function isAntigravityReplyBoundary(stepType: unknown): boolean {
  return (
    stepType === "tool" ||
    stepType === "subagent" ||
    stepType === "system_message" ||
    stepType === "user_input" ||
    stepType === "error_message"
  );
}

function stripTruncationSuffix(text: string): { stripped: string; hadTruncationNote: boolean } {
  const trimmed = text.trim();
  if (trimmed.toLowerCase().endsWith(AGY_TRUNCATION_NOTICE.toLowerCase())) {
    return {
      stripped: trimmed.slice(0, trimmed.length - AGY_TRUNCATION_NOTICE.length).trim(),
      hadTruncationNote: true,
    };
  }
  return { stripped: trimmed, hadTruncationNote: false };
}

function extractPrimaryErrorClause(rawMessage: string, assistantError?: string): string {
  if (
    assistantError &&
    assistantError.trim() &&
    assistantError.trim() !== "stream ended without a terminal result"
  ) {
    return assistantError.trim();
  }
  const firstLine = rawMessage.split(/\r?\n/)[0] ?? "";
  const strippedPrefix = firstLine
    .replace(/^agy provider error:\s*/i, "")
    .replace(/^agy exited with code \d+(?::\s*)?/i, "")
    .trim();
  if (strippedPrefix && strippedPrefix !== "stream ended without a terminal result") {
    return strippedPrefix;
  }
  const stderrIdx = rawMessage.indexOf("\nstderr:");
  if (stderrIdx >= 0) {
    return rawMessage.slice(stderrIdx + "\nstderr:".length).trim();
  }
  return rawMessage.trim();
}

/**
 * Classifies transient pre-answer network/truncation failures that are safe to
 * retry with bounded backoff, while strictly excluding quota, auth,
 * content-filter, missing-entity, and context-overflow errors.
 */
export function isRetryableTransientNetworkError(
  err: unknown,
  assistantError?: string,
): boolean {
  const fullMessage = err instanceof Error ? err.message : String(err);
  if (NON_RETRYABLE_PROVIDER_ERROR_RE.test(fullMessage)) return false;
  if (assistantError && NON_RETRYABLE_PROVIDER_ERROR_RE.test(assistantError)) return false;

  const clause = extractPrimaryErrorClause(fullMessage, assistantError);
  if (!clause) return false;

  const { stripped, hadTruncationNote } = stripTruncationSuffix(clause);
  if (!stripped) return false;

  const lower = stripped.toLowerCase();
  if (
    lower === AGY_NETWORK_ISSUE_ERROR.toLowerCase() ||
    lower.includes(AGY_NETWORK_ISSUE_ERROR.toLowerCase()) ||
    lower === AGY_STREAM_INTERRUPTED_ERROR.toLowerCase() ||
    lower.includes(AGY_STREAM_INTERRUPTED_ERROR.toLowerCase())
  ) {
    return true;
  }

  if (TRANSPORT_CAUSE_RE.test(stripped)) return true;
  if (UPSTREAM_REQUEST_FAILED_EOF_RE.test(stripped)) return true;
  if (hadTruncationNote && /\bEOF\b/i.test(stripped)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Safe env guards & testable Linux Secret Service detection
// ---------------------------------------------------------------------------

export interface SecretServiceProbeResult {
  ok: boolean;
  stdout: string;
  timedOut?: boolean;
  notFound?: boolean;
}

export type SecretServiceProbeExec = (
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => SecretServiceProbeResult;

export interface AntigravityEnvGuardOptions {
  /** Override host platform in unit tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override unified file token existence check in unit tests. */
  unifiedTokenExists?: (env: NodeJS.ProcessEnv) => boolean;
  /** Override Linux `org.freedesktop.secrets` availability probe in unit tests. */
  isSecretServiceAvailable?: (env: NodeJS.ProcessEnv) => boolean;
}

function hasNonEmptyEnvValue(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = env[key];
  return typeof val === "string" && val.trim().length > 0;
}

export function antigravityUnifiedTokenExists(env: NodeJS.ProcessEnv): boolean {
  const home = (env.HOME && env.HOME.trim()) || homedir();
  if (!home) return false;
  const tokenPath = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
  try {
    return statSync(tokenPath).isFile();
  } catch {
    return false;
  }
}

export function hasLinuxSessionBus(env: NodeJS.ProcessEnv): boolean {
  if (hasNonEmptyEnvValue(env, "DBUS_SESSION_BUS_ADDRESS")) return true;
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) {
    try {
      statSync(join(xdg, "bus"));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function unquoteDbusToken(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" && parsed.startsWith("/") ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseBusctlNameHasOwner(out: string): boolean {
  const fields = out.trim().split(/\s+/);
  return fields.length >= 2 && fields[0] === "b" && fields[1] === "true";
}

export function parseBusctlListActivatableNames(out: string): boolean {
  return out.includes('"org.freedesktop.secrets"');
}

export function parseBusctlReadAlias(out: string): string | undefined {
  const fields = out.trim().split(/\s+/);
  if (fields.length !== 2 || fields[0] !== "o") return undefined;
  return unquoteDbusToken(fields[1]!);
}

export function parseBusctlCollections(out: string): string[] | undefined {
  const fields = out.trim().split(/\s+/);
  if (fields.length < 2 || fields[0] !== "ao") return undefined;
  const count = Number.parseInt(fields[1]!, 10);
  if (!Number.isInteger(count) || count < 0 || fields.length !== 2 + count) return undefined;
  const paths: string[] = [];
  for (const token of fields.slice(2)) {
    const unquoted = unquoteDbusToken(token);
    if (!unquoted) return undefined;
    paths.push(unquoted);
  }
  return paths;
}

export function parseDbusSendNameHasOwner(out: string): boolean {
  return out.includes("boolean true");
}

export function parseDbusSendListActivatableNames(out: string): boolean {
  return out.includes('"org.freedesktop.secrets"');
}

export function parseDbusSendReadAlias(out: string): string | undefined {
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("object path ")) continue;
    return unquoteDbusToken(trimmed.slice("object path ".length));
  }
  return undefined;
}

export function parseDbusSendCollections(out: string): string[] | undefined {
  let inArray = false;
  const paths: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!inArray) {
      if (!trimmed || trimmed.startsWith("method return")) continue;
      const fields = trimmed.split(/\s+/);
      if (fields.length === 2 && fields[0] === "variant" && fields[1] === "array[]") {
        return [];
      }
      if (fields.length === 3 && fields[0] === "variant" && fields[1] === "array") {
        if (fields[2] === "[]") return [];
        if (fields[2] === "[") {
          inArray = true;
          continue;
        }
      }
      return undefined;
    }
    if (trimmed === "]") return paths;
    if (!trimmed.startsWith("object path ")) return undefined;
    const path = unquoteDbusToken(trimmed.slice("object path ".length));
    if (!path) return undefined;
    paths.push(path);
  }
  return undefined;
}

function defaultExecSecretServiceProbe(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): SecretServiceProbeResult {
  try {
    const stdout = execFileSync(bin, [...args], {
      env,
      timeout: timeoutMs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    if (e.code === "ENOENT") return { ok: false, stdout: "", notFound: true };
    if (e.code === "ETIMEDOUT" || e.killed === true) {
      return { ok: false, stdout: "", timedOut: true };
    }
    return { ok: false, stdout: "" };
  }
}

/**
 * Probes whether `org.freedesktop.secrets` on the Linux user D-Bus session bus
 * has a usable collection (`default` alias or `login` collection).
 *
 * Fail-safe: returns `false` ONLY when no session bus is present, D-Bus
 * confirms `org.freedesktop.secrets` is absent, or Secret Service confirms
 * both `ReadAlias("default") == "/"` and `Collections` lacks `login`.
 * Inconclusive probes (timeout, missing tools, unexpected syntax) fail safe to
 * `true` so desktop hosts never accidentally bypass their keyring.
 */
export function probeLinuxSecretServiceAvailable(
  env: NodeJS.ProcessEnv,
  execProbe: SecretServiceProbeExec = defaultExecSecretServiceProbe,
  timeoutMs = DEFAULT_SECRET_SERVICE_PROBE_TIMEOUT_MS,
): boolean {
  if (!hasLinuxSessionBus(env)) return false;

  const busctlOwned = execProbe(
    "busctl",
    [
      "--user", "call",
      "org.freedesktop.DBus", "/org/freedesktop/DBus",
      "org.freedesktop.DBus", "NameHasOwner", "s", "org.freedesktop.secrets",
    ],
    env,
    timeoutMs,
  );
  if (!busctlOwned.notFound) {
    if (!busctlOwned.ok) return Boolean(busctlOwned.timedOut);
    if (!parseBusctlNameHasOwner(busctlOwned.stdout)) {
      const activatable = execProbe(
        "busctl",
        [
          "--user", "call",
          "org.freedesktop.DBus", "/org/freedesktop/DBus",
          "org.freedesktop.DBus", "ListActivatableNames",
        ],
        env,
        timeoutMs,
      );
      if (!activatable.ok) return true;
      if (!parseBusctlListActivatableNames(activatable.stdout)) return false;
    }
    const alias = execProbe(
      "busctl",
      [
        "--user", "call",
        "org.freedesktop.secrets", "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service", "ReadAlias", "s", "default",
      ],
      env,
      timeoutMs,
    );
    if (!alias.ok) return true;
    const aliasPath = parseBusctlReadAlias(alias.stdout);
    if (!aliasPath || aliasPath !== "/") return true;

    const collectionsRes = execProbe(
      "busctl",
      [
        "--user", "get-property",
        "org.freedesktop.secrets", "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service", "Collections",
      ],
      env,
      timeoutMs,
    );
    if (!collectionsRes.ok) return true;
    const collections = parseBusctlCollections(collectionsRes.stdout);
    if (!collections) return true;
    return collections.includes(SECRET_SERVICE_LOGIN_COLLECTION);
  }

  const dbusOwned = execProbe(
    "dbus-send",
    [
      "--session", "--print-reply",
      "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus",
      "org.freedesktop.DBus.NameHasOwner", "string:org.freedesktop.secrets",
    ],
    env,
    timeoutMs,
  );
  if (dbusOwned.notFound) return true;
  if (!dbusOwned.ok) return Boolean(dbusOwned.timedOut);
  if (!parseDbusSendNameHasOwner(dbusOwned.stdout)) {
    const activatable = execProbe(
      "dbus-send",
      [
        "--session", "--print-reply",
        "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus.ListActivatableNames",
      ],
      env,
      timeoutMs,
    );
    if (!activatable.ok) return true;
    if (!parseDbusSendListActivatableNames(activatable.stdout)) return false;
  }
  const alias = execProbe(
    "dbus-send",
    [
      "--session", "--print-reply",
      "--dest=org.freedesktop.secrets", "/org/freedesktop/secrets",
      "org.freedesktop.Secret.Service.ReadAlias", "string:default",
    ],
    env,
    timeoutMs,
  );
  if (!alias.ok) return true;
  const aliasPath = parseDbusSendReadAlias(alias.stdout);
  if (!aliasPath || aliasPath !== "/") return true;

  const collectionsRes = execProbe(
    "dbus-send",
    [
      "--session", "--print-reply",
      "--dest=org.freedesktop.secrets", "/org/freedesktop/secrets",
      "org.freedesktop.DBus.Properties.Get",
      "string:org.freedesktop.Secret.Service", "string:Collections",
    ],
    env,
    timeoutMs,
  );
  if (!collectionsRes.ok) return true;
  const collections = parseDbusSendCollections(collectionsRes.stdout);
  if (!collections) return true;
  return collections.includes(SECRET_SERVICE_LOGIN_COLLECTION);
}

/**
 * Applies Antigravity CLI env guards in-place and returns `env`:
 *  1. Strips billing/ADC keys (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AGY_ADC_AUTH`).
 *  2. Injects `AGY_CLI_DISABLE_AUTO_UPDATE=true` unless already explicitly set.
 *  3. On Linux hosts where `org.freedesktop.secrets` is unavailable and a
 *     unified file token exists, injects `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`
 *     unless already explicitly set.
 */
export function applyAntigravityEnvGuards(
  env: NodeJS.ProcessEnv,
  opts: AntigravityEnvGuardOptions = {},
): NodeJS.ProcessEnv {
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.AGY_ADC_AUTH;

  if (!hasNonEmptyEnvValue(env, AGY_CLI_DISABLE_AUTO_UPDATE_KEY)) {
    env[AGY_CLI_DISABLE_AUTO_UPDATE_KEY] = "true";
  }

  const platform = opts.platform ?? process.platform;
  if (platform === "linux" && !hasNonEmptyEnvValue(env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY)) {
    const tokenExists = opts.unifiedTokenExists ?? antigravityUnifiedTokenExists;
    if (tokenExists(env)) {
      const secretAvailable = opts.isSecretServiceAvailable ?? probeLinuxSecretServiceAvailable;
      if (!secretAvailable(env)) {
        env[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY] = "true";
      }
    }
  }

  return env;
}

function isTurnProgressEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "system_init" ||
    event.type === "tool_use" ||
    event.type === "tool_result" ||
    event.type === "answer_delta" ||
    event.type === "answer_snapshot" ||
    event.type === "progress_message" ||
    event.type === "progress_snapshot" ||
    event.type === "thinking_delta" ||
    event.type === "thinking_snapshot"
  );
}

function isToolOrAnswerEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === "tool_use" ||
    event.type === "tool_result" ||
    event.type === "answer_delta" ||
    event.type === "answer_snapshot" ||
    event.type === "progress_message" ||
    event.type === "progress_snapshot"
  );
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface AntigravityAttempt {
  handle: RunHandle;
  decoder: {
    readonly sessionId?: string;
    readonly assistantError?: string;
    readonly maxStepIndex?: number;
    openToolCount?: () => number;
    releaseToolsBefore?: (stepIndex: number) => AgentStreamEvent[];
  };
}

export interface AntigravityTranscriptTailConfig {
  /** Enable sideband `transcript.jsonl` tailing when stdout goes silent. Defaults to true. */
  enabled?: boolean;
  /** How long stdout must stay silent before polling `transcript.jsonl` (ms). Defaults to 30_000. */
  silenceThresholdMs?: number;
  /** Polling cadence while stdout is silent (ms). Defaults to 5_000. */
  pollIntervalMs?: number;
  /** Override transcript path lookup in unit tests. */
  resolvePath?: (conversationId: string) => Promise<string | undefined> | string | undefined;
}

export interface AntigravitySupplementRunnerConfig extends Omit<AntigravitySupplementOptions, "cwd" | "homeDir"> {
  /** Hook for unit tests to inspect or drive the per-run supplement session directly. */
  onSessionCreated?: (session: AntigravitySupplementSession) => void;
}

export interface AntigravityRunnerOptions {
  /** Override per-attempt execution in unit tests; defaults to cold `agy` CLI subprocesses. */
  startAttempt?: (opts: RunOptions, env?: NodeJS.ProcessEnv) => AntigravityAttempt;
  /** Backoff delays (ms) between retries of pre-session startup auth timeouts. */
  authRetryDelaysMs?: readonly number[];
  /** Backoff delays (ms) between retries of transient pre-answer network/truncation errors. */
  networkRetryDelaysMs?: readonly number[];
  /** Override abortable backoff sleep in unit tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Injectable platform / token / Secret Service hooks for env guards. */
  envGuards?: AntigravityEnvGuardOptions;
  /** Sideband `transcript.jsonl` tailer config for stdout-silent background-wakeup turns. */
  transcriptTail?: AntigravityTranscriptTailConfig;
  /** Fail-closed guard for post-answer exit stalls caused by hung non-daemon children. */
  exitStallGuard?: ExitStallGuardConfig;
  /** Live steering (`RunHandle.steer`) hook configuration. */
  supplement?: AntigravitySupplementRunnerConfig;
}

export function antigravityArgs(opts: RunOptions): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (opts.resumeSessionId) args.push("--conversation", opts.resumeSessionId);
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.disableSlashCommands) args.push("--disable-slash-commands");
  for (const dir of opts.addDirs ?? []) args.push("--add-dir", dir);
  if (opts.permissionMode === "bypassPermissions") args.push("--dangerously-skip-permissions");
  else args.push("--mode", opts.permissionMode === "ask" ? "plan" : "accept-edits");
  return args;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractUserInputTextFromStep(step: Record<string, unknown>): string | undefined {
  for (const field of [step.text, step.text_delta, step.content]) {
    if (typeof field === "string" && field.length > 0) return field;
  }
  const nested = object(step.user_input);
  if (nested) {
    for (const field of [nested.text, nested.content]) {
      if (typeof field === "string" && field.length > 0) return field;
    }
  }
  return undefined;
}

function extractAntigravityUsage(result: Record<string, unknown>): TurnUsage | undefined {
  const src = object(result.usage) ?? object(result.token_usage) ?? object(result.metrics);
  if (!src) return undefined;
  // Two distinct native shapes:
  //   1. Exclusive buckets (Anthropic-style `input_tokens`): `input_tokens`
  //      already excludes cache read/creation tokens.
  //   2. Inclusive prompt total (OpenAI `prompt_tokens` / Gemini
  //      `prompt_token_count`): includes cached read/creation tokens, so both
  //      included cache buckets must be subtracted to preserve TurnUsage's
  //      disjoint-bucket contract.
  const exclusiveInput = finiteNonNeg(src.input_tokens);
  const inclusivePrompt =
    exclusiveInput === undefined
      ? (finiteNonNeg(src.prompt_tokens) ?? finiteNonNeg(src.prompt_token_count))
      : undefined;
  const outputTokens =
    finiteNonNeg(src.output_tokens) ??
    finiteNonNeg(src.completion_tokens) ??
    finiteNonNeg(src.candidates_token_count);
  const cacheReadTokens =
    finiteNonNeg(src.cache_read_input_tokens) ??
    finiteNonNeg(src.cached_tokens) ??
    finiteNonNeg(src.cached_content_token_count);
  const cacheCreationTokens = finiteNonNeg(src.cache_creation_input_tokens);
  const reasoningTokens = finiteNonNeg(src.reasoning_tokens) ?? finiteNonNeg(src.thoughts_token_count);
  if (
    exclusiveInput === undefined &&
    inclusivePrompt === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheCreationTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }
  const inputTokens =
    exclusiveInput !== undefined
      ? exclusiveInput
      : inclusivePrompt !== undefined
        ? Math.max(0, inclusivePrompt - (cacheReadTokens ?? 0) - (cacheCreationTokens ?? 0))
        : 0;
  return {
    inputTokens,
    cacheCreationTokens: cacheCreationTokens ?? 0,
    cacheReadTokens: cacheReadTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export interface AntigravityTurnDecoderOptions {
  onUserInputStep?: (info: { stepIndex?: number; text?: string }) => void;
}

interface StepSummary {
  kind: string;
  state: string;
}

export class AntigravityTurnDecoder {
  sessionId?: string;
  // A missing result must fail even if the CLI exits zero.
  assistantError: string | undefined = "stream ended without a terminal result";
  recoveredResidualError?: string;
  maxStepIndex = -1;
  private readonly tools = new Set<number>();
  private readonly completedTools = new Set<number>();
  private readonly steps = new Map<number, StepSummary>();
  private readonly agentResponseSteps = new Map<number, string>();
  private openingUserInputStep: number | undefined;
  private droppedRetryNotice = false;
  private unindexedAgentText = false;
  private invalidSession = false;

  constructor(
    private readonly expectedSessionId?: string,
    private readonly decoderOpts: AntigravityTurnDecoderOptions = {},
  ) {}

  private buildStdoutSliceHint(): FinalPlannerSliceHint | undefined {
    const nonEmpty = [...this.agentResponseSteps.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, txt]) => {
        const line = txt
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        return (line ?? "").slice(0, 72);
      })
      .filter((h) => h.length >= 12);
    if (nonEmpty.length < 2) return undefined;
    const finalHead = nonEmpty[nonEmpty.length - 1]!;
    const earlierHeads = nonEmpty.slice(0, -1).filter((h) => h !== finalHead);
    if (earlierHeads.length === 0) return undefined;
    return { earlierHeads, finalHead };
  }

  /**
   * Select only the final user-facing `agent_response` text after the latest
   * reply boundary (`tool`, `subagent`, `system_message`, `user_input`,
   * `error_message`), ignoring `agy 1.5+` empty-output retry notices.
   */
  finalDeliverable(): { text: string; droppedEarlier: boolean; supersededTexts: string[] } {
    let droppedEarlier = this.droppedRetryNotice;
    let lastBoundary = -1;
    for (const [index, step] of this.steps) {
      if (isAntigravityReplyBoundary(step.kind) && index > lastBoundary) {
        lastBoundary = index;
      }
    }

    let latestAfterBoundary = -1;
    let nonEmptyCount = 0;
    const ordered = [...this.agentResponseSteps.entries()].sort((a, b) => a[0] - b[0]);
    const supersededTexts: string[] = [];

    for (const [index, txt] of ordered) {
      if (!txt || txt.trim() === "") continue;
      if (isAntigravityRetryNotice(txt)) {
        droppedEarlier = true;
        continue;
      }
      nonEmptyCount += 1;
      if (index <= lastBoundary) {
        droppedEarlier = true;
        supersededTexts.push(txt.trim());
      } else if (index > latestAfterBoundary) {
        latestAfterBoundary = index;
      }
    }
    if (nonEmptyCount > 1) {
      droppedEarlier = true;
    }
    if (latestAfterBoundary >= 0) {
      return {
        text: this.agentResponseSteps.get(latestAfterBoundary)!,
        droppedEarlier,
        supersededTexts,
      };
    }
    return { text: "", droppedEarlier, supersededTexts };
  }

  private settledAgentResponseStep(): number {
    let latest = -1;
    for (const [index, step] of this.steps) {
      if (step.kind === "agent_response" && index > latest) {
        latest = index;
      }
    }
    if (latest < 0) return -1;
    for (const [index, step] of this.steps) {
      if (
        index > latest &&
        (step.state !== "DONE" ||
          step.kind === "agent_response" ||
          isAntigravityReplyBoundary(step.kind))
      ) {
        return -1;
      }
    }
    return latest;
  }

  private hasCleanSettledFinalResponse(resolvedResponse: string): boolean {
    if (!resolvedResponse.trim()) return false;
    if (this.openToolCount() > 0) return false;
    const latest = this.settledAgentResponseStep();
    if (latest < 0) return false;
    if (this.steps.get(latest)?.state !== "DONE") return false;
    if (this.openingUserInputStep !== undefined) {
      if (this.steps.get(this.openingUserInputStep)?.state !== "DONE") return false;
      if (latest <= this.openingUserInputStep) return false;
    }
    const streamed = this.agentResponseSteps.get(latest);
    if (streamed !== undefined && (streamed.trim() === "" || isAntigravityRetryNotice(streamed))) {
      return false;
    }
    return true;
  }

  private resolveFinalResponse(rawResponse: string): string {
    const { text: deliverable, droppedEarlier, supersededTexts } = this.finalDeliverable();
    const useDeliverable = droppedEarlier && !this.unindexedAgentText;

    if (useDeliverable && deliverable.trim().length > 0) {
      return sanitizeAntigravityControlMarkers(stripAntigravityRetryNotices(deliverable));
    }

    let cleaned = stripAntigravityRetryNotices(rawResponse);
    if (useDeliverable && supersededTexts.length > 0) {
      const normalized = cleaned.replace(/\r\n/g, "\n").trim();
      const joinedSuperseded = supersededTexts.join("\n\n");
      if (
        normalized === joinedSuperseded ||
        supersededTexts.some((s) => normalized === s)
      ) {
        return "";
      }
      // Stdout may have gone silent mid-turn after a pre-boundary narration,
      // leaving `result.response` prefixed with the superseded text followed by
      // new post-boundary content. Strip only exact leading superseded blocks.
      let remaining = normalized;
      for (const prev of supersededTexts) {
        if (remaining.startsWith(prev)) {
          const after = remaining.slice(prev.length);
          if (after === "" || after.startsWith("\n")) {
            remaining = after.trimStart();
          }
        }
      }
      cleaned = remaining;
      if (!cleaned) return "";
    }

    const sliced = sliceConcatenatedAntigravityResponse(
      cleaned,
      this.buildStdoutSliceHint(),
    );
    return sanitizeAntigravityControlMarkers(sliced);
  }

  openToolCount(): number {
    let open = 0;
    for (const idx of this.tools) {
      if (!this.completedTools.has(idx)) open += 1;
    }
    return open;
  }

  /**
   * Release any open stdout tool steps strictly older than `stepIndex` once the
   * planner resumes (e.g. a daemonized/backgrounded `run_command` that stays
   * RUNNING while the agent keeps working). Prevents `toolsInFlight` leaks.
   */
  releaseToolsBefore(stepIndex: number): AgentStreamEvent[] {
    const released: AgentStreamEvent[] = [];
    for (const openIdx of this.tools) {
      if (openIdx < stepIndex && !this.completedTools.has(openIdx)) {
        this.completedTools.add(openIdx);
        released.push({
          type: "tool_result",
          raw: { source: "antigravity_decoder", step_index: openIdx, synthesized: "planner_resumed" },
        });
      }
    }
    return released;
  }

  *decodeLine(line: string): Generator<AgentStreamEvent> {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    const event = object(raw);
    const step = object(event?.step_update);
    const result = object(event?.result);
    const id = event?.conversation_id ?? step?.conversation_id ?? result?.conversation_id;
    const expected = this.sessionId ?? this.expectedSessionId;
    if (typeof id === "string" && id && expected && id !== expected) {
      this.invalidSession = true;
      this.assistantError = "unexpected conversation ID";
    }
    if (this.invalidSession) return;
    if (!this.sessionId && typeof id === "string" && id) {
      this.sessionId = id;
      yield { type: "system_init", sessionId: id, raw };
    }
    if (event?.event === "step_update" && step) {
      const stepIndex = typeof step.step_index === "number" && step.step_index >= 0 ? step.step_index : undefined;
      const stepType = typeof step.step_type === "string" ? step.step_type : "";
      const stepState = typeof step.state === "string" ? step.state.trim().toUpperCase() : "";
      if (stepIndex !== undefined) {
        if (stepIndex > this.maxStepIndex) this.maxStepIndex = stepIndex;
        this.steps.set(stepIndex, { kind: stepType, state: stepState });
      }
      if (stepType === "user_input") {
        if (this.openingUserInputStep === undefined && stepIndex !== undefined) {
          this.openingUserInputStep = stepIndex;
        }
        this.decoderOpts.onUserInputStep?.({
          stepIndex,
          text: extractUserInputTextFromStep(step),
        });
      }
    }
    if (event?.event === "result" && result) {
      const rawStatus = typeof result.status === "string" ? result.status.trim().toUpperCase() : "";
      const rawError = typeof result.error === "string" ? result.error.trim() : "";
      const success = rawStatus === "SUCCESS";
      const usage = extractAntigravityUsage(result);

      // `agy 1.4.6+` may surface a historical resumed stream-interrupted
      // residual error in `result` even though the current turn finished its
      // final `agent_response` cleanly (`DONE`, non-empty deliverable, no open
      // tools). Recover it only when all clean-completion gates hold (and note
      // non-zero process exit still fails closed in `coldJsonRunner`).
      if (
        !success &&
        rawStatus === "ERROR" &&
        this.sessionId &&
        rawError.toLowerCase() === AGY_STREAM_INTERRUPTED_ERROR.toLowerCase() &&
        typeof result.response === "string"
      ) {
        const resolved = this.resolveFinalResponse(result.response);
        if (this.hasCleanSettledFinalResponse(resolved)) {
          this.assistantError = undefined;
          this.recoveredResidualError = rawError;
          yield { type: "answer_snapshot", text: resolved, raw };
          yield { type: "result", stopReason: "SUCCESS", ...(usage ? { usage } : {}), raw };
          return;
        }
      }

      if (success && !this.sessionId) {
        this.assistantError = "missing conversation ID";
        return;
      }
      this.assistantError = success ? undefined : String(result.error || result.status || "invalid result");
      if (success && typeof result.response === "string") {
        const resolved = this.resolveFinalResponse(result.response);
        if (resolved.length > 0 || result.response.trim().length === 0) {
          yield { type: "answer_snapshot", text: resolved, raw };
        }
      }
      yield { type: "result", stopReason: String(result.status), ...(usage ? { usage } : {}), raw };
    } else if (
      event?.event === "step_update" &&
      step?.step_type === "tool" &&
      typeof step.step_index === "number"
    ) {
      const toolName =
        typeof step.tool_name === "string" && step.tool_name
          ? step.tool_name
          : typeof object(step.tool_info)?.name === "string" && (object(step.tool_info)!.name as string)
            ? (object(step.tool_info)!.name as string)
            : undefined;
      if (toolName) {
        if (!this.tools.has(step.step_index)) {
          this.tools.add(step.step_index);
          yield { type: "tool_use", toolName, toolInput: object(step.tool_info)?.parameters, raw };
        }
        if (isAntigravityStepTerminal(step.state) && !this.completedTools.has(step.step_index)) {
          this.completedTools.add(step.step_index);
          yield { type: "tool_result", raw };
        }
      } else {
        yield { type: "raw", raw };
      }
    } else {
      // If the planner advanced to a strictly newer agent_response step, any
      // earlier tool that never reported DONE/ERROR was backgrounded/daemonized
      // and is no longer blocking the agent loop.
      if (event?.event === "step_update" && step?.step_type === "agent_response") {
        const stepIndex = typeof step.step_index === "number" && step.step_index >= 0 ? step.step_index : undefined;
        if (stepIndex !== undefined) {
          yield* this.releaseToolsBefore(stepIndex);
        }
        const delta =
          typeof step.text_delta === "string"
            ? step.text_delta
            : typeof step.text === "string"
              ? step.text
              : "";
        if (delta) {
          if (isAntigravityRetryNotice(delta)) {
            this.droppedRetryNotice = true;
          } else if (stepIndex !== undefined) {
            this.agentResponseSteps.set(
              stepIndex,
              (this.agentResponseSteps.get(stepIndex) ?? "") + delta,
            );
          } else if (delta.trim().length > 0) {
            this.unindexedAgentText = true;
          }
        }
      }
      // Agent response steps may precede more tools. Only result.response is final.
      yield { type: "raw", raw };
    }
  }

}

export class AntigravityRunner implements AgentRunner {
  constructor(private readonly options: AntigravityRunnerOptions = {}) {}

  run(opts: RunOptions): RunHandle {
    const baseEnv = buildAgentEnv(opts.botGitIdentity, opts.gitlabToken, opts.larkCliConfigDir);
    applyAntigravityEnvGuards(baseEnv, this.options.envGuards);

    const markPerf = createPerfMarker(opts.onPerfMarker);
    const authRetryDelaysMs = this.options.authRetryDelaysMs ?? DEFAULT_AUTH_RETRY_DELAYS_MS;
    const networkRetryDelaysMs = this.options.networkRetryDelaysMs ?? DEFAULT_NETWORK_RETRY_DELAYS_MS;
    const sleep = this.options.sleep ?? waitAbortable;
    const totalTimeoutMs = resolveRunTimeoutMs(opts.timeoutMs);
    const deadlineMs = totalTimeoutMs === undefined ? undefined : Date.now() + totalTimeoutMs;

    const supplementCfg = this.options.supplement;
    const supplement = new AntigravitySupplementSession({
      cwd: opts.cwd,
      homeDir: baseEnv.HOME,
      enabled: !opts.abortSignal?.aborted && (supplementCfg?.enabled ?? Boolean(opts.cwd)),
      inProcessOnly: supplementCfg?.inProcessOnly ?? Boolean(this.options.startAttempt),
      skipHooksFile: supplementCfg?.skipHooksFile,
      hookCommand: supplementCfg?.hookCommand,
      receiptTimeoutMs: supplementCfg?.receiptTimeoutMs,
      claimTimeoutMs: supplementCfg?.claimTimeoutMs,
      receiptPollIntervalMs: supplementCfg?.receiptPollIntervalMs,
      resolveTranscriptPath:
        supplementCfg?.resolveTranscriptPath ?? this.options.transcriptTail?.resolvePath,
      warn: supplementCfg?.warn,
    });
    supplementCfg?.onSessionCreated?.(supplement);

    const buildAttemptEnv = (): NodeJS.ProcessEnv => ({
      ...baseEnv,
      ...supplement.getEnv(),
    });

    const startAttempt = this.options.startAttempt ?? ((attemptOpts: RunOptions, attemptEnv?: NodeJS.ProcessEnv): AntigravityAttempt => {
      const decoder = new AntigravityTurnDecoder(attemptOpts.resumeSessionId, {
        onUserInputStep: ({ stepIndex, text }) => {
          if (text) supplement.observeUserInputText(text, stepIndex);
          if (supplement.awaitingReceipt()) {
            void supplement.scanTranscriptForReceipts();
          }
        },
      });
      const handle = runColdJson(attemptOpts, {
        name: "agy",
        bin: attemptOpts.agentBinPath ?? "agy",
        args: antigravityArgs(attemptOpts),
        input: JSON.stringify({ event: "user", message: { content: attemptOpts.prompt } }) + "\n",
        env: attemptEnv ?? buildAttemptEnv(),
        markPerf,
        installHint: "Antigravity CLI",
        decoder,
      });
      return { handle, decoder };
    });

    const attemptAbort = new AbortController();
    let stopReason: "cancel" | "timeout" | undefined;
    let currentHandle: RunHandle | undefined;

    const stop = (reason: "cancel" | "timeout"): void => {
      if (!stopReason) stopReason = reason;
      supplement.end();
      if (!attemptAbort.signal.aborted) attemptAbort.abort();
      currentHandle?.kill();
    };
    const onCallerAbort = (): void => stop("cancel");
    if (opts.abortSignal) {
      if (opts.abortSignal.aborted) stop("cancel");
      else opts.abortSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const buildAttemptOpts = (): RunOptions => ({
      ...opts,
      abortSignal: attemptAbort.signal,
      ...(deadlineMs !== undefined ? { timeoutMs: Math.max(1, deadlineMs - Date.now()) } : {}),
    });

    // Spawn the first attempt synchronously so `pid` is available immediately.
    const firstAttempt = startAttempt(buildAttemptOpts(), buildAttemptEnv());
    currentHandle = firstAttempt.handle;

    // Native result validation must advance even while a card update waits on Feishu.
    const events = new TurnEventQueue();
    let resolveProcessExited!: () => void;
    const processExited = new Promise<void>((resolve) => { resolveProcessExited = resolve; });

    const done: RunHandle["done"] = (async () => {
      try {
        let attempt = firstAttempt;
        let authRetryCount = 0;
        let networkRetryCount = 0;

        for (;;) {
          const { handle, decoder } = attempt;
          currentHandle = handle;
          const canAuthRetry = authRetryCount < authRetryDelaysMs.length;
          const canNetworkRetry = networkRetryCount < networkRetryDelaysMs.length;
          const settledDone = handle.done.then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );

          let sawTurnProgress = false;
          let sawToolOrAnswer = false;
          let streaming = !canAuthRetry;
          const preProgressBuffer: AgentStreamEvent[] = [];
          const deferredErrorResults: AgentStreamEvent[] = [];
          const flushBuffer = (): void => {
            for (const buffered of preProgressBuffer.splice(0)) events.push(buffered);
          };
          const flushDeferredErrorResults = (): void => {
            for (const buffered of deferredErrorResults.splice(0)) events.push(buffered);
          };

          const tailCfg = this.options.transcriptTail;
          const tailEnabled = tailCfg?.enabled !== false;
          const tailSilenceMs = tailCfg?.silenceThresholdMs ?? DEFAULT_TRANSCRIPT_SILENCE_MS;
          const tailPollMs = tailCfg?.pollIntervalMs ?? DEFAULT_TRANSCRIPT_POLL_MS;
          const exitStallGuard = new AntigravityExitStallGuard(this.options.exitStallGuard);
          let lastStdoutEventAt = Date.now();
          let activeTailer: AntigravityTranscriptTailer | undefined;
          let activeTailerConversationId: string | undefined;

          const ensureTailer = (conversationId: string, skipSeed: boolean): void => {
            if (!tailEnabled || !conversationId || activeTailerConversationId === conversationId) return;
            activeTailer?.stop();
            activeTailerConversationId = conversationId;
            const tailer = new AntigravityTranscriptTailer({
              conversationId,
              homeDir: baseEnv.HOME,
              resolvePath: tailCfg?.resolvePath,
              skipSeed,
              enableSwarmProgress: opts.enableSwarmProgress,
              getStdoutWatermark: () => decoder.maxStepIndex ?? -1,
              onPlannerStep: (stepIndex) => {
                const released = decoder.releaseToolsBefore?.(stepIndex) ?? [];
                for (const ev of released) {
                  if (streaming) events.push(ev);
                }
              },
              onUserInput: (content, stepIndex) => {
                supplement.observeUserInputText(content, stepIndex);
              },
              isStdoutSilent: () => Date.now() - lastStdoutEventAt >= tailSilenceMs,
              onEvent: (tailEv) => {
                if (isTurnProgressEvent(tailEv)) {
                  sawTurnProgress = true;
                  streaming = true;
                }
                if (isToolOrAnswerEvent(tailEv)) {
                  sawToolOrAnswer = true;
                }
                if (streaming) {
                  flushBuffer();
                  events.push(tailEv);
                } else {
                  preProgressBuffer.push(tailEv);
                }
              },
              onPollTick: () => {
                if (exitStallGuard.mode === "off") return;
                const snap = tailer.getExitStallSnapshot();
                const openTools = (decoder.openToolCount?.() ?? 0) + snap.openTailTools;
                void exitStallGuard.check(
                  {
                    rootPid: handle.pid,
                    toolsInFlight: openTools,
                    lastStdoutEventAt,
                    lastTranscriptActivityAt: snap.lastActivityAtMs,
                    finalPlanner: snap.finalPlanner,
                  },
                  (notice) => {
                    if (!streaming) return;
                    events.push({
                      type: "raw",
                      raw: { source: "antigravity_exit_stall_guard", ...notice },
                    });
                  },
                );
              },
              pollIntervalMs: tailPollMs,
            });
            activeTailer = tailer;
            void tailer.seed().then(() => {
              if (activeTailer === tailer) tailer.start();
            });
          };

          if (opts.resumeSessionId) ensureTailer(opts.resumeSessionId, false);

          try {
            for await (const event of handle.events) {
              lastStdoutEventAt = Date.now();
              if (event.type === "system_init" && event.sessionId) {
                supplement.activate(event.sessionId);
                ensureTailer(event.sessionId, !opts.resumeSessionId);
              }
              if (event.type === "raw") {
                const rawObj = object(event.raw);
                const rawStep = object(rawObj?.step_update);
                if (rawObj?.event === "step_update" && rawStep?.step_type === "user_input") {
                  const text = extractUserInputTextFromStep(rawStep);
                  const stepIdx = typeof rawStep.step_index === "number" ? rawStep.step_index : undefined;
                  if (text) supplement.observeUserInputText(text, stepIdx);
                  if (supplement.awaitingReceipt()) {
                    await activeTailer?.flushOnce();
                    await supplement.scanTranscriptForReceipts();
                  }
                } else if (supplement.awaitingReceipt()) {
                  void supplement.scanTranscriptForReceipts();
                }
              } else if (event.type === "result" && supplement.awaitingReceipt()) {
                await activeTailer?.flushOnce();
                await supplement.scanTranscriptForReceipts();
              }

              let outboundEvent = event;
              if (event.type === "answer_snapshot") {
                let candidateText = stripAntigravityRetryNotices(event.text);
                if (activeTailer) {
                  await activeTailer.flushOnce();
                  candidateText = sliceConcatenatedAntigravityResponse(
                    candidateText,
                    activeTailer.getFinalPlannerSliceHint(),
                  );
                }
                const sanitized = sanitizeAntigravityControlMarkers(candidateText);
                if (sanitized !== event.text) {
                  outboundEvent = {
                    ...event,
                    text: sanitized,
                  };
                }
              }

              if (isTurnProgressEvent(outboundEvent)) {
                sawTurnProgress = true;
                streaming = true;
              }
              if (isToolOrAnswerEvent(outboundEvent)) {
                sawToolOrAnswer = true;
              }

              // Hold pre-answer non-SUCCESS result events while a transient
              // network retry is still possible so a retried attempt does not
              // leak a premature error result to downstream consumers.
              if (
                outboundEvent.type === "result" &&
                outboundEvent.stopReason.trim().toUpperCase() !== "SUCCESS" &&
                canNetworkRetry &&
                !sawToolOrAnswer &&
                !supplement.hasClaimedInput()
              ) {
                deferredErrorResults.push(outboundEvent);
                continue;
              }

              if (streaming) {
                flushBuffer();
                events.push(outboundEvent);
              } else {
                preProgressBuffer.push(outboundEvent);
              }
            }
          } finally {
            exitStallGuard.stop();
            activeTailer?.stop();
            activeTailer = undefined;
          }

          const outcome = await settledDone;
          if (outcome.ok) {
            await supplement.flushAndEnd();
            flushBuffer();
            flushDeferredErrorResults();
            return outcome.value;
          }

          const authRetryable =
            canAuthRetry &&
            !stopReason &&
            !attemptAbort.signal.aborted &&
            !sawTurnProgress &&
            decoder.sessionId === undefined &&
            !supplement.hasClaimedInput() &&
            isRetryableStartupAuthError(outcome.error);

          const networkRetryable =
            !authRetryable &&
            canNetworkRetry &&
            !stopReason &&
            !attemptAbort.signal.aborted &&
            !sawToolOrAnswer &&
            !supplement.hasClaimedInput() &&
            isRetryableTransientNetworkError(outcome.error, decoder.assistantError);

          const delayMs = authRetryable
            ? authRetryDelaysMs[authRetryCount]
            : networkRetryable
              ? networkRetryDelaysMs[networkRetryCount]
              : undefined;
          const hasBudget =
            delayMs !== undefined &&
            (deadlineMs === undefined || (deadlineMs - Date.now()) > delayMs);

          if ((!authRetryable && !networkRetryable) || !hasBudget) {
            await supplement.flushAndEnd();
            flushBuffer();
            flushDeferredErrorResults();
            throw outcome.error;
          }

          // Reject any steers arriving during retry teardown/backoff immediately
          // rather than letting them stall until the next attempt spawns.
          supplement.resetForRetry();

          if (authRetryable) {
            authRetryCount += 1;
            console.warn(
              `[agy-runner] startup auth failed or timed out before session init ` +
                `(attempt ${authRetryCount}/${authRetryDelaysMs.length + 1}); retrying in ${delayMs}ms`,
            );
          } else {
            networkRetryCount += 1;
            console.warn(
              `[agy-runner] transient pre-answer network/truncation error ` +
                `(attempt ${networkRetryCount}/${networkRetryDelaysMs.length + 1}); retrying in ${delayMs}ms`,
            );
          }

          // Wait for the failed subprocess to release its PID file before spawning a retry.
          await handle.processExited?.catch(() => undefined);
          if (stopReason || attemptAbort.signal.aborted) {
            return { exitCode: 1, interrupted: true, interruptionReason: stopReason ?? "cancel" };
          }

          const slept = await sleep(delayMs!, attemptAbort.signal);
          if (!slept || stopReason || attemptAbort.signal.aborted) {
            return { exitCode: 1, interrupted: true, interruptionReason: stopReason ?? "cancel" };
          }
          if (deadlineMs !== undefined && deadlineMs - Date.now() <= 0) {
            return { exitCode: 1, interrupted: true, interruptionReason: "timeout" as const };
          }

          attempt = startAttempt(buildAttemptOpts(), buildAttemptEnv());
        }
      } finally {
        await supplement.flushAndEnd().catch(() => undefined);
        supplement.close();
        events.end();
        opts.abortSignal?.removeEventListener("abort", onCallerAbort);
        const lastExited = currentHandle?.processExited;
        if (lastExited) {
          void lastExited.then(resolveProcessExited, resolveProcessExited);
        } else {
          resolveProcessExited();
        }
      }
    })();

    return {
      events,
      steer: (prompt: string) => supplement.steer(prompt),
      done,
      processExited,
      kill: () => stop("cancel"),
      get pid() {
        return currentHandle?.pid;
      },
    };
  }
}
