import { describe, it, expect } from "vitest";
import {
  FAILURE_CODES,
  PLATFORM_FAILURE_CODES,
  PROVIDER_FAILURE_CODES,
  UnconfirmedCleanupGuard,
  categoryForFailureCode,
  classifyFailure,
  extractErrorMessage,
  formatFailureCardBody,
  sanitizeRawError,
  type FailureCode,
} from "./failureTaxonomy.js";

describe("failureTaxonomy enum and categories", () => {
  it("contains all 19 standardized two-tier failure codes with accurate categories", () => {
    expect(PLATFORM_FAILURE_CODES).toEqual([
      "runtime_offline",
      "cleanup_unconfirmed",
      "cleanup_blocked",
      "agent_timeout",
      "runtime_missing_executable",
      "runtime_version_unsupported",
      "process_failure",
      "empty_or_unparseable_output",
      "stream_stalled",
    ]);
    expect(PROVIDER_FAILURE_CODES).toEqual([
      "provider_auth_or_access",
      "provider_quota_limit",
      "provider_capacity_or_rate_limit",
      "provider_server_error",
      "provider_network",
      "provider_content_filter",
      "model_not_found_or_unavailable",
      "context_overflow",
      "missing_config",
    ]);
    expect(FAILURE_CODES).toHaveLength(19);
    for (const c of PLATFORM_FAILURE_CODES) {
      expect(categoryForFailureCode(c)).toBe("platform");
    }
    for (const c of PROVIDER_FAILURE_CODES) {
      expect(categoryForFailureCode(c)).toBe("provider");
    }
    expect(categoryForFailureCode("unknown")).toBe("unknown");
  });
});

describe("classifyFailure — platform / process tier", () => {
  it("classifies explicit cleanup flags with highest precedence and retryable=false", () => {
    const blocked = classifyFailure({
      cleanupBlocked: true,
      error: "503 Service Unavailable",
    });
    expect(blocked).toMatchObject({
      code: "cleanup_blocked",
      category: "platform",
      retryable: false,
      sessionPoisoned: false,
    });
    expect(blocked.nextStep).toContain("/stop");

    const unconfirmed = classifyFailure({
      cleanupUnconfirmed: true,
      error: "ECONNRESET",
    });
    expect(unconfirmed).toMatchObject({
      code: "cleanup_unconfirmed",
      category: "platform",
      retryable: false,
      sessionPoisoned: false,
    });
  });

  it("classifies cleanup messages from handler/runner text", () => {
    const blockedFromText = classifyFailure({
      error:
        "上一个 runner 进程尚未确认退出，本轮未启动；为避免同一 session 出现两个写者，请等待进程退出后再发送。",
    });
    expect(blockedFromText).toMatchObject({
      code: "cleanup_blocked",
      category: "platform",
      retryable: false,
    });
    expect(blockedFromText.nextStep).toContain("/stop");

    expect(
      classifyFailure({ error: "Could not confirm process exit after SIGKILL" }),
    ).toMatchObject({
      code: "cleanup_unconfirmed",
      category: "platform",
      retryable: false,
    });
  });

  it("classifies missing executable, unsupported CLI version, and offline runtime", () => {
    expect(classifyFailure({ error: "spawn claude ENOENT", backend: "claude" })).toMatchObject({
      code: "runtime_missing_executable",
      category: "platform",
      retryable: false,
    });
    expect(classifyFailure({ exitCode: 127 })).toMatchObject({
      code: "runtime_missing_executable",
      category: "platform",
      retryable: false,
    });

    expect(
      classifyFailure({ error: "error: unknown option '--disable-slash-commands'", backend: "antigravity" }),
    ).toMatchObject({
      code: "runtime_version_unsupported",
      category: "platform",
      retryable: false,
    });

    expect(classifyFailure({ error: "Codex runtime is shutting down", backend: "codex" })).toMatchObject({
      code: "runtime_offline",
      category: "platform",
      retryable: false,
    });

    expect(
      classifyFailure({
        error: "Codex runtime startup timed out; new turn was not started. Existing turns continue.",
        backend: "codex",
      }),
    ).toMatchObject({
      code: "runtime_offline",
      category: "platform",
      retryable: true,
    });

    expect(
      classifyFailure({
        error: "Runtime configuration verification timed out; new turn was not started. Existing turns continue.",
        backend: "codex",
      }),
    ).toMatchObject({
      code: "runtime_offline",
      category: "platform",
      retryable: true,
    });

    expect(
      classifyFailure({
        error: "Runtime configuration could not be verified; new turn was not started. Existing turns continue.",
        backend: "codex",
      }),
    ).toMatchObject({
      code: "missing_config",
      category: "provider",
      retryable: false,
    });
  });

  it("classifies timeout, stream stall, empty/unparseable output, and process exit failures", () => {
    expect(classifyFailure({ timedOut: true, error: "turn exceeded budget" })).toMatchObject({
      code: "agent_timeout",
      category: "platform",
      retryable: false,
    });
    expect(classifyFailure({ error: "Execution deadline exceeded" })).toMatchObject({
      code: "agent_timeout",
      category: "platform",
      retryable: false,
    });

    expect(classifyFailure({ streamStalled: true })).toMatchObject({
      code: "stream_stalled",
      category: "platform",
      retryable: false,
    });
    expect(classifyFailure({ error: "idle watchdog triggered: no output for 180s" })).toMatchObject({
      code: "stream_stalled",
      category: "platform",
      retryable: false,
    });

    expect(classifyFailure({ emptyOutput: true })).toMatchObject({
      code: "empty_or_unparseable_output",
      category: "platform",
      retryable: false,
    });
    expect(classifyFailure({ error: "⚠ Model produced invalid output." })).toMatchObject({
      code: "empty_or_unparseable_output",
      category: "platform",
      retryable: false,
    });

    expect(classifyFailure({ exitCode: 1, error: "child exited with code 1" })).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: false,
    });
  });

  it("marks explicit invalid/ghost session errors as sessionPoisoned without auto-retry", () => {
    const claudeGhost = classifyFailure({
      error: "No conversation found with session ID: sess_old_123",
      backend: "claude",
    });
    expect(claudeGhost).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: true,
    });

    const codexGhost = classifyFailure({
      error: "codex app-server thread/resume failed: no rollout found for thread id thr_abc",
      backend: "codex",
    });
    expect(codexGhost).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: true,
    });

    const agyQuoted = classifyFailure({
      error: 'conversation "conv-123" not found',
      backend: "antigravity",
    });
    expect(agyQuoted).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: true,
    });

    const namedSession = classifyFailure({
      error: "session 'sess_1' not found",
    });
    expect(namedSession).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: true,
    });

    const namedThread = classifyFailure({
      error: "thread thr_99 does not exist",
    });
    expect(namedThread).toMatchObject({
      code: "process_failure",
      category: "platform",
      retryable: false,
      sessionPoisoned: true,
    });
  });

  it("does not misclassify arbitrary 3-digit numbers (offsets, ms, byte counts, line numbers) as HTTP status codes", () => {
    const jsonPos = classifyFailure({
      error: "Unexpected token at position 502 in JSON",
    });
    expect(jsonPos).toMatchObject({
      code: "empty_or_unparseable_output",
      category: "platform",
      retryable: false,
    });

    const msExit = classifyFailure({
      error: "process exited after 500 ms",
    });
    expect(msExit.code).not.toBe("provider_server_error");
    expect(msExit.retryable).toBe(false);

    const bytesRead = classifyFailure({
      error: "read 429 bytes from stdout before EOF",
    });
    expect(bytesRead.code).not.toBe("provider_capacity_or_rate_limit");
    expect(bytesRead.retryable).toBe(false);

    const errorMsTimeout = classifyFailure({
      error: "Error: 500 ms execution timeout",
    });
    expect(errorMsTimeout).toMatchObject({
      code: "agent_timeout",
      retryable: false,
    });

    const line401 = classifyFailure({
      error: "syntax issue at line 401 column 3",
    });
    expect(line401.code).toBe("unknown");
    expect(line401.retryable).toBe(false);

    // Anchored status forms still match accurately
    expect(classifyFailure({ error: "status: 503" }).code).toBe("provider_server_error");
    expect(classifyFailure({ error: "HTTP/2 429" }).code).toBe("provider_capacity_or_rate_limit");
    expect(classifyFailure({ error: "status_code=401" }).code).toBe("provider_auth_or_access");
    expect(classifyFailure({ error: "error_code=529" }).code).toBe("provider_capacity_or_rate_limit");
  });
});

describe("classifyFailure — provider / model tier & strict retryability", () => {
  it("distinguishes non-retryable quota exhaustion from retryable rate/capacity limits", () => {
    const quotaWith429 = classifyFailure({
      error: "HTTP 429 Too Many Requests: You exceeded your current quota, check billing details.",
    });
    expect(quotaWith429).toMatchObject({
      code: "provider_quota_limit",
      category: "provider",
      retryable: false,
      sessionPoisoned: false,
    });

    const resourceExhaustedQuota = classifyFailure({
      error: "RESOURCE_EXHAUSTED: Quota exceeded for quota metric GenerateContentRequests",
    });
    expect(resourceExhaustedQuota).toMatchObject({
      code: "provider_quota_limit",
      category: "provider",
      retryable: false,
    });

    const rateLimited = classifyFailure({
      error: "HTTP 429 rate_limit_error: Too many requests, please try again in 12s",
    });
    expect(rateLimited).toMatchObject({
      code: "provider_capacity_or_rate_limit",
      category: "provider",
      retryable: true,
      retryAfterMs: 12_000,
    });

    const capacity = classifyFailure({
      error: "MODEL_CAPACITY_EXHAUSTED: overloaded_error",
    });
    expect(capacity).toMatchObject({
      code: "provider_capacity_or_rate_limit",
      category: "provider",
      retryable: true,
    });
    expect(capacity.retryAfterMs).toBeGreaterThanOrEqual(1_000);
  });

  it("never auto-retries persistent auth errors, but marks transient startup auth timeout retryable", () => {
    const persistentCases = [
      "HTTP 401 Unauthorized: invalid_api_key",
      "HTTP 403 Forbidden: access denied",
      "Codex login is missing or invalid; new turns were not started",
      "Cannot read Codex auth.json",
      "Expired OAuth token, please re-login",
    ];
    for (const msg of persistentCases) {
      const res = classifyFailure({ error: msg });
      expect(res.code).toBe("provider_auth_or_access");
      expect(res.category).toBe("provider");
      expect(res.retryable).toBe(false);
    }

    const transientStartup = classifyFailure({
      error: "Authentication failed or timed out while initializing runtime",
      backend: "antigravity",
    });
    expect(transientStartup).toMatchObject({
      code: "provider_auth_or_access",
      category: "provider",
      retryable: true,
    });
    expect(transientStartup.retryAfterMs).toBeGreaterThan(0);
  });

  it("marks transient network and 5xx server errors as retryable", () => {
    expect(classifyFailure({ error: "HTTP 503 Service Unavailable" })).toMatchObject({
      code: "provider_server_error",
      category: "provider",
      retryable: true,
    });
    expect(classifyFailure({ error: "502 Bad Gateway from upstream" })).toMatchObject({
      code: "provider_server_error",
      category: "provider",
      retryable: true,
    });

    expect(
      classifyFailure({
        error: "There was a network issue connecting to the server, please try again.",
        backend: "antigravity",
      }),
    ).toMatchObject({
      code: "provider_network",
      category: "provider",
      retryable: true,
    });
    expect(classifyFailure({ error: "read ECONNRESET socket hang up" })).toMatchObject({
      code: "provider_network",
      category: "provider",
      retryable: true,
    });
    expect(
      classifyFailure({
        error:
          'agy exited with code 1: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
        backend: "antigravity",
      }),
    ).toMatchObject({
      code: "provider_network",
      category: "provider",
      retryable: true,
    });
  });

  it("classifies Antigravity/provider geo-restriction errors as non-retryable provider_auth_or_access instead of process_failure", () => {
    const geo = classifyFailure({
      error:
        'agy exited with code 3: This feature is not available in your location.\nAGY_ERROR: {"short_error":"FAILED_PRECONDITION (code 400): User location is not supported for the API use.","error_code":400}',
      backend: "antigravity",
    });
    expect(geo).toMatchObject({
      code: "provider_auth_or_access",
      category: "provider",
      retryable: false,
      sessionPoisoned: false,
    });
    expect(geo.userSummary).toContain("地区受限");
    expect(geo.nextStep).toContain("代理节点");
    expect(classifyFailure({ error: "The stream was interrupted." })).toMatchObject({
      code: "provider_network",
      category: "provider",
      retryable: true,
    });
  });

  it("never auto-retries content filter, context overflow, model unavailable, or missing config", () => {
    const contentFilter = classifyFailure({
      error: "Request blocked by safety filter (content_policy_violation)",
    });
    expect(contentFilter).toMatchObject({
      code: "provider_content_filter",
      category: "provider",
      retryable: false,
      sessionPoisoned: false,
    });

    const overflow = classifyFailure({
      error: "context_length_exceeded: maximum context length is 200000 tokens",
    });
    expect(overflow).toMatchObject({
      code: "context_overflow",
      category: "provider",
      retryable: false,
      sessionPoisoned: true,
    });

    const modelMissing = classifyFailure({
      error: "model_not_found: The model `demo-model-99` does not exist",
    });
    expect(modelMissing).toMatchObject({
      code: "model_not_found_or_unavailable",
      category: "provider",
      retryable: false,
    });

    const missingConfig = classifyFailure({
      error: "Set an explicit Codex model and reasoning effort before starting turns",
      backend: "codex",
    });
    expect(missingConfig).toMatchObject({
      code: "missing_config",
      category: "provider",
      retryable: false,
    });
  });

  it("falls back to unknown cleanly for unrecognized errors", () => {
    const res = classifyFailure({ error: "something completely unexpected happened" });
    expect(res).toMatchObject({
      code: "unknown",
      category: "unknown",
      retryable: false,
      sessionPoisoned: false,
    });
  });

  it("enforces the never-auto-retry invariant across all forbidden codes", () => {
    const neverRetryInputs: Array<{ code: FailureCode; input: Parameters<typeof classifyFailure>[0] }> = [
      { code: "provider_quota_limit", input: { error: "insufficient_quota" } },
      { code: "provider_auth_or_access", input: { error: "401 unauthorized" } },
      { code: "provider_content_filter", input: { error: "content_filter triggered" } },
      { code: "context_overflow", input: { error: "prompt is too long" } },
      { code: "missing_config", input: { error: "missing_config: no model configured" } },
      { code: "runtime_missing_executable", input: { error: "spawn agy ENOENT" } },
      { code: "cleanup_unconfirmed", input: { cleanupUnconfirmed: true } },
      { code: "cleanup_blocked", input: { cleanupBlocked: true } },
    ];
    for (const { code, input } of neverRetryInputs) {
      const classified = classifyFailure(input);
      expect(classified.code).toBe(code);
      expect(classified.retryable).toBe(false);
    }
  });
});

describe("formatFailureCardBody & sanitization", () => {
  it("renders calm Chinese summary and next step without leaking stack traces, CLI flags, or secrets", () => {
    const rawWithSecrets = [
      "Error: 401 Unauthorized calling claude --output-format stream-json --dangerously-skip-permissions",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload.sig123456",
      "api_key=sk-testsecretkey1234567890abcdef",
      "    at runTurn (/Users/example/src/bridge/handler.ts:4143:15)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");

    const classified = classifyFailure({ error: rawWithSecrets, backend: "claude" });
    expect(classified.rawError).not.toContain("supersecretpayload");
    expect(classified.rawError).not.toContain("sk-testsecretkey");
    expect(classified.rawError).not.toContain("at runTurn");

    const body = formatFailureCardBody(classified, {
      handoffNote: "已交接给 ReviewerBot",
    });
    expect(body).toContain("本轮未能完成");
    expect(body).toContain("建议下一步");
    expect(body).toContain("`provider_auth_or_access`");
    expect(body).toContain("已交接给 ReviewerBot");
    expect(body).not.toContain("supersecretpayload");
    expect(body).not.toContain("sk-testsecretkey");
    expect(body).not.toContain("--output-format");
    expect(body).not.toContain("--dangerously-skip-permissions");
    expect(body).not.toContain("at runTurn");
    expect(body).not.toContain("/Users/example/");
  });

  it("strips accidental secrets, Basic auth, URL credentials, CLI flags, and local paths from cards/rawError", () => {
    const classified = classifyFailure({ error: "context_length_exceeded" });
    const body = formatFailureCardBody(classified, {
      handoffNote:
        "已交接给 PeerBot --verbose Authorization: Basic dXNlcjpwYXNz " +
        "https://alice:s3cr3t@example.com/repo.git /Users/alice/work/file.ts " +
        "/home/bob/app.log ~/private/key.pem C:\\Users\\alice\\repo\\main.ts",
    });
    expect(body).toContain("新话题");
    expect(body).toContain("已交接给 PeerBot");
    expect(body).not.toContain("--verbose");
    expect(body).not.toContain("dXNlcjpwYXNz");
    expect(body).not.toContain("alice:s3cr3t");
    expect(body).not.toContain("/Users/alice/");
    expect(body).not.toContain("/home/bob/");
    expect(body).not.toContain("~/private/");
    expect(body).not.toContain("C:\\Users\\alice");

    expect(sanitizeRawError("token=my_secret_value_12345")).toContain("[REDACTED]");
    expect(sanitizeRawError("app_secret=supersecret123456")).not.toContain("supersecret123456");
    expect(sanitizeRawError("access_token: tok_xyz987654321")).not.toContain("tok_xyz987654321");
    expect(sanitizeRawError("Authorization: Basic dXNlcjpwYXNz")).not.toContain("dXNlcjpwYXNz");
    expect(sanitizeRawError("failed fetching https://user:pass123@git.example.com/a/b")).toContain(
      "https://[REDACTED]@git.example.com/a/b",
    );
    expect(extractErrorMessage(new Error("boom"))).toBe("boom");
    expect(extractErrorMessage({ message: "obj-err" })).toBe("obj-err");
  });
});

describe("UnconfirmedCleanupGuard", () => {
  it("blocks overlapping runs on the same session or dirty workspace, without cross-blocking unrelated sessions", () => {
    let nowMs = 1_000;
    const guard = new UnconfirmedCleanupGuard({ now: () => nowMs });

    const lock = guard.markUnconfirmed({
      botId: "bot-a",
      sessionKey: "om_thread_1",
      workspacePath: "/tmp/ws/session-1",
      pid: 4242,
      reason: "child 4242 still alive after kill",
    });
    expect(lock.lockedAtMs).toBe(1_000);
    expect(guard.size).toBe(1);

    // Same session blocked
    const sameSession = guard.checkBlocked({ botId: "bot-a", sessionKey: "om_thread_1" });
    expect(sameSession.blocked).toBe(true);
    expect(sameSession.failure?.code).toBe("cleanup_blocked");
    expect(sameSession.failure?.retryable).toBe(false);

    // Different session pointing at the SAME dirty workspace is also blocked
    const sameWorkspace = guard.checkBlocked({
      botId: "bot-a",
      sessionKey: "om_thread_other",
      workspacePath: "/tmp/ws/session-1",
    });
    expect(sameWorkspace.blocked).toBe(true);

    // Unrelated session & workspace is NOT blocked
    expect(
      guard.isBlocked({
        botId: "bot-a",
        sessionKey: "om_thread_2",
        workspacePath: "/tmp/ws/session-2",
      }),
    ).toBe(false);

    // Unmatched PID confirmation does not lift the lock
    expect(guard.confirmProcessExit({ pid: 9999 })).toBe(0);
    expect(guard.isBlocked({ botId: "bot-a", sessionKey: "om_thread_1" })).toBe(true);

    // Empty matcher never clears anything
    expect(guard.confirmProcessExit({})).toBe(0);
    expect(guard.manualClear()).toBe(0);

    // Matching PID confirmation lifts the lock cleanly
    expect(guard.confirmProcessExit({ pid: 4242 })).toBe(1);
    expect(guard.size).toBe(0);
    expect(guard.isBlocked({ botId: "bot-a", sessionKey: "om_thread_1" })).toBe(false);
  });

  it("supports bot-wide locks and manual operator clear", () => {
    const guard = new UnconfirmedCleanupGuard({ now: () => 5_000 });
    guard.markUnconfirmed({ botId: "bot-b", reason: "pool teardown unconfirmed" });

    expect(guard.isBlocked({ botId: "bot-b", sessionKey: "om_any" })).toBe(true);
    expect(guard.isBlocked({ botId: "bot-c", sessionKey: "om_any" })).toBe(false);
    expect(guard.listActiveLocks()).toHaveLength(1);

    expect(guard.manualClear({ botId: "bot-b" })).toBe(1);
    expect(guard.isBlocked({ botId: "bot-b", sessionKey: "om_any" })).toBe(false);

    guard.markUnconfirmed({ botId: "bot-1", sessionKey: "om_1" });
    guard.markUnconfirmed({ botId: "bot-2", sessionKey: "om_2" });
    expect(guard.manualClear({ all: true })).toBe(2);
    expect(guard.size).toBe(0);
  });

  it("supports custom key-only locks and normalizes workspace paths across trailing slashes and dot segments", () => {
    const guard = new UnconfirmedCleanupGuard({ now: () => 9_000 });

    guard.markUnconfirmed({ key: "custom-lock-1", reason: "custom lock active" });
    expect(guard.isBlocked({ key: "custom-lock-1" })).toBe(true);
    expect(guard.checkBlocked({ key: "custom-lock-1" }).failure?.code).toBe("cleanup_blocked");
    expect(guard.isBlocked({ key: "custom-lock-2" })).toBe(false);
    expect(guard.confirmProcessExit({ key: "custom-lock-1" })).toBe(1);
    expect(guard.isBlocked({ key: "custom-lock-1" })).toBe(false);

    guard.markUnconfirmed({ workspacePath: "/tmp/ws/proj/" });
    expect(guard.isBlocked({ workspacePath: "/tmp/ws/proj" })).toBe(true);
    expect(guard.isBlocked({ workspacePath: "/tmp/ws/./proj//" })).toBe(true);
    expect(guard.confirmProcessExit({ workspacePath: "/tmp/ws/proj" })).toBe(1);
    expect(guard.size).toBe(0);

    guard.markUnconfirmed({ workspacePath: "C:\\Users\\demo\\ws\\" });
    expect(guard.isBlocked({ workspacePath: "C:\\Users\\demo\\ws" })).toBe(true);
    expect(guard.manualClear({ workspacePath: "C:\\Users\\demo\\ws" })).toBe(1);
    expect(guard.size).toBe(0);
  });
});

describe("classifyFailure — Codex TurnError / CodexErrorInfo variants", () => {
  it("classifies Codex capacity, overload, quota, context, auth, model, filter, server, and network codes", () => {
    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [serverOverloaded] Selected model is at capacity. Please try a different model.",
      }),
    ).toMatchObject({ code: "provider_capacity_or_rate_limit", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "Selected model is at capacity. Please try a different model.",
      }),
    ).toMatchObject({ code: "provider_capacity_or_rate_limit", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [rateLimitExceeded] Too many calls",
      }),
    ).toMatchObject({ code: "provider_capacity_or_rate_limit", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [contextWindowExceeded] thread exceeded window",
      }),
    ).toMatchObject({ code: "context_overflow", retryable: false, sessionPoisoned: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [usageLimitExceeded] plan limit reached",
      }),
    ).toMatchObject({ code: "provider_quota_limit", retryable: false });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [organizationSpendLimitExceeded] budget cap",
      }),
    ).toMatchObject({ code: "provider_quota_limit", retryable: false });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [modelNotFound] requested model missing",
      }),
    ).toMatchObject({ code: "model_not_found_or_unavailable", retryable: false });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [misalignmentPolicyViolation] blocked",
      }),
    ).toMatchObject({ code: "provider_content_filter", retryable: false });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [internalServerError] upstream failure",
      }),
    ).toMatchObject({ code: "provider_server_error", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [responseStreamDisconnected] stream dropped",
      }),
    ).toMatchObject({ code: "provider_network", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [httpConnectionFailed (HTTP 503)] upstream unavailable",
      }),
    ).toMatchObject({ code: "provider_server_error", retryable: true });

    expect(
      classifyFailure({
        backend: "codex",
        error: "codex turn failed: [httpConnectionFailed (HTTP 401)] token rejected",
      }),
    ).toMatchObject({ code: "provider_auth_or_access", retryable: false });
  });
});
