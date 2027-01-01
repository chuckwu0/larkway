/**
 * src/bridge/failureTaxonomy.ts
 *
 * Backend-agnostic standardized failure taxonomy, classifier, safe Feishu
 * card formatter, and unconfirmed-cleanup guard (docs/principles.md).
 *
 * Thin-channel contract:
 *   - Classifies runtime / process / provider failures into a stable two-tier
 *     taxonomy without hardcoding business workflow decisions.
 *   - Retryability is strictly conservative: ONLY genuinely transient faults
 *     (network blips, upstream 5xx, rate/capacity backoff, transient startup
 *     auth timeout) are marked `retryable: true`. Quota exhaustion, persistent
 *     auth failures, content filters, context overflow, missing config, missing
 *     executables, and unconfirmed/blocked cleanup are NEVER auto-retried.
 *   - `formatFailureCardBody` outputs calm, actionable Chinese guidance and
 *     NEVER dumps raw stack traces, CLI flags, local paths, or secrets into
 *     Feishu cards.
 */

import path from "node:path";

// ---------------------------------------------------------------------------
// Two-tier taxonomy
// ---------------------------------------------------------------------------

export const PLATFORM_FAILURE_CODES = [
  "runtime_offline",
  "cleanup_unconfirmed",
  "cleanup_blocked",
  "agent_timeout",
  "runtime_missing_executable",
  "runtime_version_unsupported",
  "process_failure",
  "empty_or_unparseable_output",
  "stream_stalled",
] as const;

export const PROVIDER_FAILURE_CODES = [
  "provider_auth_or_access",
  "provider_quota_limit",
  "provider_capacity_or_rate_limit",
  "provider_server_error",
  "provider_network",
  "provider_content_filter",
  "model_not_found_or_unavailable",
  "context_overflow",
  "missing_config",
] as const;

export type PlatformFailureCode = (typeof PLATFORM_FAILURE_CODES)[number];
export type ProviderFailureCode = (typeof PROVIDER_FAILURE_CODES)[number];
export type FailureCode = PlatformFailureCode | ProviderFailureCode | "unknown";
export type FailureCategory = "platform" | "provider" | "unknown";

export const FAILURE_CODES: readonly FailureCode[] = [
  ...PLATFORM_FAILURE_CODES,
  ...PROVIDER_FAILURE_CODES,
  "unknown",
] as const;

const PLATFORM_CODE_SET = new Set<string>(PLATFORM_FAILURE_CODES);
const PROVIDER_CODE_SET = new Set<string>(PROVIDER_FAILURE_CODES);

export function categoryForFailureCode(code: FailureCode): FailureCategory {
  if (PLATFORM_CODE_SET.has(code)) return "platform";
  if (PROVIDER_CODE_SET.has(code)) return "provider";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Classifier input & output contracts
// ---------------------------------------------------------------------------

export interface ClassifyFailureInput {
  error?: string;
  exitCode?: number;
  timedOut?: boolean;
  backend?: string;
  cleanupUnconfirmed?: boolean;
  cleanupBlocked?: boolean;
  /** Optional explicit hint when the runner stream went silent without exiting. */
  streamStalled?: boolean;
  /** Optional explicit hint when the turn ended without parseable answer text. */
  emptyOutput?: boolean;
}

export interface ClassifiedFailure {
  code: FailureCode;
  category: FailureCategory;
  retryable: boolean;
  sessionPoisoned: boolean;
  userSummary: string;
  nextStep: string;
  /** Redacted single-line diagnostic excerpt for logs only (never rendered in Feishu cards). */
  rawError?: string;
  /** Suggested backoff delay (ms) when `retryable` is true. */
  retryAfterMs?: number;
}

// ---------------------------------------------------------------------------
// Sanitization helpers (never leak secrets / stack traces / CLI flags)
// ---------------------------------------------------------------------------

const MAX_RAW_ERROR_CHARS = 320;
const MAX_HANDOFF_NOTE_CHARS = 240;

/**
 * Redact common credential patterns (Bearer, Basic/Digest/Token Authorization
 * headers, API key prefixes, URL userinfo credentials, key/token/secret
 * assignments), drop JS/Python stack frames, and collapse whitespace so
 * diagnostic logs stay safe and compact.
 */
export function sanitizeRawError(raw: string): string {
  const firstLines = raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s+\S+/.test(line) && !/^\s*File\s+"[^"]+",\s+line\s+\d+/.test(line))
    .join(" ");
  const collapsed = (firstLines.trim() || raw.split(/\r?\n/)[0] || "")
    // URL embedded credentials: https://user:pass@host -> https://[REDACTED]@host
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@")
    // Authorization headers with scheme (Bearer, Basic, Digest, Token, ApiKey)
    .replace(
      /\b(Authorization\s*[:=]\s*)(?:Bearer|Basic|Digest|Token|ApiKey)\s+\S+/gi,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, "Bearer [REDACTED]")
    .replace(
      /\bBasic\s+(?:[A-Za-z0-9+/]{4,}={1,2}|(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{8,})\b/g,
      "Basic [REDACTED]",
    )
    .replace(/\b(?:sk|pk|rk|ghp|gho|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_\-]{10,}\b/g, "[REDACTED_KEY]")
    .replace(
      /\b([a-z0-9_-]*(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2/gi,
      "$1[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= MAX_RAW_ERROR_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_RAW_ERROR_CHARS - 1)}…`;
}

/**
 * Extract a concise string message from an unknown thrown value.
 */
export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || err.name;
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec["message"] === "string" && rec["message"].trim()) return rec["message"];
    if (typeof rec["error"] === "string" && rec["error"].trim()) return rec["error"];
  }
  return String(err ?? "");
}

function sanitizeCardNote(raw: string): string {
  const cleaned = sanitizeRawError(raw)
    // Strip CLI long flags
    .replace(/(?:^|\s)--[a-z0-9][a-z0-9-]*(?:=\S+)?/gi, " ")
    // Strip Windows absolute paths (e.g. C:\Users\...)
    .replace(/(^|[\s"'`([{:;])[A-Za-z]:\\[^\s"'`)\]},;]+/g, "$1[path]")
    // Strip Unix local filesystem paths (/Users/..., /home/..., ~/...) while preserving URLs
    .replace(
      /(^|[\s"'`([{:;])(?:~\/|\/(?:Users|home|private|var|tmp|etc|opt|root|usr|srv|Volumes|mnt|Library)\/)[^\s"'`)\]},;]+/g,
      "$1[path]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_HANDOFF_NOTE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_HANDOFF_NOTE_CHARS - 1)}…`;
}

function hasHttpStatus(text: string, codePattern: string): boolean {
  const noUnit =
    "(?!\\s*(?:ms|s|sec|secs|seconds?|min|mins|minutes?|bytes?|kb|mb|gb|tokens?|chars?|lines?|cols?|columns?|items?|files?|retries|attempts)\\b)";
  const anchored = new RegExp(
    `(?:` +
      `\\bHTTP(?:/\\d(?:\\.\\d)?)?\\s*[:\\s]?\\s*(?:${codePattern})\\b${noUnit}` +
      `|\\b(?:http[_ -]?status|status[_ -]?code|statuscode|status|error[_ -]?code|err[_ -]?code)\\s*[:=\\s]\\s*(?:${codePattern})\\b${noUnit}` +
      `|\\b(?:returned|received|got|failed\\s+with|responded\\s+with)\\s+HTTP\\s+(?:${codePattern})\\b${noUnit}` +
      `|\\[(?:HTTP\\s*)?(?:${codePattern})\\]` +
      `|\\(HTTP\\s*(?:${codePattern})\\)` +
      `|\\b(?:${codePattern})\\s+(?:Too\\s+Many\\s+Requests|Unauthorized|Forbidden|Internal\\s+Server\\s+Error|Bad\\s+Gateway|Service\\s+Unavailable|Gateway\\s+Timeout|Overloaded|Rate\\s+Limit|Payload\\s+Too\\s+Large)\\b` +
      `|^\\s*(?:${codePattern})\\s*$` +
    `)`,
    "i",
  );
  return anchored.test(text);
}

function parseRetryAfterMs(text: string, fallbackMs: number): number {
  const secMatch =
    /(?:retry[- ]after|try again in|wait|after)\s*(?:about\s*)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds|秒)/i.exec(
      text,
    );
  if (secMatch) {
    const secs = Number(secMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(Math.max(Math.round(secs * 1_000), 1_000), 60_000);
    }
  }
  const msMatch = /(?:retry[- ]after|try again in)\s*(\d+)\s*ms\b/i.exec(text);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(Math.max(Math.round(ms), 500), 60_000);
    }
  }
  return fallbackMs;
}

// ---------------------------------------------------------------------------
// Classification pattern tables
// ---------------------------------------------------------------------------

function isTransientStartupAuthError(text: string): boolean {
  return (
    /authentication failed or timed out/i.test(text) ||
    /startup\s+auth(?:entication)?\s+(?:failed or\s+)?timed?\s*out/i.test(text) ||
    /auth(?:entication)?\s+handshake\s+timed?\s*out/i.test(text) ||
    /token\s+refresh\s+timed?\s*out/i.test(text)
  );
}

function isInvalidSessionError(text: string): boolean {
  return (
    /no conversation found/i.test(text) ||
    (/thread\/resume failed/i.test(text) && /no rollout found/i.test(text)) ||
    /\binvalid[_ -]?session(?:\s*id)?\b/i.test(text) ||
    /\b(?:session|conversation|thread)(?:\s+["'`]?[A-Za-z0-9_.:/-]{1,128}["'`]?)?\s+(?:is\s+)?(?:not found|does not exist|expired|corrupt(?:ed)?|invalid)\b/i.test(
      text,
    ) ||
    /\binvalid\s+(?:thread|conversation)(?:\s*id)?\b/i.test(text) ||
    /\bcannot resume (?:session|thread|conversation)\b/i.test(text) ||
    /\brollout\b.*\bcorrupt(?:ed)?\b/i.test(text) ||
    /会话已失效|会话不存在|无法恢复会话/.test(text)
  );
}

function isCleanupBlockedError(text: string): boolean {
  return (
    /\bcleanup[_ -]?blocked\b/i.test(text) ||
    /blocked by unconfirmed cleanup/i.test(text) ||
    /上一个\s*runner\s*进程尚未确认退出/.test(text) ||
    /为避免同一\s*session\s*出现两个写者/.test(text) ||
    /did not release the old session writer/i.test(text) ||
    /previous\s+(?:runner|process)\s+(?:has not|not yet)\s+(?:confirmed\s+)?exit/i.test(text) ||
    /refusing (?:overlapping|new) run on dirty workspace/i.test(text)
  );
}

function isCleanupUnconfirmedError(text: string): boolean {
  return (
    /\bcleanup[_ -]?unconfirmed\b/i.test(text) ||
    /unconfirmed\s+(?:process\s+)?(?:exit|cleanup)/i.test(text) ||
    /could not confirm (?:process|child) exit/i.test(text) ||
    /still alive after (?:sigkill|kill|shutdown)/i.test(text) ||
    /exit[- ]stall.*unconfirmed/i.test(text) ||
    /进程退出未确认|未确认进程退出|清理未确认/.test(text)
  );
}

function isMissingExecutableError(text: string, exitCode?: number): boolean {
  if (exitCode === 127) return true;
  return (
    /\bspawn\s+\S+\s+ENOENT\b/i.test(text) ||
    /\bENOENT\b.*\b(?:spawn|exec|binary|executable|cli)\b/i.test(text) ||
    /\bcommand not found\b/i.test(text) ||
    /is not recognized as an internal or external command/i.test(text) ||
    /\b(?:executable|binary|cli)\s+not found\b/i.test(text) ||
    /cannot find (?:executable|binary|command)/i.test(text) ||
    /找不到可执行文件|未安装.*CLI/i.test(text)
  );
}

function isVersionUnsupportedError(text: string): boolean {
  return (
    /\bunsupported\s+(?:cli\s+|runtime\s+)?version\b/i.test(text) ||
    /\bminimum\s+(?:required\s+)?version\b/i.test(text) ||
    /\bversion\s+[\w.-]+\s+is\s+(?:not supported|too old|unsupported)\b/i.test(text) ||
    /\b(?:cli|runtime)\s+version\b.*\b(?:too old|unsupported|upgrade)\b/i.test(text) ||
    /\b(?:unknown|unrecognized)\s+(?:option|flag)\s+['"`]?--/i.test(text) ||
    /不支持的版本|版本过低/.test(text)
  );
}

function isRuntimeStartupTimeoutError(text: string): boolean {
  return (
    /codex runtime startup timed out/i.test(text) ||
    /codex runtime settings timed out/i.test(text) ||
    /runtime configuration verification timed out/i.test(text)
  );
}

function isRuntimeOfflineError(text: string): boolean {
  return (
    /\bruntime[_ -]?offline\b/i.test(text) ||
    /\bruntime is shutting down\b/i.test(text) ||
    /\bruntime disconnected\b/i.test(text) ||
    /\bno live child stdin\b/i.test(text) ||
    /\bapp-server disconnected\b/i.test(text) ||
    /\bverified .* process exited before admission\b/i.test(text) ||
    /\b(?:daemon|runner|worker|bridge)\s+(?:is\s+)?(?:offline|not running|stopped)\b/i.test(text) ||
    /\bspawn failures within\b/i.test(text) ||
    /\bprocess pool\b.*\b(?:closed|shutting down|unavailable)\b/i.test(text) ||
    /运行时离线|本地进程池已关闭/.test(text)
  );
}

function isMissingConfigError(text: string): boolean {
  return (
    /\bmissing[_ -]?config(?:uration)?\b/i.test(text) ||
    /runtime configuration could not be verified/i.test(text) ||
    /set an explicit .* model and reasoning effort/i.test(text) ||
    /bot configuration not found/i.test(text) ||
    /model\/effort configuration is invalid/i.test(text) ||
    /cannot read .* config\.toml/i.test(text) ||
    /requires workspace path conventions/i.test(text) ||
    /\bno\s+(?:model|provider|api[_ ]?key)\s+configured\b/i.test(text) ||
    /\b(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|MISTRAL|DEEPSEEK|OPENROUTER)_API_KEY\b.*\b(?:not set|missing|required)\b/i.test(text) ||
    /未配置模型|缺少必要配置|配置缺失|配置无效/.test(text)
  );
}

function isQuotaLimitError(text: string): boolean {
  return (
    /\binsufficient[_ ]?quota\b/i.test(text) ||
    /\bquota[_ ]?(?:exceeded|limit|exhausted|depleted)\b/i.test(text) ||
    /exceeded your current quota/i.test(text) ||
    /\bout of quota\b/i.test(text) ||
    /\b(?:usage|weekly|daily|monthly|spend|plan|credit|billing)\s+limit\b/i.test(text) ||
    /\b(?:usage|budget|spend)[_ -]?limit[_ -]?exceeded\b/i.test(text) ||
    /\b(?:usageLimitExceeded|sessionBudgetExceeded|(?:apiKey|project|organization|gateway)SpendLimitExceeded)\b/i.test(
      text,
    ) ||
    /\bcredits?\s+(?:exhausted|depleted|insufficient|expired)\b/i.test(text) ||
    /\bcredit balance\b.*\b(?:too low|zero|empty|insufficient)\b/i.test(text) ||
    /\bhard limit reached\b/i.test(text) ||
    /you(?:'ve| have)\s+(?:hit|reached)\s+your\b.*\blimit\b/i.test(text) ||
    /\bbilling\b.*\b(?:disabled|inactive|required|limit|not active)\b/i.test(text) ||
    (/resource_exhausted/i.test(text) && /\bquota\b/i.test(text)) ||
    /额度已用尽|配额不足|配额已满|余额不足|账单异常/.test(text)
  );
}

function isCapacityOrRateLimitError(text: string): boolean {
  return (
    hasHttpStatus(text, "429|529") ||
    /\btoo many requests\b/i.test(text) ||
    /\brate[_ -]?limit(?:ed|s|[_ -]?exceeded)?\b/i.test(text) ||
    /\b(?:server[_ -]?)?overloaded(?:_error)?\b/i.test(text) ||
    /\b(?:serverOverloaded|rateLimitExceeded|policyCapacityUnavailable|flexUnavailable)\b/i.test(text) ||
    /\bmodel_capacity_exhausted\b/i.test(text) ||
    /\bresource_exhausted\b/i.test(text) ||
    /\bat capacity\b/i.test(text) ||
    /\bcapacity\b.*\b(?:exhausted|limit|unavailable|full|exceeded)\b/i.test(text) ||
    /\bhigh demand\b/i.test(text) ||
    /\bthrottl(?:ed|ing)\b/i.test(text) ||
    /\bconcurrency limit\b/i.test(text) ||
    /\bserver is busy\b/i.test(text) ||
    /触发限流|请求过于频繁|容量不足|服务繁忙/.test(text)
  );
}

function isLocationUnsupportedError(text: string): boolean {
  return (
    /user location is not supported/i.test(text) ||
    /not available in your (?:location|country|region)/i.test(text) ||
    /\b(?:country|region|location)\s+(?:is\s+)?not\s+supported\b/i.test(text) ||
    /\bunsupported\s+(?:country|region|location)\b/i.test(text) ||
    /地区不受支持|当前地区不可用|出口地区受限/.test(text)
  );
}

function isPersistentAuthError(text: string): boolean {
  return (
    hasHttpStatus(text, "401|403") ||
    /\bunauthorized\b/i.test(text) ||
    /\bforbidden\b/i.test(text) ||
    /\bauthentication[_ ]?(?:error|failed|required|invalid)\b/i.test(text) ||
    /\binvalid[_ ]?(?:api[_ ]?key|token|credentials?|oauth|auth)\b/i.test(text) ||
    /\bexpired\s+(?:token|credentials?|oauth|login|api[_ ]?key)\b/i.test(text) ||
    /\b(?:not logged in|login is missing or invalid|no supported local login|unsupported login)\b/i.test(text) ||
    /\bauthentication mode differs\b/i.test(text) ||
    /\baccount differs from the selected subscription\b/i.test(text) ||
    /\bpermission[_ ]?denied\b/i.test(text) ||
    /\baccess[_ ]?denied\b/i.test(text) ||
    /cannot read .* auth\.json/i.test(text) ||
    /鉴权失败|未登录|登录态失效|无访问权限|凭证无效/.test(text)
  );
}

function isContextOverflowError(text: string): boolean {
  return (
    /\bcontext[_ -]?length[_ -]?exceeded\b/i.test(text) ||
    /\bcontext[_ -]?window[_ -]?exceeded\b/i.test(text) ||
    /\bcontextWindowExceeded\b/i.test(text) ||
    /\bmaximum context length\b/i.test(text) ||
    /\bcontext[_ -]?overflow\b/i.test(text) ||
    /\bcontext window\b.*\b(?:exceeded|full|limit|overflow)\b/i.test(text) ||
    /\b(?:prompt|input|request|message)\s+is\s+too\s+long\b/i.test(text) ||
    /\btoo many tokens\b/i.test(text) ||
    /\b(?:max_)?tokens?[_ -]?limit\b.*\b(?:exceeded|reached)\b/i.test(text) ||
    /\bexceeds\s+(?:the\s+)?(?:maximum|model)\s+(?:number of tokens|context)\b/i.test(text) ||
    /\b(?:payload|request)\s+too\s+large\b/i.test(text) ||
    hasHttpStatus(text, "413") ||
    /上下文过长|上下文超出|上下文窗口已满|token\s*超限/i.test(text)
  );
}

function isContentFilterError(text: string): boolean {
  return (
    /\bcontent[_ -]?filter(?:ed)?\b/i.test(text) ||
    /\bsafety[_ -]?filter\b/i.test(text) ||
    /\bblocked by safety\b/i.test(text) ||
    /\bcontent_policy_violation\b/i.test(text) ||
    /\b(?:usage|safety|content)\s+policy\s+violation\b/i.test(text) ||
    /\b(?:misalignmentPolicyViolation|cyberPolicy|bioPolicy|inferenceHookDenied)\b/i.test(text) ||
    /\bprohibited_content\b/i.test(text) ||
    /\brecitation\b.*\bblocked\b/i.test(text) ||
    /\brefused due to safety\b/i.test(text) ||
    /\bmoderation\s+block\b/i.test(text) ||
    /安全策略拦截|内容审核|敏感内容拦截/.test(text)
  );
}

function isModelUnavailableError(text: string): boolean {
  return (
    /\bmodel[_ -]?not[_ -]?found\b/i.test(text) ||
    /\bmodelNotFound\b/i.test(text) ||
    /\bmodel\b.*\b(?:does not exist|not available|unavailable|not found|deprecated|unsupported)\b/i.test(text) ||
    /\b(?:unknown|invalid|unsupported|no such|deprecated)\s+model\b/i.test(text) ||
    /模型不存在|模型不可用|不支持该模型/.test(text)
  );
}

function isProviderServerError(text: string): boolean {
  return (
    hasHttpStatus(text, "50[0234]") ||
    /\binternal server error\b/i.test(text) ||
    /\binternalServerError\b/i.test(text) ||
    /\bbad gateway\b/i.test(text) ||
    /\bservice unavailable\b/i.test(text) ||
    /\bgateway timeout\b/i.test(text) ||
    /\bapi_error\b/i.test(text) ||
    /\bserver_error\b/i.test(text) ||
    /\bupstream\s+(?:error|failure|5xx)\b/i.test(text) ||
    /\binternal error encountered\b/i.test(text) ||
    /an error occurred on the server/i.test(text) ||
    /服务端异常|上游服务异常|网关超时/.test(text)
  );
}

function isProviderNetworkError(text: string): boolean {
  return (
    /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b/i.test(text) ||
    /\b(?:httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts)\b/i.test(
      text,
    ) ||
    /\bsocket hang up\b/i.test(text) ||
    /\bnetwork\s+(?:error|issue|failure|timeout|disconnect)\b/i.test(text) ||
    /\bfetch failed\b/i.test(text) ||
    /\b(?:tls|ssl)\b.*\b(?:error|handshake|timeout|expired|failed)\b/i.test(text) ||
    /\bconnection\s+(?:reset|refused|closed|aborted|dropped|timed out)\b/i.test(text) ||
    /\bstream\s+(?:was\s+)?interrupted\b/i.test(text) ||
    /\bunexpected\s+eof\b/i.test(text) ||
    /\beligibility check failed\b.*(?:\beof\b|timeout|timed?\s*out|reset|refused|closed|broken pipe|handshake|network)/i.test(
      text,
    ) ||
    /(?:Post|Get|Head|Put|Delete)\s+"https?:\/\/[^"]+"\s*:\s*EOF\b/i.test(text) ||
    /\bpremature\s+close\b/i.test(text) ||
    /\bdns\s+lookup\s+failed\b/i.test(text) ||
    /\bproxy\s+(?:error|connection|timeout)\b/i.test(text) ||
    /网络连接异常|网络波动|连接中断/.test(text)
  );
}

function isStreamStalledError(text: string): boolean {
  return (
    /\bstream[_ -]?stalled\b/i.test(text) ||
    /\bidle[_ -]?timeout\b/i.test(text) ||
    /\bidle\s+watchdog\b/i.test(text) ||
    /\bno output for\b/i.test(text) ||
    /\bstdout\s+silent\b/i.test(text) ||
    /\bstalled\s+without\b/i.test(text) ||
    /流式输出卡住|挂起超时|长时间无响应/.test(text)
  );
}

function isAgentTimeoutError(text: string): boolean {
  return (
    /\bagent[_ -]?timeout\b/i.test(text) ||
    /\btimed?\s*out\b/i.test(text) ||
    /\bdeadline exceeded\b/i.test(text) ||
    /\bbudget exhausted\b/i.test(text) ||
    /\bexecution timeout\b/i.test(text) ||
    /执行超时|运行超时|处理超时/.test(text)
  );
}

function isEmptyOrUnparseableError(text: string): boolean {
  return (
    /\bempty[_ -]?or[_ -]?unparseable[_ -]?output\b/i.test(text) ||
    /\bempty\s+(?:output|response)\b/i.test(text) ||
    /\bno\s+output\b/i.test(text) ||
    /没有产出正文/.test(text) ||
    /model produced invalid output/i.test(text) ||
    /\bunparseable\b/i.test(text) ||
    /\b(?:invalid|malformed)\s+json\b/i.test(text) ||
    /\bunexpected\s+(?:end|token)\b.*\bjson\b/i.test(text) ||
    /\bfailed to parse\b.*\b(?:output|response|stream|json)\b/i.test(text) ||
    /输出为空|无法解析输出/.test(text)
  );
}

function isProcessFailureError(text: string, exitCode?: number): boolean {
  if (typeof exitCode === "number" && exitCode !== 0) return true;
  return (
    /\bprocess[_ -]?failure\b/i.test(text) ||
    /\bexited with code\b/i.test(text) ||
    /\bnon-zero exit\b/i.test(text) ||
    /\bkilled by signal\b/i.test(text) ||
    /\b(?:SIGKILL|SIGTERM|SIGSEGV|SIGABRT|SIGBUS)\b/.test(text) ||
    /\b(?:subprocess|child process)\b.*\b(?:failed|crashed|exited|died)\b/i.test(text) ||
    /\bspawn\s+\S+\s+failed\b/i.test(text) ||
    /进程异常退出|子进程崩溃/.test(text)
  );
}

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

function makeResult(
  code: FailureCode,
  opts: {
    retryable: boolean;
    sessionPoisoned?: boolean;
    userSummary: string;
    nextStep: string;
    rawError?: string;
    retryAfterMs?: number;
  },
): ClassifiedFailure {
  return {
    code,
    category: categoryForFailureCode(code),
    retryable: opts.retryable,
    sessionPoisoned: opts.sessionPoisoned ?? false,
    userSummary: opts.userSummary,
    nextStep: opts.nextStep,
    ...(opts.rawError ? { rawError: opts.rawError } : {}),
    ...(opts.retryAfterMs !== undefined ? { retryAfterMs: opts.retryAfterMs } : {}),
  };
}

export function classifyFailure(input: ClassifyFailureInput): ClassifiedFailure {
  const raw = typeof input.error === "string" ? input.error : "";
  const sanitizedRaw = raw.trim() ? sanitizeRawError(raw) : undefined;
  const backendLabel = input.backend?.trim() ? `（${input.backend.trim()}）` : "";

  // 1. Explicit structural flags (highest precedence)
  if (input.cleanupBlocked) {
    return makeResult("cleanup_blocked", {
      retryable: false,
      userSummary: "上一轮执行进程的退出清理尚未确认完成，为保护当前工作区和会话一致性，本轮未启动。",
      nextStep: "请等待上一进程完全退出后再重发消息；确认无残留任务时也可在本话题发送 /stop 解除清理锁，或联系运维核查宿主机进程。",
      rawError: sanitizedRaw,
    });
  }

  if (input.cleanupUnconfirmed) {
    return makeResult("cleanup_unconfirmed", {
      retryable: false,
      userSummary: "本轮结束时未能确认底层 Agent 进程已彻底退出，工作区已自动加锁防止并发写入。",
      nextStep: "系统不会自动重试。请等待宿主机确认进程回收，或联系运维核查残留进程并解除锁定后再继续。",
      rawError: sanitizedRaw,
    });
  }

  if (input.streamStalled) {
    return makeResult("stream_stalled", {
      retryable: false,
      userSummary: "Agent 执行过程长时间没有新输出，本轮已中止。",
      nextStep: "请先查看话题或工作区中是否已有部分变更，再决定重发请求或拆分更小的任务步骤。",
      rawError: sanitizedRaw,
    });
  }

  if (input.timedOut) {
    return makeResult("agent_timeout", {
      retryable: false,
      userSummary: "本轮处理超过单轮时间上限，已停止执行。",
      nextStep: "请将任务拆分为更小的阶段后重新发起，或由管理员按需调整超时配置。",
      rawError: sanitizedRaw,
    });
  }

  if (input.emptyOutput) {
    return makeResult("empty_or_unparseable_output", {
      retryable: false,
      userSummary: "Agent 运行结束，但未返回可展示的有效回复内容。",
      nextStep: "请重新发送一次具体指令；若持续出现，请运维检查宿主机对应后端日志。",
      rawError: sanitizedRaw,
    });
  }

  // 2. Cleanup / concurrency errors in message text
  if (raw && isCleanupBlockedError(raw)) {
    return makeResult("cleanup_blocked", {
      retryable: false,
      userSummary: "上一轮执行进程的退出清理尚未确认完成，为保护当前工作区和会话一致性，本轮未启动。",
      nextStep: "请等待上一进程完全退出后再重发消息；确认无残留任务时也可在本话题发送 /stop 解除清理锁，或联系运维核查宿主机进程。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isCleanupUnconfirmedError(raw)) {
    return makeResult("cleanup_unconfirmed", {
      retryable: false,
      userSummary: "本轮结束时未能确认底层 Agent 进程已彻底退出，工作区已自动加锁防止并发写入。",
      nextStep: "系统不会自动重试。请等待进程回收确认，或联系运维检查宿主机残留进程后再继续。",
      rawError: sanitizedRaw,
    });
  }

  // 3. Explicit invalid/corrupted session -> poisoned session (must NOT silently drop history)
  if (raw && isInvalidSessionError(raw)) {
    return makeResult("process_failure", {
      retryable: false,
      sessionPoisoned: true,
      userSummary: `当前话题绑定的底层会话${backendLabel}已失效或损坏，无法继续续聊。`,
      nextStep: "为避免静默丢失历史上下文，请另开新话题继续，或显式确认重建会话后再发送指令。",
      rawError: sanitizedRaw,
    });
  }

  // 4. Context overflow -> poisoned session, never auto-retry
  if (raw && isContextOverflowError(raw)) {
    return makeResult("context_overflow", {
      retryable: false,
      sessionPoisoned: true,
      userSummary: "当前话题累计上下文长度已超出模型处理上限。",
      nextStep: "为避免静默丢弃历史记录，建议整理关键结论后另开新话题继续，或显式确认精简上下文后重建会话。",
      rawError: sanitizedRaw,
    });
  }

  // 5. Missing config (checked before generic ENOENT / auth)
  if (raw && isMissingConfigError(raw)) {
    return makeResult("missing_config", {
      retryable: false,
      userSummary: `Agent 运行配置${backendLabel}不完整或无效，本轮无法启动。`,
      nextStep: "请联系管理员检查该机器人的模型、配置项或环境变量设置后再试。",
      rawError: sanitizedRaw,
    });
  }

  // 6. Platform executable / version / offline checks
  if (isMissingExecutableError(raw, input.exitCode)) {
    return makeResult("runtime_missing_executable", {
      retryable: false,
      userSummary: `宿主机未找到所需的 Agent CLI 可执行程序${backendLabel}。`,
      nextStep: "请联系运维检查宿主机是否正确安装对应 CLI 并已加入服务 PATH。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isVersionUnsupportedError(raw)) {
    return makeResult("runtime_version_unsupported", {
      retryable: false,
      userSummary: `宿主机上的 Agent CLI 版本${backendLabel}不兼容当前协议参数。`,
      nextStep: "请联系运维升级宿主机上的对应 CLI 到受支持版本后重试。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isRuntimeStartupTimeoutError(raw)) {
    return makeResult("runtime_offline", {
      retryable: true,
      retryAfterMs: 3_000,
      userSummary: `本地 Agent 运行时${backendLabel}冷启动或就绪检查超时（可能受宿主机短时高负载影响），本轮未启动。`,
      nextStep: "属于临时启动慢超时，请稍候片刻重试；若反复出现，请联系运维检查宿主机负载或日志。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isRuntimeOfflineError(raw)) {
    return makeResult("runtime_offline", {
      retryable: false,
      userSummary: `本地 Agent 运行时${backendLabel}当前处于离线、关闭或重启过渡状态。`,
      nextStep: "请稍候片刻再试；若持续出现，请联系运维检查宿主机 bridge 与后端进程状态。",
      rawError: sanitizedRaw,
    });
  }

  // 7. Provider quota limit (MUST precede rate limit & generic auth)
  if (raw && isQuotaLimitError(raw)) {
    return makeResult("provider_quota_limit", {
      retryable: false,
      userSummary: `模型服务${backendLabel}当前订阅配额或账单额度已用尽，本轮无法执行。`,
      nextStep: "系统不会自动重试。请等待配额周期重置，或联系管理员切换账号/模型后再发起。",
      rawError: sanitizedRaw,
    });
  }

  // 8. Transient startup auth timeout (explicitly retryable transient fault)
  if (raw && isTransientStartupAuthError(raw)) {
    return makeResult("provider_auth_or_access", {
      retryable: true,
      retryAfterMs: 1_500,
      userSummary: `启动阶段与模型服务${backendLabel}的鉴权握手暂时超时。`,
      nextStep: "通常为临时波动，可稍候重试；若连续多次出现，请联系运维检查宿主机本地登录态。",
      rawError: sanitizedRaw,
    });
  }

  // 9. Persistent provider auth / access / geo-restriction failure (NEVER auto-retry)
  if (raw && isLocationUnsupportedError(raw)) {
    return makeResult("provider_auth_or_access", {
      retryable: false,
      userSummary: `模型服务${backendLabel}拒绝了当前出口地区的访问请求（地区受限）。`,
      nextStep: "系统不会自动重试。请联系运维切换宿主机代理节点或核查出口地区后再重新发起。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isPersistentAuthError(raw)) {
    return makeResult("provider_auth_or_access", {
      retryable: false,
      userSummary: `模型服务${backendLabel}鉴权失败、登录态已过期或当前账号无权访问目标能力。`,
      nextStep: "系统不会自动重试。请联系管理员在宿主机重新完成对应 CLI 登录或核对权限后再试。",
      rawError: sanitizedRaw,
    });
  }

  // 10. Provider capacity / rate limit (retryable with backoff)
  if (raw && isCapacityOrRateLimitError(raw)) {
    return makeResult("provider_capacity_or_rate_limit", {
      retryable: true,
      retryAfterMs: parseRetryAfterMs(raw, 5_000),
      userSummary: `模型服务${backendLabel}当前触发限流或上游容量紧张，暂时无法响应。`,
      nextStep: "请等待几秒后重试，或错峰发起请求。",
      rawError: sanitizedRaw,
    });
  }

  // 11. Provider content filter (NEVER auto-retry)
  if (raw && isContentFilterError(raw)) {
    return makeResult("provider_content_filter", {
      retryable: false,
      userSummary: "本轮输入或输出触发了模型服务的安全内容策略限制。",
      nextStep: "请调整表述方式或移除敏感片段后重新发送。",
      rawError: sanitizedRaw,
    });
  }

  // 12. Model not found / unavailable (NEVER auto-retry)
  if (raw && isModelUnavailableError(raw)) {
    return makeResult("model_not_found_or_unavailable", {
      retryable: false,
      userSummary: `当前配置的模型${backendLabel}不存在、已下线或对当前账号不可用。`,
      nextStep: "请联系管理员检查并更新机器人配置中的模型名称后再试。",
      rawError: sanitizedRaw,
    });
  }

  // 13. Provider 5xx server error (transient, retryable)
  if (raw && isProviderServerError(raw)) {
    return makeResult("provider_server_error", {
      retryable: true,
      retryAfterMs: parseRetryAfterMs(raw, 3_000),
      userSummary: `模型上游服务${backendLabel}返回临时服务端异常。`,
      nextStep: "属于上游临时故障，请稍候片刻后重试。",
      rawError: sanitizedRaw,
    });
  }

  // 14. Provider network / transport interruption (transient, retryable)
  if (raw && isProviderNetworkError(raw)) {
    return makeResult("provider_network", {
      retryable: true,
      retryAfterMs: parseRetryAfterMs(raw, 2_000),
      userSummary: `连接模型服务${backendLabel}时发生网络波动或传输中断。`,
      nextStep: "请稍候片刻后重试；若频繁出现，请联系运维检查宿主机网络与代理链路。",
      rawError: sanitizedRaw,
    });
  }

  // 15. Platform stream stall / timeout / empty output / process failure
  if (raw && isStreamStalledError(raw)) {
    return makeResult("stream_stalled", {
      retryable: false,
      userSummary: "Agent 执行过程长时间没有新输出，本轮已中止。",
      nextStep: "请先确认工作区是否已有部分变更，再决定重发请求或拆分更小的任务步骤。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isAgentTimeoutError(raw)) {
    return makeResult("agent_timeout", {
      retryable: false,
      userSummary: "本轮处理超过时间上限，已停止执行。",
      nextStep: "建议拆分为更小的任务步骤后重新发起，或由管理员按需调整超时配置。",
      rawError: sanitizedRaw,
    });
  }

  if (raw && isEmptyOrUnparseableError(raw)) {
    return makeResult("empty_or_unparseable_output", {
      retryable: false,
      userSummary: "Agent 运行结束，但输出为空或格式无法解析。",
      nextStep: "请重新发送一次具体指令；若持续出现，请联系运维查看宿主机日志。",
      rawError: sanitizedRaw,
    });
  }

  if (isProcessFailureError(raw, input.exitCode)) {
    return makeResult("process_failure", {
      retryable: false,
      userSummary: `本地 Agent 执行进程${backendLabel}异常退出，本轮未能完成。`,
      nextStep: "请稍候重新发起一次请求；若重复失败，请联系运维排查宿主机运行日志。",
      rawError: sanitizedRaw,
    });
  }

  return makeResult("unknown", {
    retryable: false,
    userSummary: `本轮执行遇到未分类异常${backendLabel}，未能顺利完成。`,
    nextStep: "请稍候重试一次；若问题持续，请联系运维结合宿主机日志进一步定位。",
    rawError: sanitizedRaw,
  });
}

// ---------------------------------------------------------------------------
// Safe Feishu card formatter
// ---------------------------------------------------------------------------

export interface FormatFailureCardOptions {
  /** Optional handoff note (e.g. "已交接给 ReviewerBot") appended safely. */
  handoffNote?: string;
}

/**
 * Render a calm, concise Chinese failure card body. Deliberately omits
 * `classified.rawError`, stack traces, CLI flags, local paths, and secrets.
 */
export function formatFailureCardBody(
  classified: ClassifiedFailure,
  opts?: FormatFailureCardOptions,
): string {
  const lines: string[] = [
    `**本轮未能完成**：${classified.userSummary}`,
    `**建议下一步**：${classified.nextStep}`,
  ];

  if (classified.sessionPoisoned && !classified.nextStep.includes("新话题") && !classified.nextStep.includes("重建会话")) {
    lines.push("**会话提示**：当前会话历史未被静默清空；如需重置上下文，请另开新话题或显式确认重建会话。");
  }

  lines.push(`错误分类：\`${classified.code}\``);

  const rawHandoff = opts?.handoffNote?.trim();
  if (rawHandoff) {
    const safeHandoff = sanitizeCardNote(rawHandoff);
    if (safeHandoff) {
      lines.push("", safeHandoff);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// UnconfirmedCleanupGuard
// ---------------------------------------------------------------------------

export interface UnconfirmedCleanupLock {
  key: string;
  botId?: string;
  sessionKey?: string;
  workspacePath?: string;
  pid?: number;
  reason: string;
  lockedAtMs: number;
}

export interface MarkUnconfirmedCleanupInput {
  key?: string;
  botId?: string;
  sessionKey?: string;
  workspacePath?: string;
  pid?: number;
  reason?: string;
}

export interface AcquireCleanupCheckInput {
  key?: string;
  botId?: string;
  sessionKey?: string;
  workspacePath?: string;
}

export interface CleanupCheckResult {
  blocked: boolean;
  lock?: UnconfirmedCleanupLock;
  failure?: ClassifiedFailure;
}

export interface ConfirmProcessExitMatcher {
  key?: string;
  pid?: number;
  botId?: string;
  sessionKey?: string;
  workspacePath?: string;
}

export interface ManualClearCleanupMatcher {
  key?: string;
  botId?: string;
  sessionKey?: string;
  workspacePath?: string;
  all?: boolean;
}

function normalizeWorkspacePath(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const normalized = path.win32.normalize(trimmed);
    return normalized.length > 3 ? normalized.replace(/[\\]+$/, "") : normalized;
  }
  const normalized = path.normalize(trimmed);
  if (normalized === "/" || normalized === "\\") return normalized;
  return normalized.replace(/[\\/]+$/, "");
}

function deriveCleanupLockKey(input: MarkUnconfirmedCleanupInput): string {
  if (input.key && input.key.trim()) return input.key.trim();
  if (input.sessionKey && input.sessionKey.trim()) {
    return `session:${input.botId?.trim() || "*"}:${input.sessionKey.trim()}`;
  }
  const normWs = normalizeWorkspacePath(input.workspacePath);
  if (normWs) {
    return `workspace:${normWs}`;
  }
  return `bot:${input.botId?.trim() || "default"}`;
}

/**
 * Lightweight per-session / per-workspace / per-bot guard that prevents
 * overlapping turns after an unconfirmed process exit (dirty workspace
 * protection). Locks are lifted ONLY by explicit `confirmProcessExit(...)`
 * or operator `manualClear(...)`.
 */
export class UnconfirmedCleanupGuard {
  readonly #locks = new Map<string, UnconfirmedCleanupLock>();
  readonly #now: () => number;

  constructor(opts?: { now?: () => number }) {
    this.#now = opts?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#locks.size;
  }

  markUnconfirmed(input: MarkUnconfirmedCleanupInput): UnconfirmedCleanupLock {
    const key = deriveCleanupLockKey(input);
    const workspacePath = normalizeWorkspacePath(input.workspacePath);
    const lock: UnconfirmedCleanupLock = {
      key,
      ...(input.botId?.trim() ? { botId: input.botId.trim() } : {}),
      ...(input.sessionKey?.trim() ? { sessionKey: input.sessionKey.trim() } : {}),
      ...(workspacePath ? { workspacePath } : {}),
      ...(typeof input.pid === "number" ? { pid: input.pid } : {}),
      reason: input.reason?.trim() || "previous runner process exit unconfirmed",
      lockedAtMs: this.#now(),
    };
    this.#locks.set(key, lock);
    return { ...lock };
  }

  checkBlocked(target: AcquireCleanupCheckInput): CleanupCheckResult {
    const targetKey = target.key?.trim();
    const targetBot = target.botId?.trim();
    const targetSession = target.sessionKey?.trim();
    const targetWorkspace = normalizeWorkspacePath(target.workspacePath);

    for (const lock of this.#locks.values()) {
      // Explicit custom lock key match
      const isKeyMatch = targetKey !== undefined && lock.key === targetKey;

      // Bot-wide lock (no narrower session/workspace scope)
      const isBotWideMatch =
        lock.botId !== undefined &&
        lock.sessionKey === undefined &&
        lock.workspacePath === undefined &&
        targetBot !== undefined &&
        lock.botId === targetBot;

      // Same session lock (respecting botId if both specify one)
      const isSessionMatch =
        lock.sessionKey !== undefined &&
        targetSession !== undefined &&
        lock.sessionKey === targetSession &&
        (!lock.botId || !targetBot || lock.botId === targetBot);

      // Same dirty workspace lock (prevents concurrent writers to the same directory)
      const isWorkspaceMatch =
        lock.workspacePath !== undefined &&
        targetWorkspace !== undefined &&
        lock.workspacePath === targetWorkspace;

      if (isKeyMatch || isBotWideMatch || isSessionMatch || isWorkspaceMatch) {
        return {
          blocked: true,
          lock: { ...lock },
          failure: classifyFailure({
            cleanupBlocked: true,
            error: lock.reason,
          }),
        };
      }
    }

    return { blocked: false };
  }

  isBlocked(target: AcquireCleanupCheckInput): boolean {
    return this.checkBlocked(target).blocked;
  }

  /**
   * Lift locks whose process exit has now been confirmed. Returns the number
   * of cleared locks. An empty matcher never clears anything.
   */
  confirmProcessExit(matcher: ConfirmProcessExitMatcher): number {
    const key = matcher.key?.trim();
    const botId = matcher.botId?.trim();
    const sessionKey = matcher.sessionKey?.trim();
    const workspacePath = normalizeWorkspacePath(matcher.workspacePath);
    const hasPid = typeof matcher.pid === "number";

    if (!key && !hasPid && !botId && !sessionKey && !workspacePath) return 0;

    let cleared = 0;
    for (const [lockKey, lock] of this.#locks.entries()) {
      if (key && lockKey !== key) continue;
      if (hasPid && lock.pid !== matcher.pid) continue;
      if (botId && lock.botId !== botId) continue;
      if (sessionKey && lock.sessionKey !== sessionKey) continue;
      if (workspacePath && lock.workspacePath !== workspacePath) continue;
      this.#locks.delete(lockKey);
      cleared += 1;
    }
    return cleared;
  }

  /**
   * Operator/manual escape hatch to lift stuck locks after host verification.
   * Returns the number of cleared locks.
   */
  manualClear(matcher?: ManualClearCleanupMatcher): number {
    if (!matcher) return 0;
    if (matcher.all) {
      const count = this.#locks.size;
      this.#locks.clear();
      return count;
    }
    return this.confirmProcessExit({
      key: matcher.key,
      botId: matcher.botId,
      sessionKey: matcher.sessionKey,
      workspacePath: matcher.workspacePath,
    });
  }

  listActiveLocks(): UnconfirmedCleanupLock[] {
    return [...this.#locks.values()]
      .sort((a, b) => a.lockedAtMs - b.lockedAtMs)
      .map((lock) => ({ ...lock }));
  }
}
