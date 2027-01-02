import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRunner, type AgentStreamEvent, type RunOptions } from "../agent/runner.js";
import { SessionStore } from "../claude/sessionStore.js";
import type { CardHandle, CardRenderer } from "../lark/card.js";
import type { InboundClient, LarkMessageEvent } from "../lark/transport.js";
import { AsyncQueue } from "../lark/transport.js";
import { BridgeHandler } from "./handler.js";

describe("BridgeHandler — group_lobby (Personal Agent main-chat & special-topic dispatch)", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-group-lobby-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeQueueClient(initial: LarkMessageEvent[]) {
    const q = new AsyncQueue<LarkMessageEvent>();
    for (const ev of initial) q.push(ev);
    const durableReactions: Array<{ messageId: string; emoji: string }> = [];
    const processingRemoved: string[] = [];
    const client: InboundClient = {
      async *events() {
        while (true) {
          const next = await q.next();
          if (next.done) return;
          yield next.value;
        }
      },
      addProcessingReaction: async () => {},
      removeProcessingReaction: async (id) => {
        processingRemoved.push(id);
      },
      addMessageReaction: async (messageId, emoji) => {
        durableReactions.push({ messageId, emoji });
      },
      enqueueSyntheticEvent: (ev) => {
        q.push(ev);
      },
      acknowledgeMessage: () => {},
      markHandled: () => {},
      markUnhandled: () => {},
      close: async () => {
        q.close();
      },
    };
    return { client, queue: q, durableReactions, processingRemoved };
  }

  function makeTrackingCards() {
    const starts: Array<{ anchorId: string; replyInThread: boolean; threadId?: string }> = [];
    const finalized: Array<{ anchorId: string; finalText: string }> = [];
    const cardRenderer = {
      start: async (anchorId: string, opts?: { replyInThread?: boolean; threadId?: string }): Promise<CardHandle> => {
        starts.push({ anchorId, replyInThread: opts?.replyInThread ?? true, threadId: opts?.threadId });
        return {
          messageId: `om_card_${starts.length}`,
          handle: () => {},
          finalize: async (p) => {
            finalized.push({ anchorId, finalText: p.finalText ?? "" });
          },
        };
      },
      handleFor: (messageId: string): CardHandle => ({
        messageId,
        handle: () => {},
        finalize: async () => {},
      }),
    } as unknown as CardRenderer;
    return { cardRenderer, starts, finalized };
  }

  it("suppresses card creation completely on silent or reaction-only lobby turns", async () => {
    const runnerKey = `test-lobby-silent-${Date.now()}`;
    const workspacePath = join(rootDir, "ws");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_lobby_1", raw: {} };
          const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
          await mkdir(stateDir, { recursive: true });
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              suppress_reply: true,
              react_emoji: "OK",
              updated_at: new Date().toISOString(),
            }),
            "utf8",
          );
          yield { type: "result", stopReason: "SUCCESS", raw: { optsModel: opts.model } };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_lobby_1" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_human_fix",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "deployed the hotfix and disabled the legacy route" }),
      create_time: String(Date.now()),
    };
    const { client, queue, durableReactions, processingRemoved } = makeQueueClient([ev]);
    const { cardRenderer, starts } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium-high",
          effort: "high",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 80);
    await handler.run();
    await handler.whenAllTurnsSettled();

    // Zero cards created or withdrawn in main chat, and zero Typing reaction flicker on unmentioned ambient turn!
    expect(starts).toHaveLength(0);
    expect(durableReactions).toEqual([{ messageId: "om_human_fix", emoji: "OK" }]);
    expect(processingRemoved).toHaveLength(0);
  });

  it("runs main-chat turns on group_lobby.model (replyInThread=false) and dispatches heavy topics onto bot.model (replyInThread=true)", async () => {
    const runnerKey = `test-lobby-dispatch-${Date.now()}`;
    const workspacePath = join(rootDir, "ws2");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const seenRuns: Array<{ threadId?: string; model?: string; prompt: string }> = [];
    let queueToClose: AsyncQueue<LarkMessageEvent> | undefined;

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        seenRuns.push({ threadId: opts.threadId, model: opts.model, prompt: opts.prompt });
        const isLobby = opts.threadId === "lobby-oc_tl";
        const sid = isLobby ? "sess_lobby" : "sess_topic_heavy";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: sid, raw: {} };
          if (isLobby) {
            const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                topic_dispatches: [
                  {
                    anchor_message_id: "om_req_heavy",
                    prompt: "Special topic objective: break down search endpoint latency and target P90 < 1s",
                  },
                ],
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield {
              type: "answer_snapshot",
              text: "Got it, opening a dedicated topic under this message to break down latency and prepare the fix.",
              raw: {},
            };
          } else {
            yield {
              type: "answer_snapshot",
              text: "Latency breakdown complete: storage 480ms + ranking 390ms; parallelization branch ready.",
              raw: {},
            };
            setTimeout(() => queueToClose?.close(), 20);
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: sid }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_req_heavy",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user2",
      content: JSON.stringify({ text: "Yes, target P90 under 1s and inspect where to optimize" }),
      create_time: String(Date.now()),
    };
    const { client, queue } = makeQueueClient([ev]);
    queueToClose = queue;
    const { cardRenderer, starts, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions2.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt2"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium-high",
          effort: "high",
          ambient: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(seenRuns).toHaveLength(2);
    // Run 1: Main-chat Personal Agent turn -> fast Helium model, replyInThread=false
    expect(seenRuns[0]?.threadId).toBe("lobby-oc_tl");
    expect(seenRuns[0]?.model).toBe("gemini-helium-high");

    // Run 2: Dispatched heavy-duty Special Topic turn -> deep Neon model, replyInThread=true
    expect(seenRuns[1]?.threadId).toBe("om_req_heavy");
    expect(seenRuns[1]?.model).toBe("gemini-4-neon");
    expect(starts).toHaveLength(2);
    expect(starts).toEqual(
      expect.arrayContaining([
        {
          anchorId: "om_req_heavy",
          replyInThread: false,
          threadId: "lobby-oc_tl",
        },
        {
          anchorId: "om_req_heavy",
          replyInThread: true,
          threadId: "om_req_heavy",
        },
      ]),
    );
    expect(store.get("om_req_heavy", "team-agent")?.chatId).toBe("oc_tl");
    expect(store.get("om_req_heavy", "team-agent")?.rootText).toContain("Special topic objective");
    expect(finalized).toHaveLength(2);
  });

  it("supports dual-mode coexistence on one bot: Mode 1 legacy groups open per-@ topics while Mode 2 upgraded groups run Personal Agent lobby (with zero pre-card bubble on silent turn 2+)", async () => {
    const runnerKey = `test-dual-mode-${Date.now()}`;
    const workspacePath = join(rootDir, "ws3");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const seenRuns: Array<{ threadId?: string; model?: string }> = [];
    let upgradedTurnCount = 0;
    let queueRef: AsyncQueue<LarkMessageEvent> | undefined;

    const upgradedTurn2Silent: LarkMessageEvent = {
      message_id: "om_up_2_chatter",
      chat_id: "oc_upgraded",
      chat_type: "group",
      sender_id: "ou_u3",
      content: JSON.stringify({ text: "Grabbing coffee first" }),
      create_time: String(Date.now() + 20),
    };

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        seenRuns.push({ threadId: opts.threadId, model: opts.model });
        const isUpgradedLobby = opts.threadId === "lobby-oc_upgraded";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: isUpgradedLobby ? "sess_lobby_up" : "sess_legacy_topic", raw: {} };
          if (isUpgradedLobby) {
            upgradedTurnCount += 1;
            const stateDir = join(sessionsDir, "lobby-oc_upgraded", ".larkway");
            await mkdir(stateDir, { recursive: true });
            if (upgradedTurnCount === 1) {
              await writeFile(
                join(stateDir, "state.json"),
                JSON.stringify({ status: "ready", updated_at: new Date().toISOString() }),
                "utf8",
              );
              yield { type: "answer_snapshot", text: "Which search entry point are you seeing slowdowns on?", raw: {} };
              setTimeout(() => queueRef?.push(upgradedTurn2Silent), 15);
            } else {
              // Turn 2 (!isNewThread) decides to stay silent -> MUST create zero card and zero COT bubble!
              await writeFile(
                join(stateDir, "state.json"),
                JSON.stringify({
                  status: "ready",
                  suppress_reply: true,
                  updated_at: new Date().toISOString(),
                }),
                "utf8",
              );
              setTimeout(() => queueRef?.close(), 15);
            }
          } else {
            yield { type: "answer_snapshot", text: "Legacy group topic reply on heavy model.", raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({
            exitCode: 0,
            interrupted: false,
            sessionId: isUpgradedLobby ? "sess_lobby_up" : "sess_legacy_topic",
          }),
          kill: () => {},
        };
      },
    }));

    const legacyMsg: LarkMessageEvent = {
      message_id: "om_legacy_at",
      chat_id: "oc_legacy_keep",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "Check build status" }),
      create_time: String(Date.now()),
    };
    const upgradedTurn1: LarkMessageEvent = {
      message_id: "om_up_1",
      chat_id: "oc_upgraded",
      chat_type: "group",
      sender_id: "ou_u2",
      content: JSON.stringify({ text: "Search feels a bit slow today" }),
      create_time: String(Date.now() + 10),
    };

    const { client, queue } = makeQueueClient([legacyMsg, upgradedTurn1]);
    queueRef = queue;
    const { cardRenderer, starts } = makeTrackingCards();
    const cotBubblesCreated: string[] = [];
    const store = await SessionStore.load(join(rootDir, "sessions3.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      cotClient: {
        create: async (target) => {
          cotBubblesCreated.push(target.originMessageId ?? target.threadId ?? target.chatId);
          return { cotId: "cot_1", messageId: "om_cot_1" };
        },
        update: async () => {},
        complete: async () => {},
        resolveThreadId: async () => undefined,
      },
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt3"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        // Only oc_upgraded is upgraded to Personal Agent mode; oc_legacy_keep stays in Mode 1!
        group_lobby: {
          chats: ["oc_upgraded"],
          model: "gemini-helium-high",
          effort: "high",
          ambient: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    // All 3 turns ran: 1 Mode 1 legacy topic + 2 Mode 2 upgraded lobby turns
    expect(seenRuns).toHaveLength(3);
    expect(seenRuns).toEqual(
      expect.arrayContaining([
        { threadId: "om_legacy_at", model: "gemini-4-neon" },
        { threadId: "lobby-oc_upgraded", model: "gemini-helium-high" },
      ]),
    );
    expect(seenRuns.filter((r) => r.threadId === "lobby-oc_upgraded")).toHaveLength(2);

    // Only 2 cards started total: 1 Mode 1 topic card (replyInThread=true) + 1 Mode 2 Turn 1 main-chat card (replyInThread=false)
    // Turn 2 (silent) created ZERO card AND ZERO COT bubble!
    expect(starts).toHaveLength(2);
    expect(starts).toEqual(
      expect.arrayContaining([
        {
          anchorId: "om_legacy_at",
          replyInThread: true,
          threadId: "om_legacy_at",
        },
        {
          anchorId: "om_up_1",
          replyInThread: false,
          threadId: "lobby-oc_upgraded",
        },
      ]),
    );
    expect(cotBubblesCreated).not.toContain("om_up_2_chatter");
  });

  it("pops the 1-floor placeholder card at t=0 on explicit @bot lobby turns, while keeping unmentioned ambient turns deferred across arbitrary tool calls so [SILENT] never leaks a card", async () => {
    const runnerKey = `test-lobby-early-card-${Date.now()}`;
    const workspacePath = join(rootDir, "ws4");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let explicitAtCardCountDuringTool = -1;
    let turnNum = 0;
    const { cardRenderer, starts } = makeTrackingCards();

    registerRunner(runnerKey, () => ({
      run() {
        turnNum += 1;
        const currentTurn = turnNum;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_early_card", raw: {} };
          // Both turns call arbitrary inspection tools (run_command + transcript.md):
          yield {
            type: "tool_use",
            toolName: "run_command",
            toolInput: { CommandLine: "ls -la sessions/" },
            raw: {},
          };
          await new Promise((r) => setTimeout(r, 25));
          if (currentTurn === 1) {
            explicitAtCardCountDuringTool = starts.length;
            yield { type: "tool_result", raw: { ok: true } };
            yield { type: "answer_snapshot", text: "Currently 1 active topic in the group.", raw: {} };
          } else {
            // Turn 2 is unmentioned ambient: after inspecting sessions/ via run_command,
            // it decides to merge silently (suppress_reply=true + [SILENT]) -> MUST NOT leak a [SILENT] card!
            yield { type: "tool_result", raw: { ok: true } };
            const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                suppress_reply: true,
                react_emoji: "OK",
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_early_card" }),
          kill: () => {},
        };
      },
    }));

    const evExplicitAt: LarkMessageEvent = {
      message_id: "om_research_at",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      mentions: [{ id: { open_id: "ou_bot_team" }, name: "TeamAgent" }],
      content: JSON.stringify({ text: "@TeamAgent How do you know which topics are running?" }),
      create_time: String(Date.now()),
    };
    const evAmbientToolThenSilent: LarkMessageEvent = {
      message_id: "om_ambient_tool_silent",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "TeamAgent also check summary.md in that recent topic" }),
      create_time: String(Date.now() + 50),
    };
    const { client, queue } = makeQueueClient([evExplicitAt, evAmbientToolThenSilent]);
    const store = await SessionStore.load(join(rootDir, "sessions4.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt4"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot_team",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 180);
    await handler.run();
    await handler.whenAllTurnsSettled();

    // Explicit @bot popped placeholder card BEFORE answer, while unmentioned tool+[SILENT] turn created ZERO card!
    expect(explicitAtCardCountDuringTool).toBe(1);
    expect(starts).toEqual([
      {
        anchorId: "om_research_at",
        replyInThread: false,
        threadId: "lobby-oc_tl",
      },
    ]);
  });

  it("never leaks an 'already muted' card when suppress_reply=true is accompanied by a terminal answer_snapshot", async () => {
    const runnerKey = `test-lobby-no-leak-${Date.now()}`;
    const workspacePath = join(rootDir, "ws5");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_no_leak", raw: {} };
          const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
          await mkdir(stateDir, { recursive: true });
          yield {
            type: "tool_use",
            toolName: "write_file",
            toolInput: { Path: `${stateDir}/state.json` },
            raw: {},
          };
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              suppress_reply: true,
              updated_at: new Date().toISOString(),
            }),
            "utf8",
          );
          yield { type: "tool_result", raw: {} };
          // Antigravity CLI always emits a final confirmation snapshot on exit:
          yield {
            type: "answer_snapshot",
            text: "Silent mode active (peer-to-peer human discussion).",
            raw: {},
          };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_no_leak" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_peer_talk",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "I think those two variables were named ak/sk in legacy code" }),
      create_time: String(Date.now()),
    };
    const { client, queue } = makeQueueClient([ev]);
    const { cardRenderer, starts } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions5.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt5"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 100);
    await handler.run();
    await handler.whenAllTurnsSettled();

    // ZERO card created despite non-empty terminal answer_snapshot!
    expect(starts).toHaveLength(0);
  });

  it("always replies where the user interacted with a direct clickable Feishu topic link when topic_dispatches merges into an existing topic (even if suppress_reply=true was set)", async () => {
    const runnerKey = `test-lobby-topic-link-merge-${Date.now()}`;
    const workspacePath = join(rootDir, "ws6");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(join(sessionsDir, "om_existing_topic"), { recursive: true });
    await mkdir(reposDir, { recursive: true });
    await writeFile(join(sessionsDir, "om_existing_topic", "summary.md"), "Investigating IP 192.0.2.1", "utf8");

    const seenThreads: string[] = [];
    registerRunner(runnerKey, () => ({
      run(opts) {
        seenThreads.push(opts.threadId ?? "");
        const isLobby = (opts.threadId ?? "").startsWith("lobby-");
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: isLobby ? "sess_lobby" : "sess_topic", raw: {} };
          if (isLobby) {
            yield {
              type: "tool_use",
              toolName: "read_file",
              toolInput: { Path: `${sessionsDir}/om_existing_topic/summary.md` },
              raw: {},
            };
            yield { type: "tool_result", raw: {} };
            const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                suppress_reply: true,
                react_emoji: "OK",
                topic_dispatches: [
                  {
                    anchor_message_id: "om_existing_topic",
                    prompt: "New 15-min probe update for IP 192.0.2.1.",
                  },
                ],
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          } else {
            yield { type: "answer_snapshot", text: "Updated topic investigation with latest 15-min logs.", raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: isLobby ? "sess_lobby" : "sess_topic" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_status_paste",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "4. Current status: 192.0.2.1 still probing endpoint" }),
      create_time: String(Date.now()),
    };
    const finalizedBodies: Array<{ anchorId: string; text: string }> = [];
    const { client, queue } = makeQueueClient([ev]);
    const starts: Array<{ anchorId: string; replyInThread: boolean; threadId?: string }> = [];
    const cardRenderer = {
      start: async (anchorId: string, opts?: { replyInThread?: boolean; threadId?: string }) => {
        starts.push({ anchorId, replyInThread: Boolean(opts?.replyInThread), threadId: opts?.threadId });
        return {
          messageId: `card_for_${anchorId}`,
          handle: () => {},
          finalize: async (payload: { finalText: string }) => {
            finalizedBodies.push({ anchorId, text: payload.finalText });
          },
        };
      },
      handleFor: (id: string) => ({
        messageId: id,
        handle: () => {},
        finalize: async () => {},
      }),
    };
    const store = await SessionStore.load(join(rootDir, "sessions6.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer: cardRenderer as never,
      messageLookup: {
        get: async (msgId: string) =>
          msgId === "om_existing_topic"
            ? { threadId: "omt_existing_123" }
            : undefined,
      },
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt6"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 180);
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(seenThreads).toEqual(["lobby-oc_tl", "om_existing_topic"]);
    // Main-chat reply right where the user interacted carries the direct clickable topic deep link (and NO [SILENT] text!):
    const lobbyReply = finalizedBodies.find((b) => b.anchorId === "om_status_paste");
    expect(lobbyReply).toBeDefined();
    expect(lobbyReply!.text).not.toContain("[SILENT]");
    expect(lobbyReply!.text).toContain("open_thread_id=omt_existing_123");
    expect(lobbyReply!.text).toContain("点击直达跟进话题");
    // SessionStore also persisted topicLink for future progress/task queries!
    expect(store.get("om_existing_topic", "team-agent")?.topicLink).toContain(
      "open_thread_id=omt_existing_123",
    );
  });

  it("mechanically suppresses '已静默（...）' / '[SILENT]' text and Typing reactions on unmentioned ambient turns even if the agent forgot to write state.json", async () => {
    const runnerKey = `test-lobby-mechanical-silent-${Date.now()}`;
    const workspacePath = join(rootDir, "ws7");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_mech_silent", raw: {} };
          // Agent omits state.json completely due to stale history inertia and just outputs "已静默（...）":
          yield {
            type: "answer_snapshot",
            text: "已静默（无法核实密码撤回状态，不插话打扰）。",
            raw: {},
          };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_mech_silent" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_human_status_q",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user2",
      content: JSON.stringify({ text: "上面这些密码都撤回了么" }),
      create_time: String(Date.now()),
    };
    let processingReactionsAdded = 0;
    const { client, queue } = makeQueueClient([ev]);
    client.addProcessingReaction = async () => {
      processingReactionsAdded += 1;
    };
    const { cardRenderer, starts } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions7.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt7"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 120);
    await handler.run();
    await handler.whenAllTurnsSettled();

    // ZERO Typing reaction flicker AND ZERO "已静默" card leaked!
    expect(processingReactionsAdded).toBe(0);
    expect(starts).toHaveLength(0);
  });

  it("uses unique CardKit idempotency keys across Turn 1 and Turn 2 when topic_dispatches reuses the same anchor_message_id", async () => {
    const runnerKey = `test-lobby-cardkit-dedup-${Date.now()}`;
    const workspacePath = join(rootDir, "ws8");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let lobbyTurn = 0;
    registerRunner(runnerKey, () => ({
      run(opts) {
        const isLobby = (opts.threadId ?? "").startsWith("lobby-");
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: isLobby ? "sess_lobby8" : "sess_topic8", raw: {} };
          if (isLobby) {
            lobbyTurn += 1;
            const stateDir = join(sessionsDir, "lobby-oc_tl", ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                suppress_reply: true,
                topic_dispatches: [
                  {
                    anchor_message_id: "om_root_topic_1",
                    prompt: `Investigation round ${lobbyTurn}`,
                  },
                ],
                updated_at: new Date(Date.now() + lobbyTurn * 1000).toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          } else {
            yield { type: "answer_snapshot", text: `Topic report for ${opts.prompt.slice(-25)}`, raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: isLobby ? "sess_lobby8" : "sess_topic8" }),
          kill: () => {},
        };
      },
    }));

    const seenTopicReplyKeys: string[] = [];
    const allReplyKeys: string[] = [];
    let cardSeq = 0;
    let topicCreated = false;
    const updatedFinalPayloads: string[] = [];
    const mockCardKitClient = {
      createCardEntity: async () => ({ cardId: `card_${++cardSeq}` }),
      replyCardEntity: async (replyTo: string, _cardId: string, opts: { replyInThread: boolean; idempotencyKey: string }) => {
        allReplyKeys.push(opts.idempotencyKey);
        if (opts.replyInThread && replyTo === "om_root_topic_1") {
          topicCreated = true;
          seenTopicReplyKeys.push(opts.idempotencyKey);
        }
        return { messageId: `om_card_msg_${cardSeq}` };
      },
      updateCardEntity: async (_cardId: string, card: unknown) => {
        updatedFinalPayloads.push(JSON.stringify(card));
      },
      streamElementContent: async () => {},
      createElements: async () => {},
      deleteElement: async () => {},
      patchElement: async () => {},
      updateElement: async () => {},
      updateCardSettings: async () => {},
    };

    const ev1: LarkMessageEvent = {
      message_id: "om_root_topic_1",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "Initial security alert" }),
      create_time: String(Date.now()),
    };
    const ev2: LarkMessageEvent = {
      message_id: "om_followup_clue_2",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "Supplemental clue for initial alert" }),
      create_time: String(Date.now() + 100),
    };
    const { client, queue } = makeQueueClient([ev1, ev2]);
    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions8.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      cardKitClient: mockCardKitClient as never,
      messageLookup: {
        get: async (msgId: string) =>
          msgId === "om_root_topic_1" && topicCreated
            ? { threadId: "omt_newly_created_888" }
            : undefined,
      },
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt8"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: ["oc_tl"],
          allowed_threads: [],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: false,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 250);
    await handler.run();
    await handler.whenAllTurnsSettled();

    // Both Turn 1 and Turn 2 sent distinct CardKit reply messages with NON-COLLIDING idempotency keys,
    // AND even Turn 1 (when omt_newly_created_888 was created dynamically by the child topic turn) got the direct clickable omt_ link in its main-chat reply!
    expect(seenTopicReplyKeys).toHaveLength(2);
    expect(seenTopicReplyKeys[0]).not.toBe(seenTopicReplyKeys[1]);
    expect(new Set(allReplyKeys).size).toBe(allReplyKeys.length);
    expect(updatedFinalPayloads.some((p) => p.includes("open_thread_id=omt_newly_created_888"))).toBe(true);
  });

  it("hot-reloads group_lobby model, effort, and newly upgraded chats from bots/*.yaml with zero restart and zero impact on in-flight turns", async () => {
    const { rename } = await import("node:fs/promises");
    const { createBotRuntimeConfigReloader } = await import("../config/botLoader.js");

    const runnerKey = `test-hot-reload-${Date.now()}`;
    const workspaceDir = join(rootDir, "ws-hot-reload");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    const botsDir = join(rootDir, "bots");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    await mkdir(botsDir, { recursive: true });

    const yamlPath = join(botsDir, "team-agent.yaml");
    await writeFile(
      yamlPath,
      [
        "id: team-agent",
        "name: TeamAgent",
        'description: "Tech agent"',
        "app_id: cli_test",
        "app_secret_env: TEST_SECRET",
        "bot_open_id: ou_bot_team",
        "backend: antigravity",
        "runtime: agent_workspace",
        "model: gemini-4-neon",
        "effort: high",
        "group_lobby:",
        "  chats:",
        "    - oc_tl",
        "  model: gemini-helium",
        "  effort: xhigh",
        "  ambient: true",
      ].join("\n") + "\n",
      "utf8",
    );

    const reloader = createBotRuntimeConfigReloader(botsDir, "team-agent");
    await reloader(); // prime baseline signature at boot

    const seenRuns: Array<{ threadId?: string; model?: string; effort?: string }> = [];
    let releaseInFlightTopic: (() => void) | undefined;
    const inFlightStarted = new Promise<void>((resolve) => {
      registerRunner(runnerKey, () => ({
        run(opts: RunOptions) {
          seenRuns.push({ threadId: opts.threadId, model: opts.model, effort: opts.effort });
          const isInFlightTopic = opts.threadId === "om_inflight_topic";
          if (isInFlightTopic) resolve();
          return {
            events: (async function* (): AsyncGenerator<AgentStreamEvent> {
              yield { type: "system_init", sessionId: `agy-${opts.threadId}`, raw: {} };
              if (isInFlightTopic) {
                await new Promise<void>((r) => {
                  releaseInFlightTopic = r;
                });
              }
              yield { type: "answer_snapshot", text: `ok:${opts.model}:${opts.effort}`, raw: {} };
              yield { type: "result", stopReason: "end_turn", raw: {} };
            })(),
            done: (async () => {
              if (isInFlightTopic && releaseInFlightTopic === undefined) {
                await new Promise((r) => setTimeout(r, 5));
              }
              return { exitCode: 0, sessionId: `agy-${opts.threadId}` };
            })(),
            kill() {},
          };
        },
      }));
    });

    const store = await SessionStore.load(join(rootDir, "sessions-hot-reload.json"));
    const postReplies: string[] = [];
    const { cardRenderer } = makeTrackingCards();

    const { client, queue } = makeQueueClient([
      // 1) In-flight topic turn running on gemini-4-neon / high
      {
        message_id: "om_inflight_msg",
        root_id: "om_inflight_topic",
        thread_id: "omt_inflight_1",
        chat_id: "oc_tl",
        chat_type: "group",
        sender_id: "ou_alice",
        content: JSON.stringify({ text: "@TeamAgent deep code audit" }),
        create_time: String(Date.now()),
      },
      // 2) Turn 1 in oc_tl before YAML hot-edit -> runs on boot config gemini-helium / xhigh
      {
        message_id: "om_lobby_before",
        chat_id: "oc_tl",
        chat_type: "group",
        sender_id: "ou_alice",
        content: JSON.stringify({ text: "@TeamAgent quick question 1" }),
        create_time: String(Date.now() + 1),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      reloadRuntimeConfig: reloader,
      postClient: {
        async createPost() {
          return { messageId: "om_post_1" };
        },
        async createPostReply(_anchorId, content) {
          postReplies.push(content);
          return { messageId: `om_post_reply_${postReplies.length}` };
        },
        async updatePost(messageId) {
          return { messageId };
        },
      },
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: sessionsDir,
        agentWorkspacePath: workspaceDir,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot_team",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_tl"],
          model: "gemini-helium",
          effort: "xhigh",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await inFlightStarted;
    await new Promise((r) => setTimeout(r, 30));

    // Atomically edit team-agent.yaml WHILE om_inflight_topic is still actively running!
    // Switch group_lobby to gemini-4-neon + medium AND upgrade a brand-new group oc_fe!
    const tmpYaml = `${yamlPath}.tmp`;
    await writeFile(
      tmpYaml,
      [
        "id: team-agent",
        "name: TeamAgent",
        'description: "Tech agent"',
        "app_id: cli_test",
        "app_secret_env: TEST_SECRET",
        "bot_open_id: ou_bot_team",
        "backend: antigravity",
        "runtime: agent_workspace",
        "model: gemini-4-neon",
        "effort: high",
        "group_lobby:",
        "  chats:",
        "    - oc_tl",
        "    - oc_fe",
        "  model: gemini-4-neon",
        "  effort: medium",
        "  ambient: true",
      ].join("\n") + "\n",
      "utf8",
    );
    await rename(tmpYaml, yamlPath);

    // 3) Out-of-band /effort query in oc_tl immediately reflects gemini-4-neon + medium!
    queue.push({
      message_id: "om_effort_query",
      chat_id: "oc_tl",
      chat_type: "group",
      sender_id: "ou_alice",
      content: JSON.stringify({ text: "/effort" }),
      create_time: String(Date.now() + 2),
    });
    // 4) Next lobby turn in newly upgraded oc_fe runs as lobby-oc_fe on gemini-4-neon + medium!
    queue.push({
      message_id: "om_fe_lobby_after",
      chat_id: "oc_fe",
      chat_type: "group",
      sender_id: "ou_bob",
      content: JSON.stringify({ text: "@TeamAgent quick frontend check" }),
      create_time: String(Date.now() + 3),
    });

    await new Promise((r) => setTimeout(r, 40));
    releaseInFlightTopic?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(seenRuns).toEqual(
      expect.arrayContaining([
        { threadId: "om_inflight_topic", model: "gemini-4-neon", effort: "high" },
        { threadId: "lobby-oc_tl", model: "gemini-helium", effort: "xhigh" },
        { threadId: "lobby-oc_fe", model: "gemini-4-neon", effort: "medium" },
      ]),
    );
    expect(postReplies.some((p) => p.includes("medium") && p.includes("gemini-4-neon"))).toBe(true);
  });

  it("commits the main-chat lobby card BEFORE dispatching a same-anchor topic so Feishu never folds the lobby card into the thread", async () => {
    const runnerKey = `test-lobby-card-order-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_order");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let queueRef: AsyncQueue<LarkMessageEvent> | undefined;
    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        const isLobby = opts.threadId === "lobby-oc_order";
        const sid = isLobby ? "sess_lobby_order" : "sess_worker_order";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: sid, raw: {} };
          if (isLobby) {
            const stateDir = join(sessionsDir, "lobby-oc_order", ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                topic_dispatches: [
                  {
                    anchor_message_id: "om_trigger_unmentioned",
                    prompt: "Inspect latency spikes on /api/search",
                  },
                ],
                updated_at: new Date(Date.now() + 1_000).toISOString(),
              }),
              "utf8",
            );
            yield {
              type: "answer_snapshot",
              text: "收到，已开专项话题排查 [handler.ts](file:///Users/dev/repo/src/handler.ts)。",
              raw: {},
            };
          } else {
            yield {
              type: "answer_snapshot",
              text: "Worker started analyzing /api/search.",
              raw: {},
            };
            setTimeout(() => queueRef?.close(), 30);
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: sid }),
          kill: () => {},
        };
      },
    }));

    // Unmentioned ambient message (deferLobbySurface=true) -> previously waited until
    // AFTER worker started its replyInThread=true card, causing Feishu to fold the
    // lobby card inside the thread.
    const ev: LarkMessageEvent = {
      message_id: "om_trigger_unmentioned",
      chat_id: "oc_order",
      chat_type: "group",
      sender_id: "ou_alice",
      content: JSON.stringify({ text: "帮我排查一下 /api/search 慢查询" }),
      create_time: String(Date.now()),
    };
    const { client, queue } = makeQueueClient([ev]);
    queueRef = queue;
    const { cardRenderer, starts, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_order.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      messageLookup: {
        get: async (id) => ({
          messageId: id,
          chatId: "oc_order",
          threadId: starts.some((s) => s.replyInThread) ? "omt_resolved_999" : undefined,
          text: "",
        }),
      },
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_order"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        max_concurrent_turns: 4,
        group_lobby: {
          chats: ["oc_order"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    // Strict ordering invariant: Lobby card (replyInThread=false) MUST be created
    // BEFORE Worker card (replyInThread=true) on the same anchor message!
    expect(starts).toHaveLength(2);
    expect(starts[0]).toEqual({
      anchorId: "om_trigger_unmentioned",
      replyInThread: false,
      threadId: "lobby-oc_order",
    });
    expect(starts[1]).toEqual({
      anchorId: "om_trigger_unmentioned",
      replyInThread: true,
      threadId: "om_trigger_unmentioned",
    });
    // Lobby card finalization must sanitize local file:// paths AND include the resolved topic link.
    const lobbyFinal = finalized.find((f) => f.finalText.includes("收到，已开专项话题排查"));
    expect(lobbyFinal).toBeDefined();
    expect(lobbyFinal!.finalText).toContain("`handler.ts`");
    expect(lobbyFinal!.finalText).not.toContain("file:///");
    expect(lobbyFinal!.finalText).toContain("omt_resolved_999");
  });

  it("in-thread /stop stops only that topic and never kills a concurrent main-chat lobby turn", async () => {
    const runnerKey = `test-stop-isolation-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_stop");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let lobbyKilled = false;
    let topicKilled = false;
    let releaseLobby: (() => void) | undefined;
    let releaseTopic: (() => void) | undefined;
    let bothRunningResolve: (() => void) | undefined;
    let startedCount = 0;
    const bothRunning = new Promise<void>((r) => {
      bothRunningResolve = r;
    });

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        const isLobby = opts.threadId === "lobby-oc_iso";
        startedCount++;
        if (startedCount === 2) bothRunningResolve?.();
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: `sid-${opts.threadId}`, raw: {} };
          await new Promise<void>((resolve) => {
            if (isLobby) releaseLobby = resolve;
            else releaseTopic = resolve;
          });
          yield { type: "answer_snapshot", text: isLobby ? "lobby done" : "topic done", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sid-${opts.threadId}` }),
          kill: () => {
            if (isLobby) {
              lobbyKilled = true;
              releaseLobby?.();
            } else {
              topicKilled = true;
              releaseTopic?.();
            }
          },
        };
      },
    }));

    const { client, queue } = makeQueueClient([
      {
        message_id: "om_lobby_active",
        chat_id: "oc_iso",
        chat_type: "group",
        sender_id: "ou_alice",
        content: JSON.stringify({ text: "@TeamAgent summarize morning updates" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
        create_time: String(Date.now()),
      },
      {
        message_id: "om_topic_active",
        root_id: "om_topic_root_iso",
        thread_id: "omt_iso_1",
        chat_id: "oc_iso",
        chat_type: "group",
        sender_id: "ou_bob",
        content: JSON.stringify({ text: "@TeamAgent run heavy migration" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
        create_time: String(Date.now() + 1),
      },
    ]);
    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_iso.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_iso"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        max_concurrent_turns: 4,
        group_lobby: {
          chats: ["oc_iso"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await bothRunning;

    // Send bare /stop inside omt_iso_1 -> MUST kill only the topic turn, NEVER lobby-oc_iso!
    queue.push({
      message_id: "om_stop_in_topic",
      root_id: "om_topic_root_iso",
      thread_id: "omt_iso_1",
      chat_id: "oc_iso",
      chat_type: "group",
      sender_id: "ou_bob",
      content: JSON.stringify({ text: "/stop" }),
      create_time: String(Date.now() + 10),
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(topicKilled).toBe(true);
    expect(lobbyKilled).toBe(false);

    releaseLobby?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();
  });

  it("injects mentioned_bot=yes on explicit @bot+@colleague lobby turns and never leaks raw [SILENT] onto a visible card", async () => {
    const runnerKey = `test-lobby-explicit-silent-guard-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_exp_silent");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const seenPrompts: string[] = [];
    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        seenPrompts.push(opts.prompt);
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_exp_silent", raw: {} };
          // Simulate a misbehaving model that still emits [SILENT] despite explicit @bot
          yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_exp_silent" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_multi_mention",
      chat_id: "oc_multi",
      chat_type: "group",
      sender_id: "ou_alice",
      content: JSON.stringify({ text: "@_user_1 @_user_2 please review MR !123" }),
      mentions: [
        { key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" },
        { key: "@_user_2", id: { open_id: "ou_bob" }, name: "Bob" },
      ],
      create_time: String(Date.now()),
    };
    const { client, queue } = makeQueueClient([ev]);
    const { cardRenderer, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_exp_silent.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_exp_silent"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_multi"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 80);
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("mentioned_bot:    yes");
    expect(seenPrompts[0]).toContain("mentioned_others: Bob (ou_bob)");
    expect(finalized).toHaveLength(1);
    expect(finalized[0]!.finalText).not.toContain("[SILENT]");
    expect(finalized[0]!.finalText).toContain("收到");
  });

  it("supports silent_triage wakes: 0 Feishu messages on false-positive, 1 top-level post + remapped self topic on real risk", async () => {
    const runnerKey = `test-silent-triage-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_triage");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let callIdx = 0;
    const seenTopics: Array<{ threadId?: string; prompt: string }> = [];
    let queueRef: AsyncQueue<LarkMessageEvent> | undefined;

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        if (opts.threadId !== "lobby-oc_ops") {
          seenTopics.push({ threadId: opts.threadId, prompt: opts.prompt });
          const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_topic_triage", raw: {} };
            yield { type: "answer_snapshot", text: "Deep investigation started.", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })();
          setTimeout(() => queueRef?.close(), 30);
          return {
            events,
            done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_topic_triage" }),
            kill: () => {},
          };
        }
        callIdx += 1;
        const turnNo = callIdx;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_lobby_triage", raw: {} };
          const stateDir = join(sessionsDir, "lobby-oc_ops", ".larkway");
          await mkdir(stateDir, { recursive: true });
          if (turnNo === 1) {
            // False positive -> completely silent, 0 Feishu calls!
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                suppress_reply: true,
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          } else {
            // Real risk -> post top-level alert & dispatch specialist topic on "self"!
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                response_surface: {
                  post: { mentions: [{ user_id: "ou_oncall", label: "OnCall" }] },
                },
                topic_dispatches: [
                  { anchor_message_id: "self", prompt: "Inspect confirmed auth bypass on /api/v1/export" },
                ],
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield {
              type: "answer_snapshot",
              text: "🚨 Confirmed auth bypass on /api/v1/export; opening a dedicated topic to patch.",
              raw: {},
            };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_lobby_triage" }),
          kill: () => {},
        };
      },
    }));

    const wakeFalsePos: LarkMessageEvent = {
      message_id: "synthetic-wake-fp-1",
      chat_id: "oc_ops",
      chat_type: "group",
      larkway_trigger_type: "schedule",
      larkway_silent_triage: true,
      sender_id: "larkway-scheduler",
      content: JSON.stringify({ text: "Check anomaly #1 (likely scanner noise)" }),
      create_time: String(Date.now()),
    };
    const wakeRealRisk: LarkMessageEvent = {
      message_id: "synthetic-wake-real-2",
      chat_id: "oc_ops",
      chat_type: "group",
      larkway_trigger_type: "schedule",
      larkway_silent_triage: true,
      sender_id: "larkway-scheduler",
      content: JSON.stringify({ text: "Check anomaly #2 (/api/v1/export 200)" }),
      create_time: String(Date.now() + 10),
    };

    const { client, queue } = makeQueueClient([wakeFalsePos, wakeRealRisk]);
    queueRef = queue;
    const { cardRenderer, starts } = makeTrackingCards();
    const topLevelPosts: Array<{ chatId: string; content: string }> = [];
    const postClient = {
      createPost: async (chatId: string, content: string) => {
        topLevelPosts.push({ chatId, content });
        return { messageId: "om_triage_alert_99" };
      },
      createPostReply: async () => ({ messageId: "om_reply_unused" }),
      updatePost: async () => ({ messageId: "om_upd_unused" }),
    };
    const store = await SessionStore.load(join(rootDir, "sessions_triage.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_triage"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "ops-agent",
        name: "OpsAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: [],
          allowed_threads: [],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: false,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
        group_lobby: {
          chats: ["oc_ops"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    // Wake 1 (false positive) produced ZERO posts and ZERO cards;
    // Wake 2 (real risk) posted ONE top-level alert post with @ou_oncall and opened topic on its real om_* id!
    expect(topLevelPosts).toHaveLength(1);
    expect(topLevelPosts[0]!.chatId).toBe("oc_ops");
    expect(topLevelPosts[0]!.content).toContain("Confirmed auth bypass");
    expect(topLevelPosts[0]!.content).toContain("ou_oncall");
    expect(seenTopics).toHaveLength(1);
    expect(seenTopics[0]!.threadId).toBe("om_triage_alert_99");
    expect(starts).toEqual([
      { anchorId: "om_triage_alert_99", replyInThread: true, threadId: "om_triage_alert_99" },
    ]);
  });

  it("skips createPostReply hard-failure fallback when a silent_triage synthetic wake crashes before any card", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "larkway-silent-triage-fail-"));
    const workspacePath = join(rootDir, "ws");
    const sessionsDir = join(rootDir, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const runnerKey = `test-silent-triage-fail-${Date.now()}`;
    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* () {})();
        return {
          events,
          done: Promise.reject(
            new Error(
              'agy exited with code 3: This feature is not available in your location.\nAGY_ERROR: {"short_error":"FAILED_PRECONDITION (code 400): User location is not supported for the API use."}',
            ),
          ),
          kill: () => {},
        };
      },
    }));

    const wakeCrash: LarkMessageEvent = {
      message_id: "synthetic-wake-lw-deadbeef",
      chat_id: "oc_ops",
      chat_type: "group",
      larkway_trigger_type: "schedule",
      larkway_silent_triage: true,
      sender_id: "larkway-scheduler",
      content: JSON.stringify({ text: "Check anomaly #crash" }),
      create_time: String(Date.now()),
    };

    const { client, queue } = makeQueueClient([wakeCrash]);
    queue.close();
    const { cardRenderer, starts } = makeTrackingCards();
    const replyCalls: string[] = [];
    const postClient = {
      createPost: async () => ({ messageId: "om_unused_post" }),
      createPostReply: async (anchorId: string) => {
        replyCalls.push(anchorId);
        throw new Error(`invalid open_message_id: ${anchorId}`);
      },
      updatePost: async () => ({ messageId: "om_upd_unused" }),
    };
    const store = await SessionStore.load(join(rootDir, "sessions_triage_fail.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_triage_fail"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "ops-agent",
        name: "OpsAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_ops"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();
    expect(starts).toEqual([]);
    expect(replyCalls).toEqual([]);
  });

  it("handles /ambient off|status|on out-of-band without invoking the model", async () => {
    const { createServer } = await import("node:http");
    const optOuts = new Map<string, boolean>();
    const srv = createServer((req, res) => {
      if (req.url === "/opt-out" && req.method === "GET") {
        const obj: Record<string, { reason: string }> = {};
        for (const [k, v] of optOuts.entries()) {
          if (v) obj[k] = { reason: "test" };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, opt_out_users: obj }));
        return;
      }
      if (req.url === "/opt-out" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => {
          body += String(c);
        });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { user_id: string; opt_out: boolean };
          optOuts.set(parsed.user_id, Boolean(parsed.opt_out));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, user_id: parsed.user_id, opt_out: Boolean(parsed.opt_out) }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address() as { port: number };

    try {
      const runnerKey = `test-ambient-cmd-${Date.now()}`;
      let runnerCalls = 0;
      registerRunner(runnerKey, () => ({
        run() {
          runnerCalls += 1;
          throw new Error("should not run model on /ambient command");
        },
      }));

      const evs: LarkMessageEvent[] = [
        {
          message_id: "om_amb_off",
          chat_id: "oc_team",
          chat_type: "group",
          sender_id: "ou_carol",
          content: JSON.stringify({ text: "@_user_1 /ambient off" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
          create_time: String(Date.now()),
        },
        {
          message_id: "om_amb_status",
          chat_id: "oc_team",
          chat_type: "group",
          sender_id: "ou_carol",
          content: JSON.stringify({ text: "@_user_1 /ambient" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
          create_time: String(Date.now() + 10),
        },
        {
          message_id: "om_amb_on",
          chat_id: "oc_team",
          chat_type: "group",
          sender_id: "ou_carol",
          content: JSON.stringify({ text: "@_user_1 /ambient on" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
          create_time: String(Date.now() + 20),
        },
      ];
      const { client, queue } = makeQueueClient(evs);
      const { cardRenderer } = makeTrackingCards();
      const postReplies: string[] = [];
      const postClient = {
        createPost: async () => ({ messageId: "om_unused" }),
        createPostReply: async (_anchor: string, content: string) => {
          postReplies.push(content);
          return { messageId: `om_rep_${postReplies.length}` };
        },
        updatePost: async () => ({ messageId: "om_upd_unused" }),
      };
      const store = await SessionStore.load(join(rootDir, "sessions_amb.json"));
      const handler = new BridgeHandler({
        client,
        cardRenderer,
        postClient,
        sessionStore: store,
        conventions: {
          runtime: "agent_workspace",
          worktreesDir: join(rootDir, "wt_amb"),
          agentWorkspacePath: join(rootDir, "ws_amb"),
          workspaceSessionsDir: join(rootDir, "ws_amb", "sessions"),
          workspaceReposPath: join(rootDir, "ws_amb", "repos"),
          devHostname: "localhost",
          portRangeStart: 3000,
          portRangeEnd: 3100,
          readOnly: false,
        },
        botConfig: {
          id: "team-agent",
          name: "TeamAgent",
          bot_open_id: "ou_bot",
          backend: "antigravity",
          runnerKey,
          runtime: "agent_workspace",
          model: "gemini-4-neon",
          effort: "high",
          group_lobby: {
            chats: ["oc_team"],
            model: "gemini-4-neon",
            effort: "medium",
            ambient: true,
            prefilter_url: `http://127.0.0.1:${addr.port}/prefilter`,
          },
        },
      });
      setTimeout(() => queue.close(), 120);
      await handler.run();
      await handler.whenAllTurnsSettled();

      expect(runnerCalls).toBe(0);
      expect(postReplies).toHaveLength(3);
      expect(postReplies[0]).toContain("个人免主动打扰");
      expect(postReplies[1]).toContain("已开启");
      expect(postReplies[2]).toContain("恢复");
      expect(optOuts.get("ou_carol")).toBe(false);
    } finally {
      srv.close();
    }
  });

  it("injects absorbed context-inbox.md into lobby turns (deduped across unchanged delta turns) and inherits group charter + inbox into fresh om_* topics", async () => {
    const { appendContextInboxEntry, resolveLobbyContextInboxPath, resolveLobbySummaryPath } = await import("./contextInbox.js");
    const runnerKey = `test-context-inbox-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_inbox");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(join(sessionsDir, "lobby-oc_pod"), { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const summaryPath = resolveLobbySummaryPath(sessionsDir, "oc_pod");
    const inboxPath = resolveLobbyContextInboxPath(sessionsDir, "oc_pod");
    await writeFile(
      summaryPath,
      "# Pod Mission Charter\n- Protect APIs; never deploy during 18:00-22:00 freeze.\n",
      "utf8",
    );
    await appendContextInboxEntry(inboxPath, {
      messageId: "om_abs_1",
      senderId: "ou_ops",
      text: "198.51.100.88 is internal load tester today",
    });

    const promptsSeen: Array<{ threadId: string; prompt: string }> = [];
    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        promptsSeen.push({ threadId: opts.threadId ?? "", prompt: opts.prompt });
        const sid = opts.threadId === "lobby-oc_pod" ? "sess_lobby_inbox" : "sess_topic_inbox";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: sid, raw: {} };
          yield { type: "answer_snapshot", text: "ok", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: sid }),
          kill: () => {},
        };
      },
    }));

    const { client, queue } = makeQueueClient([
      // Turn 1: lobby turn sees <group-context-inbox>
      {
        message_id: "om_lobby_t1",
        chat_id: "oc_pod",
        chat_type: "group",
        sender_id: "ou_lead",
        content: JSON.stringify({ text: "@_user_1 check traffic" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
        create_time: String(Date.now()),
      },
    ]);
    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_inbox.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_inbox"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_pod"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    for (let i = 0; i < 60 && promptsSeen.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await handler.whenAllTurnsSettled();

    // Turn 2: unchanged inbox -> delta lobby turn skips duplicate <group-context-inbox>
    queue.push({
      message_id: "om_lobby_t2",
      chat_id: "oc_pod",
      chat_type: "group",
      sender_id: "ou_lead",
      content: JSON.stringify({ text: "@_user_1 quick follow up" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 10),
    });
    for (let i = 0; i < 60 && promptsSeen.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await handler.whenAllTurnsSettled();

    // New absorbed entry arrives -> Turn 3 delta lobby turn re-injects updated <group-context-inbox>
    await appendContextInboxEntry(inboxPath, {
      messageId: "om_abs_2",
      senderId: "ou_lead",
      text: "freeze window 18:00-22:00 PR only",
    });
    queue.push({
      message_id: "om_lobby_t3",
      chat_id: "oc_pod",
      chat_type: "group",
      sender_id: "ou_lead",
      content: JSON.stringify({ text: "@_user_1 status?" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 20),
    });
    // Fresh om_* topic in oc_pod inherits BOTH <group-charter> and <group-context-inbox>!
    queue.push({
      message_id: "om_topic_reply_1",
      root_id: "om_topic_root_pod",
      thread_id: "omt_pod_1",
      chat_id: "oc_pod",
      chat_type: "group",
      sender_id: "ou_lead",
      content: JSON.stringify({ text: "@_user_1 fix auth bug in topic" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 30),
    });
    for (let i = 0; i < 80 && promptsSeen.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    const lobbyPrompts = promptsSeen.filter((p) => p.threadId === "lobby-oc_pod");
    const topicPrompt = promptsSeen.find((p) => p.threadId === "om_topic_root_pod");
    expect(lobbyPrompts).toHaveLength(3);
    expect(lobbyPrompts[0]!.prompt).toContain("<group-context-inbox>");
    expect(lobbyPrompts[0]!.prompt).toContain("198.51.100.88 is internal load tester today");
    expect(lobbyPrompts[1]!.prompt).not.toContain("<group-context-inbox>");
    expect(lobbyPrompts[2]!.prompt).toContain("<group-context-inbox>");
    expect(lobbyPrompts[2]!.prompt).toContain("freeze window 18:00-22:00 PR only");

    expect(topicPrompt).toBeDefined();
    expect(topicPrompt!.prompt).toContain("<group-charter>");
    expect(topicPrompt!.prompt).toContain("never deploy during 18:00-22:00 freeze");
    expect(topicPrompt!.prompt).toContain("<group-context-inbox>");
    expect(topicPrompt!.prompt).toContain("198.51.100.88 is internal load tester today");
  });

  it("classifies quiet local triage tools vs substantive tools deterministically via isQuietLocalTriageTool", async () => {
    const { isQuietLocalTriageTool } = await import("./turnHelpers.js");

    // Quiet local triage reads/writes & status updates
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/sessions/lobby-oc_1/.larkway/state.json" })).toBe(true);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/sessions.json" })).toBe(true);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/sessions/om_1/summary.md" })).toBe(true);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/sessions/lobby-oc_1/context-inbox.md" })).toBe(true);
    expect(isQuietLocalTriageTool("Read", { file_path: "/ws/AGENTS.md" })).toBe(true);
    expect(isQuietLocalTriageTool("Read", { file_path: "/ws/CLAUDE.md" })).toBe(true);
    expect(isQuietLocalTriageTool("write_file", { Path: "/ws/sessions/lobby-oc_1/.larkway/state.json" })).toBe(true);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/memory/rules.md" })).toBe(true);
    expect(isQuietLocalTriageTool("update_focus", { focus: "Checking triage state" })).toBe(true);
    expect(isQuietLocalTriageTool("list_dir", { DirectoryPath: "/ws/sessions" })).toBe(true);

    // Substantive tools (shell, web, subagent, MCP, repo code, deliverables)
    expect(isQuietLocalTriageTool("run_command", { CommandLine: "ls -la sessions/" })).toBe(false);
    expect(isQuietLocalTriageTool("Bash", { command: "python3 query_logs.py" })).toBe(false);
    expect(isQuietLocalTriageTool("search_web", { query: "CVE analysis" })).toBe(false);
    expect(isQuietLocalTriageTool("invoke_subagent", { Prompt: "investigate logs" })).toBe(false);
    expect(isQuietLocalTriageTool("call_mcp_tool", { ServerName: "metrics", ToolName: "query" })).toBe(false);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/repos/service-a/src/auth.ts" })).toBe(false);
    expect(isQuietLocalTriageTool("read_file", { Path: "/ws/repos/service-a/AGENTS.md" })).toBe(false);
    expect(isQuietLocalTriageTool("write_file", { Path: "/tmp/audit-diagram.svg" })).toBe(false);
  });

  it("immediately lifts visual suppression (Typing + 1-floor streaming card + explicit response mode) when an unmentioned deferred lobby turn receives an explicit @bot steer", async () => {
    const runnerKey = `test-lobby-steer-promote-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_steer_promote");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let releaseTurn: (() => void) | undefined;
    let firstToolDoneResolve: (() => void) | undefined;
    const firstToolDone = new Promise<void>((r) => {
      firstToolDoneResolve = r;
    });
    const steeredPrompts: string[] = [];

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_steer_promote", raw: {} };
          // Simulate quiet work + stale suppress_reply=true written BEFORE user sends explicit @bot steer
          const stateDir = join(sessionsDir, "lobby-oc_alert", ".larkway");
          await mkdir(stateDir, { recursive: true });
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              suppress_reply: true,
              updated_at: new Date(Date.now() + 500).toISOString(),
            }),
            "utf8",
          );
          yield {
            type: "tool_use",
            toolName: "read_file",
            toolInput: { Path: `${sessionsDir}/lobby-oc_alert/summary.md` },
            raw: {},
          };
          yield { type: "tool_result", raw: { ok: true } };
          firstToolDoneResolve?.();
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
          // Even if the model still emits `[SILENT]`, explicit @ promotion must NEVER suppress or leak `[SILENT]`!
          yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          steer: async (prompt: string) => {
            steeredPrompts.push(prompt);
            return { status: "accepted" as const, threadId: "sess_steer_promote", turnId: "t1" };
          },
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_steer_promote" }),
          kill: () => {},
        };
      },
    }));

    const reactionAdds: string[] = [];
    const activeReactions = new Set<string>();
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_p0_ambient",
        chat_id: "oc_alert",
        chat_type: "group",
        sender_id: "ou_user1",
        content: JSON.stringify({ text: "P0 alert: suspicious traffic spike on /api/v1/export" }),
        create_time: String(Date.now()),
      },
    ]);
    client.addProcessingReaction = async (id: string) => {
      reactionAdds.push(id);
      activeReactions.add(id);
    };
    client.removeProcessingReaction = async (id: string) => {
      activeReactions.delete(id);
    };

    const cardReplies: Array<{ replyTo: string; replyInThread: boolean }> = [];
    const streamedStatusTexts: string[] = [];
    const finalizedCards: string[] = [];
    let cardSeq = 0;
    const mockCardKitClient = {
      createCardEntity: async () => ({ cardId: `card_steer_${++cardSeq}` }),
      replyCardEntity: async (replyTo: string, _cardId: string, opts: { replyInThread: boolean }) => {
        // Delay slightly so we can verify Typing stays lit until the card actually lands
        await new Promise((r) => setTimeout(r, 25));
        cardReplies.push({ replyTo, replyInThread: opts.replyInThread });
        return { messageId: `om_card_steer_${cardSeq}` };
      },
      updateCardEntity: async (_cardId: string, card: unknown) => {
        finalizedCards.push(JSON.stringify(card));
      },
      streamElementContent: async (_cardId: string, _elementId: string, content: string) => {
        streamedStatusTexts.push(content);
      },
      createElements: async () => {},
      deleteElement: async () => {},
      patchElement: async (_cardId: string, _elementId: string, patch: Record<string, unknown>) => {
        if (typeof patch["content"] === "string") streamedStatusTexts.push(patch["content"]);
      },
      updateElement: async (_cardId: string, _elementId: string, el: Record<string, unknown>) => {
        if (typeof el["content"] === "string") streamedStatusTexts.push(el["content"]);
      },
      updateCardSettings: async () => {},
    };

    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_steer_promote.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      cardKitClient: mockCardKitClient as never,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_steer_promote"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: ["oc_alert"],
          allowed_threads: [],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: false,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
        group_lobby: {
          chats: ["oc_alert"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await firstToolDone;

    // Still deferred before the explicit @ steer: 0 Typing, 0 cards
    expect(reactionAdds).toEqual([]);
    expect(cardReplies).toEqual([]);

    // User follows up with explicit `@TeamAgent 看一下` while the unmentioned turn is still active!
    queue.push({
      message_id: "om_steer_explicit_at",
      chat_id: "oc_alert",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "@_user_1 看一下" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 100),
    });

    // Wait for steer acceptance + placeholder card landing (BEFORE the turn finishes!)
    for (let i = 0; i < 80 && cardReplies.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));

    // 1) Steer prompt carried explicit mentioned_bot fact
    expect(steeredPrompts).toHaveLength(1);
    expect(steeredPrompts[0]).toContain("mentioned_bot: yes");
    // 2) Typing was applied to both steer message and original trigger, then cleaned up once card landed
    expect(reactionAdds).toContain("om_steer_explicit_at");
    expect(reactionAdds).toContain("om_p0_ambient");
    expect(activeReactions.size).toBe(0);
    // 3) 1-floor placeholder card popped IMMEDIATELY mid-turn (before releaseTurn) with replayed tool count!
    expect(cardReplies).toEqual([{ replyTo: "om_p0_ambient", replyInThread: false }]);
    expect(streamedStatusTexts.some((t) => t.includes("已用 1 个工具"))).toBe(true);

    // Finish the turn; despite stale suppress_reply=true + `[SILENT]`, explicit @ guard prevents silent swallow or `[SILENT]` leak!
    releaseTurn?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(finalizedCards).toHaveLength(1);
    expect(finalizedCards[0]).not.toContain("[SILENT]");
    expect(finalizedCards[0]).toContain("收到");
    expect(activeReactions.size).toBe(0);
  });

  it("does not swallow an explicit @bot message into an active silent_triage wake via steer, and supports bare-@ promotion via promoteActiveDeferredLobbyTurn", async () => {
    const runnerKey = `test-silent-triage-no-steer-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_triage_nosteer");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let releaseTriage: (() => void) | undefined;
    let triageStartedResolve: (() => void) | undefined;
    const triageStarted = new Promise<void>((r) => {
      triageStartedResolve = r;
    });
    let triageSteerCalls = 0;
    const promptsSeen: string[] = [];

    registerRunner(runnerKey, () => ({
      run(opts: RunOptions) {
        promptsSeen.push(opts.prompt);
        const isFirst = promptsSeen.length === 1;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_triage_iso", raw: {} };
          if (isFirst) {
            triageStartedResolve?.();
            await new Promise<void>((r) => {
              releaseTriage = r;
            });
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          } else {
            yield { type: "answer_snapshot", text: "Explicit user turn answered cleanly.", raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          steer: async () => {
            if (isFirst) triageSteerCalls += 1;
            return { status: "accepted" as const, threadId: "sess_triage_iso", turnId: "t" };
          },
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_triage_iso" }),
          kill: () => {},
        };
      },
    }));

    const { client, queue } = makeQueueClient([
      {
        message_id: "synthetic-wake-triage-1",
        chat_id: "oc_iso_triage",
        chat_type: "group",
        larkway_trigger_type: "schedule",
        larkway_silent_triage: true,
        sender_id: "larkway-scheduler",
        content: JSON.stringify({ text: "Background patrol check" }),
        create_time: String(Date.now()),
      },
    ]);
    const { cardRenderer, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_triage_nosteer.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_triage_nosteer"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_iso_triage"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await triageStarted;

    // Human explicitly @-mentions bot while background silent_triage is active
    queue.push({
      message_id: "om_human_during_triage",
      chat_id: "oc_iso_triage",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "@_user_1 check recent alerts" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 50),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(triageSteerCalls).toBe(0);

    releaseTriage?.();
    for (let i = 0; i < 60 && finalized.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(triageSteerCalls).toBe(0);
    expect(promptsSeen).toHaveLength(2);
    expect(finalized).toEqual([
      { anchorId: "om_human_during_triage", finalText: "Explicit user turn answered cleanly." },
    ]);
  });

  it("keeps unmentioned pure local-triage [SILENT] turns at 0 Typing and 0 cards even past escalation delays", async () => {
    const runnerKey = `test-lobby-local-triage-silent-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_local_triage");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_local_triage", raw: {} };
          const files = [
            `${sessionsDir}/lobby-oc_quiet/.larkway/state.json`,
            `${rootDir}/sessions.json`,
            `${sessionsDir}/om_other/summary.md`,
            `${workspacePath}/AGENTS.md`,
            `${workspacePath}/CLAUDE.md`,
            `${sessionsDir}/lobby-oc_quiet/context-inbox.md`,
          ];
          for (const filePath of files) {
            yield { type: "tool_use", toolName: "read_file", toolInput: { Path: filePath }, raw: {} };
            await new Promise((r) => setTimeout(r, 15));
            yield { type: "tool_result", raw: { ok: true } };
          }
          // Exceed both typing (25ms) and card (50ms) delays while only reading local triage files!
          await new Promise((r) => setTimeout(r, 40));
          const stateDir = join(sessionsDir, "lobby-oc_quiet", ".larkway");
          await mkdir(stateDir, { recursive: true });
          yield {
            type: "tool_use",
            toolName: "write_file",
            toolInput: { Path: `${stateDir}/state.json` },
            raw: {},
          };
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({ status: "ready", suppress_reply: true, updated_at: new Date().toISOString() }),
            "utf8",
          );
          yield { type: "tool_result", raw: { ok: true } };
          yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_local_triage" }),
          kill: () => {},
        };
      },
    }));

    const reactionAdds: string[] = [];
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_local_triage_only",
        chat_id: "oc_quiet",
        chat_type: "group",
        sender_id: "ou_user1",
        content: JSON.stringify({ text: "just sharing a quick status note" }),
        create_time: String(Date.now()),
      },
    ]);
    client.addProcessingReaction = async (id: string) => {
      reactionAdds.push(id);
    };
    const { cardRenderer, starts } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_local_triage.json"));

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      deferredLobbyTypingDelayMs: 25,
      deferredLobbyCardDelayMs: 50,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_local_triage"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_quiet"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    queue.close();
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(reactionAdds).toEqual([]);
    expect(starts).toEqual([]);
  });

  it("progressively escalates long substantive unmentioned lobby work (Typing -> 1-floor streaming card with tool count) and finishes cleanly", async () => {
    const runnerKey = `test-lobby-heavy-escalate-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_heavy_esc");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let releaseLongCmd: (() => void) | undefined;
    const reactionAdds: string[] = [];
    const activeReactions = new Set<string>();
    const cardReplies: Array<{ replyTo: string; replyInThread: boolean }> = [];
    const streamedStatusTexts: string[] = [];
    const finalizedCards: string[] = [];

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_heavy_esc", raw: {} };
          // Single long-running substantive command (e.g. querying 30-day logs + WAF audit)
          yield {
            type: "tool_use",
            toolName: "run_command",
            toolInput: { CommandLine: "python3 audit_30d_logs.py" },
            raw: {},
          };
          await new Promise<void>((resolve) => {
            releaseLongCmd = resolve;
          });
          yield { type: "tool_result", raw: { ok: true } };
          yield {
            type: "answer_snapshot",
            text: "Full audit complete: zero data leak detected across 30-day logs; WAF rule updated.",
            raw: {},
          };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_heavy_esc" }),
          kill: () => {},
        };
      },
    }));

    const { client, queue } = makeQueueClient([
      {
        message_id: "om_plain_name_heavy",
        chat_id: "oc_heavy",
        chat_type: "group",
        sender_id: "ou_user1",
        content: JSON.stringify({ text: "TeamAgent, please run a full leak assessment on this alert" }),
        create_time: String(Date.now()),
      },
    ]);
    client.addProcessingReaction = async (id: string) => {
      reactionAdds.push(id);
      activeReactions.add(id);
    };
    client.removeProcessingReaction = async (id: string) => {
      activeReactions.delete(id);
    };

    let cardSeq = 0;
    const mockCardKitClient = {
      createCardEntity: async () => ({ cardId: `card_heavy_${++cardSeq}` }),
      replyCardEntity: async (replyTo: string, _cardId: string, opts: { replyInThread: boolean }) => {
        cardReplies.push({ replyTo, replyInThread: opts.replyInThread });
        return { messageId: `om_card_heavy_${cardSeq}` };
      },
      updateCardEntity: async (_cardId: string, card: unknown) => {
        finalizedCards.push(JSON.stringify(card));
      },
      streamElementContent: async (_cardId: string, _elementId: string, content: string) => {
        streamedStatusTexts.push(content);
      },
      createElements: async () => {},
      deleteElement: async () => {},
      patchElement: async (_cardId: string, _elementId: string, patch: Record<string, unknown>) => {
        if (typeof patch["content"] === "string") streamedStatusTexts.push(patch["content"]);
      },
      updateElement: async (_cardId: string, _elementId: string, el: Record<string, unknown>) => {
        if (typeof el["content"] === "string") streamedStatusTexts.push(el["content"]);
      },
      updateCardSettings: async () => {},
    };

    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_heavy_esc.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      cardKitClient: mockCardKitClient as never,
      sessionStore: store,
      deferredLobbyTypingDelayMs: 35,
      deferredLobbyCardDelayMs: 110,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_heavy_esc"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          allowed_chats: ["oc_heavy"],
          allowed_threads: [],
          kill_switch: false,
          post_outbound_enabled: true,
          cardkit_streaming_enabled: true,
          allow_agent_mentions: false,
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
        group_lobby: {
          chats: ["oc_heavy"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();

    // Stage 1: after typing delay (~35ms) and before card delay (110ms), Typing lights up while card is still 0
    for (let i = 0; i < 40 && reactionAdds.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(reactionAdds).toEqual(["om_plain_name_heavy"]);
    expect(activeReactions.has("om_plain_name_heavy")).toBe(true);
    expect(cardReplies).toEqual([]);

    // Stage 2: after card delay (~110ms), 1-floor streaming placeholder card pops mid-turn and clears Typing
    for (let i = 0; i < 60 && cardReplies.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(cardReplies).toEqual([{ replyTo: "om_plain_name_heavy", replyInThread: false }]);
    expect(activeReactions.size).toBe(0);
    expect(streamedStatusTexts.some((t) => t.includes("已用 1 个工具"))).toBe(true);

    // Finish turn -> final answer delivered onto that same card
    releaseLongCmd?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(finalizedCards).toHaveLength(1);
    expect(finalizedCards[0]).toContain("Full audit complete: zero data leak detected");
  });

  it("recalls an early-popped deferred lobby placeholder card if the turn still settles [SILENT], and falls back to clean neutral copy if recall fails", async () => {
    const runSilentAfterEscalation = async (recallSucceeds: boolean, suffix: string) => {
      const runnerKey = `test-lobby-recall-${suffix}-${Date.now()}`;
      const workspacePath = join(rootDir, `ws_recall_${suffix}`);
      const sessionsDir = join(workspacePath, "sessions");
      const reposDir = join(workspacePath, "repos");
      await mkdir(sessionsDir, { recursive: true });
      await mkdir(reposDir, { recursive: true });

      let releaseWork: (() => void) | undefined;
      registerRunner(runnerKey, () => ({
        run() {
          const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: `sess_recall_${suffix}`, raw: {} };
            yield {
              type: "tool_use",
              toolName: "run_command",
              toolInput: { CommandLine: "python3 verify_false_positive.py" },
              raw: {},
            };
            await new Promise<void>((r) => {
              releaseWork = r;
            });
            yield { type: "tool_result", raw: { ok: true } };
            const stateDir = join(sessionsDir, `lobby-oc_rec_${suffix}`, ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                suppress_reply: true,
                react_emoji: "OK",
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })();
          return {
            events,
            done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess_recall_${suffix}` }),
            kill: () => {},
          };
        },
      }));

      const deletedMessages: string[] = [];
      const activeReactions = new Set<string>();
      const { client, queue, durableReactions } = makeQueueClient([
        {
          message_id: `om_rec_${suffix}`,
          chat_id: `oc_rec_${suffix}`,
          chat_type: "group",
          sender_id: "ou_user1",
          content: JSON.stringify({ text: "alert maybe false positive, please check" }),
          create_time: String(Date.now()),
        },
      ]);
      client.addProcessingReaction = async (id: string) => {
        activeReactions.add(id);
      };
      client.removeProcessingReaction = async (id: string) => {
        activeReactions.delete(id);
      };
      client.deleteMessage = async (id: string) => {
        deletedMessages.push(id);
        return recallSucceeds;
      };

      const cardReplies: string[] = [];
      const finalizedCards: string[] = [];
      let cardSeq = 0;
      const mockCardKitClient = {
        createCardEntity: async () => ({ cardId: `card_rec_${suffix}_${++cardSeq}` }),
        replyCardEntity: async () => {
          const msgId = `om_card_rec_${suffix}_${cardSeq}`;
          cardReplies.push(msgId);
          return { messageId: msgId };
        },
        updateCardEntity: async (_cardId: string, card: unknown) => {
          finalizedCards.push(JSON.stringify(card));
        },
        streamElementContent: async () => {},
        createElements: async () => {},
        deleteElement: async () => {},
        patchElement: async () => {},
        updateElement: async () => {},
        updateCardSettings: async () => {},
      };

      const { cardRenderer } = makeTrackingCards();
      const store = await SessionStore.load(join(rootDir, `sessions_rec_${suffix}.json`));
      const handler = new BridgeHandler({
        client,
        cardRenderer,
        cardKitClient: mockCardKitClient as never,
        sessionStore: store,
        deferredLobbyTypingDelayMs: 20,
        deferredLobbyCardDelayMs: 45,
        conventions: {
          runtime: "agent_workspace",
          worktreesDir: join(rootDir, `wt_rec_${suffix}`),
          agentWorkspacePath: workspacePath,
          workspaceSessionsDir: sessionsDir,
          workspaceReposPath: reposDir,
          devHostname: "localhost",
          portRangeStart: 3000,
          portRangeEnd: 3100,
          readOnly: false,
        },
        botConfig: {
          id: "team-agent",
          name: "TeamAgent",
          bot_open_id: "ou_bot",
          backend: "antigravity",
          runnerKey,
          runtime: "agent_workspace",
          model: "gemini-4-neon",
          effort: "high",
          response_surface_prototype: {
            enabled: true,
            allowed_chats: [`oc_rec_${suffix}`],
            allowed_threads: [],
            kill_switch: false,
            post_outbound_enabled: true,
            cardkit_streaming_enabled: true,
            allow_agent_mentions: false,
            denied_mention_open_ids: [],
            allowed_mention_open_ids: [],
          },
          group_lobby: {
            chats: [`oc_rec_${suffix}`],
            model: "gemini-4-neon",
            effort: "medium",
            ambient: true,
          },
        },
      });

      const runPromise = handler.run();
      for (let i = 0; i < 60 && cardReplies.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(cardReplies).toHaveLength(1);

      releaseWork?.();
      queue.close();
      await runPromise;
      await handler.whenAllTurnsSettled();

      return { cardReplies, deletedMessages, finalizedCards, durableReactions, activeReactions };
    };

    // Case A: deleteMessage succeeds -> placeholder card is recalled, zero finalize card left, OK reaction preserved!
    const resRecall = await runSilentAfterEscalation(true, "ok");
    expect(resRecall.deletedMessages).toEqual(resRecall.cardReplies);
    expect(resRecall.finalizedCards).toEqual([]);
    expect(resRecall.durableReactions).toEqual([{ messageId: "om_rec_ok", emoji: "OK" }]);
    expect(resRecall.activeReactions.size).toBe(0);

    // Case B: deleteMessage fails -> card cleanly finalized with neutral copy (NEVER raw `[SILENT]` or stuck placeholder!)
    const resFallback = await runSilentAfterEscalation(false, "fallback");
    expect(resFallback.deletedMessages).toEqual(resFallback.cardReplies);
    expect(resFallback.finalizedCards).toHaveLength(1);
    expect(resFallback.finalizedCards[0]).toContain("已核查完毕，当前无需额外处理");
    expect(resFallback.finalizedCards[0]).not.toContain("[SILENT]");
    expect(resFallback.finalizedCards[0]).not.toContain("努力回答中");
    expect(resFallback.activeReactions.size).toBe(0);
  });

  it("promotes an active deferred lobby turn immediately via promoteActiveDeferredLobbyTurn (bare-@ dedup path) and refuses mismatched message ids", async () => {
    const runnerKey = `test-lobby-bare-at-promote-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_bare_promote");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let releaseTurn: (() => void) | undefined;
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((r) => {
      startedResolve = r;
    });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_bare_promote", raw: {} };
          startedResolve?.();
          await new Promise<void>((r) => {
            releaseTurn = r;
          });
          yield { type: "answer_snapshot", text: "Checked and confirmed normal.", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_bare_promote" }),
          kill: () => {},
        };
      },
    }));

    const reactionAdds: string[] = [];
    const activeReactions = new Set<string>();
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_amb_bare_orig",
        chat_id: "oc_bare",
        chat_type: "group",
        sender_id: "ou_user1",
        content: JSON.stringify({ text: "alert spike on service A" }),
        create_time: String(Date.now()),
      },
    ]);
    client.addProcessingReaction = async (id: string) => {
      reactionAdds.push(id);
      activeReactions.add(id);
    };
    client.removeProcessingReaction = async (id: string) => {
      activeReactions.delete(id);
    };

    const { cardRenderer, starts, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_bare_promote.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_bare_promote"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_bare"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await started;

    expect(starts).toEqual([]);
    const bareAtEv: LarkMessageEvent = {
      message_id: "om_bare_at_followup",
      chat_id: "oc_bare",
      chat_type: "group",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "@_user_1" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 20),
    };
    // Mismatched originalMessageId must NOT promote
    expect(handler.promoteActiveDeferredLobbyTurn(bareAtEv, "om_some_other_msg")).toBe(false);
    expect(starts).toEqual([]);

    // Matching originalMessageId immediately pops the 1-floor card mid-turn!
    handler.promoteActiveDeferredLobbyTurn(bareAtEv, "om_amb_bare_orig");
    for (let i = 0; i < 60 && starts.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(starts).toEqual([
      { anchorId: "om_amb_bare_orig", replyInThread: false, threadId: "lobby-oc_bare" },
    ]);
    expect(reactionAdds).toContain("om_amb_bare_orig");
    expect(reactionAdds).toContain("om_bare_at_followup");
    expect(activeReactions.size).toBe(0);

    releaseTurn?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(finalized).toEqual([
      { anchorId: "om_amb_bare_orig", finalText: "Checked and confirmed normal." },
    ]);
  });

  it("surfaces Typing + placeholder card immediately at t=0 for solo 1-human+1-bot groups, and still recalls the card cleanly if the agent answers [SILENT]", async () => {
    const runnerKey = `test-lobby-solo-surface-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_solo_surface");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let callNo = 0;
    let releaseFirst: (() => void) | undefined;
    const firstRunning = new Promise<void>((resolve) => {
      registerRunner(runnerKey, () => ({
        run() {
          callNo += 1;
          const turn = callNo;
          const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_solo_1", raw: {} };
            if (turn === 1) {
              resolve();
              await new Promise<void>((r) => {
                releaseFirst = r;
              });
              yield { type: "answer_snapshot", text: "Solo reply delivered.", raw: {} };
            } else {
              yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
            }
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })();
          return {
            events,
            done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_solo_1" }),
            kill: () => {},
          };
        },
      }));
    });

    const reactionAdds: string[] = [];
    const deletedMessages: string[] = [];
    const recordedEvents: Array<{ appendPath?: string | string[] }> = [];
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_solo_msg_1",
        chat_id: "oc_solo_pod",
        chat_type: "group",
        sender_id: "ou_owner",
        content: JSON.stringify({ text: "What is our status?" }),
        create_time: String(Date.now()),
      },
    ]);
    client.addProcessingReaction = async (id: string) => {
      reactionAdds.push(id);
    };
    client.getChatMemberCounts = async () => ({ userCount: 1, botCount: 1 });
    client.deleteMessage = async (id: string) => {
      deletedMessages.push(id);
      return true;
    };

    const { cardRenderer, starts, finalized } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_solo_surface.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      recordRuntimeEvent: async (patch) => {
        recordedEvents.push({ appendPath: patch.appendPath });
      },
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_solo_surface"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "solo-agent",
        name: "SoloAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        group_lobby: {
          chats: ["oc_solo_pod"],
          model: "gemini-4-neon",
          effort: "medium",
          ambient: true,
        },
      },
    });

    const runPromise = handler.run();
    await firstRunning;

    // Immediately at t=0 (before answer): Typing added and 1-floor card popped!
    expect(reactionAdds).toContain("om_solo_msg_1");
    expect(starts).toEqual([
      { anchorId: "om_solo_msg_1", replyInThread: false, threadId: "lobby-oc_solo_pod" },
    ]);
    releaseFirst?.();
    for (let i = 0; i < 60 && finalized.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Turn 2: unmentioned message where agent intentionally answers [SILENT] -> placeholder card recalled!
    queue.push({
      message_id: "om_solo_msg_2",
      chat_id: "oc_solo_pod",
      chat_type: "group",
      sender_id: "ou_owner",
      content: JSON.stringify({ text: "haha" }),
      create_time: String(Date.now() + 20),
    });
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    expect(finalized).toEqual([
      { anchorId: "om_solo_msg_1", finalText: "Solo reply delivered." },
    ]);
    expect(deletedMessages).toHaveLength(1);
    // Lobby turns never record 任务卡黑洞 noise
    expect(
      recordedEvents.some((e) =>
        Array.isArray(e.appendPath)
          ? e.appendPath.includes("任务卡黑洞")
          : e.appendPath === "任务卡黑洞",
      ),
    ).toBe(false);
  });

  it("renders runtime footer notices for delayed steer wait and subagent liveness heartbeat without polluting final card text", async () => {
    const runnerKey = `test-lobby-runtime-notices-${Date.now()}`;
    const workspacePath = join(rootDir, "ws_runtime_notices");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let releaseSteer: (() => void) | undefined;
    let releaseTurn: (() => void) | undefined;
    let emitSubagent: (() => void) | undefined;
    let emitParentTool: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      registerRunner(runnerKey, () => ({
        run() {
          const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_notices", raw: {} };
            resolve();
            await new Promise<void>((r) => {
              emitSubagent = r;
            });
            yield {
              type: "raw",
              raw: {
                source: "transcript_tail_subagent",
                subagentId: "sub_1",
                bytes: 2048,
                activeSubagents: 2,
                observedAtMs: Date.UTC(2027, 0, 2, 16, 5, 0),
              },
            };
            await new Promise<void>((r) => {
              emitParentTool = r;
            });
            yield { type: "tool_use", toolName: "read_file", toolInput: { Path: "/tmp/a" }, raw: {} };
            yield { type: "tool_result", raw: { ok: true } };
            await new Promise<void>((r) => {
              releaseTurn = r;
            });
            yield { type: "answer_snapshot", text: "Clean final result.", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })();
          return {
            events,
            done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_notices" }),
            kill: () => {},
            steer: async () => {
              await new Promise<void>((r) => {
                releaseSteer = r;
              });
              return { status: "accepted", threadId: "sess_notices", turnId: "step-99" };
            },
          };
        },
      }));
    });

    const footerContents: string[] = [];
    const finalTexts: string[] = [];
    const fakeCardKitClient = {
      async createCardReply() {
        return { cardId: "card_1", messageId: "om_card_1", createTimings: { replyMs: 1, convertMs: 1 } };
      },
      async updateElement(_cardId: string, elementId: string, element: Record<string, unknown>) {
        if (elementId === "footer_md" && typeof element["content"] === "string") {
          footerContents.push(element["content"]);
        }
      },
      async streamElementContent() {},
      async createElements() {},
      async updateCardEntity(_cardId: string, card: Record<string, unknown>) {
        const body = card["body"] as { elements?: Array<{ content?: string }> } | undefined;
        finalTexts.push(body?.elements?.map((e) => e.content ?? "").join("\n") ?? "");
      },
      async updateCardSettings() {},
    };

    const { client, queue } = makeQueueClient([
      {
        message_id: "om_topic_notice_root",
        chat_id: "oc_notice_chat",
        chat_type: "group",
        sender_id: "ou_user1",
        content: JSON.stringify({ text: "@_user_1 run heavy workflow" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
        create_time: String(Date.now()),
      },
    ]);

    const { cardRenderer } = makeTrackingCards();
    const store = await SessionStore.load(join(rootDir, "sessions_runtime_notices.json"));
    const handler = new BridgeHandler({
      client,
      cardRenderer,
      cardKitClient: fakeCardKitClient as never,
      sessionStore: store,
      steerWaitNoticeMs: 15,
      subagentHeartbeatThrottleMs: 10,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt_runtime_notices"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "team-agent",
        name: "TeamAgent",
        bot_open_id: "ou_bot",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        model: "gemini-4-neon",
        effort: "high",
        response_surface_prototype: {
          enabled: true,
          cardkit_streaming_enabled: true,
          post_outbound_enabled: false,
          kill_switch: false,
          allow_agent_mentions: false,
          allowed_chats: [],
          allowed_threads: [],
          denied_mention_open_ids: [],
          allowed_mention_open_ids: [],
        },
      },
    });

    const runPromise = handler.run();
    await started;

    // 1. Subagent heartbeat arrives -> footer shows subagent liveness
    emitSubagent?.();
    for (let i = 0; i < 40 && !footerContents.some((c) => c.includes("后台子任务活跃中")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(footerContents.some((c) => c.includes("后台子任务活跃中（2 个子代理推进中"))).toBe(true);

    // 2. Steer arrives while runner is busy -> after 15ms footer shows pending steer wait notice
    queue.push({
      message_id: "om_steer_wait_1",
      chat_id: "oc_notice_chat",
      chat_type: "group",
      root_id: "om_topic_notice_root",
      thread_id: "omt_notice_1",
      sender_id: "ou_user1",
      content: JSON.stringify({ text: "@_user_1 how is progress?" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
      create_time: String(Date.now() + 20),
    });
    for (let i = 0; i < 50 && !footerContents.some((c) => c.includes("已收到 1 条追聊")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(footerContents.some((c) => c.includes("已收到 1 条追聊，待当前步骤/子任务边界自动并入"))).toBe(true);

    // 3. Steer settles + parent resumes tool_use -> both runtime notices clear cleanly
    releaseSteer?.();
    emitParentTool?.();
    for (let i = 0; i < 40 && !footerContents.some((c) => c === "努力回答中... · 已用 1 个工具"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(footerContents[footerContents.length - 1]).toBe("努力回答中... · 已用 1 个工具");

    releaseTurn?.();
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    // Final card has zero runtime footer residue
    expect(finalTexts.join("\n")).toContain("Clean final result.");
    expect(finalTexts.join("\n")).not.toContain("已收到 1 条追聊");
    expect(finalTexts.join("\n")).not.toContain("后台子任务活跃中");
  });
});
