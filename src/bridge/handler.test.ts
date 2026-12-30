/**
 * Tests for src/bridge/handler.ts — thin-channel finalize.
 *
 * handleOne() integration over a real temp worktrees dir, driven through run()
 * with a single-event fake client and a mocked runClaude. Asserts the
 * thin-channel behaviour: a late-stage state.json WITHOUT dev_url is NOT probed
 * and NOT demoted — finalize follows status=ready → success.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, stat, utimes } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetKnowledgeEnsureCacheForTest,
  setKnowledgeExecFileForTest,
} from "../knowledge/store.js";
import type { MemoryMetricEvent } from "./memoryMetrics.js";
import { readPostFile, writePostFile } from "./postFile.js";
import { reconcileOrphanedCards } from "./reconcile.js";
import * as housekeeping from "../housekeeping/gc.js";
import { buildPostContent } from "../lark/postContent.js";
import { derivePostIdempotencyKey, digestPostContent } from "../lark/idempotency.js";
import type { OutboundPostClient } from "../lark/outboundPostClient.js";
import type { OutboundCardKitClient } from "../lark/channelCardKitClient.js";
import { CardKitReplyConversionError } from "../lark/channelCardKitClient.js";
import type { OutboundCotClient } from "../lark/channelCotClient.js";
import type { PerfSample } from "./perfLog.js";
import { _parseLinesMulti } from "../claude/runner.js";
import { AnswerChannelExtractor } from "../agent/answerChannel.js";
import { BotConfigSchema } from "../config/botLoader.js";
import { botRunLimits } from "../config/runLimits.js";

// ---------------------------------------------------------------------------
// handler.ts calls createRunner("claude").run(...) from agent/runner.
// Mock createRunner so handleOne never spawns a real subprocess.
// The implementation is configured per-test via the shared `runClaudeImpl` ref.
// ---------------------------------------------------------------------------

let runClaudeImpl: (opts: unknown) => {
  events: AsyncIterable<unknown>;
  processExited?: Promise<void>;
  pid?: number;
  done: Promise<{ exitCode: number; sessionId?: string; interrupted?: boolean; interruptionReason?: "cancel" | "timeout" }>;
  kill: () => void;
};
let runnerBackends: string[] = [];

vi.mock("../agent/runner.js", async (importOriginal) => {
  // Spread the real module so pure helpers (createPerfMarker,
  // markPerfForEventType, …) keep working for modules that import them
  // through this mock (e.g. src/claude/runner.ts, imported below for the
  // markerless-rescue integration test) — only the spawn surface is faked.
  const actual = await importOriginal<typeof import("../agent/runner.js")>();
  return {
    ...actual,
    createRunner: (backend: string) => {
      runnerBackends.push(backend);
      return { run: (opts: unknown) => runClaudeImpl(opts) };
    },
    registerRunner: () => {},
  };
});

// ---------------------------------------------------------------------------
// child_process is mocked so ensureRepoClone / execGit never run real git.
// ---------------------------------------------------------------------------

import { EventEmitter } from "node:events";

// Recorded spawn calls — inspected by tests to verify git clone / fetch was called.
type SpawnCall = { cmd: string; args: string[]; cwd?: string; env?: Record<string, string> };
let spawnCalls: SpawnCall[] = [];
// Per-test override: return non-zero exit for matching spawn calls.
let spawnShouldFail: ((cmd: string, args: string[]) => boolean) | null = null;
// Per-test override (A4): delay a matching spawn's close event, so a test can
// prove a call is genuinely fire-and-forget (turn completes before this
// resolves) rather than merely fast in practice.
let spawnDelayMs: ((cmd: string, args: string[]) => number | null) | null = null;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    default: {
      ...((actual as { default?: Record<string, unknown> }).default ?? {}),
      spawn: (cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
        spawnCalls.push({
          cmd,
          args,
          cwd: opts?.cwd,
          env: opts?.env as Record<string, string> | undefined,
        });
        const shouldFail = spawnShouldFail?.(cmd, args) ?? false;
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        const delay = spawnDelayMs?.(cmd, args) ?? 0;
        const fire = () => {
          child.stderr.emit("data", Buffer.from(shouldFail ? "mock error" : ""));
          child.emit("close", shouldFail ? 1 : 0);
        };
        if (delay > 0) setTimeout(fire, delay);
        else setImmediate(fire);
        return child;
      },
    },
  };
});

// ---------------------------------------------------------------------------
// handleOne integration — thin-channel finalize
// ---------------------------------------------------------------------------

// Imported dynamically AFTER vi.mock is registered.
let BridgeHandler: typeof import("./handler.js").BridgeHandler;
let stateFileMod: typeof import("./stateFile.js");

beforeEach(async () => {
  ({ BridgeHandler } = await import("./handler.js"));
  stateFileMod = await import("./stateFile.js");
});

let root: string;
let priorLarkwayHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "larkway-handler-"));
  // 批G P1: handleOne now ensures/commits the org knowledge repo inside every
  // turn (ensureKnowledgeRepo / commitKnowledgeIfDirty). Stub the injectable
  // git exec so no real subprocess ever spawns (repo rule), and point
  // LARKWAY_HOME at this test's tmp root so knowledge/metrics paths never
  // touch the real ~/.larkway.
  priorLarkwayHome = process.env.LARKWAY_HOME;
  process.env.LARKWAY_HOME = join(root, "larkway-home");
  setKnowledgeExecFileForTest(async () => ({ stdout: "", stderr: "" }));
  resetKnowledgeEnsureCacheForTest();
});

afterEach(async () => {
  vi.restoreAllMocks();
  runnerBackends = [];
  spawnCalls = [];
  spawnShouldFail = null;
  spawnDelayMs = null;
  setKnowledgeExecFileForTest(undefined);
  resetKnowledgeEnsureCacheForTest();
  if (priorLarkwayHome === undefined) delete process.env.LARKWAY_HOME;
  else process.env.LARKWAY_HOME = priorLarkwayHome;
  await rm(root, { recursive: true, force: true });
});

interface FinalizeArgs {
  historyText?: string;
  finalText?: string;
  success: boolean;
  failureReason?: string;
  mentionOpenId?: string;
  titleOverride?: string;
  colorOverride?: string;
  choices?: Array<{ label: string; value: string }>;
  imageBlocks?: Array<{
    img_key: string;
    alt: string;
    title?: string;
    mode: "crop_center" | "fit_horizontal";
    preview: boolean;
  }>;
  contentBlocks?: Array<
    | { type: "markdown"; content: string }
    | {
        type: "image";
        img_key: string;
        alt: string;
        title?: string;
        mode: "crop_center" | "fit_horizontal";
        preview: boolean;
      }
  >;
}

/**
 * Build a CardRenderer fake. start() returns a handle whose finalize() records
 * its args.
 *
 * `whenFinalized` resolves on the first finalize() call. handler.run() is
 * fire-and-forget (it sets up a per-thread promise chain and returns without
 * awaiting handleOne), so tests await whenFinalized to know the turn finished.
 */
function makeCardRenderer(rendererOpts: { failStart?: boolean; failFinalize?: boolean } = {}) {
  const finalizeArgs: FinalizeArgs[] = [];
  const startArgs: Array<{ messageId: string; replyInThread?: boolean; threadId?: string }> = [];
  const handleForArgs: string[] = [];
  let resolveFinalized!: () => void;
  const whenFinalized = new Promise<void>((r) => {
    resolveFinalized = r;
  });
  const renderer = {
    async start(messageId: string, startOpts?: { replyInThread?: boolean; threadId?: string }) {
      startArgs.push({ messageId, ...startOpts });
      if (rendererOpts.failStart) {
        throw new Error("fake card start failed");
      }
      return {
        messageId: "om_card",
        handle: () => {},
        finalize: async (a: FinalizeArgs) => {
          if (rendererOpts.failFinalize) {
            throw new Error("fake card finalize failed");
          }
          finalizeArgs.push(a);
          resolveFinalized();
        },
      };
    },
    handleFor(messageId: string) {
      handleForArgs.push(messageId);
      return {
        messageId,
        handle: () => {},
        finalize: async (a: FinalizeArgs) => {
          if (rendererOpts.failFinalize) {
            throw new Error("fake card finalize failed");
          }
          finalizeArgs.push(a);
          resolveFinalized();
        },
      };
    },
  };
  return { renderer, finalizeArgs, startArgs, handleForArgs, whenFinalized };
}

/** Minimal SessionStore fake — in-memory, records put() calls. */
function makeSessionStore() {
  const puts: Array<{ sessionId?: string }> = [];
  const store = {
    get: () => undefined,
    put: async (rec: { sessionId?: string }) => {
      puts.push(rec);
    },
    delete: async () => {},
    touch: async () => {},
  };
  return { store, puts };
}

/** SessionStore fake with real get/put behavior for multi-turn tests. */
function makePersistentSessionStore() {
  type Rec = {
    threadId: string;
    sessionId?: string;
    botId?: string;
    createdTs: number;
    lastActiveTs: number;
    senderOpenId: string;
    rootText?: string;
    chatId?: string;
    consecutiveStuckCount?: number;
    turnCount?: number;
    harvestedAt?: number;
    approxChars?: number;
    needsFreshStart?: { reason: string; at: number };
    workspacePath?: string;
    backend?: string;
    communicationContractVersion?: number;
  };
  const records = new Map<string, Rec>();
  const puts: Rec[] = [];
  const deleteCalls: string[] = [];
  const markNeedsFreshStartCalls: Array<{
    threadId: string;
    botId?: string;
    reason: string;
    at: number;
  }> = [];
  const keyOf = (threadId: string, botId?: string) => `${botId ?? ""}:${threadId}`;
  const store = {
    get: (threadId: string, botId?: string) => records.get(keyOf(threadId, botId)),
    put: async (rec: Rec) => {
      puts.push(rec);
      records.set(keyOf(rec.threadId, rec.botId), rec);
    },
    delete: async (threadId: string, botId?: string) => {
      deleteCalls.push(keyOf(threadId, botId));
      records.delete(keyOf(threadId, botId));
    },
    touch: async (threadId: string, botId?: string) => {
      const rec = records.get(keyOf(threadId, botId));
      if (rec) rec.lastActiveTs = Date.now();
    },
    // 批H H1: mirrors SessionStore.markNeedsFreshStart — clears sessionId,
    // drops the BL-38 stuck counter, sets the marker, keeps every identity
    // field (createdTs/rootText/chatId/turnCount/approxChars/harvestedAt).
    markNeedsFreshStart: async (
      threadId: string,
      botId: string | undefined,
      reason: string,
      at: number,
    ) => {
      markNeedsFreshStartCalls.push({ threadId, botId, reason, at });
      const existing = records.get(keyOf(threadId, botId));
      if (!existing) return;
      const { consecutiveStuckCount: _dropped, ...rest } = existing;
      records.set(keyOf(threadId, botId), {
        ...rest,
        sessionId: "",
        needsFreshStart: { reason, at },
      });
    },
  };
  return { store, puts, records, deleteCalls, markNeedsFreshStartCalls };
}

/**
 * Fake InboundClient that yields exactly one message event then ends, so
 * handler.run() processes a single handleOne and returns.
 */
function makeClient(event: Record<string, unknown>) {
  // `acked` collects TERMINAL-SUCCESS ids (markHandled). `unhandled` collects
  // terminal FAILURE/ABORT releases (markUnhandled). acknowledgeMessage is kept
  // for interface parity and also records into `acked` (its production impl
  // delegates to markHandled).
  const acked: string[] = [];
  const unhandled: string[] = [];
  const reactionCalls: Array<{ op: "add" | "remove"; messageId: string }> = [];
  const client = {
    // eslint-disable-next-line @typescript-eslint/require-await
    async *events() {
      yield event;
    },
    addProcessingReaction: async (id: string) => {
      reactionCalls.push({ op: "add", messageId: id });
    },
    removeProcessingReaction: async (id: string) => {
      reactionCalls.push({ op: "remove", messageId: id });
    },
    acknowledgeMessage: (id: string) => {
      acked.push(id);
    },
    markHandled: (id: string) => {
      acked.push(id);
    },
    markUnhandled: (id: string) => {
      unhandled.push(id);
    },
  };
  return { client, acked, unhandled, reactionCalls };
}

function makePostClient(opts: { fail?: boolean; failCreate?: boolean; failUpdate?: boolean } = {}) {
  const calls: Array<{
    kind: "create" | "update";
    replyToMessageId: string;
    messageId?: string;
    content: string;
    idempotencyKey: string;
    replyInThread: boolean;
  }> = [];
  const client: OutboundPostClient = {
    async createPostReply(replyToMessageId, content, callOpts) {
      calls.push({
        kind: "create",
        replyToMessageId,
        content,
        idempotencyKey: callOpts.idempotencyKey,
        replyInThread: callOpts.replyInThread,
      });
      if (opts.fail || opts.failCreate) throw new Error("fake post failed");
      return { messageId: "om_post" };
    },
    async updatePost(messageId, content) {
      calls.push({
        kind: "update",
        replyToMessageId: "",
        messageId,
        content,
        idempotencyKey: "",
        replyInThread: false,
      });
      if (opts.fail || opts.failUpdate) throw new Error("fake post failed");
      return { messageId };
    },
    async createPost() {
      if (opts.fail || opts.failCreate) throw new Error("fake post failed");
      return { messageId: "om_post_toplevel" };
    },
  };
  return { client, calls };
}

function makeCardKitClient(opts: { failFinalize?: boolean; failCreate?: boolean } = {}) {
  const calls: Array<{
    kind: "createCard" | "reply" | "stream" | "createElements" | "updateElement" | "updateCard" | "settings";
    cardId?: string;
    elementId?: string;
    content?: string;
    sequence?: number;
    payload?: unknown;
  }> = [];
  const client: OutboundCardKitClient = {
    async createCardEntity(card) {
      calls.push({ kind: "createCard", payload: card });
      if (opts.failCreate) throw new Error("fake cardkit create failed");
      return { cardId: "cardkit_card" };
    },
    async replyCardEntity(_replyToMessageId, cardId) {
      calls.push({ kind: "reply", cardId });
      return { messageId: "om_cardkit" };
    },
    async updateCardEntity(cardId, card, callOpts) {
      calls.push({
        kind: "updateCard",
        cardId,
        payload: card,
        sequence: callOpts.sequence,
      });
      if (opts.failFinalize) throw new Error("fake cardkit finalize failed");
    },
    async streamElementContent(cardId, elementId, content, callOpts) {
      calls.push({
        kind: "stream",
        cardId,
        elementId,
        content,
        sequence: callOpts.sequence,
      });
    },
    async createElements(cardId, newElements, callOpts) {
      calls.push({
        kind: "createElements",
        cardId,
        payload: newElements,
        sequence: callOpts.sequence,
      });
    },
    async deleteElement() {},
    async patchElement() {},
    async updateElement(cardId, elementId, element, callOpts) {
      calls.push({
        kind: "updateElement",
        cardId,
        elementId,
        payload: element,
        sequence: callOpts.sequence,
      });
    },
    async updateCardSettings(cardId, settings, callOpts) {
      calls.push({
        kind: "settings",
        cardId,
        payload: settings,
        sequence: callOpts.sequence,
      });
    },
  };
  return { client, calls };
}

/**
 * WP-4: finalize no longer streams the final markdown into final_md first —
 * the final card (updateCardEntity) carries it — so read it from there.
 */
function finalCardMarkdown(calls: ReadonlyArray<{ kind: string; payload?: unknown }>): string {
  const card = calls.filter((c) => c.kind === "updateCard").at(-1)?.payload as
    | { body?: { elements?: Array<Record<string, unknown>> } }
    | undefined;
  const element = card?.body?.elements?.find((e) => e["element_id"] === "final_md");
  return typeof element?.["content"] === "string" ? element["content"] : "";
}

async function seedPendingPostLedger(worktreePath: string, text: string): Promise<void> {
  const content = buildPostContent({ text, mentions: [] });
  const contentDigest = digestPostContent(content);
  const idempotencyKey = derivePostIdempotencyKey({
    botId: "frontend",
    threadId: "om_msg",
    triggerMessageId: "om_msg",
    role: "primary",
    logicalIndex: 0,
    contentDigest,
  });
  await writePostFile(worktreePath, {
    version: 1,
    posts: [
      {
        idempotencyKey,
        status: "pending",
        botId: "frontend",
        chatId: "chat_allowed",
        threadId: "om_msg",
        replyToMessageId: "om_msg",
        role: "primary",
        logicalIndex: 0,
        contentDigest,
        mentionCount: 0,
        attempts: [],
        createdAt: "2026-06-26T10:00:00.000Z",
        updatedAt: "2026-06-26T10:00:00.000Z",
      },
    ],
  });
}

function makeEvent(): Record<string, unknown> {
  return {
    message_id: "om_msg",
    chat_id: "oc_chat",
    chat_type: "topic_group",
    thread_id: "om_thread",
    sender_id: "ou_sender",
    content: JSON.stringify({ text: "看下进度" }),
    create_time: "1700000000000",
  };
}

/** Configure runClaudeImpl to emit a system_init then exit cleanly. */
function stubRunClaude(sessionId = "sess_1", exitCode = 0): void {
  runClaudeImpl = () => ({
    events: (async function* () {
      yield { type: "system_init", sessionId, raw: {} };
    })(),
    done: Promise.resolve({ exitCode, sessionId }),
    kill: () => {},
  });
}

/**
 * Pre-create the per-thread worktree with a .larkway/state.json so handleOne
 * skips `git worktree add` (pathExists true) and the bot is treated as having
 * written state THIS turn (updated_at differs from the bootstrap snapshot).
 *
 * We write state TWICE with distinct updated_at: handler snapshots updated_at
 * pre-run, then re-reads post-run. To make the post-run read look "fresh", we
 * use the second write to advance updated_at relative to the snapshot. The
 * handler re-reads AFTER the (mocked, instant) runClaude resolves, so we
 * schedule the second write to happen during the stream via runClaudeImpl.
 */
async function seedWorktree(threadId: string): Promise<string> {
  const wt = join(root, threadId);
  await mkdir(join(wt, ".larkway"), { recursive: true });
  const file = stateFileMod.stateFilePathOf(wt);
  // Bootstrap snapshot (pre-run): a DIFFERENT updated_at than the bot's write.
  await writeFile(
    file,
    JSON.stringify({ status: "in_progress", updated_at: "2000-01-01T00:00:00.000Z" }, null, 2),
    "utf8",
  );
  return wt;
}

function makeConventions() {
  // repoCachePath must have a .git dir for ensureRepoClone to treat it as
  // an existing clone (noop path). Created lazily in tests that need it via
  // seedRepoCachePath(), or the per-test beforeEach sets it up.
  return {
    worktreesDir: root,
    repoCachePath: join(root, "__repo_cache__"),
    defaultBranch: "main",
    defaultProjectSlug: "proj",
    devHostname: "10.0.0.1",
    portRangeStart: 3000,
    portRangeEnd: 3999,
  };
}

/** Create a fake .git in the shared repo cache dir so ensureRepoClone is a noop. */
async function seedRepoCachePath(): Promise<void> {
  await mkdir(join(root, "__repo_cache__", ".git"), { recursive: true });
}

describe("per-bot turn concurrency", () => {
  it.each([undefined, 10])("caps independent topics while keeping the same session serial (configured=%s)", async (configured) => {
    const limit = configured ?? 5;
    const message = (id: string, topic: string) => ({ ...makeEvent(), message_id: id, root_id: topic });
    const messages = [
      ...Array.from({ length: limit + 1 }, (_, i) => message(`slot-${i}`, `topic-${i}`)),
      message("same-session-followup", "topic-0"),
    ];
    const { client } = makeClient(makeEvent());
    client.events = async function* () { for (const event of messages) yield event; };
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const handler = new BridgeHandler({
      client: client as unknown as import("../lark/transport.js").InboundClient,
      cardRenderer: renderer as unknown as import("../lark/card.js").CardRenderer,
      sessionStore: store as unknown as import("../claude/sessionStore.js").SessionStore,
      conventions: makeConventions(),
      botConfig: { id: "concurrency-test", max_concurrent_turns: configured },
    });
    const started: string[] = [];
    const activeTopics = new Set<string>();
    const releases = new Map<string, () => void>();
    let releaseAll = false;
    let peak = 0;
    // Exercise the real queue/semaphore while replacing only the turn body.
    const body = handler as unknown as { handleOne(event: { message_id: string; root_id: string }): Promise<void> };
    vi.spyOn(body, "handleOne").mockImplementation(async (event) => {
      expect(activeTopics.has(event.root_id)).toBe(false);
      activeTopics.add(event.root_id);
      peak = Math.max(peak, activeTopics.size);
      started.push(event.message_id);
      try {
        if (!releaseAll) await new Promise<void>((resolve) => releases.set(event.message_id, resolve));
        if (event.message_id === "slot-1") throw new Error("synthetic turn failure");
      } finally { activeTopics.delete(event.root_id); }
    });
    try {
      await handler.run();
      await vi.waitFor(() => expect(started).toHaveLength(limit));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).not.toContain(`slot-${limit}`);
      expect(started).not.toContain("same-session-followup");
      releases.get("slot-1")!(); // failures must return their slot too
      await vi.waitFor(() => expect(started).toContain(`slot-${limit}`));
      expect(started).not.toContain("same-session-followup");
      releases.get("slot-0")!();
      await vi.waitFor(() => expect(started).toContain("same-session-followup"));
    } finally {
      releaseAll = true;
      for (const release of releases.values()) release();
      await handler.whenAllTurnsSettled();
    }
    expect(started).toHaveLength(messages.length);
    expect(peak).toBe(limit);
    expect(activeTopics.size).toBe(0);
  });
});

describe("handleOne — thin-channel finalize", () => {
  it.each([false, true])("refuses cold replacement until real exit and PID cleanup (managed=%s), without replay or cross-topic blocking", async (managed) => {
    await seedRepoCachePath();
    let confirmExit!: () => void;
    const processExited = new Promise<void>((resolve) => { confirmExit = resolve; });
    const runs: Array<{ resumeSessionId?: string; threadId?: string }> = [];
    const paths = workspacePaths();
    const sessionPidFile = join(paths.sessionsDir, "om_guard", ".larkway", "runner.pid");
    let releaseCleanup!: () => void;
    const allowCleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    let enteredCleanup!: () => void;
    const cleanupEntered = new Promise<void>((resolve) => { enteredCleanup = resolve; });
    if (managed) {
      const originalRm = fsPromises.rm;
      vi.spyOn(fsPromises, "rm").mockImplementation(async (file, options) => {
        if (String(file) === sessionPidFile) {
          enteredCleanup();
          await allowCleanup;
        }
        return originalRm(file, options);
      });
    }
    runClaudeImpl = (opts) => {
      runs.push(opts as { resumeSessionId?: string; threadId?: string });
      const first = runs.length === 1;
      return {
        processExited: first ? processExited : Promise.resolve(),
        ...(managed ? { pid: 90_000 + runs.length } : {}),
        events: (async function* () {
          yield { type: "system_init", sessionId: first ? "sess_guard" : "sess_other", raw: {} };
          yield { type: "answer_snapshot", text: "partial work", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: first ? 1 : 0, sessionId: first ? "sess_guard" : "sess_other", ...(first ? { interrupted: true } : {}) }),
        kill: () => {},
      };
    };
    const { renderer, finalizeArgs } = makeCardRenderer();
    const { store } = makePersistentSessionStore();
    const acked: string[] = [];
    const unhandled: string[] = [];
    let handler!: InstanceType<typeof BridgeHandler>;
    const waitTurn = async (count: number) => {
      for (let i = 0; i < 100 && finalizeArgs.length < count; i++) await new Promise((r) => setTimeout(r, 10));
      expect(finalizeArgs).toHaveLength(count);
      await handler.whenAllTurnsSettled();
    };
    const message = (id: string, root?: string) => ({ ...makeEvent(), message_id: id, thread_id: root ?? id, ...(root ? { root_id: root } : {}) });
    const client = {
      async *events() {
        yield message("om_guard");
        await waitTurn(1);
        yield message("om_blocked", "om_guard");
        await waitTurn(2);
        expect(runs).toHaveLength(1);
        expect(finalizeArgs[1]?.failureReason).toContain("退出清理尚未确认完成");
        expect(finalizeArgs[1]?.failureReason).toContain("cleanup_blocked");
        yield message("om_peer");
        await waitTurn(3);
        expect(runs).toHaveLength(2);
        confirmExit();
        if (managed) {
          await cleanupEntered; // deliberately hold old read→remove in flight
          yield message("om_cleanup_blocked", "om_guard");
          await waitTurn(4);
          expect(runs).toHaveLength(2); // no writer while old PID cleanup can erase its hint
          releaseCleanup();
          for (let i = 0; i < 100; i++) {
            if (!(await fsPromises.stat(sessionPidFile).then(() => true, () => false))) break;
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        await new Promise<void>((r) => setImmediate(r));
        yield message("om_after_exit", "om_guard");
      },
      addProcessingReaction: async () => {}, removeProcessingReaction: async () => {},
      markHandled: (id: string) => acked.push(id),
      markUnhandled: (id: string) => unhandled.push(id),
    };
    handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: managed ? {
        ...makeConventions(), runtime: "agent_workspace", agentWorkspacePath: paths.workspacePath,
        workspaceSessionsDir: paths.sessionsDir, workspaceReposPath: paths.reposDir,
      } : makeConventions(),
      ...(managed ? { botConfig: { id: "wsbot", name: "WS Bot", turn_taking_limit: 10, backend: "claude", runtime: "agent_workspace" } } : {}),
    });
    await handler.run();
    await waitTurn(managed ? 5 : 4);
    expect(runs).toHaveLength(3);
    expect(runs[2]?.resumeSessionId).toBe("sess_guard");
    expect(acked).toContain("om_blocked");
    expect(unhandled).toEqual([]);
  });

  it.each(["ready", "failed"])("records explicit budget exhaustion separately from stop/idle even with reported %s", async (status) => {
    const wt = await seedWorktree("om_msg");
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_budget_reason", raw: {} };
        await writeFile(stateFileMod.stateFilePathOf(wt), JSON.stringify({
          status, last_message: "Agent state", error: status === "failed" ? "stale error claim" : undefined,
          card_title: "Agent title", card_color: "green", updated_at: new Date().toISOString(),
        }));
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_budget_reason", interrupted: true, interruptionReason: "timeout" }),
      kill: () => {},
    });
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(), subprocessTimeoutMs: 10_800_000,
    });
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    const final = finalizeArgs[0];
    expect(final?.success).toBe(false);
    expect(final?.failureReason).toContain("显式运行总预算（10800 秒）");
    expect(final?.failureReason).toContain("不是用户 /stop 或静默超时");
    expect(final?.titleOverride).toBe("预算耗尽");
    expect(final?.colorOverride).toBeUndefined();
    expect(final?.finalText).toContain("显式运行总预算");
    expect(final?.finalText).not.toContain("Agent state");
  });

  it.each([true, false])("ready state only wins non-interrupted process cleanup (interrupted=%s)", async (interrupted) => {
    const wt = await seedWorktree("om_msg");
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_terminal", raw: {} };
        await writeFile(stateFileMod.stateFilePathOf(wt), JSON.stringify({
          status: "ready", last_message: "Agent claimed completion",
          card_title: "Agent success title", card_color: "green", updated_at: new Date().toISOString(),
        }));
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_terminal", ...(interrupted ? { interrupted: true } : {}) }),
      kill: () => {},
    });
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
    });
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(!interrupted);
    if (interrupted) {
      expect(finalizeArgs[0]?.finalText).toContain("本轮已中断");
      expect(finalizeArgs[0]?.finalText).not.toContain("Agent claimed completion");
      expect(finalizeArgs[0]?.failureReason).toContain("未正常完成");
      expect(finalizeArgs[0]?.titleOverride).toBe("已中断");
      expect(finalizeArgs[0]?.colorOverride).toBeUndefined();
    } else {
      expect(finalizeArgs[0]?.finalText).toBe("Agent claimed completion");
    }
  });

  it.each([undefined, 0, 10_800])("passes configured wall-clock seconds %s through the production config mapping to the runner", async (seconds) => {
    let runOpts: { timeoutMs?: number } | undefined;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { timeoutMs?: number };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_budget", raw: {} };
          yield { type: "answer_snapshot", text: "Task complete", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_budget" }),
        kill: () => {},
      };
    };
    const bot = BotConfigSchema.parse({
      id: "budget", name: "Budget", description: "Budget fixture",
      app_id: "cli_fixture", app_secret_env: "FIXTURE_SECRET", bot_open_id: "ou_fixture",
      ...(seconds === undefined ? {} : { subprocess_timeout_seconds: seconds }),
    });
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      ...botRunLimits(bot),
    });
    await handler.run();
    await whenFinalized;
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runOpts).toBeDefined();
    expect(runOpts?.timeoutMs).toBe(seconds ? seconds * 1000 : undefined);
    expect(acked).toEqual(["om_msg"]);
  });

  it("passes missing lark-cli as an advisory runtime warning without blocking the agent", async () => {
    let runOpts: { prompt?: string } | undefined;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { prompt?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_warn", raw: {} };
          yield { type: "answer_snapshot", text: "我会先基于当前消息处理。", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_warn" }),
        kill: () => {},
      };
    };

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());
    await seedRepoCachePath();

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      runtimeRequirements: [
        {
          id: "cli:lark-cli",
          label: "Feishu CLI",
          command: "lark-cli",
          kind: "cli",
          severity: "required",
          ok: false,
          reason: "Required to read Feishu context.",
          installHint: "Install and configure lark-cli before starting Feishu bots.",
          botIds: ["frontend"],
        },
      ],
    });

    await handler.run();
    await whenFinalized;
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.mentionOpenId).toBeUndefined();
    expect(finalizeArgs[0]?.finalText).toContain("我会先基于当前消息处理。");
    expect(acked).toEqual(["om_msg"]);
    expect(runnerBackends).toEqual(["claude"]);
    expect(runOpts?.prompt).toContain("<runtime-warnings>");
    expect(runOpts?.prompt).toContain("Feishu CLI (lark-cli)");
    expect(runOpts?.prompt).toContain("是否影响当前任务由你判断");
    expect(runOpts?.prompt).toContain("Install and configure lark-cli before starting Feishu bots.");
  });

  it("adds a received reaction before card start, then removes it once the processing card exists", async () => {
    const callOrder: string[] = [];
    const client = {
      // eslint-disable-next-line @typescript-eslint/require-await
      async *events() {
        yield makeEvent();
      },
      addProcessingReaction: async (id: string) => {
        callOrder.push(`add:${id}`);
      },
      removeProcessingReaction: async (id: string) => {
        callOrder.push(`remove:${id}`);
      },
      acknowledgeMessage: (id: string) => {
        callOrder.push(`ack:${id}`);
      },
      markHandled: (id: string) => {
        callOrder.push(`ack:${id}`);
      },
      markUnhandled: (id: string) => {
        callOrder.push(`unhandled:${id}`);
      },
    };
    const renderer = {
      async start(messageId: string) {
        callOrder.push(`card:${messageId}`);
        return {
          messageId: "om_card",
          handle: () => {},
          finalize: async () => {
            callOrder.push("finalize");
          },
        };
      },
    };
    const { store } = makeSessionStore();
    stubRunClaude("sess_ack", 0);

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        worktreesDir: root,
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    for (let i = 0; i < 100 && !callOrder.includes("ack:om_msg"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(callOrder).toContain("finalize");
    expect(callOrder.slice(0, 3)).toEqual(["add:om_msg", "card:om_msg", "remove:om_msg"]);
    expect(callOrder.at(-1)).toBe("ack:om_msg");
  });

  it("keeps visible card fallback when response surface is enabled before post outbound exists", async () => {
    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    stubRunClaude("sess_surface", 0);

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
    });

    await seedRepoCachePath();
    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(startArgs[0]).toMatchObject({
      messageId: "om_msg",
      threadId: "om_msg",
    });
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
  });

  it("finalizes the legacy card when the agent declares post but production post outbound is unavailable", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "post 声明下的正文仍必须可见",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_post", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_post" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("post 声明下的正文仍必须可见");
  });

  it("keeps production-default config on visible card fallback even when a post client dependency exists", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "默认配置仍走卡片",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_default_off", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_default_off" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("默认配置仍走卡片");
    expect(calls).toHaveLength(0);
  });

  it("uses CardKit streaming as the default response surface and migrates choices into the final card", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "CardKit 最终正文",
      choices: [{ label: "继续", value: "继续处理" }],
      choice_prompt: "下一步?",
      response_surface: {
        post: { mentions: [{ user_id: "peer_test", label: "Peer" }] },
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls: postCalls } = makePostClient();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_default", raw: {} };
        yield { type: "tool_use", toolName: "Read", toolInput: { path: "src/a.ts" } };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_default" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
      cardKitClient,
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    expect(postCalls).toHaveLength(0);
    expect(cardKitCalls.map((c) => c.kind)).toContain("createCard");
    expect(cardKitCalls.map((c) => c.kind)).toContain("reply");
    expect(cardKitCalls.some((c) => c.kind === "stream" && c.elementId === "thinking_md")).toBe(false);
    expect(finalCardMarkdown(cardKitCalls)).toContain("CardKit 最终正文");
    // WP-4: text that never streamed (the last_message fallback here) lands
    // through the final card alone — no createElements + stream round trips.
    expect(cardKitCalls.some((c) => c.kind === "stream" && c.elementId === "final_md")).toBe(false);
    expect(cardKitCalls.some((c) => c.kind === "createElements")).toBe(false);
    const finalUpdate = cardKitCalls.find((c) => c.kind === "updateCard");
    expect(JSON.stringify(finalUpdate?.payload)).toContain("继续");
    expect(JSON.stringify(finalUpdate?.payload)).toContain("<at id=peer_test></at>");
  });

  it("records a runtime diagnostic when CardKit mentions are policy-filtered", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "CardKit 最终正文",
      response_surface: {
        post: { mentions: [{ user_id: "peer_blocked", label: "Peer" }] },
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    const runtimeEvents: Array<{ statusPath?: string[]; reason?: string }> = [];

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_policy", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_policy" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: ["peer_blocked"],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      recordRuntimeEvent: async (patch) => {
        runtimeEvents.push({
          statusPath: patch.appendPath
            ? Array.isArray(patch.appendPath)
              ? patch.appendPath
              : [patch.appendPath]
            : patch.statusPath,
          reason: patch.reason ?? undefined,
        });
      },
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const finalUpdate = cardKitCalls.find((c) => c.kind === "updateCard");
    expect(JSON.stringify(finalUpdate?.payload)).not.toContain("<at id=peer_blocked></at>");
    expect(runtimeEvents.some((e) => e.statusPath?.includes("mention 诊断"))).toBe(true);
    expect(runtimeEvents.some((e) => e.reason?.includes("0/1 allowed"))).toBe(true);
    expect(runtimeEvents.some((e) => e.reason?.includes("denied_target=1"))).toBe(true);
  });

  it("records a state diagnostic instead of silently dropping invalid CardKit mention IDs", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "CardKit 最终正文",
      response_surface: {
        post: { mentions: [{ user_id: "bad<script>", label: "Bad" }] },
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    const runtimeEvents: Array<{ statusPath?: string[]; reason?: string }> = [];

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_invalid_mention", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_invalid_mention" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      recordRuntimeEvent: async (patch) => {
        runtimeEvents.push({
          statusPath: patch.appendPath
            ? Array.isArray(patch.appendPath)
              ? patch.appendPath
              : [patch.appendPath]
            : patch.statusPath,
          reason: patch.reason ?? undefined,
        });
      },
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const finalUpdate = cardKitCalls.find((c) => c.kind === "updateCard");
    expect(JSON.stringify(finalUpdate?.payload)).not.toContain("<at id=");
    expect(runtimeEvents.some((e) => e.statusPath?.includes("state 诊断"))).toBe(true);
    expect(runtimeEvents.some((e) => e.reason?.includes("post.mentions.0.user_id"))).toBe(true);
  });

  it("updates the CardKit running footer with count-only tool usage", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "工具计数完成",
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_tools", raw: {} };
        yield {
          type: "tool_use",
          toolName: "Bash",
          toolInput: {
            command: "cat /Users/example/.larkway/agents/bot/workspace/secret.txt",
          },
          raw: {},
        };
        yield {
          type: "tool_use",
          toolName: "Read",
          toolInput: { path: "/Users/example/.larkway/state.json" },
          raw: {},
        };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_tools" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const statusUpdates = cardKitCalls.filter((c) => c.kind === "updateElement");
    // WP-4 latest-wins: back-to-back tool_use events may share one footer
    // update, and finalize drops one that has not started (the final card has
    // no footer) — so 1 or 2 updates, each count-only.
    expect(statusUpdates.length).toBeGreaterThanOrEqual(1);
    expect(statusUpdates.length).toBeLessThanOrEqual(2);
    for (const update of statusUpdates) {
      expect(update.elementId).toBe("footer_md");
      expect(update.payload).toMatchObject({
        content: expect.stringMatching(/^努力回答中\.\.\. · 已用 [12] 个工具$/),
      });
    }
    const rendered = JSON.stringify(statusUpdates);
    expect(rendered).not.toContain("Bash");
    expect(rendered).not.toContain("Read");
    expect(rendered).not.toContain("/Users/example");
    expect(rendered).not.toContain(".larkway");
    const finalUpdate = cardKitCalls.find((c) => c.kind === "updateCard");
    expect(JSON.stringify(finalUpdate?.payload)).toContain("工具计数完成");
  });

  // Round-3 finding 3: the ⏹ hint's CALLER wiring had no coverage — dropping the
  // `{hasBubble}` argument at both call sites turned nothing red. One case is
  // enough to close that: with the argument gone, `opts?.hasBubble === true` is
  // false for EVERY bot, so a bubble bot losing its ⏹ catches it. The three
  // no-bubble shapes are covered deterministically in cardkitProgress.test.ts.
  it("BL-48 修订: a bubble bot's waiting notice names ⏹ (caller wiring, not just the formatter)", async () => {
    await seedWorktree("om_msg");
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let released = false;
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_hint", raw: {} };
        while (!released) await new Promise((r) => setTimeout(r, 5));
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_hint" }),
      kill: () => {},
    });
    const cotClient: OutboundCotClient = {
      async create() {
        return { cotId: "cot_hint", messageId: "om_cot_hint" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    store.get = (() =>
      ({ threadId: "om_msg", sessionId: "prev", lastActiveTs: 0 })) as unknown as typeof store.get;
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        cot: "brief",
        cotSurface: "bubble",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      cotClient,
      responseSurfaceIdleTimeoutMs: 30,
    });

    await handler.run();
    const noticeOf = (): string =>
      cardKitCalls
        .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
        .map((c) => JSON.stringify(c.payload))
        .filter((p) => p.includes("仍在等待"))
        .at(-1) ?? "";
    for (let i = 0; i < 400 && noticeOf() === ""; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    released = true;
    // Drain before asserting: every other test in this change does, and without it
    // the turn's post-finalize writes under <wt>/.larkway race afterEach's rm(),
    // which showed up as a 3-in-10 ENOTEMPTY flake on the full suite only
    // (independent review, round 4).
    await handler.whenAllTurnsSettled();

    const notice = noticeOf();
    expect(notice).not.toBe(""); // the sampling itself must not be a no-op
    expect(notice).toContain("⏹");
    expect(notice).toContain("/stop");
  });

  // Round-3 finding 2: judging the kill BEFORE the suspect gate meant any bot with
  // `idle_kill_seconds <= idle_timeout_seconds` — e.g. the plausible "warn me at
  // 10 min, kill at 5 min" — was killed with ZERO on-card warning, because the
  // kill branch returned before the notice was ever patched. The notice must come
  // first whenever the silence has crossed the suspect threshold.
  it("BL-48 修订: an opted-in kill still shows the ⏳ notice first (kill budget == suspect threshold)", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;

    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_both", raw: {} };
          while (!killed) await new Promise((r) => setTimeout(r, 5));
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_both" });
        },
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        cot: "off",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      // Same value for both — the shape every BL-38 harness uses, and what a
      // "kill sooner than you warn me" config collapses to after the clamp.
      responseSurfaceIdleTimeoutMs: 30,
      responseSurfaceIdleKillMs: 30,
    });

    await handler.run();
    for (let i = 0; i < 400 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(killed).toBe(true); // the interrupt still happens…
    const statusPatches = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    // …and the user was told before it did.
    expect(statusPatches.some((p) => p.includes("仍在等待"))).toBe(true);
  });

  // BL-48 修订 (owner decision 2026-07-28): a silent turn is NOT killed unless
  // the operator opted in via `idle_kill_seconds`. The bridge cannot tell a hang
  // from a slow turn, and it does not know what the agent is being used for, so
  // it marks + reports instead of deciding. This test is the guard on that
  // default — it is the same stalled runner the PRB-9 test above kills, minus
  // responseSurfaceIdleKillMs.
  it("BL-48 修订: a silent turn is NOT killed when idle_kill_seconds is unset (default), and the card says it is still waiting", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;
    let released = false;

    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_quiet", raw: {} };
          // Silent well past the threshold, then finishes normally — exactly the
          // shape the old watchdog destroyed.
          while (!released) await new Promise((r) => setTimeout(r, 5));
          yield {
            type: "answer_snapshot",
            text: "LARKWAY_ANSWER_BEGIN\n熬过来了\nLARKWAY_ANSWER_END",
            raw: {},
          };
          resolveDone({ exitCode: 0, sessionId: "sess_quiet" });
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_quiet" });
        },
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        cot: "brief",
        cotSurface: "card",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 30, // suspect quickly…
      // …and NO responseSurfaceIdleKillMs — the whole point of this test.
    });

    await handler.run();

    // Let the watchdog tick many times over its threshold.
    await new Promise((r) => setTimeout(r, 400));
    expect(killed).toBe(false);

    // The stall is visible on the card, and the notice names the way out —
    // with no automatic kill, this status line IS the entire interface for a
    // stall, so it has to carry the stop affordance.
    const statusPatches = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    const waiting = statusPatches.filter((p) => p.includes("仍在等待"));
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.at(-1) ?? "").toContain("/stop");

    // Releasing the runner lets the turn finish normally — the work survived.
    released = true;
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(killed).toBe(false);
    expect(acked).toEqual(["om_msg"]);
  });

  // The ⏳ line must keep COUNTING, not be stamped once: with no automatic kill a
  // stall can legitimately continue without a deadline, and a frozen "已 3 分钟"
  // reading makes a 55-minute wedge look identical to a brief pause (independent
  // review 2026-07-28). Refresh cadence is rate-limited (IDLE_NOTICE_REFRESH_MS),
  // so this drives it with a threshold small enough for several refreshes.
  it("BL-48 修订: the waiting notice is refreshed while the silence lasts", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let released = false;

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_refresh", raw: {} };
        while (!released) await new Promise((r) => setTimeout(r, 5));
        yield {
          type: "answer_snapshot",
          text: "LARKWAY_ANSWER_BEGIN\n回来了\nLARKWAY_ANSWER_END",
          raw: {},
        };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_refresh" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        cot: "off",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 30,
      // Test-only override of the 60s production cadence. 700ms so the notices
      // land in DIFFERENT whole seconds — formatSilence rounds, so a sub-second
      // spread would read "0 秒" every time and prove nothing.
      idleNoticeRefreshMs: 700,
    });

    await handler.run();
    await new Promise((r) => setTimeout(r, 2400));

    const waiting = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload))
      .filter((p) => p.includes("仍在等待"));
    // More than one notice, and the reported silence GREW between them.
    expect(waiting.length).toBeGreaterThan(1);
    const seconds = waiting
      .map((p) => /已 (\d+) 秒/.exec(p)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number);
    expect(seconds.length).toBeGreaterThan(1);
    expect(seconds.at(-1)!).toBeGreaterThan(seconds[0]!);

    released = true;
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(acked).toEqual(["om_msg"]);
  });

  it("PRB-9: interrupts an idle-stuck CardKit turn as explicit failure (idle, not wall-clock)", async () => {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let runOpts: { timeoutMs?: number } | undefined;
    let killed = false;

    // Runner emits one event then STALLS with no further activity — the idle
    // watchdog must kill it; total-duration wall-clock must NOT be the trigger.
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { timeoutMs?: number };
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_idle", raw: {} };
          // Emit one reasoning delta so a COT-in-card panel exists this turn —
          // lets us assert the failure-path panel title below.
          yield { type: "thinking_delta", text: "思考中断测试", raw: {} };
          while (!killed) await new Promise((r) => setTimeout(r, 5));
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_idle" });
        },
      };
    };

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        // Opt into the in-card panel (default is now "bubble") so this test
        // still exercises the failure-path panel title.
        cot: "brief",
        cotSurface: "card",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 30, // tiny idle threshold for a fast, deterministic test
      // BL-48 修订: idle-kill is opt-in now — this suite is ABOUT the kill path,
      // so it asks for it explicitly (a default-config bot would just keep running).
      responseSurfaceIdleKillMs: 30,
    });

    await handler.run();
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Idle-kill opt-in does not invent a separate total wall-clock deadline.
    expect(runOpts?.timeoutMs).toBeUndefined();
    // The idle watchdog killed the stalled runner.
    expect(killed).toBe(true);
    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const finalMd = finalCardMarkdown(cardKitCalls);
    expect(finalMd).toContain("被中断");
    expect(finalMd).toContain("判定卡死");
    expect(finalMd).toContain("请重试");
    // BL-48: the card names the knob so an owner can fix a too-tight threshold
    // without coming to us.
    expect(finalMd).toContain("idle_timeout_seconds");
    expect(finalMd).not.toContain("请再 @ 我一次");
    const settings = cardKitCalls.find((c) => c.kind === "settings");
    expect(JSON.stringify(settings?.payload)).toContain("本轮被中断");
    // COT-in-card: the failed (idle-interrupted) turn settles the reasoning
    // panel with the errored title — proves handler wires markCotError() on the
    // failure path (was production-unreachable before). WP-4: the mid-turn
    // panel create may still be waiting on its patch timer when finalize runs
    // (and is then dropped); the final card carries the panel either way.
    const finalCard = cardKitCalls.filter((c) => c.kind === "updateCard").at(-1);
    expect(JSON.stringify(finalCard?.payload)).toContain("collapsible_panel");
    expect(JSON.stringify(finalCard?.payload)).toContain("思考中断测试");
    expect(JSON.stringify(finalCard?.payload)).toContain("思考过程（本轮出错）");
  });

  // BL-48 分级处置: the exact scenario that cost an adopter turn after turn —
  // a turn goes quiet well past the idle threshold (long prefill / silent
  // thinking / a phase the runner does not report) and then comes BACK. Before
  // grading, the watchdog killed it at 1× and the work was lost. Now 1× only
  // marks it suspect; the turn must survive and finalize normally.
  it("BL-48: silence past the idle threshold does NOT kill a turn that resumes before the 3× grace", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;

    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_slow", raw: {} };
          // 2.5× the threshold of silence, spread over ~10 watchdog ticks.
          // Threshold must stay well above the 50ms cadence FLOOR: at a 30ms
          // threshold the whole stall fits in one tick, and the test would pass
          // even with the grace multiplier set to 1 (i.e. prove nothing).
          await new Promise((r) => setTimeout(r, 1000));
          yield {
            type: "answer_snapshot",
            text: "慢，但没死",
            raw: {},
          };
          resolveDone({ exitCode: 0, sessionId: "sess_slow" });
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_slow" });
        },
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 400, // cadence = 100ms → the 1000ms stall spans ~10 ticks
      // Opt into a kill budget WIDER than the stall (the old hard-coded 3×
      // equivalent): the point is that a turn which resumes inside the grace is
      // never killed, so the budget has to be reachable-but-not-reached.
      responseSurfaceIdleKillMs: 1200
    });

    await handler.run();
    for (let i = 0; i < 400 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(killed).toBe(false);
    expect(acked).toEqual(["om_msg"]);
    const finalMd = finalCardMarkdown(cardKitCalls);
    expect(finalMd).toContain("慢，但没死");
    expect(finalMd).not.toContain("判定卡死");

    // Stage 1 must be VISIBLE: the status line said we were still waiting…
    const statusPatches = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    expect(statusPatches.some((p) => p.includes("仍在等待"))).toBe(true);
    // …and stopped saying so once the turn came back.
    expect(statusPatches.at(-1) ?? "").not.toContain("仍在等待");
  });

  // Re-arm: a turn may stall, recover, and stall again. The second stall must
  // be judged on its OWN silence (suspect state re-armed), and the card must
  // report that second gap — not the first one, and not the threshold.
  it("BL-48: suspect state re-arms after a recovery, and the kill card reports the measured silence", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;

    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_x", raw: {} };
          await new Promise((r) => setTimeout(r, 500)); // stall past 1×, recover
          yield { type: "thinking_delta", text: "回来了", raw: {} };
          while (!killed) await new Promise((r) => setTimeout(r, 10)); // stall again → kill
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_x" });
        },
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 300,
      responseSurfaceIdleKillMs: 900, // opt-in kill at 900ms of continuous silence
    });

    await handler.run();
    for (let i = 0; i < 600 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // The recovery did not spend the grace: the kill came from the SECOND
    // stall, which had to accumulate its own 900ms after 回来了.
    expect(killed).toBe(true);
    const finalMd = finalCardMarkdown(cardKitCalls);
    expect(finalMd).toContain("判定卡死");
    // Measured silence, rendered in seconds (~1s here) — NOT "1 分钟", which is
    // what a threshold-based or minute-rounded message would print.
    expect(finalMd).toMatch(/连续 \d+ 秒没有任何输出/);
    // The hint quotes THIS bot's threshold (300ms → 0s after rounding is
    // meaningless, so just assert it is not the hard-coded global default).
    expect(finalMd).toContain("idle_timeout_seconds");
    expect(finalMd).not.toContain("默认 180");
  });

  it("A3: does not kill an idle-stuck turn while a real tool call is in flight (tool_use with no matching tool_result yet)", async () => {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;

    // Runner emits tool_use then goes silent for well beyond the idle
    // threshold (multiple poll cadences) BEFORE emitting the matching
    // tool_result — simulating one long tool call (e.g. a slow build). The
    // idle watchdog must NOT kill this: A3 exempts idle judgment while a real
    // tool call is in flight, which is the whole point (previously this
    // pattern was indistinguishable from a real hang and got killed).
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_toolinflight", raw: {} };
        yield { type: "tool_use", toolName: "Bash", toolInput: { command: "slow build" }, raw: {} };
        await new Promise((r) => setTimeout(r, 800)); // >> 100ms idle threshold, several poll cadences
        yield { type: "tool_result", raw: {} };
        yield { type: "answer_snapshot", text: "build done", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify({
            status: "ready",
            last_message: "build done",
            updated_at: new Date().toISOString(),
          }),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_toolinflight" }),
      kill: () => {
        killed = true;
      },
    });

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      // Small idle threshold — would fire many times over during the 800ms tool
      // call if not exempted. Not smaller: the state-file write after the tool
      // result is itself silent, and on a loaded CI runner took >30ms.
      responseSurfaceIdleTimeoutMs: 100,
      // Kill deliberately ENABLED: proves the in-flight exemption holds even for a
      // bot that opted into automatic interrupts.
      responseSurfaceIdleKillMs: 100,
    });

    await handler.run();
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(killed).toBe(false);
    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const finalMd = finalCardMarkdown(cardKitCalls);
    expect(finalMd).toContain("build done");
    const settings = cardKitCalls.find((c) => c.kind === "settings");
    expect(JSON.stringify(settings?.payload)).not.toContain("本轮被中断");
  });

  it("A3 fix regression: toolsInFlight returns to 0 after a parallel tool-call batch (2 tool_use + both matching tool_result), so idle-kill still works afterward", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    let killed = false;

    // Mirrors what the FIXED claude parser now emits for one "user" message
    // containing 2 tool_result blocks (previously only 1 was yielded — see
    // src/claude/runner.test.ts's parser-level regression test). If
    // toolsInFlight didn't balance back to 0 here, the idle watchdog would
    // stay permanently exempted for the rest of the turn and the genuine
    // stall below would never get killed.
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_parallel_tools", raw: {} };
        yield { type: "tool_use", toolName: "Bash", toolInput: { command: "one" }, raw: {} };
        yield { type: "tool_use", toolName: "Bash", toolInput: { command: "two" }, raw: {} };
        yield { type: "tool_result", raw: {} };
        yield { type: "tool_result", raw: {} };
        // Genuine stall AFTER both tool calls resolved — must be killable.
        while (!killed) await new Promise((r) => setTimeout(r, 5));
      })(),
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_parallel_tools" }),
      kill: () => {
        killed = true;
      },
    });

    const { renderer, startArgs, finalizeArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 30,
      responseSurfaceIdleKillMs: 30,
    });

    await handler.run();
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // The idle watchdog DID kill the stalled runner — proof toolsInFlight
    // came back down to 0 after both tool_result events were counted.
    expect(killed).toBe(true);
    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(0);
    expect(finalizeArgs).toHaveLength(0);
    const finalMd = finalCardMarkdown(cardKitCalls);
    expect(finalMd).toContain("被中断");
  });

  it("批C: threads botConfig.model/effort through to the runner's RunOptions", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();
    let capturedOpts: { model?: string; effort?: string } | undefined;

    runClaudeImpl = (opts: unknown) => {
      capturedOpts = opts as { model?: string; effort?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_knobs", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_knobs" }),
        kill: () => {},
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        model: "claude-opus-4-8",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(capturedOpts?.model).toBe("claude-opus-4-8");
    expect(capturedOpts?.effort).toBe("high");
  });

  it("A0: threads onPerfMarker through to recordPerfSample with computed deltas + cumulative tool count", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();

    let actualPrompt = "";
    runClaudeImpl = (opts: unknown) => {
      actualPrompt = (opts as { prompt: string }).prompt;
      const { onPerfMarker } = opts as {
        onPerfMarker?: (marker: string, atMs: number) => void;
      };
      // Simulate a real runner's marker timeline — spawn at t0, then
      // increasing offsets for each subsequent marker.
      onPerfMarker?.("spawn", 1000);
      onPerfMarker?.("first_line", 1010); // +10ms
      onPerfMarker?.("session_init", 1040); // +40ms
      onPerfMarker?.("first_content", 1900); // +900ms
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_a0", raw: {} };
          yield { type: "tool_use", toolName: "Bash", toolInput: {}, raw: {} };
          yield { type: "tool_result", raw: {} };
          yield { type: "tool_use", toolName: "Read", toolInput: {}, raw: {} };
          yield { type: "tool_result", raw: {} };
          yield { type: "answer_snapshot", text: "done", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_a0" }),
        kill: () => {},
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    let capturedSample: PerfSample | undefined;

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      recordPerfSample: async (sample) => {
        capturedSample = sample;
      },
    });

    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(capturedSample).toBeDefined();
    expect(capturedSample).toMatchObject({
      botId: "frontend",
      threadId: "om_msg",
      backend: "claude",
      spawnToFirstLineMs: 10,
      spawnToSessionInitMs: 40,
      spawnToFirstContentMs: 900,
      toolUseCount: 2, // cumulative — both tool_use events, even though each already resolved (toolsInFlight back to 0)
      promptChars: actualPrompt.length,
      promptMode: "full",
      exitCode: 0,
    });
    expect(typeof capturedSample?.turnDurationMs).toBe("number");
    expect(capturedSample?.turnDurationMs).toBeGreaterThanOrEqual(0);
    expect(capturedSample?.spawnToFirstAnswerMs).toBeGreaterThanOrEqual(0);
    expect(capturedSample?.spawnToFirstAnswerMs).toBeLessThanOrEqual(capturedSample!.turnDurationMs);
    expect(capturedSample?.runnerError).toBeUndefined();
  });

  it("WP-0: the perf sample carries the turn timeline, segment timings, usage and wrapper size", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();
    let actualPrompt = "";
    runClaudeImpl = (opts: unknown) => {
      actualPrompt = (opts as { prompt: string }).prompt;
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_wp0", raw: {} };
          yield { type: "answer_snapshot", text: "done", raw: {} };
          yield {
            type: "result",
            stopReason: "end_turn",
            raw: {},
            usage: { inputTokens: 12, cacheCreationTokens: 300, cacheReadTokens: 9000, outputTokens: 250, requests: 2 },
            lastRequestInputTokens: 5207,
          };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_wp0" }),
        kill: () => {},
      };
    };
    const wsAt = Date.now();
    const { client } = makeClient({ ...makeEvent(), ws_at: wsAt });
    const { store } = makeSessionStore();
    const samples: PerfSample[] = [];
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: makeCardRenderer().renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      recordPerfSample: async (sample) => {
        samples.push(sample);
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(samples).toHaveLength(1);
    const s = samples[0]!;
    expect(s).toMatchObject({
      messageCreateAt: 1700000000000,
      wsAt,
      usage: { inputTokens: 12, cacheCreationTokens: 300, cacheReadTokens: 9000, outputTokens: 250, requests: 2 },
      lastRequestInputTokens: 5207,
      promptChars: actualPrompt.length,
      wrapperChars: actualPrompt.length - "看下进度".length,
      exitCode: 0,
    });
    expect(s.runnerError).toBeUndefined();
    // Timeline points are monotone in handling order.
    const order = [
      s.wsAt, s.enqueueAt, s.handleStartAt, s.runnerRunAt, s.runnerDoneAt,
      s.finalizeStartAt, s.finalizeEndAt, s.finishedAt,
    ];
    expect(order.every((t) => typeof t === "number")).toBe(true);
    for (let i = 1; i < order.length; i++) expect(order[i]!).toBeGreaterThanOrEqual(order[i - 1]!);
    expect(s.preRunner).toMatchObject({ rosterCache: "skip" });
    expect(s.preRunner?.promptRenderMs).toBeGreaterThanOrEqual(0);
    expect(s.preRunner?.receivedHookMs).toBeGreaterThanOrEqual(0);
    expect(s.preRunner?.cardReplyMs).toBeGreaterThanOrEqual(0); // fake client: no split timings
    expect(s.preRunner?.reactionAddMs).toBeGreaterThanOrEqual(0);
    expect(s.preRunner?.reactionRemoveMs).toBeGreaterThanOrEqual(0);
    expect(s.preRunner?.legacyCardMs).toBeUndefined(); // CardKit surface, no fallback
    // finalize always sends at least the final card entity + settings.
    expect(s.postRunner?.cardkitCalls).toBeGreaterThanOrEqual(2);
    expect(s.postRunner?.cardkitCallMsMax).toBeGreaterThanOrEqual(s.postRunner!.cardkitCallMsP50!);
  });

  it("WP-0: a throw after the runner finished still writes the sample — without runnerError", async () => {
    await seedWorktree("om_msg");
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_wp0b", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_wp0b" }),
      kill: () => {},
    });
    const { client } = makeClient(makeEvent());
    const { store } = makeSessionStore();
    const samples: PerfSample[] = [];
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: makeCardRenderer({ failFinalize: true }).renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      recordPerfSample: async (sample) => {
        samples.push(sample);
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ exitCode: 0 });
    expect(samples[0]?.runnerError).toBeUndefined();
    expect(typeof samples[0]?.runnerDoneAt).toBe("number");
    expect(typeof samples[0]?.finalizeStartAt).toBe("number");
    expect(samples[0]?.finalizeEndAt).toBeUndefined(); // finalize threw
    expect(samples[0]?.finishedAt).toBeUndefined();
    // legacy (non-CardKit) surface: the card start and the reaction removal are timed
    expect(samples[0]?.preRunner?.legacyCardMs).toBeGreaterThanOrEqual(0);
    expect(samples[0]?.preRunner?.reactionAddMs).toBeGreaterThanOrEqual(0);
    expect(samples[0]?.preRunner?.reactionRemoveMs).toBeGreaterThanOrEqual(0);
  });

  it("WP-0: a tail outliving the budget still writes the sample, once — without the points it never reached", async () => {
    await seedWorktree("om_msg");
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_wp0c", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
        yield {
          type: "result",
          stopReason: "end_turn",
          raw: {},
          usage: { inputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 800, outputTokens: 4 },
        };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_wp0c" }),
      kill: () => {},
    });
    // The legacy card's finalize (the delivery tail) hangs until released.
    let releaseFinalize!: () => void;
    const finalizeGate = new Promise<void>((resolve) => {
      releaseFinalize = resolve;
    });
    const base = makeCardRenderer();
    const renderer = {
      ...base.renderer,
      async start(messageId: string, startOpts?: { replyInThread?: boolean; threadId?: string }) {
        const handle = await base.renderer.start(messageId, startOpts);
        return {
          ...handle,
          finalize: async (a: FinalizeArgs) => {
            await finalizeGate;
            await handle.finalize(a);
          },
        };
      },
    };
    const { client, acked } = makeClient(makeEvent());
    const { store } = makeSessionStore();
    const samples: PerfSample[] = [];
    let resolveFirstSample!: () => void;
    const firstSample = new Promise<void>((resolve) => {
      resolveFirstSample = resolve;
    });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      perfSampleTailBudgetMs: 20,
      recordPerfSample: async (sample) => {
        samples.push(sample);
        resolveFirstSample();
      },
    });

    await handler.run();
    await firstSample;
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ exitCode: 0, usage: { cacheReadTokens: 800 } });
    expect(samples[0]?.runnerError).toBeUndefined();
    expect(typeof samples[0]?.runnerDoneAt).toBe("number");
    expect(typeof samples[0]?.finalizeStartAt).toBe("number");
    expect(samples[0]?.finalizeEndAt).toBeUndefined(); // still hanging when the budget ran out
    expect(samples[0]?.finishedAt).toBeUndefined();
    expect(acked).toEqual([]);

    releaseFinalize();
    await handler.whenAllTurnsSettled();
    expect(acked).toEqual(["om_msg"]);
    expect(samples).toHaveLength(1); // the delivered turn does not write a second row
  });

  it("A1 (agent_workspace): creates the CardKit placeholder card BEFORE the (local-fs-only) prewarm work", async () => {
    // agent_workspace has no bridge-managed git worktree at all — the A1
    // early-card path is safe here (see the BLOCKER writeup on the legacy
    // regression test below for why legacy does NOT get this treatment).
    // "prewarm" in this runtime is ensureAgentWorkspace's local fs writes
    // (AGENTS.md etc.) — verify the card is created before those land.
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "frontend", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    let agentsMdExistedAtCardCreate: boolean | undefined;

    const cardKitClient: OutboundCardKitClient = {
      async createCardReply() {
        agentsMdExistedAtCardCreate = await stat(join(workspacePath, "AGENTS.md"))
          .then(() => true)
          .catch(() => false);
        return { cardId: "card_entity", messageId: "card_message" };
      },
      async createCardEntity() {
        throw new Error("unused");
      },
      async replyCardEntity() {
        throw new Error("unused");
      },
      async updateCardEntity() {},
      async streamElementContent() {},
      async createElements() {},
      async deleteElement() {},
      async patchElement() {},
      async updateElement() {},
      async updateCardSettings() {},
    };

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_a1_aw", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_a1_aw" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        runtime: "agent_workspace",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    // The card was created before ensureAgentWorkspace's AGENTS.md write...
    expect(agentsMdExistedAtCardCreate).toBe(false);
    // ...but the (local-fs) prewarm still ran, just after.
    await expect(stat(join(workspacePath, "AGENTS.md"))).resolves.toBeTruthy();
  });

  it("A1 BLOCKER regression (legacy + CardKit, first turn): worktreePath must NOT be materialized before git prewarm runs; the card is created only after", async () => {
    const threadId = "om_msg";
    // Deliberately do NOT seedWorktree: this is a first turn on legacy
    // runtime. Before the fix, writeCardKitFile's mkdir-recursive would
    // pre-materialize worktreePath as a plain (non-git) directory BEFORE the
    // BL-8 existence/health probe ran — misdetecting it as either a corrupted
    // migrated worktree (rm -rf'd, destroying the crash-recovery
    // cardkit.json) or (if some ancestor dir happens to be git-tracked) as an
    // already-healthy worktree, permanently skipping `git worktree add`. The
    // fix: legacy runtime keeps the baseline ordering — card created only
    // after the worktree definitely exists.
    await seedRepoCachePath();
    let spawnCallsAtCardCreate = -1;
    let stateFileExistedAtCardCreate: boolean | undefined;
    const worktreePath = join(root, threadId);

    const cardKitClient: OutboundCardKitClient = {
      async createCardReply() {
        spawnCallsAtCardCreate = spawnCalls.length;
        // Anchor: by the time the card is created, the FULL provisioning
        // pipeline (worktree add → settings → ensureStateFile) has already
        // run and legitimately materialized worktreePath — not a mkdir
        // shortcut racing ahead of it. state.json only exists once
        // ensureStateFile has run, which in the fixed ordering is the LAST
        // provisioning step before card creation.
        stateFileExistedAtCardCreate = await stat(stateFileMod.stateFilePathOf(worktreePath))
          .then(() => true)
          .catch(() => false);
        return { cardId: "card_entity", messageId: "card_message" };
      },
      async createCardEntity() {
        throw new Error("unused");
      },
      async replyCardEntity() {
        throw new Error("unused");
      },
      async updateCardEntity() {},
      async streamElementContent() {},
      async createElements() {},
      async deleteElement() {},
      async patchElement() {},
      async updateElement() {},
      async updateCardSettings() {},
    };

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_a1_legacy", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_a1_legacy" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    // ANCHOR: the full provisioning pipeline (incl. ensureStateFile, the very
    // last step before card creation in the fixed ordering) had already run
    // by card-creation time — proof writeCardKitFile's mkdir-recursive never
    // got a chance to race ahead of the real `git worktree add` + BL-8 probe.
    expect(stateFileExistedAtCardCreate).toBe(true);
    // The card was created only AFTER the prewarm git work (fetch + worktree add).
    expect(spawnCallsAtCardCreate).toBeGreaterThan(0);
    expect(spawnCalls.some((c) => c.args.includes("fetch"))).toBe(true);
    expect(spawnCalls.some((c) => c.args.includes("worktree"))).toBe(true);
  });

  it("A4: backgrounds the primary repo fetch on a continuation turn instead of blocking the turn on it", async () => {
    const threadId = "om_msg";
    // Pre-existing worktree dir + the (default, unpatched) rev-parse spawn
    // reporting success = a healthy continuation-turn worktree, i.e. this
    // turn will NOT run `git worktree add` and so must not need to await the
    // fetch either.
    await seedWorktree(threadId);
    await seedRepoCachePath();
    spawnDelayMs = (_cmd, args) => (args[0] === "fetch" ? 300 : null);

    const { client: cardKitClient } = makeCardKitClient();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_a4_bg", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_a4_bg" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    const startedAt = Date.now();
    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const elapsedMs = Date.now() - startedAt;

    expect(acked).toEqual(["om_msg"]);
    // The turn finished well before the 300ms fetch resolved — proof it was
    // never awaited (the old behavior would have blocked ~300ms here).
    expect(elapsedMs).toBeLessThan(300);
    expect(spawnCalls.some((c) => c.args[0] === "fetch")).toBe(true);
    expect(spawnCalls.some((c) => c.args[0] === "worktree")).toBe(false);
  });

  it("A4: awaits the primary repo fetch on a first turn (about to `git worktree add`)", async () => {
    const threadId = "om_msg";
    // No seedWorktree(): first turn — worktreePath does not exist as a real
    // git worktree yet. rev-parse must fail so the BL-8 health check
    // correctly reports "not yet a real worktree" (mirroring what a real
    // empty/non-git dir does) — see the A1 test above for the same setup.
    await seedRepoCachePath();
    spawnShouldFail = (_cmd, args) => args.includes("rev-parse");
    spawnDelayMs = (_cmd, args) => (args[0] === "fetch" ? 150 : null);

    const { client: cardKitClient } = makeCardKitClient();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_a4_await", raw: {} };
        yield { type: "answer_snapshot", text: "done", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_a4_await" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    const startedAt = Date.now();
    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const elapsedMs = Date.now() - startedAt;

    expect(acked).toEqual(["om_msg"]);
    // The turn genuinely waited on the 150ms fetch before proceeding — a
    // first-turn branch must never be cut from a stale (un-fetched) base.
    expect(elapsedMs).toBeGreaterThanOrEqual(140);
    expect(spawnCalls.some((c) => c.args[0] === "worktree")).toBe(true);
  });

  it("PRB-6/§11.3: injects peer @ open_ids from the live roster (same app scope), not the static config id", async () => {
    const threadId = "om_msg";
    await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();
    let capturedPrompt = "";

    runClaudeImpl = (opts: unknown) => {
      capturedPrompt = (opts as { prompt?: string }).prompt ?? "";
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_roster", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_roster" }),
        kill: () => {},
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      peers: [{ id: "ou_cfg_elon", name: "Elon", description: "coord" }],
      // Live roster returns a DIFFERENT (same-app-scope) id than the static config.
      resolveLiveRoster: async () => new Map([["Elon", "ou_live_elon"]]),
    });

    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // The prompt the runner received must @-target the LIVE id, never the stale
    // config id — that's the correct-delivery guarantee (Turing rework).
    expect(capturedPrompt).toContain("<peer-bots>");
    expect(capturedPrompt).toContain("ou_live_elon");
    expect(capturedPrompt).not.toContain("ou_cfg_elon");
  });

  it("adopts the already-visible CardKit reply when idConvert fails instead of creating a second card", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "复用已发出的占位卡",
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const calls: string[] = [];
    const cardKitClient: OutboundCardKitClient = {
      async createCardReply() {
        calls.push("createCardReply");
        throw new CardKitReplyConversionError("om_existing_cardkit");
      },
      async createCardEntity() {
        throw new Error("unused");
      },
      async replyCardEntity() {
        throw new Error("unused");
      },
      async updateCardEntity() {},
      async streamElementContent() {},
      async createElements() {},
      async deleteElement() {},
      async patchElement() {},
      async updateElement() {},
      async updateCardSettings() {},
    };

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_convert", raw: {} };
        yield { type: "answer_snapshot", text: "answer", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_convert" }),
      kill: () => {},
    });

    const { renderer, startArgs, handleForArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    await whenFinalized;

    expect(calls).toEqual(["createCardReply"]);
    expect(startArgs).toHaveLength(0);
    expect(handleForArgs).toEqual(["om_existing_cardkit"]);
    expect(finalizeArgs[0]?.finalText).toBe("复用已发出的占位卡");
  });

  it("falls back to a visible legacy card if CardKit finalize fails", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "CardKit 失败也要可见",
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient({ failFinalize: true });

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_fallback", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_fallback" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
    });

    await handler.run();
    await whenFinalized;
    // whenFinalized fires at card.finalize; the turn then writes trailing ledger
    // files (updateCardKitRecord / deleteCardFile) before it settles. Wait for
    // the real turn boundary so assertions + afterEach cleanup don't race them.
    await handler.whenAllTurnsSettled();

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(false);
    expect(finalizeArgs[0]?.failureReason).toContain("CardKit finalize failed");
  });

  it("sends a create-only post if CardKit finalize and legacy card fallback both fail", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "双失败仍要可见",
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient({ failFinalize: true });
    const { client: postClient, calls: postCalls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_post_fallback", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_post_fallback" }),
      kill: () => {},
    });

    const { renderer, startArgs } = makeCardRenderer({ failStart: true });
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      postClient,
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(1);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.kind).toBe("create");
    expect(postCalls[0]?.replyToMessageId).toBe("om_msg");
    expect(postCalls[0]?.replyInThread).toBe(true);
    expect(postCalls[0]?.idempotencyKey).toMatch(/^lw-p-/);
    expect(postCalls[0]?.content).toContain("双失败仍要可见");
    expect(postCalls[0]?.content).toContain("legacy visible card fallback also failed");
  });

  it("sends a create-only post if hard-failure CardKit finalize and legacy card fallback both fail", async () => {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient({ failFinalize: true });
    const { client: postClient, calls: postCalls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_hard_failure", raw: {} };
      })(),
      done: new Promise((_, reject) => {
        setTimeout(() => reject(new Error("agent crashed before state")), 0);
      }),
      kill: () => {},
    });

    const { renderer, startArgs } = makeCardRenderer({ failStart: true });
    const { store } = makeSessionStore();
    const { client, acked, unhandled } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      postClient,
    });

    await handler.run();
    // Sync on the REAL turn boundary: the failure path settles (markUnhandled)
    // EARLY to release the @ for re-dispatch, then still renders the fallback
    // card + create-only post. Polling `unhandled` raced those trailing renders
    // (startArgs / postCalls not yet populated → flaky) and cleanup raced the
    // cardkit.json.tmp→final rename (ENOENT). whenAllTurnsSettled() waits until
    // handleOne fully returned and all trailing I/O drained.
    await handler.whenAllTurnsSettled();

    expect(acked).toEqual([]);
    expect(unhandled).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(1);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.kind).toBe("create");
    expect(postCalls[0]?.replyToMessageId).toBe("om_msg");
    expect(postCalls[0]?.replyInThread).toBe(true);
    expect(postCalls[0]?.idempotencyKey).toMatch(/^lw-p-/);
    expect(postCalls[0]?.content).toContain("本轮未能完成");
    expect(postCalls[0]?.content).toContain("unknown");
    expect(postCalls[0]?.content).not.toContain("agent crashed before state");
    expect(postCalls[0]?.content).toContain("CardKit failure finalize failed");
    expect(postCalls[0]?.content).toContain("legacy visible card fallback also failed");
    expect(await readPostFile(wt)).toBeNull();
  });

  it("uses legacy card fallback instead of post editing when CardKit is disabled", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "隔离配置走 post-only",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_post_enabled", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_post_enabled" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toBe("隔离配置走 post-only");
    expect(calls).toHaveLength(0);
    const ledger = await readPostFile(wt);
    expect(ledger).toBeNull();
  });

  it("sends a create-only post when CardKit is disabled and legacy card start fails", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "非 CardKit 路径也必须有最终可见面",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls: postCalls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cardkit_disabled_card_start_failed", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cardkit_disabled_card_start_failed" }),
      kill: () => {},
    });

    const { renderer, startArgs } = makeCardRenderer({ failStart: true });
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(acked).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(2);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.kind).toBe("create");
    expect(postCalls[0]?.replyToMessageId).toBe("om_msg");
    expect(postCalls[0]?.replyInThread).toBe(true);
    expect(postCalls[0]?.idempotencyKey).toMatch(/^lw-p-/);
    expect(postCalls[0]?.content).toContain("非 CardKit 路径也必须有最终可见面");
    expect(postCalls[0]?.content).toContain("initial legacy visible card start failed");
    expect(postCalls[0]?.content).toContain("late legacy visible card fallback start failed");
    expect(await readPostFile(wt)).toBeNull();
  });

  it("sends a create-only post on hard failure when no CardKit or legacy card surface exists", async () => {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls: postCalls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_no_surface_hard_failure", raw: {} };
      })(),
      done: new Promise((_, reject) => {
        setTimeout(() => reject(new Error("agent crashed before visible surface")), 0);
      }),
      kill: () => {},
    });

    const { renderer, startArgs } = makeCardRenderer({ failStart: true });
    const { store } = makeSessionStore();
    const { client, acked, unhandled } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    // Sync on the REAL turn boundary: the failure path settles (markUnhandled)
    // EARLY to release the @ for re-dispatch, then still renders the fallback
    // card + create-only post. Polling `unhandled` raced those trailing renders
    // (startArgs / postCalls not yet populated → flaky) and cleanup raced the
    // cardkit.json.tmp→final rename (ENOENT). whenAllTurnsSettled() waits until
    // handleOne fully returned and all trailing I/O drained.
    await handler.whenAllTurnsSettled();

    expect(acked).toEqual([]);
    expect(unhandled).toEqual(["om_msg"]);
    expect(startArgs).toHaveLength(1);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.kind).toBe("create");
    expect(postCalls[0]?.replyToMessageId).toBe("om_msg");
    expect(postCalls[0]?.replyInThread).toBe(true);
    expect(postCalls[0]?.idempotencyKey).toMatch(/^lw-p-/);
    expect(postCalls[0]?.content).toContain("本轮未能完成");
    expect(postCalls[0]?.content).toContain("unknown");
    expect(postCalls[0]?.content).not.toContain("agent crashed before visible surface");
    expect(postCalls[0]?.content).toContain("legacy visible card was unavailable before agent failure");
    expect(await readPostFile(wt)).toBeNull();
  });

  it("honors the response-surface kill switch even when post outbound is otherwise configured", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "kill switch 下仍必须可见",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_kill_switch", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_kill_switch" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: true,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("kill switch 下仍必须可见");
    expect(calls).toHaveLength(0);
    expect(await readPostFile(wt)).toBeNull();
  });

  it("uses legacy card directly when CardKit is disabled even if post update would fail", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "post 失败必须有可见 fallback",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient({ failUpdate: true });

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_post_failed", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_post_failed" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("post 失败必须有可见 fallback");
    expect(calls).toHaveLength(0);
    expect(await readPostFile(wt)).toBeNull();
  });

  it("does not create a new post when an older pending ledger entry exists", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "existing ledger 必须等可见卡后再终态",
      response_surface: {
        mode: "post",
        primary: "post",
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedPendingPostLedger(wt, finalState.last_message);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_existing_pending", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_existing_pending" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(calls).toHaveLength(0);
    const ledger = await readPostFile(wt);
    expect(ledger?.posts).toHaveLength(1);
    expect(ledger?.posts.some((post) => post.status === "pending")).toBe(true);
  });

  it("uses legacy card directly for disallowed post mentions when CardKit is disabled", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "policy blocked 也必须先有可见卡",
      response_surface: {
        mode: "post",
        primary: "post",
        post: { mentions: [{ user_id: "user_blocked", label: "Blocked" }] },
      },
      updated_at: "2026-06-26T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: postClient, calls } = makePostClient();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_surface_policy_blocked", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_surface_policy_blocked" }),
      kill: () => {},
    });

    const { renderer, startArgs, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: ["user_blocked"],
          allowed_mention_open_ids: [],
        },
      },
      postClient,
    });

    await handler.run();
    await whenFinalized;

    expect(startArgs).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("policy blocked 也必须先有可见卡");
    expect(calls).toHaveLength(0);
    expect(await readPostFile(wt)).toBeNull();

    // Reconciliation checks each directory for live processes. This fixture
    // has no real runner; avoid a host process scan (PowerShell CIM on Windows,
    // which uses execFile and bypasses this suite's spawn-only mock).
    const findPids = vi.spyOn(housekeeping, "findPidsByWorktree").mockResolvedValue([]);
    await reconcileOrphanedCards({
      worktreesDir: root,
      botId: "frontend",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      log: () => {},
    });
    expect(findPids).toHaveBeenCalledWith(wt);
    expect(startArgs).toHaveLength(1);
    expect(await readPostFile(wt)).toBeNull();
  });

  it("late-stage state.json WITHOUT dev_url is NOT probed and NOT demoted (status=ready → success)", async () => {
    // parseMessage derives threadId from root_id || message_id; makeEvent() has
    // no root_id, so the per-thread worktree dir is named after message_id.
    const threadId = "om_msg";
    // A bot may still write a legacy `stage` business field — z.object STRIPS it;
    // the bridge only reads `status`. Pass it via a loose object to prove the
    // extra key is harmless (StateFile no longer types `stage`).
    const finalState = {
      stage: "internal_test",
      status: "ready",
      last_message: "已走灰度,MR 已提",
      updated_at: "2026-05-29T13:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath(); // ensureRepoClone noop path: base already has .git

    // runClaude writes the "fresh" state.json during the stream, then exits.
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_v2", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_v2" }),
      kill: () => {},
    });

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    await whenFinalized; // run() is fire-and-forget; wait for the turn to finalize

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    // Bot's last_message is rendered verbatim — no "阶段回退" copy.
    expect(finalizeArgs[0]?.finalText).toBe("已走灰度,MR 已提");
    expect(finalizeArgs[0]?.mentionOpenId).toBeUndefined();
    expect(finalizeArgs[0]?.failureReason).toBeUndefined();
  });

  // BL-49 (2026-07-27 dogfood): a bridge-CREATED card (v5 `create`) must be
  // claimed in comment mode, exactly like a 任务派单 claim. Before this, it fell
  // through to full mode and the pre-v4.1 writeback patched the description,
  // auto-ticked completion off `done: true`, and auto-reopened — so the user's
  // very first sight of the task was already `status: done`.
  it("claims a BRIDGE-CREATED task in comment mode (no description patch / no auto-complete)", async () => {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_bl49", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(
            {
              status: "ready",
              last_message: "查完了",
              task_handle: { create: { summary: "跨轮次的活" }, done: true },
              updated_at: "2026-07-27T08:00:00.000Z",
            },
            null,
            2,
          ),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_bl49" }),
      kill: () => {},
    });

    const claimCalls: Array<Record<string, unknown>> = [];
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      taskHandleDeclare: async () => ({ createdGuid: "g-new", outcomes: [] }),
      taskHandleClaim: async (patch) => {
        claimCalls.push(patch as unknown as Record<string, unknown>);
      },
    });

    await handler.run();
    await whenFinalized;

    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]).toMatchObject({ taskGuid: "g-new", mode: "comment" });
  });

  it("passes agent-declared image_blocks from fresh state.json into card.finalize", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "平台正文",
      image_blocks: [
        {
          img_key: "img_v3_preview_001",
          alt: "平台图片预览",
          title: "预览图",
          mode: "fit_horizontal",
          preview: true,
        },
      ],
      updated_at: "2026-06-25T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_img", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_img" }),
      kill: () => {},
    });

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    await whenFinalized;

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toBe("平台正文");
    expect(finalizeArgs[0]?.imageBlocks).toEqual(finalState.image_blocks);
  });

  it("passes ordered content_blocks from fresh state.json into card.finalize", async () => {
    const threadId = "om_msg";
    const finalState = {
      status: "ready",
      last_message: "legacy body should be ignored by renderer",
      image_blocks: [{ img_key: "img_v3_legacy" }],
      content_blocks: [
        { type: "markdown", content: "正文 1" },
        { type: "image", img_key: "img_v3_preview_001", alt: "图 1", mode: "fit_horizontal", preview: true },
        { type: "markdown", content: "正文 2" },
      ],
      updated_at: "2026-06-25T10:00:00.000Z",
    };
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_content", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_content" }),
      kill: () => {},
    });

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    await whenFinalized;

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toBe("legacy body should be ignored by renderer");
    expect(finalizeArgs[0]?.imageBlocks).toEqual([
      {
        img_key: "img_v3_legacy",
        alt: "图片预览",
        mode: "fit_horizontal",
        preview: true,
      },
    ]);
    expect(finalizeArgs[0]?.contentBlocks).toEqual(finalState.content_blocks);
  });

  it("releases the message as unhandled when handleOne throws BEFORE the main try (e.g. addProcessingReaction rejects)", async () => {
    // Regression: the dispatcher adds the message to inFlightMessageIds BEFORE
    // handleOne runs, but the FAILURE catch only covers the main try opened
    // after card-start. A throw before that (here: a TLS-blip-style reject from
    // the addProcessingReaction network call) used to escape to run()'s queue
    // .catch (console.error only) → message stuck in-flight forever → no reply.
    // The top-level settle guard must release it as UNHANDLED so the next
    // gap-fill window can re-dispatch it.
    runClaudeImpl = () => {
      throw new Error("runner must not start when handleOne throws before the main try");
    };

    const acked: string[] = [];
    const unhandled: string[] = [];
    const client = {
      // eslint-disable-next-line @typescript-eslint/require-await
      async *events() {
        yield makeEvent();
      },
      addProcessingReaction: async (_id: string) => {
        // Transient network failure exactly at the pre-main-try call site.
        throw new Error("TLS handshake timeout");
      },
      removeProcessingReaction: async (_id: string) => {},
      acknowledgeMessage: (id: string) => {
        acked.push(id);
      },
      markHandled: (id: string) => {
        acked.push(id);
      },
      markUnhandled: (id: string) => {
        unhandled.push(id);
      },
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    // run() is fire-and-forget; the turn settles in the queue's .finally. Yield
    // a few microtask turns so the dispatched promise chain (and our settle
    // guard's finally) has run.
    await handler.whenAllTurnsSettled();

    // The runner must never have started.
    expect(runnerBackends).toHaveLength(0);
    // The message must be RELEASED as unhandled (re-dispatchable), not stranded.
    expect(unhandled).toEqual(["om_msg"]);
    // And it must NOT be marked handled/seen (that would permanently bury it).
    expect(acked).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// COT bubble timeline ordering (bubble created before the answer card)
// ---------------------------------------------------------------------------

describe("handleOne — COT bubble ordering (before the card)", () => {
  const READY_STATE = {
    status: "ready",
    last_message: "答案正文",
    updated_at: "2026-07-05T10:00:00.000Z",
  };

  function bubbleBotConfig() {
    return {
      id: "frontend",
      name: "Frontend",
      turn_taking_limit: 10,
      backend: "claude",
      cot: "brief" as const,
      cotSurface: "bubble" as const,
      response_surface_prototype: {
        enabled: true,
        allowed_chats: [],
        allowed_threads: ["om_msg"],
        kill_switch: false,
        post_outbound_enabled: false,
        cardkit_streaming_enabled: true,
        allow_agent_mentions: true,
        denied_mention_open_ids: [],
        allowed_mention_open_ids: [],
      },
    };
  }

  async function runTurn(opts: {
    cotClient: OutboundCotClient;
    cotBubbleCreateBudgetMs?: number;
    onCardCreate?: () => void;
    errorTurn?: boolean;
    /** true → the topic already exists (isNewThread=false → bubble before card). */
    existingTopic?: boolean;
    /** true → both card surfaces fail so no card message id exists (fallback path). */
    noCard?: boolean;
    /**
     * true -> the turn RESOLVES with a non-zero exit and no state.json: a failure
     * that is neither an idle interrupt nor a /stop. `errorTurn` cannot stand in
     * for it (it rejects, so the outer catch sets the bubble outcome and the
     * derivation under test is bypassed).
     */
    resolvedFailure?: boolean;
    /** true → a stall-nudge/comment-relay shaped event (fake message_id + root anchor). */
    syntheticTrigger?: boolean;
  }) {
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient(
      opts.noCard ? { failCreate: true } : {},
    );
    if (opts.onCardCreate) {
      const orig = cardKitClient.createCardEntity.bind(cardKitClient);
      cardKitClient.createCardEntity = async (card) => {
        opts.onCardCreate!();
        return orig(card);
      };
    }
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_order", raw: {} };
        if (!opts.errorTurn && !opts.resolvedFailure) {
          await writeFile(stateFileMod.stateFilePathOf(wt), JSON.stringify(READY_STATE, null, 2), "utf8");
        }
      })(),
      done: opts.errorTurn
        ? Promise.reject(new Error("mock runner crash"))
        : Promise.resolve({
            exitCode: opts.resolvedFailure ? 1 : 0,
            sessionId: "sess_order",
          }),
      kill: () => {},
    });
    const { renderer } = makeCardRenderer(opts.noCard ? { failStart: true } : {});
    const { store } = makeSessionStore();
    if (opts.existingTopic) {
      // Non-empty get() → existing = truthy → isNewThread=false → bubble first.
      store.get = (() =>
        ({ threadId, sessionId: "prev", lastActiveTs: 0 })) as unknown as typeof store.get;
    }
    const event = opts.syntheticTrigger
      ? {
          // Exactly what main.ts's enqueueNudgeTurn builds: a fabricated id for
          // dedup plus the topic ROOT as the real reply anchor.
          ...makeEvent(),
          message_id: `synthetic-task-stall-${threadId}-1700000000000`,
          reply_anchor_message_id: threadId,
          thread_id: threadId,
          root_id: threadId,
          larkway_trigger_type: "task_stall",
        }
      : makeEvent();
    const { client, acked, unhandled } = makeClient(event);
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: bubbleBotConfig(),
      cardKitClient,
      cotClient: opts.cotClient,
      cotBubbleCreateBudgetMs: opts.cotBubbleCreateBudgetMs,
    });
    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0 && unhandled.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { acked, unhandled, cardKitCalls };
  }

  // Round-6 finding 2: the ledger delete was added to the success path only, so every
  // turn whose `done` REJECTS — the documented cold-claude contract for a
  // self-initiated non-zero exit — stranded cot.json, leaving the boot sweep to
  // re-complete an already-completed bubble.
  it("BL-48: a rejecting turn still drops cot.json (the outer-catch path)", async () => {
    const cotFileMod = await import("./cotFile.js");
    const wtPath = join(root, "om_msg");
    const cotClient: OutboundCotClient = {
      async create() {
        return { cotId: "cot_reject", messageId: "om_cot_reject" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {
        await new Promise((r) => setTimeout(r, 40)); // model a real round-trip
      },
    };

    await runTurn({ cotClient, existingTopic: true, errorTurn: true });

    for (let i = 0; i < 200 && (await cotFileMod.readCotFile(wtPath)) !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await cotFileMod.readCotFile(wtPath)).toBeNull();
  });

  // BL-48: the bubble's cot_id/message_id must reach disk. A bubble is "in
  // progress" purely because nobody completed it, and a live probe confirms the
  // platform never times one out (still `Working` after 58 min), so a bridge that
  // dies with the ref only in memory leaves it spinning forever. Boot reconcile
  // can only fix that if the ledger exists.
  // The REAL guard for deriving the bubble outcome from `success` rather than from
  // `interruptedByIdle || stoppedByUser`: a turn that fails WITHOUT either flag set.
  // The baseline expression yields `done` for it while the card is red — the two
  // surfaces disagreeing is exactly what the move fixed, and nothing else in the
  // suite discriminates (independent review, round 5).
  it("BL-48: a failed turn completes the bubble as error, not done", async () => {
    const completes: string[] = [];
    const cotClient: OutboundCotClient = {
      async create() {
        return { cotId: "cot_fail", messageId: "om_cot_fail" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete(_ref, reason) {
        completes.push(reason);
      },
    };

    await runTurn({ cotClient, existingTopic: true, resolvedFailure: true });

    expect(completes).toEqual(["error"]);
  });

  // Documents the bubble outcome for the `state.json status=ready` + non-zero exit
  // case (the runner's grace timer SIGTERMs claude when a non-detached grandchild
  // blocks exit — an OS quirk, not a failure).
  //
  // NOT a guard for moving `cotTurnOutcome` behind the success computation: the
  // baseline expression (`interruptedByIdle || stoppedByUser ? "error" : "done"`)
  // already yielded `done` for this exact input, so reverting the move leaves this
  // test green. The claim that it guarded that move was fabricated (independent
  // review, round 5). The real discriminator is an agent-reported failure, which
  // (a10) covers.
  it("BL-48: a status=ready turn killed by the grandchild grace still completes the bubble as done", async () => {
    const wt = join(root, "om_msg");
    const completions: string[] = [];
    const cotClient: OutboundCotClient = {
      async create() {
        return { cotId: "cot_ready", messageId: "om_cot_ready" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete(_ref, reason) {
        completions.push(reason);
      },
    };

    await seedWorktree("om_msg");
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_ready", raw: {} };
        yield {
          type: "answer_snapshot",
          text: "LARKWAY_ANSWER_BEGIN\n干完了\nLARKWAY_ANSWER_END",
          raw: {},
        };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify({ status: "ready", updated_at: new Date().toISOString() }, null, 2),
          "utf8",
        );
      })(),
      // SIGTERM'd grandchild: non-zero exit on a turn the agent itself reported ready.
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_ready" }),
      kill: () => {},
    });

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    store.get = (() =>
      ({ threadId: "om_msg", sessionId: "prev", lastActiveTs: 0 })) as unknown as typeof store.get;
    const { client, acked } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        cot: "brief",
        cotSurface: "bubble",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: ["om_msg"],
          kill_switch: false,
          post_outbound_enabled: false,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
      cardKitClient,
      cotClient,
    });
    await handler.run();
    for (let i = 0; i < 300 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 200 && completions.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(completions).toEqual(["done"]);
  });

  it("BL-48: persists the bubble ref to cot.json, and removes it after a normal finish", async () => {
    const cotFileMod = await import("./cotFile.js");
    const ledgerSamples: Array<import("./cotFile.js").CotFile | null> = [];
    const wtPath = join(root, "om_msg");

    const cotClient: OutboundCotClient = {
      async create() {
        return { cotId: "cot_persist_1", messageId: "om_cot_persist_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {
        // Sampled at teardown — the ledger must still be on disk here, so a
        // crash DURING complete() is still recoverable at next boot.
        ledgerSamples.push(await cotFileMod.readCotFile(wtPath));
        // Model a real Feishu round-trip. Round 5 measured the ledger STRANDED at
        // every latency ≥ 20 ms, while this test passed — because a local,
        // sub-millisecond stub let the finally-block's finalize win the race that
        // the delete had been (wrongly) hung off. A guard for an ordering bug has
        // to model the latency that exposes it.
        await new Promise((r) => setTimeout(r, 40));
      },
    };

    const { acked } = await runTurn({ cotClient, existingTopic: true });
    expect(acked).toEqual(["om_msg"]);

    const ledgerDuringTurn = ledgerSamples[0];
    expect(ledgerDuringTurn).not.toBeNull();
    expect(ledgerDuringTurn?.cotId).toBe("cot_persist_1");
    expect(ledgerDuringTurn?.messageId).toBe("om_cot_persist_1");
    expect(ledgerDuringTurn?.botId).toBe("frontend");

    // …and it is gone once the bubble is completed, so boot reconcile does not
    // re-complete a finished bubble.
    for (let i = 0; i < 200 && (await cotFileMod.readCotFile(wtPath)) !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await cotFileMod.readCotFile(wtPath)).toBeNull();
  });

  it("existing topic: creates the COT bubble BEFORE the answer card (timeline order)", async () => {
    const order: string[] = [];
    const cotClient: OutboundCotClient = {
      async create() {
        order.push("cot_create");
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked } = await runTurn({
      cotClient,
      existingTopic: true,
      onCardCreate: () => order.push("card_create"),
    });
    expect(acked).toEqual(["om_msg"]);
    expect(order).toContain("cot_create");
    expect(order).toContain("card_create");
    expect(order.indexOf("cot_create")).toBeLessThan(order.indexOf("card_create"));
  });

  // BL-49 round-4: a stall nudge / comment relay has no real trigger message in
  // the topic, so `parsed.messageId` resolves to the topic ROOT (pos=-1) and
  // anchoring there quote-replies at the GROUP TOP LEVEL — every leaked
  // 「任务已完成」 bubble on the real machine came from this path. Such turns must
  // be deferred to the post-card site and anchor on the in-topic answer card.
  it("synthetic turn on an existing topic: defers the bubble to after the card and anchors on it", async () => {
    const order: string[] = [];
    let createdOrigin: string | undefined;
    const cotClient: OutboundCotClient = {
      async create(target) {
        order.push("cot_create");
        createdOrigin = target.originMessageId;
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    await runTurn({
      cotClient,
      existingTopic: true,
      syntheticTrigger: true,
      onCardCreate: () => order.push("card_create"),
    });

    expect(order.indexOf("card_create")).toBeLessThan(order.indexOf("cot_create"));
    // NOT the topic root ("om_msg") — that is the group-top-level anchor.
    expect(createdOrigin).not.toBe("om_msg");
  });

  it("new topic (first turn): sends the card BEFORE creating the bubble (so it anchors in the topic)", async () => {
    // The card's reply creates the topic; the bubble must be created AFTER that,
    // or it lands outside the not-yet-existing topic (real-machine bug).
    const order: string[] = [];
    const cotClient: OutboundCotClient = {
      async create() {
        order.push("cot_create");
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked } = await runTurn({
      cotClient,
      existingTopic: false, // new thread
      onCardCreate: () => order.push("card_create"),
    });
    expect(acked).toEqual(["om_msg"]);
    expect(order).toContain("cot_create");
    expect(order).toContain("card_create");
    expect(order.indexOf("card_create")).toBeLessThan(order.indexOf("cot_create"));
  });

  it("new topic: anchors the bubble on the answer CARD message (so it lands in the topic)", async () => {
    // The trigger @ is the topic root (pos=-1) → anchoring on it lands the
    // bubble at the group top level. The card (reply_in_thread, pos=0) is the
    // correct in-topic anchor, so origin must be the card message id.
    let createdOrigin: string | undefined;
    const cotClient: OutboundCotClient = {
      async create(target) {
        createdOrigin = target.originMessageId;
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked } = await runTurn({ cotClient, existingTopic: false });
    expect(acked).toEqual(["om_msg"]);
    // Fake replyCardEntity returns "om_cardkit"; the trigger message is "om_msg".
    expect(createdOrigin).toBe("om_cardkit");
    expect(createdOrigin).not.toBe("om_msg");
  });

  it("new topic: falls back to the trigger message when no card id is available", async () => {
    let createdOrigin: string | undefined;
    const cotClient: OutboundCotClient = {
      async create(target) {
        createdOrigin = target.originMessageId;
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    // noCard → both cardkit create and legacy card start fail → no card message id.
    // The bubble create still runs (post-card) and falls back to the trigger id.
    await runTurn({ cotClient, existingTopic: false, noCard: true });
    expect(createdOrigin).toBe("om_msg");
  });

  it("existing topic: anchors the bubble on the trigger message (unchanged)", async () => {
    let createdOrigin: string | undefined;
    const cotClient: OutboundCotClient = {
      async create(target) {
        createdOrigin = target.originMessageId;
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked } = await runTurn({ cotClient, existingTopic: true });
    expect(acked).toEqual(["om_msg"]);
    expect(createdOrigin).toBe("om_msg"); // the in-topic follow-up, not the card
  });

  it("task-card re-@ from the MAIN CHAT (existing session, trigger outside the topic): anchors the bubble on the answer card, not the trigger (2026-07-10 real-machine bug)", async () => {
    // v4 任务派单 broke the "existing session ⇒ in-topic follow-up" assumption:
    // the session is keyed to the task CARD, and a user can re-@ by
    // quote-replying the card from the main chat. Anchoring the bubble on that
    // trigger dropped the reasoning bubbles at the group top level while the
    // answer card went inside the work topic. Such turns must DEFER the bubble
    // and anchor it on the in-topic answer card (probe §F2), like a first turn.
    const TODO_CONTENT = JSON.stringify({
      task_id: "g-42",
      summary: { title: "", content: [[{ tag: "text", text: "修复登录页" }]] },
      due_time: "0",
    });
    const order: string[] = [];
    let createdOrigin: string | undefined;
    const cotClient: OutboundCotClient = {
      async create(target) {
        order.push("cot_create");
        createdOrigin = target.originMessageId;
        return { cotId: "cot_1", messageId: "om_cot_1" };
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    // Live-push quote-reply on the task card: parent_id only, NO thread_id.
    const event = {
      message_id: "om_msg2",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_card",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "继续" }),
      create_time: "1700000000000",
    };
    // Session already keyed to the card (rekeyed on an earlier turn) → isNewThread=false.
    const wt = await seedWorktree("om_card");
    await seedRepoCachePath();
    const { client: cardKitClient } = makeCardKitClient();
    const origReply = cardKitClient.replyCardEntity.bind(cardKitClient);
    cardKitClient.replyCardEntity = async (...args: Parameters<typeof origReply>) => {
      order.push("card_create");
      return origReply(...args);
    };
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_bl47", raw: {} };
        await writeFile(stateFileMod.stateFilePathOf(wt), JSON.stringify(READY_STATE, null, 2), "utf8");
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_bl47" }),
      kill: () => {},
    });
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    store.get = ((threadId: string) =>
      threadId === "om_card"
        ? { threadId, sessionId: "prev", lastActiveTs: 0 }
        : undefined) as unknown as typeof store.get;
    const { client, acked, unhandled } = makeClient(event);
    const botConfig = bubbleBotConfig();
    botConfig.response_surface_prototype.allowed_threads = ["om_card", "om_msg2"];
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig,
      cardKitClient,
      cotClient,
      messageLookup: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        get: async (_messageId: string, _opts?: { refresh?: boolean }) => ({
          msgType: "todo",
          content: TODO_CONTENT,
          threadId: "omt_x1",
        }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    });
    await handler.run();
    for (let i = 0; i < 200 && acked.length === 0 && unhandled.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(acked).toEqual(["om_msg2"]);
    // The bubble must anchor on the in-topic answer card, not the main-chat trigger.
    expect(createdOrigin).toBe("om_cardkit");
    expect(order.indexOf("card_create")).toBeLessThan(order.indexOf("cot_create"));
  });

  it("still sends the card when the COT bubble create throws (bypass rule)", async () => {
    const cotClient: OutboundCotClient = {
      async create() {
        throw new Error("code=10002 bubble create rejected");
      },
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked, cardKitCalls } = await runTurn({ cotClient });
    expect(acked).toEqual(["om_msg"]);
    expect(cardKitCalls.map((c) => c.kind)).toContain("createCard");
  });

  it("sends the card without waiting when the COT bubble create is slow (budget)", async () => {
    // create resolves LATE (past the budget) — the card must proceed anyway.
    const cotClient: OutboundCotClient = {
      create: () =>
        new Promise((resolve) => setTimeout(() => resolve({ cotId: "cot_1", messageId: "om_cot_1" }), 60)),
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete() {},
    };
    const { acked, cardKitCalls } = await runTurn({ cotClient, cotBubbleCreateBudgetMs: 20 });
    expect(acked).toEqual(["om_msg"]);
    expect(cardKitCalls.map((c) => c.kind)).toContain("createCard");
  });

  it("anti-orphan: a bubble adopted AFTER the turn ends is still finalized (done)", async () => {
    // The reviewer's blocker: create slower than the budget resolves after a
    // trivial turn has already finished — cotPublisher was undefined at every
    // finalize site, so without the finally's late-adoption finalize the bubble
    // is created (RUN_STARTED) but never completed = orphan. Model a create that
    // EVENTUALLY resolves (a never-resolving promise would hide the bug).
    let completeReason: string | undefined;
    const cotClient: OutboundCotClient = {
      create: () =>
        new Promise((resolve) => setTimeout(() => resolve({ cotId: "cot_1", messageId: "om_cot_1" }), 60)),
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete(_ref, reason) {
        completeReason = reason;
      },
    };
    // existingTopic → the (slow) create runs BEFORE the card, exercising the
    // pre-card ordering's anti-orphan path.
    const { acked } = await runTurn({ cotClient, cotBubbleCreateBudgetMs: 20, existingTopic: true });
    expect(acked).toEqual(["om_msg"]);
    // The turn is long done; wait for the late create + finally finalize.
    // 5s ceiling: parallel-worker CI runners can starve real timers for
    // seconds (observed flaking at a 1s ceiling on ubuntu-latest).
    for (let i = 0; i < 100 && completeReason === undefined; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completeReason).toBe("done");
  });

  it("anti-orphan: a late-adopted bubble is finalized as error on a failed turn (new topic, post-card)", async () => {
    let completeReason: string | undefined;
    const cotClient: OutboundCotClient = {
      create: () =>
        new Promise((resolve) => setTimeout(() => resolve({ cotId: "cot_1", messageId: "om_cot_1" }), 60)),
      async resolveThreadId() {
        return undefined;
      },
      async update() {},
      async complete(_ref, reason) {
        completeReason = reason;
      },
    };
    const { unhandled } = await runTurn({ cotClient, cotBubbleCreateBudgetMs: 20, errorTurn: true });
    expect(unhandled).toEqual(["om_msg"]); // failed turn released as unhandled
    // 5s ceiling: parallel-worker CI runners can starve real timers for
    // seconds (observed flaking at a 1s ceiling on ubuntu-latest).
    for (let i = 0; i < 100 && completeReason === undefined; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(completeReason).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// Provisioning decision tree: unified model (no read/write split)
// ---------------------------------------------------------------------------

describe("handleOne — provisioning decision tree (unified model)", () => {
  /**
   * Builds a handler with the given conventions.
   * threadId drives the worktree path so tests can inspect what was/wasn't created.
   */
  function makeHandlerWith(
    conventions: import("./handler.js").HandlerConventions,
    gitlabToken?: string,
  ) {
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    stubRunClaude("sess_ro", 0);
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions,
      botConfig: { id: "test-bot", name: "Test Bot", turn_taking_limit: 10, backend: "claude" },
      gitlabToken,
    });
    return { handler, whenFinalized };
  }

  it("repo-less bot: creates a scratch dir (existing behavior preserved)", async () => {
    // No repoCachePath → repo-less agent.
    const threadId = "om_msg";
    const expectedScratchDir = join(root, threadId);

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      // no repoCachePath, no extraRepoPaths → repo-less agent
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);

    await handler.run();
    await whenFinalized;

    const { stat } = await import("node:fs/promises");
    await expect(stat(expectedScratchDir)).resolves.toBeTruthy();
  });

  it("agent_workspace runtime: uses workspace cwd, session state, and skips git provisioning", async () => {
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "larkway-devops", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const sessionPath = join(sessionsDir, threadId);
    let runOpts: { cwd?: string; prompt?: string; permissionMode?: string } | undefined;

    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { cwd?: string; prompt?: string; permissionMode?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_workspace", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_workspace" }),
        kill: () => {},
      };
    };

    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        repoCachePath: join(reposDir, "larkway"),
        primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
        defaultBranch: "main",
        defaultProjectSlug: "chuckwu0/larkway",
        gitlabTokenEnvName: "LARKWAY_DEVOPS_GITLAB_TOKEN",
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "larkway-devops",
        name: "Larkway DevOps",
        description: "Develop and operate Larkway",
        turn_taking_limit: 10,
        backend: "codex",
        runtime: "agent_workspace",
        gitlab_token_env: "LARKWAY_DEVOPS_GITLAB_TOKEN",
      },
    });

    await handler.run();
    await whenFinalized;

    expect(runOpts?.cwd).toBe(workspacePath);
    expect(runnerBackends).toContain("codex");
    // Default (no permissions.mode configured) → bypassPermissions for both
    // bot classes, aligning the Claude backend with Codex's full-host posture.
    expect(runOpts?.permissionMode).toBe("bypassPermissions");
    expect(runOpts?.prompt).toContain("<agent-workspace>");
    expect(runOpts?.prompt).toContain(`topic_session_path: ${sessionPath}`);
    await expect(import("node:fs/promises").then((fs) => fs.stat(sessionPath))).resolves.toBeTruthy();
    await expect(
      import("node:fs/promises").then((fs) =>
        fs.stat(stateFileMod.stateFilePathOf(sessionPath)),
      ),
    ).resolves.toBeTruthy();
    await expect(
      import("node:fs/promises").then((fs) => fs.stat(join(workspacePath, "AGENTS.md"))),
    ).resolves.toBeTruthy();
    const transcriptMd = await readFile(join(sessionPath, "transcript.md"), "utf8");
    expect(transcriptMd).toContain("- thread_id: om_msg");
    expect(transcriptMd).toContain("- message_id: om_msg");
    expect(transcriptMd).toContain("- chat_id: oc_chat");
    expect(transcriptMd).toContain("- sender_open_id: ou_sender");
    expect(transcriptMd).toContain("- is_new_thread: true");
    expect(transcriptMd).toContain("  看下进度");
    const summaryMd = await readFile(join(sessionPath, "summary.md"), "utf8");
    expect(summaryMd).toContain("The Agent owns any task summary");

    const gitCalls = spawnCalls.filter((c) => c.cmd === "git");
    expect(gitCalls).toHaveLength(0);
  });

  // M3 (Workflow review of 批B Phase 1): a pooled codex turn's handle.pid is
  // the BOT's persistent warm process, which stays alive across every future
  // turn/session — leaving it written at the session's runner.pid would make
  // Housekeeping's isPidAlive() check see this session as "still in use"
  // forever, permanently blocking GC reclaim (the exact regression the
  // 0.3.30 GC fix was written to prevent). handler.ts must delete it once a
  // POOLED turn settles; a cold turn's own pid is untouched (it naturally
  // goes dead when that one-shot process exits — no extra step needed there).
  it("pooled turn (result.pooled=true) deletes the session's runner.pid after finalize", async () => {
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "larkway-devops", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const sessionPath = join(sessionsDir, threadId);

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_pooled", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_pooled", pooled: true }),
      kill: () => {},
      pid: 424242,
    });

    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        repoCachePath: join(reposDir, "larkway"),
        primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
        defaultBranch: "main",
        defaultProjectSlug: "chuckwu0/larkway",
        gitlabTokenEnvName: "LARKWAY_DEVOPS_GITLAB_TOKEN",
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "larkway-devops",
        name: "Larkway DevOps",
        description: "Develop and operate Larkway",
        turn_taking_limit: 10,
        backend: "codex",
        runtime: "agent_workspace",
        gitlab_token_env: "LARKWAY_DEVOPS_GITLAB_TOKEN",
      },
    });

    await handler.run();
    await whenFinalized;

    // handler.ts now `await`s the write before running the M3 delete (see
    // its own comment — a fast pooled turn could otherwise delete before the
    // write lands), and both happen strictly before the later card-finalize
    // step that `whenFinalized` waits on — so by this point the full
    // write-then-delete round trip is guaranteed complete already.
    const pidFile = join(sessionPath, ".larkway", "runner.pid");
    await expect(stat(pidFile)).rejects.toThrow();
  });

  it("cold turn (result.pooled unset) leaves the session's runner.pid in place — cold path behavior unchanged", async () => {
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "larkway-devops", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const sessionPath = join(sessionsDir, threadId);

    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_cold", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_cold" }), // no `pooled` field — cold runner shape
      kill: () => {},
      pid: 424243,
    });

    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        repoCachePath: join(reposDir, "larkway"),
        primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
        defaultBranch: "main",
        defaultProjectSlug: "chuckwu0/larkway",
        gitlabTokenEnvName: "LARKWAY_DEVOPS_GITLAB_TOKEN",
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "larkway-devops",
        name: "Larkway DevOps",
        description: "Develop and operate Larkway",
        turn_taking_limit: 10,
        backend: "codex",
        runtime: "agent_workspace",
        gitlab_token_env: "LARKWAY_DEVOPS_GITLAB_TOKEN",
      },
    });

    await handler.run();
    await whenFinalized;

    // Unlike the pooled path, this write is genuinely fire-and-forget with
    // nothing downstream awaiting it — poll briefly rather than assume it
    // has landed the instant whenFinalized resolves.
    const pidFile = join(sessionPath, ".larkway", "runner.pid");
    const deadline = Date.now() + 1000;
    for (;;) {
      const exists = await stat(pidFile).then(() => true, () => false);
      if (exists) break;
      if (Date.now() >= deadline) throw new Error(`${pidFile} was never written within 1000ms`);
      await new Promise((r) => setTimeout(r, 10));
    }
    // Cold path must never delete it — confirms cold-turn behavior is
    // byte-identical to before this fix existed.
    await expect(stat(pidFile)).resolves.toBeTruthy();
  });

  it("agent_workspace same topic reply resumes the same workspace session", async () => {
    const threadId = "om_root";
    const workspacePath = join(root, "agents", "larkway-devops", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const sessionPath = join(sessionsDir, threadId);
    const runOpts: Array<{
      cwd?: string;
      prompt?: string;
      permissionMode?: string;
      resumeSessionId?: string;
    }> = [];

    runClaudeImpl = (opts: unknown) => {
      runOpts.push(opts as {
        cwd?: string;
        prompt?: string;
        permissionMode?: string;
        resumeSessionId?: string;
      });
      const sessionId = runOpts.length === 1 ? "sess_first" : "sess_second";
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId, raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId }),
        kill: () => {},
      };
    };

    const conventions: import("./handler.js").HandlerConventions = {
      runtime: "agent_workspace",
      worktreesDir: join(root, "legacy-worktrees"),
      agentWorkspacePath: workspacePath,
      workspaceSessionsDir: sessionsDir,
      workspaceReposPath: reposDir,
      repoCachePath: join(reposDir, "larkway"),
      primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
      defaultBranch: "main",
      defaultProjectSlug: "chuckwu0/larkway",
      gitlabTokenEnvName: "LARKWAY_DEVOPS_GITLAB_TOKEN",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };
    const botConfig = {
      id: "larkway-devops",
      name: "Larkway DevOps",
      description: "Develop and operate Larkway",
      turn_taking_limit: 10,
      backend: "codex" as const,
      runtime: "agent_workspace" as const,
      gitlab_token_env: "LARKWAY_DEVOPS_GITLAB_TOKEN",
    };
    const sessionStore = makePersistentSessionStore();

    const firstCard = makeCardRenderer();
    const first = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: makeClient({
        ...makeEvent(),
        message_id: threadId,
        thread_id: threadId,
        content: JSON.stringify({ text: "先确认 workspace" }),
      }).client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: firstCard.renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: sessionStore.store as any,
      conventions,
      botConfig,
    });

    await first.run();
    await firstCard.whenFinalized;

    const secondCard = makeCardRenderer();
    const second = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: makeClient({
        ...makeEvent(),
        message_id: "om_reply",
        thread_id: "omt_topic",
        root_id: threadId,
        content: JSON.stringify({ text: "继续上一轮" }),
      }).client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: secondCard.renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: sessionStore.store as any,
      conventions,
      botConfig,
    });

    await second.run();
    await secondCard.whenFinalized;

    expect(runOpts).toHaveLength(2);
    expect(runOpts[0]?.cwd).toBe(workspacePath);
    expect(runOpts[0]?.resumeSessionId).toBeUndefined();
    expect(runOpts[0]?.prompt).toContain(`topic_session_path: ${sessionPath}`);
    expect(runOpts[0]?.prompt).toContain("is_new_thread:    true");
    expect(runOpts[1]?.cwd).toBe(workspacePath);
    expect(runOpts[1]?.resumeSessionId).toBe("sess_first");
    expect(runOpts[1]?.prompt).not.toContain("<agent-workspace>");
    expect(runOpts[1]?.prompt).toContain("<contract-anchor>");
    expect(runOpts[1]?.prompt).toContain(stateFileMod.stateFilePathOf(sessionPath));
    // Delta carries this message's facts; session constants stay in native history.
    expect(runOpts[1]?.prompt).toContain("message_id:       om_reply");
    expect(runOpts[1]?.prompt).not.toContain("is_new_thread:");
    expect(firstCard.startArgs[0]).toMatchObject({
      messageId: threadId,
      replyInThread: true,
      threadId,
    });
    expect(secondCard.startArgs[0]).toMatchObject({
      messageId: "om_reply",
      replyInThread: false,
      threadId,
    });
    expect(sessionStore.puts.map((p) => p.threadId)).toEqual([threadId, threadId]);
    expect(sessionStore.records.get(`larkway-devops:${threadId}`)?.sessionId).toBe("sess_second");
    await expect(import("node:fs/promises").then((fs) => fs.stat(sessionPath))).resolves.toBeTruthy();
    const transcriptMd = await readFile(join(sessionPath, "transcript.md"), "utf8");
    expect((transcriptMd.match(/^## /gm) ?? [])).toHaveLength(2);
    expect(transcriptMd).toContain("- is_new_thread: true");
    expect(transcriptMd).toContain("- message_id: om_root");
    expect(transcriptMd).toContain("- is_new_thread: false");
    expect(transcriptMd).toContain("- message_id: om_reply");
    expect(transcriptMd).toContain("- feishu_thread_id: omt_topic");
    expect(transcriptMd).toContain("- feishu_root_id: om_root");
    expect(transcriptMd).toContain("  继续上一轮");

    const gitCalls = spawnCalls.filter((c) => c.cmd === "git");
    expect(gitCalls).toHaveLength(0);
  });

  it("agent_workspace aborts before runner when session artifacts cannot be written", async () => {
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "larkway-devops", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const sessionPath = join(sessionsDir, threadId);
    await mkdir(join(sessionPath, "transcript.md"), { recursive: true });

    runClaudeImpl = () => {
      throw new Error("runner must not start when session artifact write fails");
    };

    const card = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked, unhandled } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: card.renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        repoCachePath: join(reposDir, "larkway"),
        primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
        defaultBranch: "main",
        defaultProjectSlug: "chuckwu0/larkway",
        gitlabTokenEnvName: "LARKWAY_DEVOPS_GITLAB_TOKEN",
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "larkway-devops",
        name: "Larkway DevOps",
        description: "Develop and operate Larkway",
        turn_taking_limit: 10,
        backend: "codex",
        runtime: "agent_workspace",
        gitlab_token_env: "LARKWAY_DEVOPS_GITLAB_TOKEN",
      },
    });

    await handler.run();
    await card.whenFinalized;

    expect(runnerBackends).toHaveLength(0);
    expect(card.finalizeArgs).toHaveLength(1);
    expect(card.finalizeArgs[0]?.success).toBe(false);
    expect(card.finalizeArgs[0]?.finalText).toContain("本轮未能完成");
    expect(card.finalizeArgs[0]?.failureReason).toContain("unknown");
    // Terminal FAILURE → markUnhandled (re-dispatchable), NOT markHandled.
    // The failed turn must stay re-dispatchable by the next gap-fill window.
    expect(acked).toEqual([]);
    expect(unhandled).toEqual([threadId]);
    const gitCalls = spawnCalls.filter((c) => c.cmd === "git");
    expect(gitCalls).toHaveLength(0);
  });

  it("agent_workspace runtime with Claude backend defaults to bypassPermissions (aligns with Codex full-host)", async () => {
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "claude-agent", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    let runOpts: { cwd?: string; permissionMode?: string } | undefined;

    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { cwd?: string; permissionMode?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_claude_workspace", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_claude_workspace" }),
        kill: () => {},
      };
    };

    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "claude-agent",
        name: "Claude Agent",
        description: "Agent workspace served by Claude Code",
        turn_taking_limit: 10,
        backend: "claude",
        runtime: "agent_workspace",
      },
    });

    await handler.run();
    await whenFinalized;

    expect(runnerBackends).toContain("claude");
    expect(runOpts?.cwd).toBe(workspacePath);
    expect(runOpts?.permissionMode).toBe("bypassPermissions");
    await expect(import("node:fs/promises").then((fs) =>
      fs.stat(join(sessionsDir, threadId, "transcript.md")),
    )).resolves.toBeTruthy();
  });

  it("configured permissions.mode overrides the bypass default (tightens to acceptEdits)", async () => {
    // When operators set `permissions.mode` in config, main.ts forwards it as
    // deps.permissionMode and the handler must pass that value through to the
    // runner instead of the bypassPermissions default.
    const threadId = "om_msg";
    const workspacePath = join(root, "agents", "claude-strict", "workspace");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    let runOpts: { cwd?: string; permissionMode?: string } | undefined;

    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { cwd?: string; permissionMode?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_claude_strict", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_claude_strict" }),
        kill: () => {},
      };
    };

    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      // Operator-configured tighter posture, plumbed from permissions.mode.
      permissionMode: "acceptEdits",
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(root, "legacy-worktrees"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: {
        id: "claude-strict",
        name: "Claude Strict",
        description: "Agent workspace served by Claude Code with a tighter gate",
        turn_taking_limit: 10,
        backend: "claude",
        runtime: "agent_workspace",
      },
    });

    await handler.run();
    await whenFinalized;

    expect(runnerBackends).toContain("claude");
    expect(runOpts?.permissionMode).toBe("acceptEdits");
  });

  it("bot with existing primary repo (no url): uses existing worktree (no clone called)", async () => {
    // Seed worktree so pathExists=true → handler skips git worktree-add.
    // Primary cache: .git already exists → ensureRepoClone is noop.
    const threadId = "om_msg";
    const wt = await seedWorktree(threadId);

    // Create a fake .git in the repoCachePath to simulate an existing clone.
    const repoCachePath = join(root, "__repo_cache__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    const conventions = {
      worktreesDir: root,
      repoCachePath,
      defaultBranch: "main",
      defaultProjectSlug: "proj",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);

    await handler.run();
    await whenFinalized;

    // Worktree dir was seeded and exists.
    const { stat } = await import("node:fs/promises");
    await expect(stat(wt)).resolves.toBeTruthy();

    // git clone should NOT have been called (base already exists).
    const cloneCalls = spawnCalls.filter((c) => c.cmd === "git" && c.args[0] === "clone");
    expect(cloneCalls).toHaveLength(0);
  });

  it("bot with missing primary cache AND url: triggers git clone (auto-clone)", async () => {
    // Primary cache does NOT exist; url is set → ensureRepoClone should clone.
    // We also seed the worktree so worktree-add is skipped (focuses test on clone).
    const threadId = "om_msg";
    await seedWorktree(threadId);

    // repoCachePath does NOT have .git → triggers clone.
    const repoCachePath = join(root, "__missing_repo__");
    // Do NOT create repoCachePath at all.

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      primaryRepoUrl: "https://gitlab.example.com/group/repo.git",
      defaultBranch: "main",
      defaultProjectSlug: "repo",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions, "tok_abc");

    await handler.run();
    await whenFinalized;

    // git clone must have been called.
    const cloneCalls = spawnCalls.filter((c) => c.cmd === "git" && c.args[0] === "clone");
    expect(cloneCalls.length).toBeGreaterThanOrEqual(1);
    // The clone URL must match (no embedded token in URL).
    const cloneArgs = cloneCalls[0]!.args;
    expect(cloneArgs).toContain("https://gitlab.example.com/group/repo.git");
    // Token must NOT appear in the clone URL (no credential in git config).
    expect(cloneArgs.join(" ")).not.toContain("tok_abc");
    // Token auth must go through GIT_ASKPASS (env), never the URL/args.
    expect(cloneCalls[0]!.env?.GIT_ASKPASS).toBeTruthy();
    // The token must NOT leak into ANY git invocation's args (clone, set-url, …).
    for (const call of spawnCalls.filter((c) => c.cmd === "git")) {
      expect(call.args.join(" ")).not.toContain("tok_abc");
    }
    // remote set-url must rewrite origin to the credential-free URL (safeguard
    // so later fetches in the workspace keep the token out of .git/config).
    const setUrlCall = spawnCalls.find(
      (c) => c.cmd === "git" && c.args[0] === "remote" && c.args[1] === "set-url",
    );
    expect(setUrlCall?.args).toContain("https://gitlab.example.com/group/repo.git");
  });

  it("bot with missing primary cache AND no url: finalize fails with clear error", async () => {
    // Primary cache does NOT exist; no url → ensureRepoClone throws.
    const repoCachePath = join(root, "__no_url_no_cache__");

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      // no primaryRepoUrl → cannot auto-clone
      defaultBranch: "main",
      defaultProjectSlug: "repo",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    stubRunClaude("sess_err", 0);

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions,
      botConfig: { id: "test-bot", name: "Test Bot", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    await whenFinalized;

    // handleOne should have caught the ensureRepoClone error and finalized with a safe classified failure card.
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(false);
    expect(finalizeArgs[0]?.finalText).toContain("本轮未能完成");
    expect(finalizeArgs[0]?.failureReason).toContain("unknown");
  });

  it("extra repos: ensureRepoClone + fetch called for each extra repo (base already exists)", async () => {
    // Primary + 2 extra repos — all bases have .git so clone is skipped.
    const threadId = "om_msg";
    await seedWorktree(threadId);

    const repoCachePath = join(root, "__primary__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    const extra1 = join(root, "__extra1__");
    const extra2 = join(root, "__extra2__");
    await mkdir(join(extra1, ".git"), { recursive: true });
    await mkdir(join(extra2, ".git"), { recursive: true });

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      defaultBranch: "main",
      defaultProjectSlug: "primary",
      extraRepoPaths: [
        { slug: "group/extra1", cachePath: extra1 },
        { slug: "group/extra2", cachePath: extra2 },
      ],
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);

    await handler.run();
    await whenFinalized;

    // fetch should have been called for primary + each extra repo.
    const fetchCalls = spawnCalls.filter(
      (c) => c.cmd === "git" && c.args.includes("fetch"),
    );
    // At least: primary + extra1 + extra2 = 3 fetches.
    expect(fetchCalls.length).toBeGreaterThanOrEqual(3);
    // git clone should NOT have been called (all bases exist).
    const cloneCalls = spawnCalls.filter((c) => c.cmd === "git" && c.args[0] === "clone");
    expect(cloneCalls).toHaveLength(0);
  });

  it("bot with repo (no url, existing base): finalize succeeds (status=ready → success)", async () => {
    const threadId = "om_msg";
    const wt = join(root, threadId);

    // Create a fake .git in repoCachePath to simulate existing clone.
    const repoCachePath = join(root, "__existing_cache__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    // runClaude writes state.json "fresh" (updated_at advances), then exits.
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_v2", raw: {} };
        await import("node:fs/promises").then(({ mkdir: mkdirFn, writeFile }) =>
          mkdirFn(join(wt, ".larkway"), { recursive: true }).then(() =>
            writeFile(
              stateFileMod.stateFilePathOf(wt),
              JSON.stringify({
                status: "ready",
                last_message: "代码已合并,MR #42 已提",
                updated_at: "2026-05-31T12:00:00.000Z",
              }, null, 2),
              "utf8",
            ),
          ),
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_v2" }),
      kill: () => {},
    });

    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: {
        worktreesDir: root,
        repoCachePath,
        defaultBranch: "main",
        defaultProjectSlug: "proj",
        devHostname: "10.0.0.1",
        portRangeStart: 3000,
        portRangeEnd: 3999,
      },
      botConfig: { id: "frontend", name: "Frontend Bot", turn_taking_limit: 10, backend: "claude" },
    });

    await handler.run();
    await whenFinalized;

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("代码已合并,MR #42 已提");
  });

  // ---------------------------------------------------------------------------
  // read_only bot 测试 (BL-1 方案 B)
  // ---------------------------------------------------------------------------

  it("read_only bot: 有 repoCachePath 但 readOnly=true → 不调 git worktree add,只建 scratch 目录", async () => {
    // repoCachePath 已有 .git(模拟已存在的 clone)。
    // readOnly=true → bridge 应跳过 worktree add,改建 scratch 目录。
    // makeEvent() 的 message_id="om_msg",无 root_id → threadId="om_msg"。
    const threadId = "om_msg";
    const expectedScratchDir = join(root, threadId);

    const repoCachePath = join(root, "__readonly_cache__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      defaultBranch: "main",
      defaultProjectSlug: "larkway",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
      readOnly: true,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);

    await handler.run();
    await whenFinalized;

    // scratch 目录必须存在
    const { stat } = await import("node:fs/promises");
    await expect(stat(expectedScratchDir)).resolves.toBeTruthy();

    // git worktree add 绝对不能被调用
    const worktreeAddCalls = spawnCalls.filter(
      (c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "add",
    );
    expect(worktreeAddCalls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // BL-8: stale / migrated worktree git health check
  // ---------------------------------------------------------------------------

  it("BL-8: stale worktree (git rev-parse fails) → dir removed and git worktree add called", async () => {
    // Simulate a worktree dir that exists on disk but whose .git pointer is
    // broken (migration from another machine). The health check (`git -C <wt>
    // rev-parse --git-dir`) must return non-zero; the handler should then
    // remove the stale dir and fall through to git worktree add.
    const threadId = "om_msg";
    const stalePath = join(root, threadId);
    // Create the stale dir with a .git FILE (not dir) pointing to a dead path.
    await mkdir(stalePath, { recursive: true });
    await writeFile(join(stalePath, ".git"), "gitdir: /dead/host/path/.git\n", "utf8");

    // Create a fake .git in repoCachePath so ensureRepoClone is a noop.
    const repoCachePath = join(root, "__repo_bl8__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    // Make git rev-parse --git-dir fail for the stale worktree path.
    // The spawn mock receives: cmd="git", args=["-C", <wt_path>, "rev-parse", "--git-dir"].
    spawnShouldFail = (_cmd, args) =>
      args[0] === "-C" && args[1] === stalePath && args[2] === "rev-parse";

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      defaultBranch: "main",
      defaultProjectSlug: "proj",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);
    await handler.run();
    await whenFinalized;

    // git worktree add MUST have been called (the stale dir was removed and rebuilt).
    const worktreeAddCalls = spawnCalls.filter(
      (c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "add",
    );
    expect(worktreeAddCalls.length).toBeGreaterThanOrEqual(1);
    // The new worktree path should match our expected path.
    expect(worktreeAddCalls[0]?.args).toContain(stalePath);
  });

  it("BL-8: healthy existing worktree → git worktree add NOT called (reuse path preserved)", async () => {
    // A healthy worktree (rev-parse succeeds) must not be removed and must not
    // trigger worktree add — this guards against regression of the pre-BL-8
    // behavior of existing healthy worktrees.
    const threadId = "om_msg";
    await seedWorktree(threadId); // creates the dir; rev-parse will pass (default mock succeeds)

    const repoCachePath = join(root, "__repo_bl8_healthy__");
    await mkdir(join(repoCachePath, ".git"), { recursive: true });

    // No spawnShouldFail override: all git calls succeed (default behavior).

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      defaultBranch: "main",
      defaultProjectSlug: "proj",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions);
    await handler.run();
    await whenFinalized;

    // worktree add must NOT be called — healthy dir is reused.
    const worktreeAddCalls = spawnCalls.filter(
      (c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "add",
    );
    expect(worktreeAddCalls).toHaveLength(0);
  });

  it("read_only bot: 有 repoCachePath + readOnly=true → 仍然调 ensureRepoClone 和 git fetch (warm cache)", async () => {
    // repoCachePath 不存在 .git → ensureRepoClone 会尝试 clone(有 url)。
    // readOnly 不影响 warm 阶段。
    // makeEvent() 的 message_id="om_msg" → threadId="om_msg"。
    const threadId = "om_msg";
    await seedWorktree(threadId);

    // repoCachePath 不存在 → 触发 clone。
    const repoCachePath = join(root, "__readonly_warm_cache__");
    // 不预建目录,让 ensureRepoClone 走 clone 逻辑。

    const conventions: import("./handler.js").HandlerConventions = {
      worktreesDir: root,
      repoCachePath,
      primaryRepoUrl: "https://gitlab.example.com/chuckwu0/larkway.git",
      defaultBranch: "main",
      defaultProjectSlug: "larkway",
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
      readOnly: true,
    };

    const { handler, whenFinalized } = makeHandlerWith(conventions, "tok_readonly");

    await handler.run();
    await whenFinalized;

    // git clone 必须被调用(warm cache)
    const cloneCalls = spawnCalls.filter((c) => c.cmd === "git" && c.args[0] === "clone");
    expect(cloneCalls.length).toBeGreaterThanOrEqual(1);

    // git worktree add 绝对不能被调用
    const worktreeAddCalls = spawnCalls.filter(
      (c) => c.cmd === "git" && c.args[0] === "worktree" && c.args[1] === "add",
    );
    expect(worktreeAddCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// BL-38: poison-session self-heal (consecutive idle-kills → drop the session)
// ---------------------------------------------------------------------------

describe("BL-38: poison-session self-heal", () => {
  const threadId = "om_msg"; // makeEvent().message_id, no root_id → thread == message id
  const botId = "frontend";
  const key = `${botId}:${threadId}`;

  function seedStore(consecutiveStuckCount?: number) {
    const { store, records } = makePersistentSessionStore();
    records.set(key, {
      threadId,
      sessionId: "sess_prev",
      botId,
      createdTs: 1,
      lastActiveTs: 2,
      senderOpenId: "ou_seed",
      // 批H H1: identity fields the poison-reset marker must PRESERVE (the
      // old delete destroyed them — task-handle auto-bind's regression).
      rootText: "修复登录页",
      chatId: "oc_chat",
      ...(consecutiveStuckCount !== undefined ? { consecutiveStuckCount } : {}),
    });
    return { store, records };
  }

  function stuckCountOf(records: Map<string, unknown>): number | undefined {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (records.get(key) as any)?.consecutiveStuckCount;
  }

  function botConfig() {
    return {
      id: botId,
      name: "Frontend",
      turn_taking_limit: 10,
      backend: "claude" as const,
      cot: "off" as const,
      response_surface_prototype: {
        enabled: true,
        allowed_chats: [],
        allowed_threads: [threadId],
        kill_switch: false,
        post_outbound_enabled: false,
        cardkit_streaming_enabled: true,
        allow_agent_mentions: true,
        denied_mention_open_ids: [],
        allowed_mention_open_ids: [],
      },
    };
  }

  // Runner that emits system_init then STALLS forever → idle watchdog kills it.
  function configureIdleRunner(): void {
    let killed = false;
    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_idle", raw: {} };
          while (!killed) await new Promise((r) => setTimeout(r, 5));
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_idle" });
        },
      };
    };
  }

  // Runner that writes a fresh status=ready state.json then exits 0 (clean success).
  function configureSuccessRunner(wt: string): void {
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_ok", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify(
            { status: "ready", last_message: "完成了", updated_at: "2026-05-29T13:00:00.000Z" },
            null,
            2,
          ),
          "utf8",
        );
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_ok" }),
      kill: () => {},
    });
  }

  // Runner that exits non-zero without writing state.json (a real crash, NOT idle).
  function configureCrashRunner(): void {
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_crash", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_crash" }),
      kill: () => {},
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function runTurn(
    store: any,
    opts?: { noIdleKill?: boolean; inspectIdleProcess?: (pid: number) => Promise<string | undefined> },
  ): Promise<{ cardKitCalls: any[]; acked: string[] }> {
    const { client: cardKitClient, calls: cardKitCalls } = makeCardKitClient();
    const { renderer } = makeCardRenderer();
    const { client, acked } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      sessionStore: store,
      conventions: makeConventions(),
      botConfig: botConfig(),
      cardKitClient,
      responseSurfaceIdleTimeoutMs: 30, // tiny idle threshold → fast deterministic kill
      // BL-48 修订: opt in — this suite tests post-kill behavior. `noIdleKill`
      // exercises the DEFAULT config, where the counter must still advance.
      ...(opts?.noIdleKill ? {} : { responseSurfaceIdleKillMs: 30 }),
      ...(opts?.inspectIdleProcess ? { inspectIdleProcess: opts.inspectIdleProcess } : {}),
    });
    await handler.run();
    for (let i = 0; i < 400 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { cardKitCalls, acked };
  }

  function finalCardText(cardKitCalls: Array<{ kind: string; payload?: unknown }>): string {
    return finalCardMarkdown(cardKitCalls);
  }

  it("(a) increments + persists the counter on an idle-kill (below threshold → session kept, 请重试 card)", async () => {
    const { store, records } = seedStore(0);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    configureIdleRunner();

    const { cardKitCalls, acked } = await runTurn(store);

    expect(acked).toEqual([threadId]); // turn completed (idle-interrupted)
    expect(records.has(key)).toBe(true); // session NOT dropped below threshold
    expect(stuckCountOf(records)).toBe(1);
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("请重试");
    expect(text).not.toContain("已重置本话题上下文");
  });

  // Round-4 finding 7: these three exclusions had NO failing guard, and (a) is the
  // round-2 catastrophe itself — a status=ready success being poison-reset. The a3
  // rewrite moved away from `status: "ready"`, which removed the only coverage it
  // had.
  it("(a8) a status=ready turn reaped by the grandchild grace is NEVER a wedge", async () => {
    const { store, records } = seedStore(2); // one more strike would reset the session
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_ready", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          // NO last_message on purpose: with one, `willShowBodyText` already excludes
          // this turn and the `reportedStatus !== "ready"` clause is never exercised —
          // the first version of this test passed for that reason while claiming to
          // guard the clause (independent review, round 6). A ready state with the
          // answer delivered through the marker channel is the shape that isolates it.
          JSON.stringify({ status: "ready", updated_at: new Date().toISOString() }, null, 2),
          "utf8",
        );
        await new Promise((r) => setTimeout(r, 120)); // quiet, then the grace kills it
      })(),
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_ready" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(0); // a success resets, never counts
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((records.get(key) as any)?.needsFreshStart).toBeUndefined();
    void cardKitCalls;
  });

  it("(a10) an agent that reports failed is not a wedge, even if it went quiet first", async () => {
    const { store, records } = seedStore(1);
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_failed", raw: {} };
        await writeFile(
          stateFileMod.stateFilePathOf(wt),
          JSON.stringify({ status: "failed", error: "编译失败", updated_at: new Date().toISOString() }, null, 2),
          "utf8",
        );
        await new Promise((r) => setTimeout(r, 120));
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_failed" }),
      kill: () => {},
    });

    const { acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    // It talked to us at the end — a reported failure is not a wedged session.
    expect(stuckCountOf(records)).toBe(1);
  });

  // ⚠️ This expectation moved THREE times across five review rounds. The history is
  // the point — each move was a real correction, and the final rule is the one to
  // defend:
  //   round 3: "silent + exit 0 + no output must count" → keyed on output alone, so
  //            a mere PREAMBLE counted as delivery (found in round 4).
  //   round 4: "exit 0 = it chose to exit, never a wedge" → keyed on the exit code,
  //            which round 5 measured as structurally dead on the DEFAULT pooled
  //            claude path (synthesised code; no process exit at all).
  //   round 5 (settled): quiet at the end AND delivered nothing. The exit code is not
  //            consulted at all. A turn that goes quiet and hands the user nothing is
  //            exactly what BL-38 exists to escape, however the process exited.
  it("(a4) a quiet turn that delivered nothing counts, whatever its exit code", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_void", raw: {} };
        await new Promise((r) => setTimeout(r, 120)); // silent past the 30ms threshold
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_void" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(2);
    const text = finalCardText(cardKitCalls);
    // Idle-aware wording, not a crash story about a turn shown as ⏳ 仍在等待.
    expect(text).toContain("长时间没有输出");
    expect(text).not.toContain("可能崩溃");
  });

  // Round-5 finding 2, measured on the real handler: a turn that DELIVERED an answer,
  // then went quiet and exited non-zero, was counted as a wedge — and the third such
  // turn poison-reset the session AND replaced the delivered answer with
  // 「已重置本话题上下文」. The round-2 catastrophe in a new guise, reached because the
  // counter and the card read different notions of "produced something".
  it("(a11) a turn that DELIVERED an answer is never a wedge, however quietly it ended", async () => {
    const { store, records } = seedStore(2); // one more strike would reset the session
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_ans", raw: {} };
        yield {
          type: "answer_snapshot",
          text: "LARKWAY_ANSWER_BEGIN\n这是真的答案\nLARKWAY_ANSWER_END",
          raw: {},
        };
        await new Promise((r) => setTimeout(r, 120)); // quiet past the threshold…
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_ans" }), // …and a non-zero end
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    // The streak must not ADVANCE (it stays where it was). It does not reset either,
    // because a non-zero exit is not a `success` — that is baseline behavior and is
    // deliberately not widened here. What matters: no third strike, so no reset.
    expect(stuckCountOf(records)).toBe(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((records.get(key) as any)?.needsFreshStart).toBeUndefined();
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("这是真的答案");
    expect(text).not.toContain("已重置");
  });

  // Round-5 finding 4: the tool exemption change was completely unguarded (reverting
  // it passed all 293 tests). A running tool is silent by construction, so its
  // silence must be SHOWN (with tool-aware wording) but must never become wedge
  // evidence — otherwise three slow builds poison-reset the session.
  it("(a12) a long tool call shows a tool-aware notice and never counts as a wedge", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_tool", raw: {} };
        // tool_use with no matching tool_result: the shape of a slow build.
        yield { type: "tool_use", toolName: "shell", toolInput: { command: "make" }, raw: {} };
        // Well past the 30ms threshold so the notice patch commits before
        // finalize (which drops CardKit patches that have not started yet);
        // 130ms was too tight on slow CI timers.
        await new Promise((r) => setTimeout(r, 600));
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_tool" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    // A slow tool is not a wedged session.
    expect(stuckCountOf(records)).toBe(1);
    const notices = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    // It is still surfaced — with wording that does not read as "the model hung".
    expect(notices.some((n) => n.includes("工具已运行") && n.includes("shell"))).toBe(true);
    expect(notices.some((n) => n.includes("模型已"))).toBe(false);
  });

  it("(a12b) enriches the in-flight idle notice with sanitized child process info when inspectIdleProcess resolves", async () => {
    const { store } = seedStore(0);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      pid: 77777,
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_inspect", raw: {} };
        yield { type: "tool_use", toolName: "run_command", toolInput: { command: "git log" }, raw: {} };
        await new Promise((r) => setTimeout(r, 300));
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_inspect" }),
      kill: () => {},
    });

    const inspectedPids: number[] = [];
    const { cardKitCalls, acked } = await runTurn(store, {
      noIdleKill: true,
      inspectIdleProcess: async (pid) => {
        inspectedPids.push(pid);
        return "git log · CPU 33%";
      },
    });

    expect(acked).toEqual([threadId]);
    expect(inspectedPids).toContain(77777);
    const notices = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    expect(notices.some((n) => n.includes("run_command · git log · CPU 33%"))).toBe(true);
  });

  it("(a12c) surfaces exitStallGuard warn_server notices and appends reaped-orphan tail to final card", async () => {
    const { store } = seedStore(0);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      pid: 77778,
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_reap", raw: {} };
        yield {
          type: "raw",
          raw: { source: "antigravity_exit_stall_guard", action: "warn_server", label: "next dev", branchRootPid: 89000, silentSec: 200 },
        };
        yield {
          type: "raw",
          raw: { source: "antigravity_exit_stall_guard", action: "reaped", label: "find", branchRootPid: 88007, silentSec: 220 },
        };
        yield { type: "answer_snapshot", text: "完整核查结论", raw: {} };
        yield { type: "result", stopReason: "SUCCESS", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_reap" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });
    expect(acked).toEqual([threadId]);

    const footerNotices = cardKitCalls
      .filter((c) => c.kind === "updateElement" && c.elementId === "footer_md")
      .map((c) => JSON.stringify(c.payload));
    expect(footerNotices.some((n) => n.includes("回答已生成，但被未脱离的预览进程（next dev）拖住退出"))).toBe(true);

    const finalUpdate = cardKitCalls.find((c) => c.kind === "updateCard");
    expect(finalUpdate).toBeDefined();
    const finalJson = JSON.stringify(finalUpdate!.payload);
    expect(finalJson).toContain("完整核查结论");
    expect(finalJson).toContain("已自动清理阻塞退出的挂起后台进程（find）");
  });

  // Round-5 finding 8 / round-4 finding 8: the cards quote the silence figure as
  // "how long it was quiet", so it must describe the CURRENT stall. Without the
  // reset on recovery a turn that stalled, recovered, then stalled again reports the
  // first (longer) stall.
  it("(a13) the reported silence describes the current stall, not the whole turn", async () => {
    const { store } = seedStore(0);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_two_stalls", raw: {} };
        // Durations chosen so they RENDER differently: formatSilence rounds to whole
        // seconds, so the first attempt (200ms vs 60ms) compared "0 秒" with "0 秒"
        // and asserted nothing at all.
        await new Promise((r) => setTimeout(r, 2600)); // long stall -> "3 秒"
        yield { type: "internal_text", text: "回来了", raw: {} }; // recovery
        await new Promise((r) => setTimeout(r, 60)); // short terminal stall -> "0 秒"
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_two_stalls" }),
      kill: () => {},
    });

    const { cardKitCalls } = await runTurn(store, { noIdleKill: true });
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("长时间没有输出");
    // Quoting the FIRST stall would be a lie about what just happened.
    expect(text).not.toContain("静默 3 秒");
    expect(text).toContain("静默 0 秒");
  });

  // Covers: an opted-in kill counts. It does NOT guard the `interruptedByIdle ||`
  // arm of `endedQuiet` — verified by revert: in any configuration a test can build,
  // the notice tick runs before the kill gate and records a peak, so the peak arm
  // already covers it. That clause is load-bearing only when the 15-min ceiling
  // clamps the kill BELOW the notice threshold, i.e. `idle_timeout_seconds > 900`,
  // which no fast test can reach. Stated rather than claimed (independent review,
  // round 6, found four fabricated guard claims across earlier rounds).
  it("(a15) an opted-in kill counts", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    let killed = false;
    runClaudeImpl = () => {
      let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
      const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
        resolveDone = res;
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_killed", raw: {} };
          while (!killed) await new Promise((r) => setTimeout(r, 5));
        })(),
        done,
        kill: () => {
          killed = true;
          resolveDone({ exitCode: 143, sessionId: "sess_killed" });
        },
      };
    };

    // Default harness: idle threshold AND kill budget both 30ms, so the kill fires on
    // the same tick that would first record a peak.
    const { acked } = await runTurn(store);

    expect(acked).toEqual([threadId]);
    expect(killed).toBe(true);
    expect(stuckCountOf(records)).toBe(2);
  });

  // Round-6 finding 1, and the shape NO other BL-38 test had: the pooled claude
  // path. Pooling is on by default, and claude/pool.ts pushes the CLI's `result`
  // line onto the turn queue immediately BEFORE settling. Any predicate that reads
  // "is it quiet right now" at finalize (`idleSuspected` in rounds 3-4,
  // `Date.now() - lastActivityAt` in round 5) is therefore always false here, so the
  // self-heal never advanced on the DEFAULT backend and the flagship
  // 「本轮长时间没有输出」 card was unreachable there. Every earlier test used the cold
  // runner shape, which is why the suite stayed green through two dead predicates.
  it("(a14) a wedge on the POOLED path counts, even though a result event lands last", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_pooled", raw: {} };
        await new Promise((r) => setTimeout(r, 130)); // the wedge the watchdog sees
        // …then the pool's trailing event, which resets every "is it quiet NOW" signal.
        yield { type: "result", stopReason: "end_turn", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 1, sessionId: "sess_pooled" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(2);
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("长时间没有输出");
    expect(text).not.toContain("可能崩溃");
  });

  // The shape that MUST count: quiet, then ended externally with no reported
  // body. A configured budget is one possible ending; there is no default one.
  it("(a6) a quiet turn ended externally with nothing reported counts as a wedge", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_wedge", raw: {} };
        await new Promise((r) => setTimeout(r, 120));
      })(),
      // Non-zero: something else ended it (guard reap / kill), it did not choose to.
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_wedge" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(2);
    const text = finalCardText(cardKitCalls);
    // Idle-aware wording, not a crash story about a turn we showed as ⏳ 仍在等待.
    expect(text).toContain("长时间没有输出");
    expect(text).not.toContain("可能崩溃");
  });

  // Round-4 finding 1: a mere PREAMBLE is not delivery. "我先看一下代码。" arrives as
  // internal_text, so keying the wedge predicate on that buffer let a turn that
  // spoke once and then wedged escape counting entirely.
  it("(a7) a preamble followed by a wedge still counts (output does not enter the predicate)", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_pre", raw: {} };
        yield { type: "internal_text", text: "我先看一下代码。", raw: {} };
        await new Promise((r) => setTimeout(r, 120));
      })(),
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_pre" }),
      kill: () => {},
    });

    const { acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(2);
  });

  // Self-review during round 3: the same failure family as the round-2 bug. A quiet
  // turn whose answer landed OUTSIDE the LARKWAY_ANSWER markers is rescued by
  // untrustedAnswerFallback and shown to the user — but judging "produced nothing"
  // on the marker channels alone declared it a hang, overwrote the rescued answer
  // with 「没有产出正文」, and fed BL-38 toward a session reset.
  it("(a5) a quiet turn whose answer only came through the untrusted channel is NOT a hang", async () => {
    const { store, records } = seedStore(1);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_rescue", raw: {} };
        // Answer written OUTSIDE the markers — internal_text only, no state.json.
        yield { type: "internal_text", text: "这就是答案，只是没写在标记里", raw: {} };
        await new Promise((r) => setTimeout(r, 120)); // quiet past the 30ms threshold
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_rescue" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    // Not a hang: streak resets, and the rescued answer survives.
    expect(stuckCountOf(records)).toBe(0);
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("这就是答案");
    expect(text).not.toContain("长时间没有输出");
  });

  // The mirror-image regression, caught by the SECOND review round: keying the
  // counter off the suspect mark alone counted SUCCESSFUL turns as hangs, because
  // `idleSuspected` is only cleared by the next stream event — the gap between a
  // turn's last event and the process exiting routinely exceeds the threshold on
  // its own. Three good turns then poison-reset a healthy session: sessionId
  // dropped, and the real answer replaced by a 已重置 card.
  it("(a3) a SUCCESSFUL turn that went quiet before exiting resets the counter instead of counting as a hang", async () => {
    const { store, records } = seedStore(2); // one more "hang" would reset
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();

    // The trigger shape that actually discriminates: NO fresh state.json (the
    // documented plain-reply fast path), answer only in the marker channel, exit 0.
    // An earlier version of this test wrote `status: "ready"`, which the buggy
    // predicate already excluded — so it passed against the bug it claimed to
    // guard (independent review, round 3).
    void wt;
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_ok", raw: {} };
        yield {
          type: "answer_snapshot",
          text: "LARKWAY_ANSWER_BEGIN\n真的答案\nLARKWAY_ANSWER_END",
          raw: {},
        };
        // Quiet well past the 30ms threshold before the process "exits" — the
        // shape every normal turn has (the claude runner alone allows a 30s
        // grandchild grace).
        await new Promise((r) => setTimeout(r, 150));
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_ok" }),
      kill: () => {},
    });

    const { cardKitCalls, acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    // A clean success ALWAYS resets — BL-38's own contract.
    expect(stuckCountOf(records)).toBe(0);
    // The session survives, and the user gets the real answer, not a 已重置 card.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((records.get(key) as any)?.needsFreshStart).toBeUndefined();
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("真的答案");
    expect(text).not.toContain("已重置本话题上下文");
  });

  // BL-48 修订 regression (independent review 2026-07-28): the counter used to be
  // fed by `interruptedByIdle`, i.e. by the KILL. With idle-kill opt-in, wiring it
  // that way made this self-heal dead on every default bot — a thread whose
  // resumed session repeatedly ends after silence could fail on every @
  // forever and never reseed. The evidence is the observed SILENCE, not
  // the kill, so a default-config bot must still count.
  it("(a2) counts a silent hang even with NO idle_kill_seconds — the self-heal cannot depend on the kill", async () => {
    const { store, records } = seedStore(0);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    // Silent, then reaped the way the runaway guard reaps it: a non-zero exit
    // with no state.json write, and nothing ever calling kill().
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_hang", raw: {} };
        await new Promise((r) => setTimeout(r, 120)); // silent past the 30ms threshold
      })(),
      done: Promise.resolve({ exitCode: 143, sessionId: "sess_hang" }),
      kill: () => {},
    });

    const { acked } = await runTurn(store, { noIdleKill: true });

    expect(acked).toEqual([threadId]);
    expect(stuckCountOf(records)).toBe(1);
  });

  it("(b) a clean success resets the counter to 0", async () => {
    const { store, records } = seedStore(2);
    const wt = await seedWorktree(threadId);
    await seedRepoCachePath();
    configureSuccessRunner(wt);

    // This checks successful completion, not idle interruption. Disk writes on
    // a loaded CI worker may exceed this suite's synthetic 30ms kill threshold.
    await runTurn(store, { noIdleKill: true });

    expect(records.has(key)).toBe(true);
    // Handler writes 0 on success; the real SessionStore then omits the field
    // on disk (see sessionStore.test.ts "re-putting with 0 clears..."). The
    // in-memory fake keeps it verbatim, so 0 here === cleared.
    expect(stuckCountOf(records) ?? 0).toBe(0);
  });

  it("(c) a non-idle failure (crash, exit≠0) does NOT count and does NOT reset — counter unchanged", async () => {
    const { store, records } = seedStore(2);
    await seedWorktree(threadId);
    await seedRepoCachePath();
    configureCrashRunner();

    await runTurn(store);

    expect(records.has(key)).toBe(true);
    expect(stuckCountOf(records)).toBe(2); // conservative: neither +1 nor reset
  });

  it("(d) reaching the threshold MARKS the record for a fresh start (kept, not deleted) + shows the reset card + logs an info line", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const { store, records } = seedStore(2); // this turn makes it 3 == default threshold
    await seedWorktree(threadId);
    await seedRepoCachePath();
    configureIdleRunner();

    const { cardKitCalls } = await runTurn(store);

    // 批H H1: the poison reset no longer deletes — the record survives with a
    // fresh-start marker (sessionId cleared, stuck counter zeroed) so the
    // identity fields keep task-handle auto-bind alive.
    expect(records.has(key)).toBe(true);
    const rec = records.get(key)!;
    expect(rec.sessionId).toBe("");
    expect(rec.needsFreshStart?.reason).toBe("poison-reset");
    expect(stuckCountOf(records)).toBeUndefined(); // counter cleared by the marker
    expect(rec.createdTs).toBe(1);
    expect(rec.rootText).toBe("修复登录页");
    expect(rec.chatId).toBe("oc_chat");
    const text = finalCardText(cardKitCalls);
    expect(text).toContain("已重置本话题上下文");
    expect(text).toContain("全新开始");
    expect(
      infoSpy.mock.calls.some((c) => String(c[0]).includes("BL-38 stuck-session reset")),
    ).toBe(true);
  });

  it("(e) LARKWAY_STUCK_SESSION_RESET_AFTER overrides the threshold", async () => {
    process.env.LARKWAY_STUCK_SESSION_RESET_AFTER = "2";
    try {
      const { store, records } = seedStore(1); // this turn makes it 2 == overridden threshold
      await seedWorktree(threadId);
      await seedRepoCachePath();
      configureIdleRunner();

      const { cardKitCalls } = await runTurn(store);

      // Marked (kept) at the lower threshold — same H1 semantics as (d).
      expect(records.has(key)).toBe(true);
      expect(records.get(key)?.sessionId).toBe("");
      expect(records.get(key)?.needsFreshStart?.reason).toBe("poison-reset");
      expect(finalCardText(cardKitCalls)).toContain("已重置本话题上下文");
    } finally {
      delete process.env.LARKWAY_STUCK_SESSION_RESET_AFTER;
    }
  });

  it("(f) a record predating the field (no consecutiveStuckCount) counts an idle-kill as the first (backward compatible)", async () => {
    const { store, records } = seedStore(undefined); // old record: field absent
    await seedWorktree(threadId);
    await seedRepoCachePath();
    configureIdleRunner();

    await runTurn(store);

    expect(records.has(key)).toBe(true);
    expect(stuckCountOf(records)).toBe(1); // absent treated as 0 → 1
  });
});

// ---------------------------------------------------------------------------
// v4 任务派单 root probe (docs/task-handle.md §15.4): a quote-reply whose root
// is a task-share (todo) opens the work topic ON the task card; every other
// shape keeps its pre-v4 behavior.
// ---------------------------------------------------------------------------

describe("handleOne — v4 task-share root probe", () => {
  const TODO_CONTENT = JSON.stringify({
    task_id: "g-42",
    summary: { title: "", content: [[{ tag: "text", text: "修复登录页" }]] },
    due_time: "0",
  });

  function makeQuoteReplyEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      message_id: "om_msg2",
      chat_id: "oc_chat",
      chat_type: "group",
      root_id: "om_root",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "去干" }),
      create_time: "1700000000000",
      ...overrides,
    };
  }

  function makeLookup(info: { msgType?: string; content?: string; threadId?: string } | undefined) {
    const calls: Array<{ messageId: string; refresh?: boolean }> = [];
    return {
      calls,
      lookup: {
        get: async (messageId: string, opts?: { refresh?: boolean }) => {
          calls.push({ messageId, refresh: opts?.refresh });
          return info;
        },
      },
    };
  }

  async function runOnce(event: Record<string, unknown>, lookup?: { get: (id: string, o?: { refresh?: boolean }) => Promise<unknown> }) {
    let runOpts: { prompt?: string } | undefined;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { prompt?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_v4", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_v4" }),
        kill: () => {},
      };
    };
    const { renderer, startArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(event);
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
    });
    await handler.run();
    await whenFinalized;
    return { startArgs, prompt: () => runOpts?.prompt ?? "" };
  }

  it("quote-reply on a todo root: anchors the card on the ROOT with reply_in_thread, injects <task-root> with topic link", async () => {
    const { calls, lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_x1" });
    const { startArgs, prompt } = await runOnce(makeQuoteReplyEvent(), lookup);

    expect(calls[0]).toEqual({ messageId: "om_root", refresh: undefined });
    expect(startArgs[0]).toMatchObject({ messageId: "om_root", replyInThread: true });
    expect(prompt()).toContain("<task-root>");
    expect(prompt()).toContain("task_guid: g-42");
    expect(prompt()).toContain("task_summary: 修复登录页");
    expect(prompt()).toContain("open_thread_id=omt_x1");
  });

  it("quote-reply on an ORDINARY message keeps the pre-v4 inline-reply behavior (user-decided narrowing)", async () => {
    const { lookup } = makeLookup({ msgType: "text", content: JSON.stringify({ text: "hi" }) });
    const { startArgs, prompt } = await runOnce(makeQuoteReplyEvent(), lookup);

    expect(startArgs[0]).toMatchObject({ messageId: "om_msg2", replyInThread: false });
    expect(prompt()).not.toContain("<task-root>");
  });

  it("in-thread reply under a todo root: anchor/threading unchanged, but <task-root> facts still injected", async () => {
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_x1" });
    const { startArgs, prompt } = await runOnce(makeQuoteReplyEvent({ thread_id: "omt_x1" }), lookup);

    expect(startArgs[0]).toMatchObject({ messageId: "om_msg2", replyInThread: false });
    expect(prompt()).toContain("<task-root>");
    expect(prompt()).toContain("task_guid: g-42");
  });

  it("no messageLookup dep: fully pre-v4 behavior (probe never fires)", async () => {
    const { startArgs, prompt } = await runOnce(makeQuoteReplyEvent(), undefined);

    expect(startArgs[0]).toMatchObject({ messageId: "om_msg2", replyInThread: false });
    expect(prompt()).not.toContain("<task-root>");
  });

  it("task_root_claimed uses EXACT guid comparison — a thread that claimed a DIFFERENT task reads claimed: no", async () => {
    let runOpts: { prompt?: string } | undefined;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { prompt?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_v4g", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_v4g" }),
        kill: () => {},
      };
    };
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeQuoteReplyEvent());
    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_x1" });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
      taskHandleClaimedLookup: () => true, // boolean lookup says "some claim exists"
      taskHandleClaimGuidLookup: () => "some-OTHER-guid", // …but on a different task
    });
    await handler.run();
    await whenFinalized;

    expect(runOpts?.prompt ?? "").toContain("task_root_claimed: no");
  });

  it("task recognition supplies facts without claiming before the agent runs", async () => {
    let runOpts: { prompt?: string } | undefined;
    const claimCalls: Array<Record<string, unknown>> = [];
    let claimed = false;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { prompt?: string };
      // Recognition alone must not mutate task ownership.
      expect(claimCalls.length).toBe(0);
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_ac", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_ac" }),
        kill: () => {},
      };
    };
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeQuoteReplyEvent());
    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_x1" });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
      taskHandleClaim: async (patch) => {
        claimCalls.push(patch as unknown as Record<string, unknown>);
        claimed = true;
      },
      taskHandleClaimGuidLookup: () => (claimed ? "g-42" : undefined),
    });
    await handler.run();
    await whenFinalized;

    expect(claimCalls.length).toBe(0);
    expect(runOpts?.prompt ?? "").toContain("task_root_claimed: no");
    expect(runOpts?.prompt ?? "").not.toContain("task_root_just_claimed: yes");
  });

  it("in-thread turn carries the topic deep link built from the event's own thread_id (not the probe cache)", async () => {
    // probe result deliberately has NO threadId (pre-topic cached shape)
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT });
    const { prompt } = await runOnce(makeQuoteReplyEvent({ thread_id: "omt_live" }), lookup);

    expect(prompt()).toContain("open_thread_id=omt_live");
  });

  it("LIVE-push shape (2026-07-08 dogfood): quote reply carries ONLY parent_id (no root_id) — probe fires off parent_id and the session REKEYS onto the card", async () => {
    let runOpts: { prompt?: string } | undefined;
    runClaudeImpl = (opts: unknown) => {
      runOpts = opts as { prompt?: string };
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_live", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_live" }),
        kill: () => {},
      };
    };
    const { renderer, startArgs, whenFinalized } = makeCardRenderer();
    const { store, puts } = makeSessionStore();
    // live push: parent_id only — root_id and thread_id entirely absent
    const { client } = makeClient({
      message_id: "om_msg_live",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_card",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "接下这个任务" }),
      create_time: "1700000000000",
    });
    await seedRepoCachePath();
    const { calls, lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_after" });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
    });
    await handler.run();
    await whenFinalized;

    expect(calls[0]).toEqual({ messageId: "om_card", refresh: undefined });
    // reply surfaces open the topic ON the card, not on the @ message
    expect(startArgs[0]).toMatchObject({ messageId: "om_card", replyInThread: true });
    // session/claim rekeyed onto the card id — follow-ups inside the card's
    // topic (root_id=card) land on the SAME session
    expect((puts[0] as { threadId?: string } | undefined)?.threadId).toBe("om_card");
    expect(runOpts?.prompt ?? "").toContain("task_guid: g-42");
  });

  it("REAL-WORLD shape (2026-07-08 dogfood): thread_id polluted with the root's om_* id is NOT a topic — retarget still fires", async () => {
    // Regular-group quote replies (and gap-fill synthesis) carry
    // thread_id === root_id (an om_* MESSAGE id). Treating that as
    // "already in a topic" scattered replies inline and built a dead
    // thread/open link from the om_* id.
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_real" });
    const { startArgs, prompt } = await runOnce(makeQuoteReplyEvent({ thread_id: "om_root" }), lookup);

    expect(startArgs[0]).toMatchObject({ messageId: "om_root", replyInThread: true });
    expect(prompt()).toContain("<task-root>");
    // deep link must come from the probe's omt_* id, never the om_* pollution
    expect(prompt()).toContain("open_thread_id=omt_real");
    expect(prompt()).not.toContain("open_thread_id=om_root");
  });

  it("main-chat quote-reply on an ordinary message (parent_id + root_id, no omt_*) opens a new topic on the user's message and resumes on in-topic follow-ups", async () => {
    const prompts: string[] = [];
    const resumes: Array<string | undefined> = [];
    let turn = 0;
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt?: string; resumeSessionId?: string };
      prompts.push(o.prompt ?? "");
      resumes.push(o.resumeSessionId);
      turn++;
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: `sess_q_${turn}`, raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: `sess_q_${turn}` }),
        kill: () => {},
      };
    };

    const { renderer, startArgs } = makeCardRenderer();
    const { store, puts } = makeSessionStore();
    const sessions = new Map<string, Record<string, unknown>>();
    const origPut = store.put.bind(store);
    store.get = ((tid: string, bid?: string) => sessions.get(`${bid ?? ""}:${tid}`)) as typeof store.get;
    store.put = (async (rec: Record<string, unknown>) => {
      sessions.set(`${String(rec["botId"] ?? "")}:${String(rec["threadId"])}`, rec);
      return origPut(rec as never);
    }) as typeof store.put;

    const quoteEvent = {
      message_id: "om_quote_msg",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_forwarded",
      root_id: "om_forwarded",
      thread_id: "om_forwarded",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "查一下原因" }),
      create_time: "1797218295625",
    };
    const followupEvent = {
      message_id: "om_topic_followup",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_quote_msg",
      root_id: "om_quote_msg",
      thread_id: "omt_opened_topic",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "顺便看一下 iOS 端" }),
      create_time: "1797218395625",
    };

    let releaseFollowup!: () => void;
    const followupGate = new Promise<void>((r) => { releaseFollowup = r; });
    const handled: string[] = [];
    const client = {
      async *events() {
        yield quoteEvent;
        await followupGate;
        yield followupEvent;
      },
      markHandled(id: string) {
        handled.push(id);
        if (id === "om_quote_msg") releaseFollowup();
      },
      markUnhandled() {},
      acknowledgeMessage() {},
    };

    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "merge_forward", content: JSON.stringify({}) });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
    });
    await handler.run();
    await handler.whenAllTurnsSettled();

    // Turn 1: opens a Feishu topic anchored on the quote-reply message itself (NOT om_forwarded)
    expect(startArgs[0]).toMatchObject({ messageId: "om_quote_msg", replyInThread: true });
    expect((puts[0] as { threadId?: string } | undefined)?.threadId).toBe("om_quote_msg");
    expect((puts[0] as { rootText?: string } | undefined)?.rootText).toBe("查一下原因");
    expect(prompts[0]).toContain("quoted_message:   lark-cli api GET /open-apis/im/v1/messages/om_forwarded");
    expect(prompts[0]).toContain("scene_type:       group_message_opens_topic");
    expect(resumes[0]).toBeUndefined();

    // Turn 2: follow-up inside the newly opened topic (root_id = om_quote_msg, thread_id = omt_*)
    // stays inline in that topic and resumes Turn 1's session!
    expect(startArgs[1]).toMatchObject({ messageId: "om_topic_followup", replyInThread: false });
    expect(resumes[1]).toBe("sess_q_1");
    expect(handled).toEqual(["om_quote_msg", "om_topic_followup"]);
  });

  it("main-chat quote-reply serializes in-topic follow-ups arriving while turn 1 is still running and honours in-topic /stop", async () => {
    let killed = false;
    let resolveTurn1!: () => void;
    let turn1Started!: () => void;
    const turn1Running = new Promise<void>((r) => { turn1Started = r; });
    const turn1Done = new Promise<void>((r) => { resolveTurn1 = r; });
    const activeOrder: string[] = [];

    runClaudeImpl = (opts: unknown) => {
      const prompt = (opts as { prompt?: string }).prompt ?? "";
      const isFirst = prompt.includes("查一下原因");
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_live_q", raw: {} };
          if (isFirst) {
            activeOrder.push("turn1:start");
            turn1Started();
            await turn1Done;
            activeOrder.push("turn1:end");
          } else {
            activeOrder.push("turn2:start");
          }
        })(),
        done: (async () => {
          if (isFirst) await turn1Done;
          return { exitCode: killed ? 143 : 0, sessionId: "sess_live_q" };
        })(),
        kill: () => {
          killed = true;
          resolveTurn1();
        },
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const quoteEvent = {
      message_id: "om_quote_stop",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_forwarded",
      root_id: "om_forwarded",
      thread_id: "om_forwarded",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "查一下原因" }),
      create_time: "1797218295625",
    };
    const inTopicStop = {
      message_id: "om_stop_cmd",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_quote_stop",
      root_id: "om_quote_stop",
      thread_id: "omt_opened_stop",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "/stop" }),
      create_time: "1797218299000",
    };

    const client = {
      async *events() {
        yield quoteEvent;
        await turn1Running;
        yield inTopicStop;
      },
      markHandled() {},
      markUnhandled() {},
      acknowledgeMessage() {},
    };

    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "merge_forward", content: JSON.stringify({}) });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
    });
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(killed).toBe(true);
    expect(activeOrder).toEqual(["turn1:start", "turn1:end"]);
  });

  it("main-chat quote-reply serializes an in-topic follow-up arriving while turn 1 is still running (no concurrent same-session run)", async () => {
    let resolveTurn1!: () => void;
    let turn1Started!: () => void;
    const turn1Running = new Promise<void>((r) => { turn1Started = r; });
    const turn1Done = new Promise<void>((r) => { resolveTurn1 = r; });
    const eventsOrder: string[] = [];

    runClaudeImpl = (opts: unknown) => {
      const prompt = (opts as { prompt?: string }).prompt ?? "";
      const isFirst = prompt.includes("查一下原因");
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_serial_q", raw: {} };
          if (isFirst) {
            eventsOrder.push("turn1:start");
            turn1Started();
            await turn1Done;
            eventsOrder.push("turn1:end");
          } else {
            eventsOrder.push("turn2:start");
          }
        })(),
        done: (async () => {
          if (isFirst) await turn1Done;
          return { exitCode: 0, sessionId: "sess_serial_q" };
        })(),
        kill: () => {},
      };
    };

    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const quoteEvent = {
      message_id: "om_quote_serial",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_forwarded",
      root_id: "om_forwarded",
      thread_id: "om_forwarded",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "查一下原因" }),
      create_time: "1797218295625",
    };
    const inTopicFollowup = {
      message_id: "om_followup_while_running",
      chat_id: "oc_chat",
      chat_type: "group",
      parent_id: "om_quote_serial",
      root_id: "om_quote_serial",
      thread_id: "omt_opened_serial",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "再补一条信息" }),
      create_time: "1797218299000",
    };

    const client = {
      async *events() {
        yield quoteEvent;
        await turn1Running;
        yield inTopicFollowup;
        // Give the event loop a chance to wrongly launch turn2 concurrently if
        // queue serialization were missing, then release turn1.
        await new Promise((r) => setTimeout(r, 30));
        expect(eventsOrder).toEqual(["turn1:start"]);
        resolveTurn1();
      },
      markHandled() {},
      markUnhandled() {},
      acknowledgeMessage() {},
    };

    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "merge_forward", content: JSON.stringify({}) });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
    });
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(eventsOrder).toEqual(["turn1:start", "turn1:end", "turn2:start"]);
  });
});

// ---------------------------------------------------------------------------
// 批D — gated coalescing (canCoalesceFollowup)
// ---------------------------------------------------------------------------

describe("canCoalesceFollowup (批D gated coalescing)", async () => {
  const { canCoalesceFollowup } = await import("./handler.js");
  const textContent = (t: string) => JSON.stringify({ text: t });
  const mkEvent = (over: Record<string, unknown> = {}) => ({
    message_id: "om_primary",
    chat_id: "oc_1",
    chat_type: "group",
    thread_id: "omt_1",
    root_id: "om_root",
    sender_id: "ou_alice",
    content: textContent("first ask"),
    create_time: "1700000000000",
    ...over,
  });

  it("coalesces a plain-text follow-up on the SAME session (root_id)", () => {
    const primary = mkEvent();
    const followup = mkEvent({ message_id: "om_f1", sender_id: "ou_bob", content: textContent("also do X") });
    expect(canCoalesceFollowup(primary as never, followup as never)).toBe(true);
  });

  it("root message + its own thread replies share a session key (root ?? message_id)", () => {
    const primary = mkEvent({ message_id: "om_root", root_id: undefined });
    const followup = mkEvent({ message_id: "om_f1", root_id: "om_root", content: textContent("more") });
    expect(canCoalesceFollowup(primary as never, followup as never)).toBe(true);
  });

  it("rejects a follow-up from a DIFFERENT session key", () => {
    const primary = mkEvent();
    const other = mkEvent({ message_id: "om_f1", root_id: "om_other_root", content: textContent("hi") });
    expect(canCoalesceFollowup(primary as never, other as never)).toBe(false);
  });

  it("rejects synthetic events on either side (card actions / task wake-ups)", () => {
    const primary = mkEvent();
    const cardClick = mkEvent({ message_id: "om_f1", larkway_trigger_type: "card_action", content: textContent("choice") });
    expect(canCoalesceFollowup(primary as never, cardClick as never)).toBe(false);
    const stallWake = mkEvent({ message_id: "om_f2", reply_anchor_message_id: "om_anchor", content: textContent("x") });
    expect(canCoalesceFollowup(primary as never, stallWake as never)).toBe(false);
    expect(canCoalesceFollowup(cardClick as never, mkEvent({ message_id: "om_f3", content: textContent("y") }) as never)).toBe(false);
  });

  it("rejects an empty-text follow-up (bare @ keeps its pull-the-history contract)", () => {
    const primary = mkEvent();
    const bareAt = mkEvent({ message_id: "om_f1", content: textContent("") });
    expect(canCoalesceFollowup(primary as never, bareAt as never)).toBe(false);
  });

  it("rejects a follow-up carrying attachments (image keys ride per-message prompt facts)", () => {
    const primary = mkEvent();
    const image = mkEvent({
      message_id: "om_f1",
      content: JSON.stringify({ image_key: "img_v2_abc" }),
      message_type: "image",
      msg_type: "image",
    });
    expect(canCoalesceFollowup(primary as never, image as never)).toBe(false);
  });

  it("rejects a follow-up that @-mentions someone besides this bot or quotes an earlier message (those facts come from the primary only)", () => {
    const primary = mkEvent();
    const mention = (id: string, name: string) => ({ key: "@_user_1", id: { open_id: id }, name });
    const withOther = mkEvent({
      message_id: "om_f1",
      content: textContent("@_user_1 @_user_2 please sync"),
      mentions: [mention("ou_test_bot", "Bot"), { ...mention("ou_test_peer", "Peer"), key: "@_user_2" }],
    });
    expect(canCoalesceFollowup(primary as never, withOther as never, undefined, "ou_test_bot")).toBe(false);
    const botOnly = mkEvent({
      message_id: "om_f2",
      content: textContent("@_user_1 also this"),
      mentions: [mention("ou_test_bot", "Bot")],
    });
    expect(canCoalesceFollowup(primary as never, botOnly as never, undefined, "ou_test_bot")).toBe(true);
    const quote = mkEvent({ message_id: "om_f3", parent_id: "om_earlier_card", content: textContent("fix item 2 here") });
    expect(canCoalesceFollowup(primary as never, quote as never, undefined, "ou_test_bot")).toBe(false);
    const replyToRoot = mkEvent({ message_id: "om_f4", parent_id: "om_root", content: textContent("and this") });
    expect(canCoalesceFollowup(primary as never, replyToRoot as never, undefined, "ou_test_bot")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 批D — run() drain/absorption + shared settle (integration, adversarial-review fix)
// ---------------------------------------------------------------------------

describe("run() gated coalescing — drain, merged prompt, shared settle (批D)", () => {
  /** Client yielding events with async gates so tests control turn interleaving. */
  function makeMultiClient(eventsFactory: (gates: { firstRunStarted: Promise<void> }) => AsyncGenerator<Record<string, unknown>>, firstRunStarted: Promise<void>) {
    const acked: string[] = [];
    const unhandled: Array<{ id: string; replay?: boolean }> = [];
    const client = {
      events: () => eventsFactory({ firstRunStarted }),
      addProcessingReaction: async () => {},
      removeProcessingReaction: async () => {},
      acknowledgeMessage: (id: string) => acked.push(id),
      markHandled: (id: string) => acked.push(id),
      markUnhandled: (id: string, opts?: { replay?: boolean }) => unhandled.push({ id, replay: opts?.replay }),
    };
    return { client, acked, unhandled };
  }

  const topicEvent = (messageId: string, rootId: string | undefined, text: string): Record<string, unknown> => ({
    message_id: messageId,
    chat_id: "oc_chat",
    chat_type: "topic_group",
    thread_id: rootId ?? messageId,
    ...(rootId ? { root_id: rootId } : {}),
    sender_id: "ou_sender",
    content: JSON.stringify({ text }),
    create_time: "1700000000000",
  });

  function gatedRunner() {
    const prompts: string[] = [];
    const releases: Array<(r: { exitCode: number; sessionId?: string }) => void> = [];
    const rejects: Array<(e: Error) => void> = [];
    let signalFirstStarted!: () => void;
    const firstRunStarted = new Promise<void>((r) => {
      signalFirstStarted = r;
    });
    runClaudeImpl = (opts: unknown) => {
      prompts.push((opts as { prompt: string }).prompt);
      if (prompts.length === 1) signalFirstStarted();
      const done = new Promise<{ exitCode: number; sessionId?: string }>((resolve, reject) => {
        releases.push(resolve);
        rejects.push(reject);
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_x", raw: {} };
        })(),
        done,
        kill: () => {},
      };
    };
    return { prompts, releases, rejects, firstRunStarted };
  }

  it("messages queued behind an in-flight turn merge into ONE follow-up turn; ALL ids markHandled on success", async () => {
    const { prompts, releases, firstRunStarted } = gatedRunner();
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeMultiClient(async function* (gates) {
      yield topicEvent("om_c1", undefined, "先查 A");
      await gates.firstRunStarted; // turn 1 is live — the next two must QUEUE
      yield topicEvent("om_c2", "om_c1", "补充:也看 B");
      yield topicEvent("om_c3", "om_c1", "顺便 bump 版本");
    }, firstRunStarted);
    await seedRepoCachePath();

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    const runDone = handler.run();
    // Wait until turn 1 started AND both follow-ups are enqueued (events loop done).
    await firstRunStarted;
    await runDone; // for-await drained all 3 events; turns still in flight
    releases[0]!({ exitCode: 0, sessionId: "sess_x" });
    // Second (merged) turn starts once turn 1 fully settles.
    for (let i = 0; i < 200 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(prompts).toHaveLength(2);
    // Turn 2 = om_c2 as primary + om_c3 absorbed as its single followup.
    expect(prompts[1]).toContain("追加消息(按到达顺序,已合并进本轮)");
    expect(prompts[1]).toContain("ou_sender: 补充:也看 B");
    expect(prompts[1]).toContain("ou_sender: 顺便 bump 版本");
    releases[1]!({ exitCode: 0, sessionId: "sess_x" });
    await handler.whenAllTurnsSettled();

    // Exactly 2 turns for 3 messages; every message id reached markHandled.
    expect(prompts).toHaveLength(2);
    for (const id of ["om_c1", "om_c2", "om_c3"]) expect(acked).toContain(id);
  });

  it("a FAILED merged turn releases the primary AND every followup for replay", async () => {
    const { prompts, releases, rejects, firstRunStarted } = gatedRunner();
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked, unhandled } = makeMultiClient(async function* (gates) {
      yield topicEvent("om_f1", undefined, "任务一");
      await gates.firstRunStarted;
      yield topicEvent("om_f2", "om_f1", "任务二");
      yield topicEvent("om_f3", "om_f1", "任务三");
    }, firstRunStarted);
    await seedRepoCachePath();

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    const runDone = handler.run();
    await firstRunStarted;
    await runDone;
    releases[0]!({ exitCode: 0, sessionId: "sess_x" });
    for (let i = 0; i < 200 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(prompts).toHaveLength(2);
    rejects[1]!(new Error("agent crashed mid-turn"));
    await handler.whenAllTurnsSettled();

    // Turn 1 succeeded; the merged turn's primary AND followups were all
    // released as unhandled (replayable — the agent never完成 their work).
    expect(acked).toContain("om_f1");
    const releasedIds = unhandled.map((u) => u.id);
    expect(releasedIds).toContain("om_f2");
    expect(releasedIds).toContain("om_f3");
    for (const u of unhandled) expect(u.replay).toBe(true);
  });

  it("queued messages with DIFFERENT session keys are never merged — each gets its own turn", async () => {
    const { prompts, releases, firstRunStarted } = gatedRunner();
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    // Two quote replies on the same parent (shared QUEUE key = parent_id) but
    // each its own session (no root_id → session key = own message_id).
    const quoteReply = (messageId: string, text: string): Record<string, unknown> => ({
      message_id: messageId,
      chat_id: "oc_chat",
      chat_type: "group",
      thread_id: messageId,
      parent_id: "om_parent",
      sender_id: "ou_sender",
      content: JSON.stringify({ text }),
      create_time: "1700000000000",
    });
    const { client, acked } = makeMultiClient(async function* (gates) {
      yield quoteReply("om_q1", "问题一");
      await gates.firstRunStarted;
      yield quoteReply("om_q2", "问题二");
    }, firstRunStarted);
    await seedRepoCachePath();

    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });

    const runDone = handler.run();
    await firstRunStarted;
    await runDone;
    releases[0]!({ exitCode: 0, sessionId: "sess_x" });
    for (let i = 0; i < 200 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain("追加消息");
    expect(prompts[1]).toContain("问题二");
    expect(prompts[0]).not.toContain("问题二");
    releases[1]!({ exitCode: 0, sessionId: "sess_x" });
    await handler.whenAllTurnsSettled();
    expect(acked).toContain("om_q1");
    expect(acked).toContain("om_q2");
  });
});

describe("handleOne — v4.2 round-2 auto-claim guards", () => {
  const TODO_CONTENT = JSON.stringify({
    task_id: "g-42",
    summary: { title: "", content: [[{ tag: "text", text: "修复登录页" }]] },
    due_time: "0",
  });
  function makeQuoteReplyEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      message_id: "om_msg2",
      chat_id: "oc_chat",
      chat_type: "group",
      root_id: "om_root",
      sender_id: "ou_sender",
      content: JSON.stringify({ text: "去干" }),
      create_time: "1700000000000",
      ...overrides,
    };
  }
  function makeLookup(info: { msgType?: string; content?: string; threadId?: string } | undefined) {
    const calls: Array<{ messageId: string; refresh?: boolean }> = [];
    return {
      calls,
      lookup: {
        get: async (messageId: string, opts?: { refresh?: boolean }) => {
          calls.push({ messageId, refresh: opts?.refresh });
          return info;
        },
      },
    };
  }

  it("does NOT auto-claim when another bot in this process already owns the task guid (A→B handoff)", async () => {
    const claimCalls: unknown[] = [];
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_b", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_b" }),
      kill: () => {},
    });
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeQuoteReplyEvent({ thread_id: "omt_x1" })); // B is @-ed INSIDE the topic
    await seedRepoCachePath();
    const { lookup } = makeLookup({ msgType: "todo", content: TODO_CONTENT, threadId: "omt_x1" });
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "peer-b", name: "PeerB", turn_taking_limit: 10, backend: "claude" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      messageLookup: lookup as any,
      taskHandleClaim: async (patch) => {
        claimCalls.push(patch);
      },
      taskHandleClaimGuidLookup: () => undefined, // B's own store is empty
      taskGuidClaimedByOtherBot: (guid) => guid === "g-42", // A already claimed it
    });
    await handler.run();
    await whenFinalized;

    expect(claimCalls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// BL-42 — /stop: bridge-level hard stop of the in-flight turn
// ---------------------------------------------------------------------------

describe("run() /stop — kill in-flight turn, drop queue, keep session (BL-42)", () => {
  const topicEvent = (messageId: string, rootId: string | undefined, text: string): Record<string, unknown> => ({
    message_id: messageId,
    chat_id: "oc_chat",
    chat_type: "topic_group",
    thread_id: rootId ?? messageId,
    ...(rootId ? { root_id: rootId } : {}),
    sender_id: "ou_sender",
    content: JSON.stringify({ text }),
    create_time: "1700000000000",
  });

  function makeStopClient(eventsFactory: (gates: { firstRunStarted: Promise<void> }) => AsyncGenerator<Record<string, unknown>>, firstRunStarted: Promise<void>) {
    const acked: string[] = [];
    const unhandled: Array<{ id: string; replay?: boolean }> = [];
    const client = {
      events: () => eventsFactory({ firstRunStarted }),
      addProcessingReaction: async () => {},
      removeProcessingReaction: async () => {},
      acknowledgeMessage: (id: string) => acked.push(id),
      markHandled: (id: string) => acked.push(id),
      markUnhandled: (id: string, opts?: { replay?: boolean }) => unhandled.push({ id, replay: opts?.replay }),
    };
    return { client, acked, unhandled };
  }

  /** Runner whose kill() resolves done with the SIGTERM-ish exit code 143. */
  function stoppableRunner() {
    const prompts: string[] = [];
    const kills: string[] = [];
    let signalFirstStarted!: () => void;
    const firstRunStarted = new Promise<void>((r) => {
      signalFirstStarted = r;
    });
    const releases: Array<(r: { exitCode: number; sessionId?: string }) => void> = [];
    runClaudeImpl = (opts: unknown) => {
      prompts.push((opts as { prompt: string }).prompt);
      if (prompts.length === 1) signalFirstStarted();
      let release!: (r: { exitCode: number; sessionId?: string }) => void;
      const done = new Promise<{ exitCode: number; sessionId?: string }>((resolve) => {
        release = resolve;
        releases.push(resolve);
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_stop", raw: {} };
        })(),
        done,
        kill: () => {
          kills.push("killed");
          release({ exitCode: 143, sessionId: "sess_stop" });
        },
      };
    };
    return { prompts, kills, releases, firstRunStarted };
  }

  function makeHandler(client: unknown, renderer: unknown, store: unknown, idleTimeoutMs?: number) {
    return new BridgeHandler({
      ...(idleTimeoutMs !== undefined ? { responseSurfaceIdleTimeoutMs: idleTimeoutMs } : {}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });
  }

  it("kills the in-flight turn and finalizes as neutral 已停止 (not failure red); trigger + /stop both acked, nothing replayed", async () => {
    const { prompts, kills, firstRunStarted } = stoppableRunner();
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store, puts } = makeSessionStore();
    const { client, acked, unhandled } = makeStopClient(async function* (gates) {
      yield topicEvent("om_s1", undefined, "跑一个很长的任务");
      await gates.firstRunStarted;
      // Let the turn go quiet past the 30 ms suspect threshold (and past a watchdog
      // tick) BEFORE stopping it — otherwise `idleSuspected` is still false and the
      // predicate's `!stoppedByUser` clause is unreachable, i.e. unguarded.
      await new Promise((r) => setTimeout(r, 140)); // turn is live — /stop must reach the kill hook
      yield topicEvent("om_s2", "om_s1", "@_user_1 /stop");
    }, firstRunStarted);
    await seedRepoCachePath();

    // Tiny idle threshold on purpose: a /stop'd turn is quiet while it waits, so
    // this is the ONLY configuration where the wedge predicate's `!stoppedByUser`
    // clause can matter. Without it the test guards nothing (round-4 finding 7b —
    // and my first attempt at this guard was itself a false one).
    const handler = makeHandler(client, renderer, store, 30);
    const runDone = handler.run();
    await runDone;
    await whenFinalized;
    await handler.whenAllTurnsSettled();

    expect(prompts).toHaveLength(1);
    expect(kills).toHaveLength(1);
    expect(finalizeArgs).toHaveLength(1);
    const fin = finalizeArgs[0]!;
    expect(fin.success).toBe(false);
    expect(fin.finalText).toContain("已按 /stop 停止本轮");
    expect(fin.titleOverride).toBe("已停止");
    expect(fin.colorOverride).toBe("neutral");
    expect(fin.failureReason).toContain("/stop");
    // The /stop message AND the stopped trigger are both terminal-acked —
    // neither may ever be replayed by a gap-fill window.
    expect(acked).toContain("om_s2");
    expect(acked).toContain("om_s1");
    // Round-4 finding 7b: `!stoppedByUser` in the wedge predicate had no failing
    // guard. A /stop'd turn is quiet by construction (the runner is wedged on
    // purpose) and ends non-zero, so without that clause it would feed BL-38 and
    // march a session the user deliberately interrupted toward a reset.
    const stopped = puts.at(-1) as { consecutiveStuckCount?: number } | undefined;
    expect(stopped?.consecutiveStuckCount ?? 0).toBe(0);
    expect(unhandled).toHaveLength(0);
    // Session record kept (a later @ resumes the thread).
    expect(puts.some((r) => r.sessionId === "sess_stop")).toBe(true);
  });

  it("a late /stop during teardown cannot overwrite the runner's budget-exhaustion cause", async () => {
    await seedRepoCachePath();
    const { firstRunStarted } = stoppableRunner();
    const original = runClaudeImpl;
    runClaudeImpl = (opts) => {
      const handle = original(opts);
      return { ...handle, done: handle.done.then((result) => ({
        ...result, interrupted: true, interruptionReason: "timeout" as const,
      })) };
    };
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeStopClient(async function* () {
      yield topicEvent("om_budget_late_stop", undefined, "long task");
      await firstRunStarted;
      // Simulate the user clicking stop after a runner budget expired but
      // before bounded process teardown delivered its terminal result.
      await new Promise((resolve) => setTimeout(resolve, 10));
      yield topicEvent("om_late_stop", "om_budget_late_stop", "@_user_1 /stop");
    }, firstRunStarted);
    const handler = makeHandler(client, renderer, store);
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    expect(finalizeArgs[0]?.success).toBe(false);
    expect(finalizeArgs[0]?.titleOverride).toBe("预算耗尽");
    expect(finalizeArgs[0]?.colorOverride).toBeUndefined();
    expect(finalizeArgs[0]?.failureReason).toContain("显式运行总预算");
  });

  it("/stop outranks a fresh ready state even from a runner without interruption metadata", async () => {
    const wt = await seedWorktree("om_ready_stop");
    await seedRepoCachePath();
    const { firstRunStarted } = stoppableRunner();
    const original = runClaudeImpl;
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    runClaudeImpl = (opts) => {
      const handle = original(opts);
      return { ...handle, events: (async function* () {
        for await (const event of handle.events) yield event;
        await writeFile(stateFileMod.stateFilePathOf(wt), JSON.stringify({
          status: "ready", last_message: "Premature complete", card_title: "Complete", card_color: "green",
          updated_at: new Date().toISOString(),
        }));
        markReady();
      })() };
    };
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeStopClient(async function* () {
      yield topicEvent("om_ready_stop", undefined, "long task");
      await ready;
      yield topicEvent("om_stop_ready", "om_ready_stop", "@_user_1 /stop");
    }, firstRunStarted);
    const handler = makeHandler(client, renderer, store);
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    expect(finalizeArgs[0]?.success).toBe(false);
    expect(finalizeArgs[0]?.titleOverride).toBe("已停止");
    expect(finalizeArgs[0]?.colorOverride).toBe("neutral");
    expect(finalizeArgs[0]?.finalText).toContain("已按 /stop 停止");
  });

  it("drops messages queued behind the killed turn and acks them — a /stop also cancels the backlog", async () => {
    const { prompts, kills, firstRunStarted } = stoppableRunner();
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked, unhandled } = makeStopClient(async function* (gates) {
      yield topicEvent("om_q1", undefined, "跑一个很长的任务");
      await gates.firstRunStarted;
      yield topicEvent("om_q2", "om_q1", "补充：顺便把 B 也做了");
      yield topicEvent("om_q3", "om_q1", "@_user_1 /stop");
    }, firstRunStarted);
    await seedRepoCachePath();

    const handler = makeHandler(client, renderer, store);
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    // Give any (wrongly) surviving drain link a chance to spawn turn 2.
    await new Promise((r) => setTimeout(r, 50));

    expect(kills).toHaveLength(1);
    expect(prompts).toHaveLength(1); // om_q2 must NOT become a second turn
    expect(acked).toContain("om_q2");
    expect(acked).toContain("om_q3");
    expect(unhandled).toHaveLength(0);
  });

  it("/stop with no in-flight turn is consumed silently — acked, no agent spawn, no card", async () => {
    const { prompts } = stoppableRunner();
    const { renderer, startArgs } = makeCardRenderer();
    const { store } = makeSessionStore();
    const firstRunStarted = Promise.resolve();
    const { client, acked, unhandled } = makeStopClient(async function* () {
      yield topicEvent("om_x1", undefined, "@_user_1 /stop");
    }, firstRunStarted);
    await seedRepoCachePath();

    const handler = makeHandler(client, renderer, store);
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(prompts).toHaveLength(0);
    expect(startArgs).toHaveLength(0);
    expect(acked).toEqual(["om_x1"]);
    expect(unhandled).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 批F (F1) — canCoalesceFollowup under sticky p2p session keys
// ---------------------------------------------------------------------------

describe("canCoalesceFollowup (批F sticky p2p keys)", async () => {
  const { canCoalesceFollowup } = await import("./handler.js");
  const textContent = (t: string) => JSON.stringify({ text: t });
  const mkP2p = (over: Record<string, unknown> = {}) => ({
    message_id: "om_p1",
    chat_id: "oc_dm1",
    chat_type: "p2p",
    sender_id: "ou_alice",
    content: textContent("first ask"),
    create_time: "1700000000000",
    ...over,
  });

  it("two top-level p2p messages coalesce when sticky is ON (one conversation, one session)", () => {
    const primary = mkP2p();
    const followup = mkP2p({ message_id: "om_p2", content: textContent("补充:优先移动端") });
    expect(
      canCoalesceFollowup(primary as never, followup as never, { p2pStickySession: true }),
    ).toBe(true);
  });

  it("the same two messages do NOT coalesce when sticky is OFF (historical per-message sessions)", () => {
    const primary = mkP2p();
    const followup = mkP2p({ message_id: "om_p2", content: textContent("补充:优先移动端") });
    expect(canCoalesceFollowup(primary as never, followup as never)).toBe(false);
    expect(
      canCoalesceFollowup(primary as never, followup as never, { p2pStickySession: false }),
    ).toBe(false);
  });

  it("sticky never crosses chats", () => {
    const primary = mkP2p();
    const followup = mkP2p({ message_id: "om_p2", chat_id: "oc_dm2" });
    expect(
      canCoalesceFollowup(primary as never, followup as never, { p2pStickySession: true }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 批H H1/H2 + 批G G1/G6/G7 — unified fresh-start pipeline (marker /
// ghost-purge / volume trigger), pre-reseed warning window, mechanical memory
// visibility, and the per-turn owner fact.
//
// Shared agent_workspace harness: persistent session store + metric
// collector; runner behavior comes from runClaudeImpl (file convention).
// ---------------------------------------------------------------------------

type CapturedRunOpts = {
  prompt?: string;
  resumeSessionId?: string;
  forceFreshSession?: boolean;
  cwd?: string;
  pidFilePath?: string | null;
};

/** The persistent fake's record shape (put()'s parameter type). */
type WsRec = Parameters<ReturnType<typeof makePersistentSessionStore>["store"]["put"]>[0];

function workspacePaths() {
  const workspacePath = join(root, "agents", "wsbot", "workspace");
  return {
    workspacePath,
    sessionsDir: join(workspacePath, "sessions"),
    reposDir: join(workspacePath, "repos"),
  };
}

/** Seed a pre-existing record for makeEvent()'s thread on the workspace bot. */
function seedWsRecord(
  s: ReturnType<typeof makePersistentSessionStore>,
  over: Partial<WsRec> = {},
): void {
  s.records.set("wsbot:om_msg", {
    threadId: "om_msg",
    sessionId: "sess_prev",
    botId: "wsbot",
    createdTs: 111,
    lastActiveTs: 222,
    senderOpenId: "ou_seed",
    rootText: "修登录页",
    chatId: "oc_chat",
    ...over,
  });
}

function makeWorkspaceHandler(opts: {
  store: unknown;
  event?: Record<string, unknown>;
  workspacePath?: string;
  sessionsDir?: string;
  byoWorkspace?: boolean;
  botConfigExtra?: Partial<NonNullable<import("./handler.js").BridgeHandlerDeps["botConfig"]>>;
  cardKit?: boolean;
  /** Arm a tiny idle watchdog threshold (ms) for idle-kill scenarios. */
  idleTimeoutMs?: number;
}) {
  const defaults = workspacePaths();
  const workspacePath = opts.workspacePath ?? defaults.workspacePath;
  const sessionsDir = opts.sessionsDir ?? defaults.sessionsDir;
  const reposDir = join(workspacePath, "repos");
  const metrics: MemoryMetricEvent[] = [];
  const perfSamples: PerfSample[] = [];
  const card = makeCardRenderer();
  const cardKit = opts.cardKit ? makeCardKitClient() : undefined;
  const { client, acked } = makeClient(opts.event ?? makeEvent());
  const handler = new BridgeHandler({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: client as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cardRenderer: card.renderer as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionStore: opts.store as any,
    conventions: {
      runtime: "agent_workspace",
      worktreesDir: join(root, "legacy-worktrees"),
      agentWorkspacePath: workspacePath,
      workspaceSessionsDir: sessionsDir,
      workspaceReposPath: reposDir,
      ...(opts.byoWorkspace ? { byoWorkspace: true } : {}),
      devHostname: "10.0.0.1",
      portRangeStart: 3000,
      portRangeEnd: 3999,
    },
    botConfig: {
      id: "wsbot",
      name: "WS Bot",
      turn_taking_limit: 10,
      backend: "codex",
      runtime: "agent_workspace",
      ...(opts.cardKit
        ? {
            response_surface_prototype: {
              enabled: true,
              allowed_chats: [],
              allowed_threads: ["om_msg"],
              kill_switch: false,
              post_outbound_enabled: false,
              cardkit_streaming_enabled: true,
              allow_agent_mentions: true,
              denied_mention_open_ids: [],
              allowed_mention_open_ids: [],
            },
          }
        : {}),
      ...opts.botConfigExtra,
    },
    ...(cardKit ? { cardKitClient: cardKit.client } : {}),
    ...(opts.idleTimeoutMs !== undefined
      ? {
          responseSurfaceIdleTimeoutMs: opts.idleTimeoutMs,
          // BL-48 修订: harnesses that set an idle threshold do so to exercise the
          // kill; opt in at the same value so they still reach it.
          responseSurfaceIdleKillMs: opts.idleTimeoutMs,
        }
      : {}),
    recordMemoryMetric: (e) => metrics.push(e),
    recordPerfSample: async (sample) => { perfSamples.push(sample); },
  });
  return {
    handler,
    card,
    metrics,
    perfSamples,
    acked,
    cardKitCalls: cardKit?.calls,
    workspacePath,
    sessionsDir,
  };
}

/** Runner stub: capture RunOptions, emit system_init, exit 0. */
function captureWorkspaceRunner(sessionId: string): CapturedRunOpts[] {
  const captured: CapturedRunOpts[] = [];
  runClaudeImpl = (o: unknown) => {
    captured.push(o as CapturedRunOpts);
    return {
      events: (async function* () {
        yield { type: "system_init", sessionId, raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId }),
      kill: () => {},
    };
  };
  return captured;
}

/** Runner stub: first attempt rejects as a ghost session, retry succeeds. */
function ghostThenFreshRunner(freshSessionId: string): CapturedRunOpts[] {
  const captured: CapturedRunOpts[] = [];
  runClaudeImpl = (o: unknown) => {
    captured.push(o as CapturedRunOpts);
    if (captured.length === 1) {
      const done = Promise.reject(new Error("No conversation found: sess_ghost"));
      done.catch(() => {}); // pre-attach so the rejection can never surface as unhandled
      return { events: (async function* () {})(), done, kill: () => {} };
    }
    return {
      events: (async function* () {
        yield { type: "system_init", sessionId: freshSessionId, raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: freshSessionId }),
      kill: () => {},
    };
  };
  return captured;
}

/** Runner stub: emits system_init then stalls until the idle watchdog kills it. */
function idleHangRunner(sessionId: string): CapturedRunOpts[] {
  const captured: CapturedRunOpts[] = [];
  let killed = false;
  runClaudeImpl = (o: unknown) => {
    captured.push(o as CapturedRunOpts);
    let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
    const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
      resolveDone = res;
    });
    return {
      events: (async function* () {
        yield { type: "system_init", sessionId, raw: {} };
        while (!killed) await new Promise((r) => setTimeout(r, 5));
      })(),
      done,
      kill: () => {
        killed = true;
        resolveDone({ exitCode: 143, sessionId });
      },
    };
  };
  return captured;
}

/** Runner stub: attempt 1 rejects as a ghost session; the retry idle-hangs. */
function ghostThenIdleRunner(retrySessionId: string): CapturedRunOpts[] {
  const captured: CapturedRunOpts[] = [];
  let killed = false;
  runClaudeImpl = (o: unknown) => {
    captured.push(o as CapturedRunOpts);
    if (captured.length === 1) {
      const done = Promise.reject(new Error("No conversation found: sess_ghost"));
      done.catch(() => {});
      return { events: (async function* () {})(), done, kill: () => {} };
    }
    let resolveDone: (r: { exitCode: number; sessionId?: string }) => void = () => {};
    const done = new Promise<{ exitCode: number; sessionId?: string }>((res) => {
      resolveDone = res;
    });
    return {
      events: (async function* () {
        yield { type: "system_init", sessionId: retrySessionId, raw: {} };
        while (!killed) await new Promise((r) => setTimeout(r, 5));
      })(),
      done,
      kill: () => {
        killed = true;
        resolveDone({ exitCode: 143, sessionId: retrySessionId });
      },
    };
  };
  return captured;
}

describe("native session continuity defaults", () => {
  it("refreshes only the output contract once for an older native session, without reseeding", async () => {
    const sessionStore = makePersistentSessionStore();
    const { workspacePath } = workspacePaths();
    seedWsRecord(sessionStore, { workspacePath, backend: "codex" });
    const captured = captureWorkspaceRunner("sess_prev");
    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run(); await h.handler.whenAllTurnsSettled();
    expect(captured[0]?.resumeSessionId).toBe("sess_prev");
    expect(captured[0]?.prompt).toContain("<state-contract>");
    expect(captured[0]?.prompt).toContain("card_progress");
    expect(captured[0]?.prompt).not.toContain("<agent-workspace>");
    expect(captured[0]?.prompt).not.toContain("<session-reseed>");
    expect(sessionStore.records.get("wsbot:om_msg")?.communicationContractVersion).toBe(3);
  });

  it.each([
    { turnCount: 1000, approxChars: 0 },
    { turnCount: 1, approxChars: 5_000_000 },
    { turnCount: 1000, approxChars: 5_000_000 },
  ])("preserves long native history without opt-in reseeding (%j)", async (volume) => {
    const sessionStore = makePersistentSessionStore();
    const { workspacePath } = workspacePaths();
    seedWsRecord(sessionStore, { ...volume, workspacePath, backend: "codex", communicationContractVersion: 3 });
    const captured = captureWorkspaceRunner("sess_prev");
    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ resumeSessionId: "sess_prev", forceFreshSession: false, cwd: workspacePath, pidFilePath: null });
    expect(captured[0]?.prompt).toContain("<contract-anchor>");
    expect(captured[0]?.prompt).not.toContain("<agent-workspace>");
    expect(captured[0]?.prompt).not.toContain("<session-reseed>");
    expect(captured[0]?.prompt).not.toContain("reseed_threshold_near");
    expect(sessionStore.records.get("wsbot:om_msg")?.turnCount).toBe(volume.turnCount + 1);
    expect(sessionStore.markNeedsFreshStartCalls).toEqual([]);
    expect(h.metrics.filter((m) => m.type === "reseed" || m.type === "reseed-warning")).toEqual([]);
    expect(h.perfSamples).toHaveLength(1);
    expect(h.perfSamples[0]).toMatchObject({ promptChars: captured[0]!.prompt!.length, promptMode: "delta", exitCode: 0 });
    expect(h.perfSamples[0]?.spawnToFirstAnswerMs).toBeUndefined();
    await expect(stat(join(workspacePath, ".claude", "settings.local.json"))).rejects.toThrow();
    await expect(stat(join(workspacePath, ".larkway", "runner.pid"))).rejects.toThrow();
    await expect(stat(join(process.env.LARKWAY_HOME!, "knowledge"))).rejects.toThrow();
  });

  it("resumes a sticky p2p conversation after a long idle gap by default", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore);
    const record = sessionStore.records.get("wsbot:om_msg")!;
    sessionStore.records.delete("wsbot:om_msg");
    sessionStore.records.set("wsbot:p2p-oc_chat", { ...record, threadId: "p2p-oc_chat", lastActiveTs: 1 });
    // Receipt-time touch must not conceal the actual long idle gap in this regression.
    sessionStore.store.touch = async () => {};
    const captured = captureWorkspaceRunner("sess_prev");
    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      event: { ...makeEvent(), chat_type: "p2p" },
      botConfigExtra: { p2pStickySession: true },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(captured[0]?.resumeSessionId).toBe("sess_prev");
    expect(captured[0]?.forceFreshSession).toBe(false);
    // The sticky key routes the resumed delta turn to the p2p session's state path.
    expect(captured[0]?.prompt).toContain(join("sessions", "p2p-oc_chat", ".larkway", "state.json"));
    expect(captured[0]?.prompt).not.toContain("<session-reseed>");
    expect(sessionStore.records.get("wsbot:p2p-oc_chat")?.sessionId).toBe("sess_prev");
  });

  it.each(["workspace", "backend"] as const)("starts fresh with full context when %s changes", async (changed) => {
    const sessionStore = makePersistentSessionStore();
    const { workspacePath, sessionsDir } = workspacePaths();
    seedWsRecord(sessionStore, {
      workspacePath: changed === "workspace" ? join(root, "previous-workspace") : workspacePath,
      backend: changed === "backend" ? "claude" : "codex",
      turnCount: 8, approxChars: 900,
    });
    const oldSessionPath = changed === "workspace"
      ? join(process.env.LARKWAY_HOME!, "agents", "wsbot", "sessions", "om_msg")
      : join(sessionsDir, "om_msg");
    await mkdir(oldSessionPath, { recursive: true });
    await writeFile(join(oldSessionPath, "summary.md"), "Keep the accepted accessibility requirements.\n");
    await writeFile(join(oldSessionPath, "transcript.md"), "Previous user: keep the keyboard shortcuts.\n");
    const captured = captureWorkspaceRunner("sess_replacement");
    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.resumeSessionId).toBeUndefined();
    expect(captured[0]?.forceFreshSession).toBe(true);
    expect(captured[0]?.prompt).toContain("is_new_thread:    true");
    expect(captured[0]?.prompt).toContain("<state-contract>");
    expect(captured[0]?.prompt).toContain("<agent-workspace>");
    expect(captured[0]?.prompt).toContain(`topic_session_path: ${join(sessionsDir, "om_msg")}`);
    expect(captured[0]?.prompt).not.toContain("<contract-anchor>");
    expect(captured[0]?.prompt).toContain("<session-reseed>");
    expect(captured[0]?.prompt).toContain("fresh_start_reason: configuration-change");
    expect(captured[0]?.prompt).toContain("此前后端对话不在本会话上下文中");
    expect(captured[0]?.prompt).toContain("Keep the accepted accessibility requirements.");
    expect(captured[0]?.prompt).toContain("Previous user: keep the keyboard shortcuts.");
    expect(captured[0]?.prompt).toContain(`transcript_path: ${join(oldSessionPath, "transcript.md")}`);
    expect(h.perfSamples).toHaveLength(1);
    expect(h.perfSamples[0]).toMatchObject({ promptMode: "full", promptChars: captured[0]!.prompt!.length, exitCode: 0 });
    expect(sessionStore.records.get("wsbot:om_msg")).toMatchObject({
      sessionId: "sess_replacement", workspacePath, backend: "codex", turnCount: 1,
      approxChars: 0, createdTs: 111, rootText: "修登录页", chatId: "oc_chat",
    });
  });

  it.each(["managed-to-byo", "byo-to-managed"] as const)("seeds %s from the old bridge artifacts without writing the old directory", async (direction) => {
    const home = process.env.LARKWAY_HOME!;
    const managedWorkspace = join(home, "agents", "wsbot", "workspace");
    const externalWorkspace = join(root, "owner-project");
    const managedSessions = join(managedWorkspace, "sessions");
    const byoSessions = join(home, "agents", "wsbot", "sessions");
    const toByo = direction === "managed-to-byo";
    const oldWorkspace = toByo ? managedWorkspace : externalWorkspace;
    const newWorkspace = toByo ? externalWorkspace : managedWorkspace;
    const oldSessionPath = join(toByo ? managedSessions : byoSessions, "om_msg");
    const newSessionsDir = toByo ? byoSessions : managedSessions;
    const newSessionPath = join(newSessionsDir, "om_msg");
    await mkdir(externalWorkspace, { recursive: true });
    await writeFile(join(externalWorkspace, "AGENTS.md"), "Owner-written project rules.\n");
    await mkdir(oldSessionPath, { recursive: true });
    await writeFile(join(oldSessionPath, "summary.md"), "Authoritative old task summary.\n");
    await writeFile(join(oldSessionPath, "transcript.md"), "Authoritative old conversation.\n");
    await mkdir(newSessionPath, { recursive: true });
    await writeFile(join(newSessionPath, "summary.md"), "Unrelated destination summary.\n");
    const externalDecoy = join(externalWorkspace, "sessions", "om_msg");
    await mkdir(externalDecoy, { recursive: true });
    await writeFile(join(externalDecoy, "summary.md"), "Unrelated owner-project session.\n");

    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { workspacePath: oldWorkspace, backend: "codex", turnCount: 7 });
    const captured = captureWorkspaceRunner("sess_moved");
    const h = makeWorkspaceHandler({
      store: sessionStore.store, workspacePath: newWorkspace,
      sessionsDir: newSessionsDir, byoWorkspace: toByo,
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(captured[0]).toMatchObject({ cwd: newWorkspace, forceFreshSession: true });
    expect(captured[0]?.resumeSessionId).toBeUndefined();
    expect(captured[0]?.prompt).toContain("fresh_start_reason: configuration-change");
    expect(captured[0]?.prompt).toContain("Authoritative old task summary.");
    expect(captured[0]?.prompt).toContain("Authoritative old conversation.");
    expect(captured[0]?.prompt).toContain(`transcript_path: ${join(oldSessionPath, "transcript.md")}`);
    expect(captured[0]?.prompt).not.toContain("Unrelated destination summary.");
    expect(captured[0]?.prompt).not.toContain("Unrelated owner-project session.");
    expect(await readFile(join(oldSessionPath, "summary.md"), "utf8")).toBe("Authoritative old task summary.\n");
    expect(await readFile(join(oldSessionPath, "transcript.md"), "utf8")).toBe("Authoritative old conversation.\n");
    expect((await readdir(oldSessionPath)).sort()).toEqual(["summary.md", "transcript.md"]);
    expect(await readFile(join(externalWorkspace, "AGENTS.md"), "utf8")).toBe("Owner-written project rules.\n");
    expect(sessionStore.records.get("wsbot:om_msg")).toMatchObject({
      sessionId: "sess_moved", workspacePath: newWorkspace, backend: "codex", turnCount: 1,
    });
  });

  it("keeps explicit full prompts available for resumed sessions", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore);
    const captured = captureWorkspaceRunner("sess_prev");
    const h = makeWorkspaceHandler({ store: sessionStore.store, botConfigExtra: { promptMode: "full" } });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(captured[0]?.resumeSessionId).toBe("sess_prev");
    expect(captured[0]?.prompt).toContain("is_new_thread:    false");
    expect(captured[0]?.prompt).toContain("<state-contract>");
    expect(captured[0]?.prompt).toContain("<agent-workspace>");
  });

  it("enables the organization knowledge map only on explicit opt-in", async () => {
    const sessionStore = makePersistentSessionStore();
    const captured = captureWorkspaceRunner("sess_new");
    const h = makeWorkspaceHandler({ store: sessionStore.store, botConfigExtra: { sharedKnowledge: true } });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(captured[0]?.prompt).toContain("<org-knowledge-map>");
    expect(captured[0]?.prompt).toContain(`org_knowledge_dir: ${join(process.env.LARKWAY_HOME!, "knowledge")}`);
    await expect(stat(join(process.env.LARKWAY_HOME!, "knowledge", "README.md"))).resolves.toBeTruthy();
  });

  it("records a rejected stream attempt without treating internal narration as a trusted answer", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore);
    let actualPrompt = "";
    runClaudeImpl = (opts: unknown) => {
      actualPrompt = (opts as { prompt: string }).prompt;
      return {
        events: (async function* () {
          yield { type: "internal_text", text: "Internal process update", raw: {} };
          throw new Error("synthetic stream rejection");
        })(),
        done: Promise.resolve({ exitCode: 1 }),
        kill: () => {},
      };
    };
    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();
    expect(h.perfSamples).toHaveLength(1);
    expect(h.perfSamples[0]).toMatchObject({ runnerError: true, promptMode: "delta", promptChars: actualPrompt.length });
    expect(h.perfSamples[0]?.exitCode).toBeUndefined();
    expect(h.perfSamples[0]?.spawnToFirstAnswerMs).toBeUndefined();
    expect(h.perfSamples[0]?.turnDurationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("批H H1 — marker-driven fresh start", () => {
  it("a needsFreshStart(poison-reset) record runs fresh (no resume) with the seeded <session-reseed> block, then clears the marker (turnCount=1)", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, {
      sessionId: "", // markNeedsFreshStart cleared it on the condemning turn
      needsFreshStart: { reason: "poison-reset", at: 333 },
    });
    // Pre-seed the session dir (agent_workspace corpus) so the fresh start
    // carries a REAL seed, not just the reason line.
    const { sessionsDir } = workspacePaths();
    const sessionPath = join(sessionsDir, "om_msg");
    await mkdir(sessionPath, { recursive: true });
    await writeFile(join(sessionPath, "summary.md"), "已确认登录页 bug 在 auth.ts\n", "utf8");
    await writeFile(join(sessionPath, "transcript.md"), "## turn-1\n\n  查登录页\n", "utf8");
    const captured = captureWorkspaceRunner("sess_fresh");

    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(1);
    expect(captured[0]?.resumeSessionId).toBeUndefined(); // sessionId "" never reaches the runner
    expect(captured[0]?.forceFreshSession).toBe(true);
    expect(captured[0]?.prompt).toContain("<session-reseed>");
    expect(captured[0]?.prompt).toContain("fresh_start_reason: poison-reset"); // poison-reset wording
    expect(captured[0]?.prompt).toContain("已确认登录页 bug 在 auth.ts"); // summary excerpt
    expect(captured[0]?.prompt).toContain("查登录页"); // transcript tail

    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.sessionId).toBe("sess_fresh");
    expect(rec?.needsFreshStart).toBeUndefined(); // marker consumed by the write-back
    expect(rec?.turnCount).toBe(1);
    expect(rec?.createdTs).toBe(111);
    expect(rec?.rootText).toBe("修登录页");
    expect(rec?.chatId).toBe("oc_chat");
    expect(
      h.metrics.some((m) => m.type === "reseed" && m.reason === "poison-reset"),
    ).toBe(true);
  });
});

describe("批H H1 — ghost-session purge (resume rejected)", () => {
  it("agent_workspace: marks ghost-purge (record KEPT), retries once fresh with the seed, then persists the NEW sessionId with identity preserved", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { sessionId: "sess_ghost" });
    const captured = ghostThenFreshRunner("sess_new");

    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(2);
    expect(captured[0]?.resumeSessionId).toBe("sess_ghost");
    expect(captured[1]?.resumeSessionId).toBeUndefined();
    expect(captured[1]?.forceFreshSession).toBe(true);
    expect(captured[1]?.prompt).toContain("<session-reseed>");
    expect(captured[1]?.prompt).toContain("fresh_start_reason: ghost-purge"); // ghost-purge wording
    expect(sessionStore.markNeedsFreshStartCalls).toEqual([
      expect.objectContaining({ threadId: "om_msg", botId: "wsbot", reason: "ghost-purge" }),
    ]);
    expect(sessionStore.deleteCalls).toHaveLength(0); // never deleted

    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.sessionId).toBe("sess_new");
    expect(rec?.needsFreshStart).toBeUndefined();
    expect(rec?.createdTs).toBe(111);
    expect(rec?.rootText).toBe("修登录页");
    expect(rec?.chatId).toBe("oc_chat");
    expect(
      h.metrics.some((m) => m.type === "reseed" && m.reason === "ghost-purge"),
    ).toBe(true);
  });

  it("legacy runtime: record kept + marker set + fresh retry, but seedless (no <session-reseed> block)", async () => {
    const sessionStore = makePersistentSessionStore();
    sessionStore.records.set("frontend:om_msg", {
      threadId: "om_msg",
      sessionId: "sess_ghost",
      botId: "frontend",
      createdTs: 111,
      lastActiveTs: 222,
      senderOpenId: "ou_seed",
      rootText: "修登录页",
      chatId: "oc_chat",
    });
    await seedWorktree("om_msg");
    await seedRepoCachePath();
    const captured = ghostThenFreshRunner("sess_new");

    const { renderer, whenFinalized } = makeCardRenderer();
    const { client } = makeClient(makeEvent());
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: sessionStore.store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(2);
    expect(captured[1]?.resumeSessionId).toBeUndefined();
    expect(captured[1]?.forceFreshSession).toBe(true);
    expect(captured[1]?.prompt).not.toContain("<session-reseed>"); // legacy has no seed corpus
    expect(sessionStore.markNeedsFreshStartCalls.map((c) => c.reason)).toEqual(["ghost-purge"]);
    expect(sessionStore.deleteCalls).toHaveLength(0);
    const rec = sessionStore.records.get("frontend:om_msg");
    expect(rec?.sessionId).toBe("sess_new");
    expect(rec?.createdTs).toBe(111);
    expect(rec?.rootText).toBe("修登录页");
  });

  it("ghost purge zeroes the stuck streak: a single idle-hang on the seeded retry does NOT poison-reset (adversarial fix)", async () => {
    const sessionStore = makePersistentSessionStore();
    // Two prior idle-kills on the OLD session — one more would have tripped
    // BL-38's default threshold if the streak wrongly survived the purge.
    seedWsRecord(sessionStore, { sessionId: "sess_ghost", consecutiveStuckCount: 2 });
    const captured = ghostThenIdleRunner("sess_retry");

    const h = makeWorkspaceHandler({ store: sessionStore.store, idleTimeoutMs: 30 });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(2);
    // Only the ghost-purge marker was ever written — never a poison-reset.
    expect(sessionStore.markNeedsFreshStartCalls.map((c) => c.reason)).toEqual(["ghost-purge"]);
    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.needsFreshStart).toBeUndefined();
    expect(rec?.consecutiveStuckCount).toBe(1); // fresh streak: zeroed by the purge + this one hang
    expect(rec?.sessionId).toBe("sess_retry");
  });

  it("ghost-purge retry inside the G1 warning window: retry prompt carries <session-reseed> but NOT the stale 交接预警 line (adversarial fix)", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { sessionId: "sess_ghost", turnCount: 8 }); // threshold-2 → window armed
    const captured = ghostThenFreshRunner("sess_new");

    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      botConfigExtra: { sessionReseedTurns: 10 },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured).toHaveLength(2);
    expect(captured[0]?.prompt).toContain("reseed_threshold_near: true"); // window genuinely armed on attempt 1
    expect(captured[1]?.prompt).toContain("<session-reseed>");
    // The warning promises "下次将带种子重开" — contradictory next to the
    // reseed block this very prompt already carries; it must be dropped.
    expect(captured[1]?.prompt).not.toContain("reseed_threshold_near: true");
  });
});

describe("批H H2 — approxChars volume accounting", () => {
  it("volume trigger: approxChars ≥ sessionReseedChars → seeded fresh start; approxChars resets to THIS turn's own contribution", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 3, approxChars: 150 });
    const raw = { tool: "Bash", output: "hello from the tool" };
    const answer = "换血后的答复";
    const captured: CapturedRunOpts[] = [];
    runClaudeImpl = (o: unknown) => {
      captured.push(o as CapturedRunOpts);
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_fresh", raw: {} };
          yield { type: "tool_use", raw: {} };
          yield { type: "tool_result", raw };
          yield { type: "answer_snapshot", text: answer, raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_fresh" }),
        kill: () => {},
      };
    };

    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      botConfigExtra: { sessionReseedChars: 100 },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured[0]?.resumeSessionId).toBeUndefined();
    expect(captured[0]?.forceFreshSession).toBe(true);
    expect(captured[0]?.prompt).toContain("<session-reseed>");
    expect(captured[0]?.prompt).toContain("fresh_start_reason: history-limit"); // history-limit wording
    const rec = sessionStore.records.get("wsbot:om_msg");
    const ownContribution = JSON.stringify(raw).length + answer.length;
    expect(rec?.approxChars).toBe(ownContribution); // reset — NOT 150 + contribution
    expect(rec?.turnCount).toBe(1);
  });

  it("accumulation: an ordinary turn adds tool_result raw JSON length + FINAL answer text (snapshot replaces deltas)", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 3, approxChars: 30 });
    const raw = { tool: "Read", output: "file contents here" };
    const answer = "最终答复正文";
    const captured: CapturedRunOpts[] = [];
    runClaudeImpl = (o: unknown) => {
      captured.push(o as CapturedRunOpts);
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_prev", raw: {} };
          yield { type: "tool_use", raw: {} };
          yield { type: "tool_result", raw };
          yield { type: "answer_delta", text: "草稿草稿草稿", raw: {} };
          yield { type: "answer_snapshot", text: answer, raw: {} }; // replaces the delta
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_prev" }),
        kill: () => {},
      };
    };

    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured[0]?.resumeSessionId).toBe("sess_prev"); // ordinary resume, no reseed
    expect(captured[0]?.prompt).not.toContain("<session-reseed>");
    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.approxChars).toBe(30 + JSON.stringify(raw).length + answer.length);
    expect(rec?.turnCount).toBe(4);
  });

  it("claude parallel-batch shape: tool_result events sharing ONE raw object count it ONCE (+ distinct raw once + answer) — adversarial fix", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 3, approxChars: 30 });
    // The claude runner yields one tool_result event PER BLOCK of a parallel
    // batch, each carrying the SAME raw message object reference.
    const sharedRaw = { batch: "same message object", results: ["a", "b", "c"] };
    const distinctRaw = { tool: "Bash", output: "different message" };
    const answer = "并行批次答复";
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_prev", raw: {} };
        yield { type: "tool_use", raw: {} };
        yield { type: "tool_use", raw: {} };
        yield { type: "tool_use", raw: {} };
        yield { type: "tool_use", raw: {} };
        yield { type: "tool_result", raw: sharedRaw };
        yield { type: "tool_result", raw: sharedRaw };
        yield { type: "tool_result", raw: sharedRaw };
        yield { type: "tool_result", raw: distinctRaw };
        yield { type: "answer_snapshot", text: answer, raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_prev" }),
      kill: () => {},
    });

    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.approxChars).toBe(
      30 + JSON.stringify(sharedRaw).length + JSON.stringify(distinctRaw).length + answer.length,
    );
  });
});

describe("批G G3 × 批H — harvestedAt across revival outcomes (adversarial fix)", () => {
  it("a FAILED revival (single idle-kill, below the stuck threshold) keeps harvestedAt so the next fresh start still seeds from the harvest", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { harvestedAt: 777, turnCount: 1 });
    idleHangRunner("sess_idle");

    const h = makeWorkspaceHandler({ store: sessionStore.store, idleTimeoutMs: 30 });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.sessionId).toBe("sess_idle");
    expect(rec?.harvestedAt).toBe(777); // a failed turn must NOT consume the harvest stamp
    expect(rec?.consecutiveStuckCount).toBe(1); // single idle-kill — no poison-reset
    expect(rec?.needsFreshStart).toBeUndefined();
  });

  it("a SUCCESSFUL turn clears harvestedAt (the revived dir has fresh artifacts again)", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { harvestedAt: 777, turnCount: 1 });
    captureWorkspaceRunner("sess_prev");

    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    const rec = sessionStore.records.get("wsbot:om_msg");
    expect(rec?.harvestedAt).toBeUndefined();
    expect(rec?.turnCount).toBe(2); // ordinary successful continuation
  });
});

describe("批G G1 — pre-reseed warning window", () => {
  it("turnCount inside the window (threshold-5) → 交接预警 line + reseed-warning metric; still resumes", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 5 });
    const captured = captureWorkspaceRunner("sess_prev");

    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      botConfigExtra: { sessionReseedTurns: 10 },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured[0]?.resumeSessionId).toBe("sess_prev"); // a warning is NOT a reseed
    expect(captured[0]?.prompt).toContain("reseed_threshold_near: true");
    expect(captured[0]?.prompt).not.toContain("<session-reseed>");
    expect(h.metrics.filter((m) => m.type === "reseed-warning")).toHaveLength(1);
  });

  it("turnCount below the window → no warning line, no metric", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 4 });
    const captured = captureWorkspaceRunner("sess_prev");

    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      botConfigExtra: { sessionReseedTurns: 10 },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured[0]?.prompt).not.toContain("reseed_threshold_near: true");
    expect(h.metrics.filter((m) => m.type === "reseed-warning")).toHaveLength(0);
  });

  it("turnCount at the threshold → reseed fires INSTEAD of the warning (reseed metric with summaryWasPlaceholder)", async () => {
    const sessionStore = makePersistentSessionStore();
    seedWsRecord(sessionStore, { turnCount: 10 });
    const captured = captureWorkspaceRunner("sess_fresh");

    const h = makeWorkspaceHandler({
      store: sessionStore.store,
      botConfigExtra: { sessionReseedTurns: 10 },
    });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    expect(captured[0]?.resumeSessionId).toBeUndefined();
    expect(captured[0]?.forceFreshSession).toBe(true);
    expect(captured[0]?.prompt).toContain("<session-reseed>");
    expect(captured[0]?.prompt).not.toContain("reseed_threshold_near: true");
    expect(h.metrics.filter((m) => m.type === "reseed-warning")).toHaveLength(0);
    // No agent-authored summary.md existed → placeholder handover, metered.
    expect(h.metrics).toContainEqual(
      expect.objectContaining({
        type: "reseed",
        reason: "history-limit",
        summaryWasPlaceholder: true,
      }),
    );
  });
});

describe("批G G6 — mechanical memory-visibility card tail", () => {
  it("a memory file touched mid-turn lands as 📝 in the FINAL card (with a memory-visibility metric) but NOT in transcript.md's answer append", async () => {
    const { workspacePath } = workspacePaths();
    const answer = "记住了,以后先给结论";
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_mem", raw: {} };
        // Simulate the agent editing a watched memory file mid-turn (between
        // the pre-spawn mtime snapshot and finalize). utimes +2s beats mtime
        // granularity vs the snapshot taken milliseconds earlier.
        const pref = join(workspacePath, "memory", "preferences.md");
        await mkdir(join(workspacePath, "memory"), { recursive: true });
        await writeFile(pref, "- 用户偏好:先给结论\n", "utf8");
        const future = new Date(Date.now() + 2000);
        await utimes(pref, future, future);
        yield { type: "answer_snapshot", text: answer, raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_mem" }),
      kill: () => {},
    });

    const sessionStore = makePersistentSessionStore();
    const h = makeWorkspaceHandler({ store: sessionStore.store, cardKit: true });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    // The final card (updateCardEntity) carries the FULL final markdown
    // (answer + mechanical tail); mid-turn writes only held the snapshot.
    const finalText = finalCardMarkdown(h.cardKitCalls ?? []);
    expect(finalText).toContain(answer);
    expect(finalText).toContain("📝 本轮期间变更了 memory/preferences.md");
    expect(h.metrics).toContainEqual(
      expect.objectContaining({
        type: "memory-visibility",
        filesChanged: 1,
        knowledgeCommitted: false,
      }),
    );
    // The 📝 tail is card chrome only — added AFTER the transcript answer
    // append, so the durable seed corpus stays clean of it.
    const transcriptMd = await readFile(join(h.sessionsDir, "om_msg", "transcript.md"), "utf8");
    expect(transcriptMd).toContain(answer);
    expect(transcriptMd).not.toContain("📝 本轮期间变更了");
  });
});

describe("批G G6 — visibility tail survives content_blocks (adversarial fix)", () => {
  it("a content_blocks turn that touches a memory file gets an EXTRA trailing markdown block with the 📝 tail; finalText keeps the tail too", async () => {
    const { workspacePath, sessionsDir } = workspacePaths();
    const sessionPath = join(sessionsDir, "om_msg");
    const finalState = {
      status: "ready",
      content_blocks: [{ type: "markdown", content: "主正文块" }],
      updated_at: "2099-01-01T00:00:00.000Z",
    };
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_blocks", raw: {} };
        // Touch a watched memory file mid-turn (same shape as the base G6 test).
        const pref = join(workspacePath, "memory", "preferences.md");
        await mkdir(join(workspacePath, "memory"), { recursive: true });
        await writeFile(pref, "- 新偏好\n", "utf8");
        const future = new Date(Date.now() + 2000);
        await utimes(pref, future, future);
        // Declare content_blocks — both final renderers ignore finalText for
        // the body then, which used to silently swallow the tail.
        await writeFile(
          stateFileMod.stateFilePathOf(sessionPath),
          JSON.stringify(finalState, null, 2),
          "utf8",
        );
        yield { type: "answer_snapshot", text: "图文答复", raw: {} };
      })(),
      done: Promise.resolve({ exitCode: 0, sessionId: "sess_blocks" }),
      kill: () => {},
    });

    const sessionStore = makePersistentSessionStore();
    const h = makeWorkspaceHandler({ store: sessionStore.store });
    await h.handler.run();
    await h.handler.whenAllTurnsSettled();

    const fin = h.card.finalizeArgs[0];
    expect(fin).toBeDefined();
    const blocks = fin?.contentBlocks ?? [];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "markdown", content: "主正文块" });
    const tailBlock = blocks[1] as { type: string; content?: string };
    expect(tailBlock.type).toBe("markdown");
    expect(tailBlock.content).toContain("📝 本轮期间变更了 memory/preferences.md");
    // finalText carries the same tail (unchanged behavior).
    expect(fin?.finalText).toContain("📝 本轮期间变更了 memory/preferences.md");
  });
});

describe("批G G7 — sender_is_owner fact line", () => {
  async function promptForOwner(ownerOpenId?: string): Promise<string> {
    let prompt = "";
    runClaudeImpl = (o: unknown) => {
      prompt = (o as { prompt?: string }).prompt ?? "";
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_owner", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess_owner" }),
        kill: () => {},
      };
    };
    const { renderer, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client } = makeClient(makeEvent());
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        ...(ownerOpenId !== undefined ? { owner_open_id: ownerOpenId } : {}),
      },
    });
    await handler.run();
    await whenFinalized;
    await handler.whenAllTurnsSettled();
    return prompt;
  }

  it("owner_open_id matches the sender → sender_is_owner: yes", async () => {
    expect(await promptForOwner("ou_sender")).toContain("sender_is_owner:  yes");
  });

  it("owner_open_id configured but a DIFFERENT sender → sender_is_owner: no", async () => {
    const prompt = await promptForOwner("ou_boss");
    expect(prompt).toContain("sender_is_owner:  no");
    expect(prompt).not.toContain("sender_is_owner:  yes");
  });

  it("owner_open_id unset → sender_is_owner: unknown", async () => {
    expect(await promptForOwner(undefined)).toContain("sender_is_owner:  unknown");
  });
});

describe("批G G7 — sender_is_owner under 批D coalescing (adversarial fix)", () => {
  const topicEvent = (
    messageId: string,
    rootId: string | undefined,
    text: string,
    sender: string,
  ): Record<string, unknown> => ({
    message_id: messageId,
    chat_id: "oc_chat",
    chat_type: "topic_group",
    thread_id: rootId ?? messageId,
    ...(rootId ? { root_id: rootId } : {}),
    sender_id: sender,
    content: JSON.stringify({ text }),
    create_time: "1700000000000",
  });

  /**
   * Drive the 批D coalescing path: turn 1 (om_o1) is gated in-flight while
   * om_o2 + om_o3 queue behind it and merge into ONE second turn — returns
   * that merged turn's prompt. Primary sender of the merged turn = om_o2's
   * (the owner); om_o3's sender is the variable under test.
   */
  async function mergedTurnPrompt(followupSender: string): Promise<string> {
    const prompts: string[] = [];
    const releases: Array<(r: { exitCode: number; sessionId?: string }) => void> = [];
    let signalFirstStarted!: () => void;
    const firstRunStarted = new Promise<void>((r) => {
      signalFirstStarted = r;
    });
    runClaudeImpl = (o: unknown) => {
      prompts.push((o as { prompt: string }).prompt);
      if (prompts.length === 1) signalFirstStarted();
      const done = new Promise<{ exitCode: number; sessionId?: string }>((resolve) => {
        releases.push(resolve);
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess_own", raw: {} };
        })(),
        done,
        kill: () => {},
      };
    };
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const client = {
      events: async function* () {
        yield topicEvent("om_o1", undefined, "先跑任务", "ou_owner");
        await firstRunStarted; // turn 1 is live — the next two must QUEUE and merge
        yield topicEvent("om_o2", "om_o1", "补充一", "ou_owner");
        yield topicEvent("om_o3", "om_o1", "补充二", followupSender);
      },
      addProcessingReaction: async () => {},
      removeProcessingReaction: async () => {},
      acknowledgeMessage: () => {},
      markHandled: () => {},
      markUnhandled: () => {},
    };
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: {
        id: "frontend",
        name: "Frontend",
        turn_taking_limit: 10,
        backend: "claude",
        owner_open_id: "ou_owner",
      },
    });
    const runDone = handler.run();
    await firstRunStarted;
    await runDone; // for-await drained all 3 events; turns still in flight
    releases[0]!({ exitCode: 0, sessionId: "sess_own" });
    for (let i = 0; i < 200 && prompts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(prompts).toHaveLength(2);
    releases[1]!({ exitCode: 0, sessionId: "sess_own" });
    await handler.whenAllTurnsSettled();
    return prompts[1]!;
  }

  it("a bystander's followup folded into an owner-triggered turn → sender_is_owner: no (conservative)", async () => {
    const prompt = await mergedTurnPrompt("ou_bystander");
    expect(prompt).toContain("追加消息(按到达顺序,已合并进本轮)"); // the merge really happened
    expect(prompt).toContain("sender_is_owner:  no");
    expect(prompt).not.toContain("sender_is_owner:  yes");
  });

  it("an all-owner merged turn → sender_is_owner: yes", async () => {
    const prompt = await mergedTurnPrompt("ou_owner");
    expect(prompt).toContain("追加消息(按到达顺序,已合并进本轮)");
    expect(prompt).toContain("sender_is_owner:  yes");
  });
});

// ---------------------------------------------------------------------------
// Untrusted-text rescue — answer written OUTSIDE the LARKWAY_ANSWER markers
// (internal_text), clean exit, no fresh state.json. The bridge must surface
// the last internal_text as the card body under the neutral "💬 已回复" title
// instead of the "没有产出正文" error card. Marker-channel semantics unchanged:
// trusted text always wins; non-zero exits never rescue.
// ---------------------------------------------------------------------------

describe("handleOne — untrusted-text rescue (answer outside markers)", () => {
  async function runTurn(
    events: Array<Record<string, unknown>>,
    exitCode = 0,
    // Fresh state.json the "agent" writes during the stream (updated_at must
    // advance past seedWorktree's bootstrap snapshot to count as fresh).
    freshState?: Record<string, unknown>,
  ): Promise<{ finalizeArgs: FinalizeArgs[] }> {
    const wt = freshState ? await seedWorktree("om_msg") : undefined;
    runClaudeImpl = () => ({
      events: (async function* () {
        for (const ev of events) yield ev;
        if (wt && freshState) {
          await writeFile(
            stateFileMod.stateFilePathOf(wt),
            JSON.stringify(freshState, null, 2),
            "utf8",
          );
        }
      })(),
      done: Promise.resolve({ exitCode, sessionId: "sess_rescue" }),
      kill: () => {},
    });
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend: "claude" },
    });
    await handler.run();
    await whenFinalized;
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { finalizeArgs };
  }

  it("exit 0 + only internal_text → last non-blank internal_text becomes the body under 💬 已回复 (neutral), not the error card", async () => {
    const { finalizeArgs } = await runTurn([
      { type: "system_init", sessionId: "sess_rescue", raw: {} },
      { type: "internal_text", text: "我先看看这个文件。", raw: {} },
      { type: "tool_use", toolName: "Read", toolInput: {}, raw: {} },
      { type: "tool_result", raw: {} },
      { type: "internal_text", text: "这里是写在 marker 外的完整答案。", raw: {} },
      // A trailing blank internal_text must NOT clobber the kept answer.
      { type: "internal_text", text: "   \n", raw: {} },
    ]);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("这里是写在 marker 外的完整答案。");
    expect(finalizeArgs[0]?.titleOverride).toBeUndefined();
    expect(finalizeArgs[0]?.colorOverride).toBeUndefined();
  });

  // 2026-07-19 第二轮排障: the claude STREAMING path (stream_event deltas +
  // a final full assistant text block, both routed through
  // AnswerChannelExtractor's waiting-mode drain) used to produce ZERO events
  // for a turn whose entire reply had no marker — lastInternalText stayed
  // empty, so even the rescue above could never fire and the user got the
  // "没有产出正文" error card while the full answer sat in the transcript.
  // Drive the REAL claude NDJSON parser end-to-end to prove the markerless
  // full text now reaches the card as the 💬 已回复 fallback body.
  it("claude 流式 markerless 整轮(真实 NDJSON 解析路径)→ 💬 已回复 正文回退,不再是错误卡", async () => {
    const extractor = new AnswerChannelExtractor();
    const answer = "整轮都没有写 marker 的完整答案正文,以前会被 waiting 模式整段吞掉。";
    const ndjsonLines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess_rescue" }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: answer.slice(0, 12) },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: answer.slice(12) },
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: answer }] },
      }),
      JSON.stringify({ type: "result", stop_reason: "end_turn" }),
    ];
    const events = ndjsonLines.flatMap((line) => [..._parseLinesMulti(line, extractor)]);

    const { finalizeArgs } = await runTurn(events as unknown as Array<Record<string, unknown>>);

    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe(answer);
    expect(finalizeArgs[0]?.titleOverride).toBeUndefined();
    expect(finalizeArgs[0]?.colorOverride).toBeUndefined();
  });

  it("trusted answer channel always wins over internal_text (marker semantics unchanged)", async () => {
    const { finalizeArgs } = await runTurn([
      { type: "system_init", sessionId: "sess_rescue", raw: {} },
      { type: "internal_text", text: "marker 外的杂音", raw: {} },
      { type: "answer_snapshot", text: "可信通道正文", raw: {} },
    ]);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toBe("可信通道正文");
  });

  it("a genuinely silent turn (exit 0, no text at all) still shows the no-output error card", async () => {
    const { finalizeArgs } = await runTurn([
      { type: "system_init", sessionId: "sess_rescue", raw: {} },
    ]);
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toContain("本轮 agent 没有产出正文");
  });

  it("non-zero exit does NOT rescue internal_text — crash card keeps the honest error body", async () => {
    const { finalizeArgs } = await runTurn(
      [
        { type: "system_init", sessionId: "sess_rescue", raw: {} },
        { type: "internal_text", text: "崩溃前的半截输出", raw: {} },
      ],
      1,
    );
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(false);
    expect(finalizeArgs[0]?.finalText).toContain("本轮 agent 没有产出正文");
    expect(finalizeArgs[0]?.finalText).toContain("exit code 1");
  });

  // 2026-07-19 排障: the agent wrote a FRESH state.json (status + choices, no
  // last_message) with its whole answer in internal_text — the old
  // `reportedState === null` gate blocked the rescue and the card showed the
  // "没有产出正文" error despite the answer existing. The gate is now
  // `last_message == null`: a fresh report without a body still rescues.
  it("fresh state.json WITHOUT last_message (status/choices only) still rescues internal_text, keeping declared choices", async () => {
    const { finalizeArgs } = await runTurn(
      [
        { type: "system_init", sessionId: "sess_rescue", raw: {} },
        { type: "internal_text", text: "完整答案写在 marker 外，state.json 只报了状态。", raw: {} },
      ],
      0,
      {
        status: "ready",
        choices: [{ label: "继续", value: "继续处理" }],
        updated_at: "2026-07-19T10:00:00.000Z",
      },
    );
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("完整答案写在 marker 外，state.json 只报了状态。");
    expect(finalizeArgs[0]?.finalText).not.toContain("没有产出正文");
    // The fresh report's declared signals still flow through untouched.
    expect(finalizeArgs[0]?.choices).toEqual([{ label: "继续", value: "继续处理" }]);
    // A fresh report exists, so the agent's own status drives the title —
    // no neutral "💬 已回复" override.
    expect(finalizeArgs[0]?.titleOverride).toBeUndefined();
  });

  it("fresh state.json WITH last_message still wins over internal_text (rescue stays a fallback)", async () => {
    const { finalizeArgs } = await runTurn(
      [
        { type: "system_init", sessionId: "sess_rescue", raw: {} },
        { type: "internal_text", text: "marker 外的过程独白", raw: {} },
      ],
      0,
      {
        status: "ready",
        last_message: "state.json 里的正式正文",
        updated_at: "2026-07-19T10:00:00.000Z",
      },
    );
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.finalText).toBe("state.json 里的正式正文");
  });
});

// ---------------------------------------------------------------------------
// Work still running at turn end — a pooled claude turn whose child still runs
// background tasks (done.backgroundTasksPending), or an agent-declared
// status:"in_progress", must not be finalized under "✅ 完成".
// ---------------------------------------------------------------------------

describe("handleOne — work still running when the turn ends", () => {
  async function runTurn(
    done: { exitCode: number; backgroundTasksPending?: number; stateFreshAfter?: number },
    freshState?: Record<string, unknown>,
    backend: "pi" | "claude" | "antigravity" = "claude",
  ): Promise<{ finalizeArgs: FinalizeArgs[] }> {
    const wt = freshState ? await seedWorktree("om_msg") : undefined;
    runClaudeImpl = () => ({
      events: (async function* () {
        yield { type: "system_init", sessionId: "sess_bg", raw: {} };
        yield { type: "answer_delta", text: "修复已提交，真机验证还在后台跑。", raw: {} };
        if (wt && freshState) {
          await writeFile(
            stateFileMod.stateFilePathOf(wt),
            JSON.stringify(freshState, null, 2),
            "utf8",
          );
        }
      })(),
      done: Promise.resolve({ ...done, sessionId: "sess_bg" }),
      kill: () => {},
    });
    const { renderer, finalizeArgs, whenFinalized } = makeCardRenderer();
    const { store } = makeSessionStore();
    const { client, acked } = makeClient(makeEvent());
    await seedRepoCachePath();
    const handler = new BridgeHandler({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: client as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cardRenderer: renderer as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sessionStore: store as any,
      conventions: makeConventions(),
      botConfig: { id: "frontend", name: "Frontend", turn_taking_limit: 10, backend },
    });
    await handler.run();
    await whenFinalized;
    for (let i = 0; i < 100 && acked.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { finalizeArgs };
  }

  it("background tasks still running → ⏳ 后台任务进行中 (neutral), not ✅ 完成", async () => {
    const { finalizeArgs } = await runTurn({ exitCode: 0, backgroundTasksPending: 2 });
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.success).toBe(true);
    expect(finalizeArgs[0]?.finalText).toBe("修复已提交，真机验证还在后台跑。");
    expect(finalizeArgs[0]?.titleOverride).toBe("⏳ 进行中");
    expect(finalizeArgs[0]?.colorOverride).toBe("neutral");
  });

  it("agent-declared status:in_progress → ⏳ 进行中", async () => {
    const { finalizeArgs } = await runTurn(
      { exitCode: 0 },
      { status: "in_progress", last_message: "还在做", updated_at: "2026-10-29T10:00:00.000Z" },
      "pi",
    );
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.titleOverride).toBe("⏳ 进行中");
    expect(finalizeArgs[0]?.colorOverride).toBe("neutral");
    expect(finalizeArgs[0]?.finalText).toBe("修复已提交，真机验证还在后台跑。");
  });

  it.each(["pi", "antigravity"] as const)("keeps the complete %s answer when ready state carries only a summary", async (backend) => {
    const { finalizeArgs } = await runTurn({ exitCode: 0 }, { status: "ready", last_message: "摘要" }, backend);
    expect(finalizeArgs[0]?.finalText).toBe("修复已提交，真机验证还在后台跑。");
  });

  it("agent-declared status:ready wins over pending background tasks", async () => {
    const { finalizeArgs } = await runTurn(
      { exitCode: 0, backgroundTasksPending: 1 },
      { status: "ready", last_message: "做完了", updated_at: "2026-10-29T10:00:00.000Z" },
    );
    expect(finalizeArgs).toHaveLength(1);
    expect(finalizeArgs[0]?.titleOverride).toBeUndefined();
  });

  it("agent card_title still wins over the in-progress title", async () => {
    const { finalizeArgs } = await runTurn(
      { exitCode: 0, backgroundTasksPending: 1 },
      { status: "in_progress", card_title: "验证中", last_message: "x", updated_at: "2026-10-29T10:00:00.000Z" },
    );
    expect(finalizeArgs[0]?.titleOverride).toBe("验证中");
  });

  it("a provisional report before the background yield cannot replace the final answer or re-display old choices", async () => {
    const { finalizeArgs } = await runTurn(
      { exitCode: 0, stateFreshAfter: Date.parse("2026-10-29T11:00:00.000Z") },
      { status: "in_progress", last_message: "旧进度", updated_at: "2026-10-29T10:00:00.000Z",
        choice_prompt: "旧选择", choices: [{ label: "旧选择", value: "old" }] },
    );
    expect(finalizeArgs[0]?.finalText).toBe("修复已提交，真机验证还在后台跑。");
    expect(finalizeArgs[0]?.choices).toBeUndefined();
    expect(finalizeArgs[0]?.titleOverride).toBeUndefined();
  });

  it("a report written in the final background continuation remains authoritative", async () => {
    const { finalizeArgs } = await runTurn(
      { exitCode: 0, stateFreshAfter: Date.parse("2026-10-29T09:00:00.000Z") },
      { status: "ready", last_message: "最终结果", updated_at: "2026-10-29T10:00:00.000Z" },
    );
    expect(finalizeArgs[0]?.finalText).toBe("最终结果");
  });
});

// ---------------------------------------------------------------------------
// BL-48 修订 — resolveIdleKillAfterMs (pure)
// ---------------------------------------------------------------------------

describe("resolveIdleKillAfterMs (BL-48 修订: idle-kill is opt-in)", () => {
  let resolveIdleKillAfterMs: typeof import("./handler.js").resolveIdleKillAfterMs;
  beforeAll(async () => {
    ({ resolveIdleKillAfterMs } = await import("./handler.js"));
  });

  it("returns undefined when unset — the default is never to interrupt", () => {
    expect(resolveIdleKillAfterMs(undefined, 180_000)).toBeUndefined();
  });

  it("honors a configured budget", () => {
    expect(resolveIdleKillAfterMs(600_000, 180_000)).toBe(600_000);
  });

  // Preserve the existing opt-in ceiling independently of total budgets.
  it("clamps a huge budget to the 15-min ceiling", () => {
    expect(resolveIdleKillAfterMs(60 * 60_000, 180_000)).toBe(15 * 60_000);
  });

  // A kill earlier than the suspect mark would interrupt before the card ever
  // told the user anything — the notice must always come first.
  it("never kills before the suspect threshold", () => {
    expect(resolveIdleKillAfterMs(30_000, 180_000)).toBe(180_000);
  });

  // …unless honoring that would cross the ceiling. `idle_timeout_seconds` has no
  // upper bound, so a huge suspect threshold must NOT override the operator's
  // capped idle-kill choice. The notice may consequently arrive after the kill.
  it("keeps the ceiling absolute even when the suspect threshold exceeds it", () => {
    expect(resolveIdleKillAfterMs(60_000, 40 * 60_000)).toBe(15 * 60_000);
  });
});

describe("live topic input and progress", () => {
  it("keeps unaddressed commentary out of the task card and never posts historical pages", async () => {
    await seedRepoCachePath();
    runClaudeImpl = () => ({ events: (async function* () {
      for (let i = 0; i < 75; i++) {
        yield { type: "progress_message", itemId: `comment-${i}`, text: "我先核对资料，完成后继续验证。".repeat(20), raw: {} };
      }
    })(), done: Promise.resolve({ exitCode: 0 }), kill: () => {} });
    const { client } = makeClient(makeEvent()), cards = makeCardRenderer(), post = makePostClient(), { store } = makeSessionStore();
    const handler = new BridgeHandler({ client: client as never, cardRenderer: cards.renderer as never,
      sessionStore: store as never, postClient: post.client, conventions: makeConventions() });
    await handler.run(); await handler.whenAllTurnsSettled();
    expect(cards.finalizeArgs[0]?.finalText).not.toContain("我先核对资料");
    expect(cards.finalizeArgs[0]?.historyText).toBeUndefined();
    expect(post.calls).toEqual([]);
  });
  it("does not start queued input after an out-of-band stop races routing", async () => {
    await seedRepoCachePath();
    let started!: () => void, finish!: () => void;
    const hasStarted = new Promise<void>((r) => started = r), gate = new Promise<void>((r) => finish = r);
    const steer = vi.fn(async () => ({ status: "accepted" as const, threadId: "native", turnId: "turn" }));
    let runs = 0;
    runClaudeImpl = () => {
      runs++;
      return { events: (async function* () { started(); yield { type: "system_init", sessionId: "native", raw: {} }; await gate; })(),
        done: gate.then(() => ({ exitCode: 1, interrupted: true })), kill: finish, steer };
    };
    const client = { async *events() {
      yield makeEvent(); await hasStarted;
      yield { ...makeEvent(), message_id: "om_queued", root_id: "om_msg" };
      yield { ...makeEvent(), message_id: "om_stop", root_id: "om_msg", content: JSON.stringify({ text: "/stop" }) };
    }, markHandled: () => {}, acknowledgeMessage: () => {}, close: async () => {} };
    const { renderer } = makeCardRenderer(), { store } = makeSessionStore();
    const handler = new BridgeHandler({ client: client as never, cardRenderer: renderer as never, sessionStore: store as never,
      conventions: makeConventions(), botConfig: { id: "test-bot", name: "Test", turn_taking_limit: 10, backend: "codex" } });
    await handler.run(); await handler.whenAllTurnsSettled();
    expect(runs).toBe(1); expect(steer).not.toHaveBeenCalled();
  });
  it("rejects an expired decision button before any model work starts", async () => {
    const dir = join(root, "om_msg", ".larkway"); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "decision.json"), JSON.stringify({ version: null }));
    const event = { ...makeEvent(), root_id: "om_msg", larkway_trigger_type: "card_action", larkway_decision_version: "obsolete" };
    const { client } = makeClient(event), { renderer } = makeCardRenderer(), { store } = makeSessionStore(), post = makePostClient();
    const handler = new BridgeHandler({ client: client as never, cardRenderer: renderer as never, sessionStore: store as never,
      conventions: makeConventions(), postClient: post.client });
    await handler.run(); await handler.whenAllTurnsSettled();
    expect(runnerBackends).toHaveLength(0); expect(JSON.stringify(post.calls)).toContain("已失效");
  });
  it.each(["accepted", "rejected", "unknown"] as const)("routes %s input without duplicating uncertain work", async (outcome) => {
    await seedRepoCachePath();
    let started!: () => void, delivered!: () => void, finish!: () => void;
    const hasStarted = new Promise<void>((r) => started = r);
    const hasDelivered = new Promise<void>((r) => delivered = r);
    const finishWork = new Promise<void>((r) => finish = r);
    const steer = vi.fn(async (_prompt: string) => {
      delivered();
      return outcome === "accepted"
        ? { status: "accepted" as const, threadId: "native-thread", turnId: "native-turn" }
        : { status: outcome, reason: "fixture" };
    });
    let runs = 0;
    runClaudeImpl = () => {
      runs++; const first = runs === 1;
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "native-thread", raw: {} };
          if (first) {
            started();
            yield { type: "progress_message", itemId: "early-reply", text: "A waits for loading; B hides on the home screen.", raw: {} };
            await finishWork;
          }
          yield { type: "answer_snapshot", text: "This turn ended; acceptance is still pending.", raw: {} };
        })(),
        done: (first ? finishWork : Promise.resolve()).then(() => ({ exitCode: 0, sessionId: "native-thread" })),
        kill: finish, steer,
      };
    };
    const handled: string[] = [];
    const client = { async *events() {
      yield makeEvent(); await hasStarted;
      yield { ...makeEvent(), message_id: "om_followup", root_id: "om_msg", content: JSON.stringify({ text: "Permission for this test only" }) };
      await hasDelivered; finish();
    }, markHandled: (id: string) => handled.push(id), acknowledgeMessage: () => {}, close: async () => {} };
    const cards = makeCardRenderer(), post = makePostClient(), { store } = makeSessionStore();
    const handler = new BridgeHandler({ client: client as never, cardRenderer: cards.renderer as never, sessionStore: store as never,
      conventions: makeConventions(), postClient: post.client,
      botConfig: { id: "test-bot", name: "Test", turn_taking_limit: 10, backend: "codex" } });
    await handler.run(); await handler.whenAllTurnsSettled();
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]![0]).toContain("Permission for this test only");
    expect(steer.mock.calls[0]![0]).toContain("om_followup");
    expect(runs).toBe(outcome === "rejected" ? 2 : 1);
    expect(cards.finalizeArgs[0]!.finalText).toBe("This turn ended; acceptance is still pending.");
    expect(cards.finalizeArgs[0]?.historyText).toBeUndefined();
    expect(steer.mock.calls[0]![0]).toContain("--message-id 'om_followup'");
    expect(steer.mock.calls[0]![0]).toContain("task_card_message_id: om_msg");
    if (outcome === "accepted") expect(post.calls).toEqual([]);
    expect(handled).toContain("om_followup");
    const journalDir = join(root, "_input-deliveries", "test-bot");
    const journals = await readdir(journalDir);
    const journal = JSON.parse(await readFile(join(journalDir, journals[0]!), "utf8"));
    expect(journal.status).toBe(outcome);
    if (outcome === "unknown") expect(JSON.stringify(post.calls)).toContain("尚未确认送达");
    if (outcome !== "rejected") {
      const beforeReplay = runs;
      const replay = { ...client, async *events() {
        yield { ...makeEvent(), message_id: "om_followup", root_id: "om_msg" };
      } };
      const restarted = new BridgeHandler({ client: replay as never, cardRenderer: cards.renderer as never, sessionStore: store as never,
        conventions: makeConventions(), postClient: post.client,
        botConfig: { id: "test-bot", name: "Test", turn_taking_limit: 10, backend: "codex" } });
      await restarted.run(); await restarted.whenAllTurnsSettled();
      expect(runs).toBe(beforeReplay);
      expect(steer).toHaveBeenCalledTimes(1);
    }
  });
});

describe("thread-level /effort command", () => {
  it("handles bare /effort query out-of-band with 0 runner spawns", async () => {
    const event = { ...makeEvent(), content: JSON.stringify({ text: "/effort" }) };
    const { client } = makeClient(event);
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: renderer as never,
      sessionStore: store as never,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: {
        id: "bot-eff",
        name: "EffBot",
        backend: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    expect(runnerBackends).toHaveLength(0);
    expect(post.calls).toHaveLength(1);
    expect(JSON.stringify(post.calls[0])).toContain("当前思考深度：high（跟随默认 · gemini-4-neon）");
    expect(JSON.stringify(post.calls[0])).toContain("low · medium · high · xhigh");
  });

  it("locks entire thread on inline /effort xhigh <prompt>, strips prefix, shows card hints, and resets on /effort default", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "effort-sessions.json"));
    const recordedRunOpts: Array<{ prompt: string; effort?: string; effortOverride?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt: string; effort?: string; effortOverride?: boolean };
      recordedRunOpts.push({ prompt: o.prompt, effort: o.effort, effortOverride: o.effortOverride });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-eff-1", raw: {} };
          yield { type: "answer_snapshot", text: "评审结论 OK", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-eff-1" }),
        kill: () => {},
      };
    };

    const events = [
      // Turn 1: new topic with inline `/effort xhigh 帮我评审方案`
      { ...makeEvent(), message_id: "om_t1", content: JSON.stringify({ text: "@_user_1 /effort xhigh 帮我评审方案" }) },
      // Turn 2: normal follow-up inside the topic — must inherit xhigh
      { ...makeEvent(), message_id: "om_t2", root_id: "om_t1", content: JSON.stringify({ text: "再补一下安全风险" }) },
      // Bare `/effort default` inside the topic — 0 spawn reset
      { ...makeEvent(), message_id: "om_reset", root_id: "om_t1", content: JSON.stringify({ text: "/effort default" }) },
      // Turn 3: follow-up after reset — must run at default high with zero tail hint
      { ...makeEvent(), message_id: "om_t3", root_id: "om_t1", content: JSON.stringify({ text: "写完结论收尾吧" }) },
    ];
    let idx = 0;
    const client = {
      async *events() {
        for (const ev of events) {
          idx++;
          yield ev;
          // Let each step finish so the serial sequence is deterministic in this test.
          await new Promise((r) => setTimeout(r, 25));
        }
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: {
        id: "bot-eff",
        name: "EffBot",
        backend: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(idx).toBe(4);
    expect(recordedRunOpts).toHaveLength(3);
    // Turn 1: xhigh + stripped prefix
    expect(recordedRunOpts[0]!.effort).toBe("xhigh");
    expect(recordedRunOpts[0]!.effortOverride).toBe(true);
    expect(recordedRunOpts[0]!.prompt).toContain("帮我评审方案");
    expect(recordedRunOpts[0]!.prompt).not.toContain("/effort xhigh");
    // Turn 2: inherited xhigh
    expect(recordedRunOpts[1]!.effort).toBe("xhigh");
    expect(recordedRunOpts[1]!.effortOverride).toBe(true);
    // Turn 3: back to default high
    expect(recordedRunOpts[2]!.effort).toBe("high");
    expect(recordedRunOpts[2]!.effortOverride).toBeUndefined();

    // rootText captured without `/effort xhigh` prefix
    expect(realStore.get("om_t1", "bot-eff")?.rootText).toBe("帮我评审方案");

    // Non-default turns carry the light tail hint; default turn stays zero-noise.
    expect(cards.finalizeArgs[0]!.finalText).toContain("🧠 当前话题已锁定 xhigh · 发 /effort default 恢复默认 high");
    expect(cards.finalizeArgs[1]!.finalText).toContain("🧠 当前话题已锁定 xhigh · 发 /effort default 恢复默认 high");
    expect(cards.finalizeArgs[2]!.finalText).not.toContain("🧠 当前话题已锁定");

    // Bare `/effort default` sent a 0-token post receipt
    expect(post.calls).toHaveLength(1);
    expect(JSON.stringify(post.calls[0])).toContain("已恢复跟随 Bot 默认思考深度（high）");
  });

  it("opens a new topic on bare /effort xhigh in group main chat and inherits on first topic reply", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "effort-mainchat.json"));
    const recordedRunOpts: Array<{ effort?: string; effortOverride?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { effort?: string; effortOverride?: boolean };
      recordedRunOpts.push({ effort: o.effort, effortOverride: o.effortOverride });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-new-topic", raw: {} };
          yield { type: "answer_snapshot", text: "好的", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-new-topic" }),
        kill: () => {},
      };
    };

    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_lock_root", content: JSON.stringify({ text: "/effort xhigh" }) };
        await new Promise((r) => setTimeout(r, 25));
        yield { ...makeEvent(), message_id: "om_first_q", root_id: "om_lock_root", content: JSON.stringify({ text: "分析这个问题" }) };
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-eff", name: "EffBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(post.calls).toHaveLength(1);
    expect(post.calls[0]!.replyInThread).toBe(true);
    expect(JSON.stringify(post.calls[0])).toContain("已在此话题锁定思考深度为 xhigh");
    expect(recordedRunOpts).toEqual([{ effort: "xhigh", effortOverride: true }]);
  });

  it("handles bare /effort out-of-band without interrupting or steering an in-flight turn, and does not steer inline /effort", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "effort-inflight.json"));
    let started!: () => void;
    let finishFirst!: () => void;
    const firstStarted = new Promise<void>((r) => { started = r; });
    const firstGate = new Promise<void>((r) => { finishFirst = r; });
    const steer = vi.fn(async () => ({ status: "accepted" as const, threadId: "t1", turnId: "turn1" }));
    const recordedEfforts: Array<string | undefined> = [];
    let runs = 0;
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { effort?: string };
      recordedEfforts.push(o.effort);
      runs++;
      const isFirst = runs === 1;
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-inflight", raw: {} };
          if (isFirst) {
            started();
            await firstGate;
          }
          yield { type: "answer_snapshot", text: isFirst ? "turn1 done" : "turn2 done", raw: {} };
        })(),
        done: (isFirst ? firstGate : Promise.resolve()).then(() => ({ exitCode: 0, sessionId: "sess-inflight" })),
        kill: finishFirst,
        steer,
      };
    };

    const post = makePostClient();
    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_root", content: JSON.stringify({ text: "跑一个长任务" }) };
        await firstStarted;
        // Bare /effort xhigh while turn 1 is running → instant 0-token reply, no kill/steer
        yield { ...makeEvent(), message_id: "om_oob_set", root_id: "om_root", content: JSON.stringify({ text: "/effort xhigh" }) };
        await new Promise((r) => setTimeout(r, 20));
        // Inline /effort low <prompt> while turn 1 is running → must NOT steer into turn 1; queues for turn 2
        yield { ...makeEvent(), message_id: "om_inline_q", root_id: "om_root", content: JSON.stringify({ text: "/effort low 下一步简答" }) };
        await new Promise((r) => setTimeout(r, 20));
        finishFirst();
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-eff", name: "EffBot", backend: "codex", model: "gpt-5.4", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(steer).not.toHaveBeenCalled();
    expect(post.calls).toHaveLength(1);
    expect(JSON.stringify(post.calls[0])).toContain("下一轮起生效");
    expect(recordedEfforts).toEqual(["high", "low"]);
  });

  it("rejects invalid inline /effort out-of-band without spawning agent or mutating existing override", async () => {
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "effort-invalid.json"));
    await realStore.setEffortOverride("om_root", "bot-eff", "xhigh");

    const event = {
      ...makeEvent(),
      message_id: "om_bad",
      root_id: "om_root",
      content: JSON.stringify({ text: "/effort ultra 帮我评审" }),
    };
    const { client } = makeClient(event);
    const { renderer } = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-eff", name: "EffBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(runnerBackends).toHaveLength(0);
    expect(realStore.getEffortOverride("om_root", "bot-eff")).toBe("xhigh");
    expect(post.calls).toHaveLength(1);
    expect(post.calls[0]!.content).toContain('不支持的思考深度 \\"ultra\\"');
  });

  it("does not coalesce a queued /effort command into an earlier queued normal message", async () => {
    const { canCoalesceFollowup } = await import("./turnHelpers.js");
    const primary = { ...makeEvent(), message_id: "om_a", root_id: "om_root", content: JSON.stringify({ text: "先查下日志" }) } as never;
    const normalCandidate = { ...makeEvent(), message_id: "om_b", root_id: "om_root", content: JSON.stringify({ text: "顺便看下配置" }) } as never;
    const effortCandidate = { ...makeEvent(), message_id: "om_c", root_id: "om_root", content: JSON.stringify({ text: "/effort xhigh 顺便深度审查" }) } as never;

    expect(canCoalesceFollowup(primary, normalCandidate)).toBe(true);
    expect(canCoalesceFollowup(primary, effortCandidate)).toBe(false);
  });

  it("ignores synthetic card_action events whose text starts with /effort", async () => {
    await seedRepoCachePath();
    const recordedRunOpts: Array<{ prompt: string; effort?: string }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt: string; effort?: string };
      recordedRunOpts.push({ prompt: o.prompt, effort: o.effort });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-card-act", raw: {} };
          yield { type: "answer_snapshot", text: "收到选择", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-card-act" }),
        kill: () => {},
      };
    };
    const event = {
      ...makeEvent(),
      message_id: "om_card_act",
      root_id: "om_root",
      larkway_trigger_type: "card_action",
      content: JSON.stringify({ text: "/effort xhigh" }),
    };
    const { client } = makeClient(event);
    const { renderer } = makeCardRenderer();
    const { store } = makeSessionStore();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: renderer as never,
      sessionStore: store as never,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-eff", name: "EffBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    expect(post.calls).toHaveLength(0);
    expect(recordedRunOpts).toHaveLength(1);
    expect(recordedRunOpts[0]!.effort).toBe("high");
  });
});

describe("Antigravity /swarm and /goal commands", () => {
  it("hoists /swarm to byte 0, disables --disable-slash-commands, runs single-turn only, and restores disableSlashCommands on next turn", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "swarm-sessions.json"));
    const recordedRunOpts: Array<{ prompt: string; effort?: string; disableSlashCommands?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt: string; effort?: string; disableSlashCommands?: boolean };
      recordedRunOpts.push({
        prompt: o.prompt,
        effort: o.effort,
        disableSlashCommands: o.disableSlashCommands,
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-swarm-1", raw: {} };
          yield { type: "answer_snapshot", text: "双端修复与验收均已通过。", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-swarm-1" }),
        kill: () => {},
      };
    };

    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_sw1", content: JSON.stringify({ text: "@_user_1 /swarm 并行重构 auth 与 billing" }) };
        await new Promise((r) => setTimeout(r, 30));
        // Normal follow-up mentioning /goal mid-sentence → must NOT activate /goal or /swarm
        yield { ...makeEvent(), message_id: "om_sw2", root_id: "om_sw1", content: JSON.stringify({ text: "顺便介绍一下 /goal 是干嘛的" }) };
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-agy", name: "AgyBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(recordedRunOpts).toHaveLength(2);
    // Turn 1: hoisted /swarm at byte 0 + Feishu headless contract + slash commands enabled
    expect(recordedRunOpts[0]!.prompt.startsWith("/swarm 并行重构 auth 与 billing\n\n<feishu-mode-contract>")).toBe(true);
    expect(recordedRunOpts[0]!.disableSlashCommands).toBeUndefined();
    expect(realStore.get("om_sw1", "bot-agy")?.rootText).toBe("并行重构 auth 与 billing");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🐝 Swarm 多智能体协作完成");

    // Turn 2: normal turn with --disable-slash-commands=true, zero swarm/goal chrome
    expect(recordedRunOpts[1]!.prompt.startsWith("/swarm")).toBe(false);
    expect(recordedRunOpts[1]!.prompt.startsWith("/goal")).toBe(false);
    expect(recordedRunOpts[1]!.disableSlashCommands).toBe(true);
    expect(cards.finalizeArgs[1]!.finalText).not.toContain("🐝 Swarm");
    expect(cards.finalizeArgs[1]!.finalText).not.toContain("🎯 Goal");
  });

  it("supports /effort xhigh /goal and /goal /effort xhigh combos, strips GOAL_COMPLETE markers, and locks effort across turns", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "goal-combo-sessions.json"));
    const recordedRunOpts: Array<{ prompt: string; effort?: string; effortOverride?: boolean; disableSlashCommands?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt: string; effort?: string; effortOverride?: boolean; disableSlashCommands?: boolean };
      recordedRunOpts.push({
        prompt: o.prompt,
        effort: o.effort,
        effortOverride: o.effortOverride,
        disableSlashCommands: o.disableSlashCommands,
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-goal-1", raw: {} };
          yield { type: "answer_snapshot", text: "12 处单测全部修绿。\n\n<!-- GOAL_COMPLETE -->\n", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-goal-1" }),
        kill: () => {},
      };
    };

    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_g1", content: JSON.stringify({ text: "/goal /effort xhigh 修完全部单测" }) };
        await new Promise((r) => setTimeout(r, 30));
        yield { ...makeEvent(), message_id: "om_g2", root_id: "om_g1", content: JSON.stringify({ text: "把变更说明也整理一下" }) };
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-agy", name: "AgyBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(recordedRunOpts).toHaveLength(2);
    expect(recordedRunOpts[0]!.prompt.startsWith("/goal 修完全部单测\n\n<feishu-mode-contract>")).toBe(true);
    expect(recordedRunOpts[0]!.effort).toBe("xhigh");
    expect(recordedRunOpts[0]!.effortOverride).toBe(true);
    expect(recordedRunOpts[0]!.disableSlashCommands).toBeUndefined();
    // Final card stripped GOAL_COMPLETE and carries both goal & locked-effort tail lines
    expect(cards.finalizeArgs[0]!.finalText).not.toContain("GOAL_COMPLETE");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🎯 Goal 模式已完成验收");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🧠 当前话题已锁定 xhigh");

    // Turn 2 inherits xhigh effort lock, runs as normal turn (not goal) with slash commands disabled
    expect(recordedRunOpts[1]!.effort).toBe("xhigh");
    expect(recordedRunOpts[1]!.disableSlashCommands).toBe(true);
    expect(cards.finalizeArgs[1]!.finalText).not.toContain("🎯 Goal");
    expect(cards.finalizeArgs[1]!.finalText).toContain("🧠 当前话题已锁定 xhigh");
  });

  it("rejects /swarm on non-antigravity backends and bare /swarm without mutating effort or spawning runner", async () => {
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "swarm-reject-sessions.json"));

    const codexEvent = { ...makeEvent(), message_id: "om_codex_sw", content: JSON.stringify({ text: "/swarm 并行分析" }) };
    const { client: c1 } = makeClient(codexEvent);
    const { renderer: r1 } = makeCardRenderer();
    const p1 = makePostClient();
    const h1 = new BridgeHandler({
      client: c1 as never,
      cardRenderer: r1 as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: p1.client,
      botConfig: { id: "bot-codex", name: "CodexBot", backend: "codex", effort: "high" },
    });
    await h1.run();
    await h1.whenAllTurnsSettled();
    expect(runnerBackends).toHaveLength(0);
    expect(p1.calls).toHaveLength(1);
    expect(p1.calls[0]!.content).toContain("仅支持 Antigravity（Gemini）底座");

    // Bare `/effort xhigh /swarm` with no task text → rejected out-of-band without locking effort
    const bareCombo = { ...makeEvent(), message_id: "om_bare_sw", root_id: "om_topic_bare", content: JSON.stringify({ text: "/effort xhigh /swarm" }) };
    const { client: c2 } = makeClient(bareCombo);
    const { renderer: r2 } = makeCardRenderer();
    const p2 = makePostClient();
    const h2 = new BridgeHandler({
      client: c2 as never,
      cardRenderer: r2 as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: p2.client,
      botConfig: { id: "bot-agy", name: "AgyBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await h2.run();
    await h2.whenAllTurnsSettled();
    await realStore.close();

    expect(runnerBackends).toHaveLength(0);
    expect(realStore.getEffortOverride("om_topic_bare", "bot-agy")).toBeUndefined();
    expect(p2.calls).toHaveLength(1);
    expect(p2.calls[0]!.content).toContain("启动多智能体并行协作");
  });

  it("refuses to coalesce queued /swarm or /goal into an earlier queued normal message", async () => {
    const { canCoalesceFollowup } = await import("./turnHelpers.js");
    const primary = { ...makeEvent(), message_id: "om_p", root_id: "om_root", content: JSON.stringify({ text: "先查一下配置" }) } as never;
    const swarmCand = { ...makeEvent(), message_id: "om_s", root_id: "om_root", content: JSON.stringify({ text: "/swarm 并行修两个模块" }) } as never;
    const goalCand = { ...makeEvent(), message_id: "om_g", root_id: "om_root", content: JSON.stringify({ text: "/goal 修完全部单测" }) } as never;
    expect(canCoalesceFollowup(primary, swarmCand)).toBe(false);
    expect(canCoalesceFollowup(primary, goalCand)).toBe(false);
  });

  it("supports triple combo /effort xhigh /goal /swarm, hoists as /swarm /goal at byte 0, strips GOAL_COMPLETE, and restores normal mode next turn", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "swarm-goal-combo.json"));
    const recordedRunOpts: Array<{ prompt: string; effort?: string; effortOverride?: boolean; disableSlashCommands?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { prompt: string; effort?: string; effortOverride?: boolean; disableSlashCommands?: boolean };
      recordedRunOpts.push({
        prompt: o.prompt,
        effort: o.effort,
        effortOverride: o.effortOverride,
        disableSlashCommands: o.disableSlashCommands,
      });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-sg-1", raw: {} };
          yield { type: "answer_snapshot", text: "Swarm 全部成员与 Goal 验收均通过。\n<!-- GOAL_COMPLETE -->", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-sg-1" }),
        kill: () => {},
      };
    };

    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_sg1", content: JSON.stringify({ text: "/effort xhigh /goal /swarm 并行重构并跑绿全量验证" }) };
        await new Promise((r) => setTimeout(r, 30));
        yield { ...makeEvent(), message_id: "om_sg2", root_id: "om_sg1", content: JSON.stringify({ text: "总结一下关键变更" }) };
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const cards = makeCardRenderer();
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-agy", name: "AgyBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(recordedRunOpts).toHaveLength(2);
    // Turn 1: /swarm ALWAYS placed at byte 0 followed by /goal, slash commands enabled, effort xhigh locked
    expect(recordedRunOpts[0]!.prompt.startsWith("/swarm /goal 并行重构并跑绿全量验证\n\n<feishu-mode-contract>")).toBe(true);
    expect(recordedRunOpts[0]!.effort).toBe("xhigh");
    expect(recordedRunOpts[0]!.effortOverride).toBe(true);
    expect(recordedRunOpts[0]!.disableSlashCommands).toBeUndefined();
    expect(realStore.get("om_sg1", "bot-agy")?.rootText).toBe("并行重构并跑绿全量验证");
    expect(cards.finalizeArgs[0]!.finalText).not.toContain("GOAL_COMPLETE");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🐝 Swarm + 🎯 Goal 协作完成");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🧠 当前话题已锁定 xhigh");

    // Turn 2: effort lock persists, swarm+goal does NOT persist, --disable-slash-commands re-enabled
    expect(recordedRunOpts[1]!.effort).toBe("xhigh");
    expect(recordedRunOpts[1]!.disableSlashCommands).toBe(true);
    expect(cards.finalizeArgs[1]!.finalText).not.toContain("🐝 Swarm");
    expect(cards.finalizeArgs[1]!.finalText).not.toContain("🎯 Goal");
    expect(cards.finalizeArgs[1]!.finalText).toContain("🧠 当前话题已锁定 xhigh");
  });

  it("enables eager Swarm progress on /swarm turns and forwards transcript_tail_swarm_progress into progress_snapshot", async () => {
    await seedRepoCachePath();
    const { SessionStore } = await import("../claude/sessionStore.js");
    const realStore = await SessionStore.load(join(root, "swarm-live-progress.json"));
    const recordedRunOpts: Array<{ enableSwarmProgress?: boolean }> = [];
    runClaudeImpl = (opts: unknown) => {
      const o = opts as { enableSwarmProgress?: boolean };
      recordedRunOpts.push({ enableSwarmProgress: o.enableSwarmProgress });
      return {
        events: (async function* () {
          yield { type: "system_init", sessionId: "sess-sw-live", raw: {} };
          yield {
            type: "raw",
            raw: {
              source: "transcript_tail_swarm_progress",
              markdown: "**🐝 Swarm 实时进展**（已完成 1/2 · 1 个执行中 · 看板 #2）\n- 🔄 `worker-b`：执行中（第 12 步）",
              boardMaxSeq: 2,
            },
          };
          yield { type: "answer_snapshot", text: "最终 Swarm 交付结论", raw: {} };
        })(),
        done: Promise.resolve({ exitCode: 0, sessionId: "sess-sw-live" }),
        kill: () => {},
      };
    };

    const seenProgressSnapshots: string[] = [];
    const cards = makeCardRenderer();
    const baseStart = cards.renderer.start.bind(cards.renderer);
    cards.renderer.start = async (...args: Parameters<typeof baseStart>) => {
      const handle = await baseStart(...args);
      const origHandle = handle.handle.bind(handle);
      handle.handle = ((ev: unknown) => {
        const e = ev as { type?: string; text?: string };
        if (e.type === "progress_snapshot" && typeof e.text === "string") {
          seenProgressSnapshots.push(e.text);
        }
        return (origHandle as (event: unknown) => void)(ev);
      }) as typeof handle.handle;
      return handle;
    };

    const client = {
      async *events() {
        yield { ...makeEvent(), message_id: "om_swlive1", content: JSON.stringify({ text: "/swarm 并行修两块" }) };
      },
      markHandled: () => {},
      acknowledgeMessage: () => {},
      close: async () => {},
    };
    const post = makePostClient();
    const handler = new BridgeHandler({
      client: client as never,
      cardRenderer: cards.renderer as never,
      sessionStore: realStore,
      conventions: makeConventions(),
      postClient: post.client,
      botConfig: { id: "bot-agy", name: "AgyBot", backend: "antigravity", model: "gemini-4-neon", effort: "high" },
    });
    await handler.run();
    await handler.whenAllTurnsSettled();
    await realStore.close();

    expect(recordedRunOpts).toEqual([{ enableSwarmProgress: true }]);
    expect(seenProgressSnapshots.some((t) => t.includes("**🐝 Swarm 实时进展**") && t.includes("worker-b"))).toBe(true);
    expect(cards.finalizeArgs[0]!.finalText).toContain("最终 Swarm 交付结论");
    expect(cards.finalizeArgs[0]!.finalText).toContain("🐝 Swarm 多智能体协作完成");
    expect(cards.finalizeArgs[0]!.finalText).not.toContain("Swarm 实时进展");
  });
});
