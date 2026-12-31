import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRunner, type AgentStreamEvent } from "../agent/runner.js";
import { SessionStore } from "../claude/sessionStore.js";
import { CardRenderer } from "../lark/card.js";
import type { InboundClient, LarkMessageEvent } from "../lark/transport.js";
import { BridgeHandler } from "./handler.js";

describe("BridgeHandler — concurrency queue visibility", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-conc-queue-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("immediately adds Typing reaction, logs wait, and records queued runtime event when max_concurrent_turns is full", async () => {
    const workspaceDir = join(rootDir, "ws1");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const store = await SessionStore.load(join(rootDir, "sessions1.json"));

    let releaseFirstTurn: (() => void) | undefined;
    const firstTurnGate = new Promise<void>((res) => {
      releaseFirstTurn = res;
    });
    let turnNo = 0;
    const runnerKey = `test-concurrency-queue-${Date.now()}`;
    registerRunner(runnerKey, () => ({
      run: () => {
        turnNo += 1;
        const current = turnNo;
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: `sess-conc-${current}`, raw: {} };
            if (current === 1) {
              await firstTurnGate;
              yield { type: "answer_snapshot", text: "任务一完成。", raw: {} };
            } else {
              yield { type: "answer_snapshot", text: "任务二完成。", raw: {} };
            }
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess-conc-${current}` }),
          kill: () => {},
        };
      },
    }));

    const activeReactions = new Set<string>();
    const reactionAdds: string[] = [];
    const runtimeEvents: Array<Record<string, unknown>> = [];
    const eventQueue: LarkMessageEvent[] = [];
    let resolveNext: ((v: IteratorResult<LarkMessageEvent>) => void) | null = null;
    const pushEvent = (e: LarkMessageEvent) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: e, done: false });
      } else {
        eventQueue.push(e);
      }
    };
    const closeQueue = () => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as unknown as LarkMessageEvent, done: true });
      }
    };

    const client: InboundClient = {
      events: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              if (eventQueue.length > 0) {
                return Promise.resolve({ value: eventQueue.shift()!, done: false });
              }
              return new Promise((res) => {
                resolveNext = res;
              });
            },
          };
        },
      }),
      addProcessingReaction: async (mid) => {
        if (!activeReactions.has(mid)) {
          reactionAdds.push(mid);
          activeReactions.add(mid);
        }
      },
      removeProcessingReaction: async (mid) => {
        activeReactions.delete(mid);
      },
      acknowledgeMessage: () => {},
      markHandled: () => {},
      close: async () => closeQueue(),
    };

    const cardRenderer = new CardRenderer({
      patchIntervalMs: 50,
      botName: "ConcBot",
      outbound: {
        createCard: async () => ({ messageId: `om_card_${Date.now()}_${Math.random()}` }),
        patchCard: async () => {},
      },
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const handler = new BridgeHandler({
        client,
        cardRenderer,
        sessionStore: store,
        conventions: {
          runtime: "agent_workspace",
          worktreesDir: sessionsDir,
          agentWorkspacePath: workspaceDir,
          workspaceSessionsDir: sessionsDir,
          workspaceReposPath: reposDir,
          devHostname: "localhost",
          portRangeStart: 3000,
          portRangeEnd: 3010,
        },
        recordRuntimeEvent: async (patch) => {
          runtimeEvents.push(patch as unknown as Record<string, unknown>);
        },
        botConfig: {
          id: "bot-conc1",
          name: "ConcBot",
          bot_open_id: "ou_conc_bot",
          backend: "codex",
          runnerKey,
          runtime: "agent_workspace",
          max_concurrent_turns: 1,
          group_lobby: {
            chats: ["oc_lobby_conc"],
            ambient: true,
          },
        } as never,
      });

      const runPromise = handler.run();

      // Turn 1: fills the single concurrency slot (1/1)
      pushEvent({
        message_id: "om_conc_1",
        chat_id: "oc_normal_chat",
        chat_type: "group",
        sender_id: "ou_user_1",
        content: JSON.stringify({ text: "@_user_1 帮我跑个长任务" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_conc_bot" }, name: "ConcBot" }],
        create_time: "1700000020000",
      });
      await vi.waitFor(() => expect(turnNo).toBe(1));

      // Turn 2: brand new thread in a normal group while concurrency is 1/1
      pushEvent({
        message_id: "om_conc_queued_2",
        chat_id: "oc_normal_chat",
        chat_type: "group",
        sender_id: "ou_user_2",
        content: JSON.stringify({ text: "@_user_1 帮我查一下接口文档" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_conc_bot" }, name: "ConcBot" }],
        create_time: "1700000021000",
      });
      await vi.waitFor(() => {
        expect(
          logSpy.mock.calls.some((args) =>
            String(args[0] ?? "").includes("concurrency limit reached (1/1, queued=1): queuing message=om_conc_queued_2"),
          ),
        ).toBe(true);
      });

      // Turn 3: unmentioned ambient lobby message while concurrency is 1/1 (must NOT get Typing reaction)
      pushEvent({
        message_id: "om_conc_ambient_3",
        chat_id: "oc_lobby_conc",
        chat_type: "group",
        sender_id: "ou_user_3",
        content: JSON.stringify({ text: "顺口聊一句，不@机器人" }),
        create_time: "1700000022000",
      });
      await vi.waitFor(() => {
        expect(
          logSpy.mock.calls.some((args) =>
            String(args[0] ?? "").includes("concurrency limit reached (1/1, queued=2): queuing message=om_conc_ambient_3"),
          ),
        ).toBe(true);
      });

      // Still blocked behind Turn 1, yet Turn 2 already has Typing reaction + queued runtime event!
      expect(turnNo).toBe(1);
      expect(activeReactions.has("om_conc_queued_2")).toBe(true);
      expect(reactionAdds).not.toContain("om_conc_ambient_3");
      await vi.waitFor(() => {
        expect(
          runtimeEvents.some(
            (e) =>
              e.id === "om_conc_queued_2" &&
              Array.isArray(e.statusPath) &&
              (e.statusPath as string[]).includes("并发排队中"),
          ),
        ).toBe(true);
      });

      // Release Turn 1 so Turn 2 and Turn 3 drain and finish cleanly
      releaseFirstTurn?.();
      await vi.waitFor(() => expect(turnNo).toBe(3));
      await handler.whenAllTurnsSettled();
      handler.close();
      closeQueue();
      await runPromise;

      expect(activeReactions.size).toBe(0);
      expect(
        logSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("concurrency slot acquired after") &&
          String(args[0] ?? "").includes("message=om_conc_queued_2"),
        ),
      ).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("clears pre-queue Typing reaction when a concurrency-queued message is cancelled by /stop", async () => {
    const workspaceDir = join(rootDir, "ws2");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const store = await SessionStore.load(join(rootDir, "sessions2.json"));

    let releaseFirstTurn: (() => void) | undefined;
    const firstTurnGate = new Promise<void>((res) => {
      releaseFirstTurn = res;
    });
    let turnNo = 0;
    const runnerKey = `test-concurrency-stop-${Date.now()}`;
    registerRunner(runnerKey, () => ({
      run: () => {
        turnNo += 1;
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: `sess-stop-${turnNo}`, raw: {} };
            await firstTurnGate;
            yield { type: "answer_snapshot", text: "任务一完成。", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess-stop-${turnNo}` }),
          kill: () => {},
        };
      },
    }));

    const activeReactions = new Set<string>();
    const eventQueue: LarkMessageEvent[] = [];
    let resolveNext: ((v: IteratorResult<LarkMessageEvent>) => void) | null = null;
    const pushEvent = (e: LarkMessageEvent) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: e, done: false });
      } else {
        eventQueue.push(e);
      }
    };
    const closeQueue = () => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as unknown as LarkMessageEvent, done: true });
      }
    };

    const client: InboundClient = {
      events: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              if (eventQueue.length > 0) {
                return Promise.resolve({ value: eventQueue.shift()!, done: false });
              }
              return new Promise((res) => {
                resolveNext = res;
              });
            },
          };
        },
      }),
      addProcessingReaction: async (mid) => {
        activeReactions.add(mid);
      },
      removeProcessingReaction: async (mid) => {
        activeReactions.delete(mid);
      },
      acknowledgeMessage: () => {},
      markHandled: () => {},
      close: async () => closeQueue(),
    };

    const cardRenderer = new CardRenderer({
      patchIntervalMs: 50,
      botName: "ConcBot",
      outbound: {
        createCard: async () => ({ messageId: `om_card_stop_${Date.now()}` }),
        patchCard: async () => {},
      },
    });

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: sessionsDir,
        agentWorkspacePath: workspaceDir,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3010,
      },
      botConfig: {
        id: "bot-conc2",
        name: "ConcBot",
        bot_open_id: "ou_conc_bot",
        backend: "codex",
        runnerKey,
        runtime: "agent_workspace",
        max_concurrent_turns: 1,
      } as never,
    });

    const runPromise = handler.run();

    pushEvent({
      message_id: "om_stop_1",
      chat_id: "oc_normal_chat",
      chat_type: "group",
      sender_id: "ou_user_1",
      content: JSON.stringify({ text: "@_user_1 占满唯一槽位" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_conc_bot" }, name: "ConcBot" }],
      create_time: "1700000030000",
    });
    await vi.waitFor(() => expect(turnNo).toBe(1));

    pushEvent({
      message_id: "om_stop_queued_2",
      chat_id: "oc_normal_chat",
      chat_type: "group",
      sender_id: "ou_user_2",
      content: JSON.stringify({ text: "@_user_1 排队然后取消" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_conc_bot" }, name: "ConcBot" }],
      create_time: "1700000031000",
    });
    await vi.waitFor(() => expect(activeReactions.has("om_stop_queued_2")).toBe(true));

    // User sends /stop in the queued message's thread before it ever acquires a slot
    pushEvent({
      message_id: "om_stop_cmd_3",
      root_id: "om_stop_queued_2",
      chat_id: "oc_normal_chat",
      chat_type: "group",
      sender_id: "ou_user_2",
      content: JSON.stringify({ text: "/stop" }),
      create_time: "1700000032000",
    });
    await vi.waitFor(() => expect(activeReactions.has("om_stop_queued_2")).toBe(false));

    releaseFirstTurn?.();
    await handler.whenAllTurnsSettled();
    handler.close();
    closeQueue();
    await runPromise;

    expect(turnNo).toBe(1);
    expect(activeReactions.size).toBe(0);
  });

  it("prioritizes human lobby messages ahead of queued silent_triage wakes and reserves fast-lane slots when max_concurrent_turns >= 8", async () => {
    const workspaceDir = join(rootDir, "ws3");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const store = await SessionStore.load(join(rootDir, "sessions3.json"));

    const startedIds: string[] = [];
    const gates = new Map<string, () => void>();
    const runnerKey = `test-dual-lane-${Date.now()}`;
    registerRunner(runnerKey, () => ({
      run: (opts) => {
        const tid = opts.threadId ?? "unknown";
        startedIds.push(tid);
        const hold = new Promise<void>((res) => {
          gates.set(tid, res);
        });
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: `sess-dl-${tid}`, raw: {} };
            await hold;
            yield { type: "answer_snapshot", text: `done:${tid}`, raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess-dl-${tid}` }),
          kill: () => {},
        };
      },
    }));

    const eventQueue: LarkMessageEvent[] = [];
    let resolveNext: ((v: IteratorResult<LarkMessageEvent>) => void) | null = null;
    const pushEvent = (ev: LarkMessageEvent) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: ev, done: false });
      } else {
        eventQueue.push(ev);
      }
    };
    const closeQueue = () => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ value: undefined as unknown as LarkMessageEvent, done: true });
      }
    };
    const client: InboundClient = {
      events: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              eventQueue.length > 0
                ? Promise.resolve({ value: eventQueue.shift()!, done: false })
                : new Promise((res) => {
                    resolveNext = res;
                  }),
          };
        },
      }),
      addProcessingReaction: async () => {},
      removeProcessingReaction: async () => {},
      acknowledgeMessage: () => {},
      markHandled: () => {},
      close: async () => closeQueue(),
    };
    const cardRenderer = new CardRenderer({
      patchIntervalMs: 50,
      botName: "DualLaneBot",
      outbound: {
        createCard: async () => ({ messageId: `om_card_dl_${Date.now()}_${Math.random()}` }),
        patchCard: async () => {},
      },
    });
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: sessionsDir,
        agentWorkspacePath: workspaceDir,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3010,
      },
      botConfig: {
        id: "bot-dl",
        name: "DualLaneBot",
        bot_open_id: "ou_dl_bot",
        backend: "codex",
        runnerKey,
        runtime: "agent_workspace",
        max_concurrent_turns: 8,
        group_lobby: { chats: ["oc_dl_lobby"], ambient: true },
      } as never,
    });

    const runPromise = handler.run();

    // Saturate all 6 non-fast-lane slots (8 total - 2 reserved for human lobby) with heavy topics
    for (let i = 1; i <= 7; i++) {
      pushEvent({
        message_id: `om_heavy_${i}`,
        chat_id: "oc_other_chat",
        chat_type: "group",
        sender_id: "ou_user_h",
        content: JSON.stringify({ text: `@_user_1 heavy ${i}` }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_dl_bot" }, name: "DualLaneBot" }],
        create_time: String(1700000040000 + i),
      });
    }
    await vi.waitFor(() => expect(startedIds.length).toBe(6));
    // Give event loop a tick to confirm the 7th heavy turn stays queued behind the 2 reserved fast-lane slots.
    await new Promise((r) => setTimeout(r, 40));
    expect(startedIds.length).toBe(6);

    // Human @bot in the configured group lobby MUST start immediately via reserved fast lane!
    pushEvent({
      message_id: "om_lobby_human_fast",
      chat_id: "oc_dl_lobby",
      chat_type: "group",
      sender_id: "ou_user_fast",
      content: JSON.stringify({ text: "@_user_1 群主区秒回测试" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_dl_bot" }, name: "DualLaneBot" }],
      create_time: "1700000050000",
    });
    await vi.waitFor(() => expect(startedIds).toContain("lobby-oc_dl_lobby"));
    expect(startedIds.length).toBe(7);

    // Release everything cleanly
    for (const release of gates.values()) release();
    await vi.waitFor(() => expect(startedIds.length).toBe(8));
    for (const release of gates.values()) release();
    await handler.whenAllTurnsSettled();
    handler.close();
    closeQueue();
    await runPromise;
  });
});
