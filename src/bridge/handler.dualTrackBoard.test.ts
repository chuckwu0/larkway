import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRunner, type AgentStreamEvent } from "../agent/runner.js";
import { SessionStore } from "../claude/sessionStore.js";
import type { CardHandle, CardRenderer } from "../lark/card.js";
import type {
  OutboundAnnouncementBoardClient,
  StructuredAnnouncementBoardPayload,
} from "../lark/channelAnnouncementClient.js";
import { synthesizeCardActionEvent } from "../lark/channelClient.js";
import type { OutboundPostClient } from "../lark/outboundPostClient.js";
import type { InboundClient, LarkMessageEvent } from "../lark/transport.js";
import { AsyncQueue } from "../lark/transport.js";
import type { TaskHandleDeclarationPatch } from "../tasklist/types.js";
import { AnnouncementBoardManager, resolveStatusBoardPolicy } from "./announcementBoard.js";
import { BridgeHandler, type DecisionFileRecord } from "./handler.js";
import { resolveLobbyPatrolHealthPath } from "./patrolCheckin.js";
import { QUESTION_FORM_SKIP_CONTRACT_LINE, QUESTION_FORM_SKIP_VALUE } from "./questionForm.js";
import { cancelWakesForThread } from "../schedule/scheduler.js";

describe("BridgeHandler — Dual-Track Group Governance (Non-proactive vs Proactive Native Group Announcement Board)", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-dual-track-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeQueueClient(initial: LarkMessageEvent[]) {
    const q = new AsyncQueue<LarkMessageEvent>();
    for (const ev of initial) q.push(ev);
    const client: InboundClient = {
      async *events() {
        while (true) {
          const next = await q.next();
          if (next.done) return;
          yield next.value;
        }
      },
      addProcessingReaction: async () => {},
      removeProcessingReaction: async () => {},
      addMessageReaction: async () => {},
      enqueueSyntheticEvent: (ev) => q.push(ev),
      acknowledgeMessage: () => {},
      markHandled: () => {},
      markUnhandled: () => {},
      close: async () => q.close(),
    };
    return { client, queue: q };
  }

  function makeTrackingCardRenderer() {
    const liveProgressSnapshots: string[] = [];
    const finalizedCards: Array<{
      anchorId: string;
      finalText: string;
      titleOverride?: string;
      colorOverride?: string;
    }> = [];
    let count = 0;
    const cardRenderer = {
      start: async (anchorId: string): Promise<CardHandle> => {
        count += 1;
        return {
          messageId: `om_reply_card_${count}`,
          handle: (ev: AgentStreamEvent) => {
            if (ev.type === "progress_snapshot") {
              liveProgressSnapshots.push(ev.text);
            }
          },
          finalize: async (opts) => {
            finalizedCards.push({
              anchorId,
              finalText: opts.finalText ?? "",
              titleOverride: opts.titleOverride,
              colorOverride: opts.colorOverride,
            });
          },
        };
      },
      handleFor: (messageId: string): CardHandle => ({
        messageId,
        handle: () => {},
        finalize: async () => {},
      }),
    } as unknown as CardRenderer;
    return { cardRenderer, liveProgressSnapshots, finalizedCards };
  }

  it("Track A (non-proactive ordinary group): 0 group announcement writes and 0 main-chat posts on suspended; routes blocking_reason via claimed task_handle", async () => {
    const runnerKey = `test-track-a-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-a");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_ordinary_1", raw: {} };
          const stateDir = join(sessionsDir, "om_ord_root", ".larkway");
          await mkdir(stateDir, { recursive: true });
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              lifecycle: "suspended",
              title: "活动落地页归属确认",
              waiting_on: "ou_requester001",
              blocking_reason: "请确认本次活动页归属 marketing 还是 growth 包？",
              last_message: "检测到两个同名路由目录，请确认归属包后我继续提交 MR。",
              updated_at: new Date().toISOString(),
            }),
            "utf8",
          );
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_ordinary_1" }),
          kill: () => {},
        };
      },
    }));

    const ev: LarkMessageEvent = {
      message_id: "om_ord_root",
      chat_id: "oc_large_dept_group",
      chat_type: "group",
      sender_id: "ou_requester001",
      content: JSON.stringify({ text: "帮我改一下活动页按钮文案" }),
      create_time: String(Date.now()),
    };
    const { client, queue } = makeQueueClient([ev]);
    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const store = await SessionStore.load(join(rootDir, "sessions-a.json"));

    const announcementWrites: string[] = [];
    const mainChatPosts: string[] = [];
    const taskDeclarations: TaskHandleDeclarationPatch[] = [];

    const annClient: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async (chatId) => {
        announcementWrites.push(`meta:${chatId}`);
        return { announcementType: "docx", revisionId: 1 };
      },
      replaceManagedAnnouncementBoard: async (chatId) => {
        announcementWrites.push(`replace:${chatId}`);
      },
    };
    const postClient: OutboundPostClient = {
      createPost: async (_chatId, content) => {
        mainChatPosts.push(content);
        return { messageId: "om_post_unexpected" };
      },
      createPostReply: async () => ({ messageId: "om_reply_unused" }),
      updatePost: async (id) => ({ messageId: id }),
    };

    const statusBoard = new AnnouncementBoardManager({
      botId: "bot-a",
      sessionStore: store,
      client: annClient,
      resolveLobbyDir: (chatId) => join(sessionsDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) =>
        resolveStatusBoardPolicy(true, chatId === "oc_proactive_only"),
      throttleMs: 0,
    });

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      statusBoard,
      sessionStore: store,
      taskHandleClaimedLookup: (tid) => tid === "om_ord_root",
      taskHandleDeclare: async (patch) => {
        taskDeclarations.push(patch);
      },
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-a"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-a",
        name: "BotA",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: {
          chats: ["oc_proactive_only"],
          ambient: true,
        },
      },
    });

    setTimeout(() => queue.close(), 60);
    await handler.run();
    await handler.whenAllTurnsSettled();

    expect(announcementWrites).toHaveLength(0);
    expect(mainChatPosts).toHaveLength(0);

    expect(finalizedCards).toHaveLength(1);
    expect(finalizedCards[0]?.titleOverride).toBe("⏸ 等待确认");
    expect(finalizedCards[0]?.colorOverride).toBe("neutral");

    expect(taskDeclarations).toHaveLength(1);
    expect(taskDeclarations[0]?.blocked).toBe(
      "请确认本次活动页归属 marketing 还是 growth 包？",
    );
  });

  it("Track B (proactive Mission Pod): streams plan steps (hidden on finalize), updates native Group Announcement inline board, escalates suspended once with omt_* link, and transitions to closed on reply", async () => {
    const runnerKey = `test-track-b-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-b");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let turnCount = 0;
    let queueRef: AsyncQueue<LarkMessageEvent> | undefined;

    const userApprovalReply: LarkMessageEvent = {
      message_id: "om_topic_reply_2",
      root_id: "om_pod_topic_1",
      thread_id: "omt_pod_real_1",
      chat_id: "oc_mission_pod",
      chat_type: "group",
      sender_id: "ou_owner99998888",
      content: JSON.stringify({ text: "确认切到灰度封禁模式并归档" }),
      create_time: String(Date.now() + 50),
    };

    registerRunner(runnerKey, () => ({
      run() {
        turnCount += 1;
        const thisTurn = turnCount;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_pod_topic_1", raw: {} };
          const stateDir = join(sessionsDir, "om_pod_topic_1", ".larkway");
          await mkdir(stateDir, { recursive: true });

          if (thisTurn === 1) {
            yield {
              type: "tool_use",
              toolName: "update_steps",
              toolInput: {
                steps: [
                  { title: "核对异常请求特征", status: "done" },
                  { title: "生成 WAF 拦截规则", status: "in_progress" },
                  { title: "等待负责人确认上线", status: "pending" },
                ],
              },
              raw: {},
            };
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                lifecycle: "suspended",
                title: "高频爬虫 WAF 封禁审批",
                waiting_on: "ou_owner99998888",
                blocking_reason: "确认对 /api/search 启用单 IP 60 req/min 封禁规则？",
                last_message: "已完成特征核验，请 @负责人(ou_owner99998888) 确认是否上线封禁规则。",
                updated_at: new Date(Date.now() + 10).toISOString(),
              }),
              "utf8",
            );
          } else {
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                lifecycle: "closed",
                last_message: "封禁规则已上线并验证恢复正常，本话题结案。",
                updated_at: new Date(Date.now() + 1000).toISOString(),
              }),
              "utf8",
            );
            setTimeout(() => queueRef?.close(), 30);
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_pod_topic_1" }),
          kill: () => {},
        };
      },
    }));

    const initialTopicEv: LarkMessageEvent = {
      message_id: "om_pod_topic_1",
      thread_id: "omt_pod_real_1",
      root_id: "om_pod_topic_1",
      chat_id: "oc_mission_pod",
      chat_type: "group",
      sender_id: "ou_sec_eng",
      content: JSON.stringify({ text: "排查 /api/search 异常高频请求" }),
      create_time: String(Date.now()),
    };

    const { client, queue } = makeQueueClient([initialTopicEv]);
    queueRef = queue;
    const { cardRenderer, liveProgressSnapshots, finalizedCards } = makeTrackingCardRenderer();
    const store = await SessionStore.load(join(rootDir, "sessions-b.json"));

    let metaCalls = 0;
    const announcementSnapshots: string[] = [];
    const mainChatPosts: string[] = [];
    let pushedApproval = false;

    const annClient: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async () => {
        metaCalls += 1;
        return { announcementType: "docx", revisionId: 2 };
      },
      replaceManagedAnnouncementBoard: async (
        _chatId,
        payload: StructuredAnnouncementBoardPayload,
      ) => {
        const json = JSON.stringify(payload);
        announcementSnapshots.push(json);
        if (!pushedApproval && json.includes("待拍板") && turnCount === 1) {
          pushedApproval = true;
          setTimeout(() => queueRef?.push(userApprovalReply), 15);
        }
      },
    };
    const postClient: OutboundPostClient = {
      createPost: async (_chatId, content) => {
        mainChatPosts.push(content);
        return { messageId: `om_main_post_${mainChatPosts.length}` };
      },
      createPostReply: async () => ({ messageId: "om_reply_unused" }),
      updatePost: async (id) => ({ messageId: id }),
    };

    const statusBoard = new AnnouncementBoardManager({
      botId: "bot-pod",
      botName: "PodAgent",
      botDescription: "负责接口流量分析与 WAF 规则治理；高风险变更必先确认",
      sessionStore: store,
      client: annClient,
      resolveLobbyDir: (chatId) => join(sessionsDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) =>
        resolveStatusBoardPolicy(true, chatId === "oc_mission_pod"),
      getChatSchedules: () => [
        {
          cron: "*/15 * * * *",
          prompt: "检查网关异常请求",
          note: "网关流量静默巡检",
          enabled: true,
        },
      ],
      throttleMs: 0,
    });

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      statusBoard,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-b"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-pod",
        name: "PodAgent",
        backend: "antigravity",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: {
          chats: ["oc_mission_pod"],
          ambient: true,
          status_board: true,
        },
      },
    });

    await handler.run();
    await handler.whenAllTurnsSettled();

    // 1. Live in-progress snapshot rendered compact checklist; finalized card hides it & sanitizes @负责人(ou_...)
    expect(liveProgressSnapshots.some((s) => s.includes("▶ **生成 WAF 拦截规则**"))).toBe(true);
    expect(finalizedCards).toHaveLength(2);
    expect(finalizedCards[0]?.titleOverride).toBe("⏸ 等待确认");
    expect(finalizedCards[0]?.finalText).not.toContain("生成 WAF 拦截规则");
    expect(finalizedCards[0]?.finalText).toContain("@负责人");
    expect(finalizedCards[0]?.finalText).not.toContain("ou_owner99998888");

    // 2. Proactive main-chat escalation posted ONCE with real at tag + omt_pod_real_1 deep link
    expect(mainChatPosts).toHaveLength(1);
    expect(mainChatPosts[0]).toContain("高频爬虫 WAF 封禁审批");
    expect(mainChatPosts[0]).toContain("ou_owner99998888");
    expect(mainChatPosts[0]).toContain("omt_pod_real_1");

    // 3. Native Group Announcement updated silently across processing -> suspended -> closed!
    expect(metaCalls).toBe(1);
    expect(
      announcementSnapshots.some(
        (s) =>
          s.includes("待拍板") &&
          s.includes("去拍板 ↗") &&
          s.includes("高频爬虫 WAF 封禁审批"),
      ),
    ).toBe(true);
    const finalAnnJson = announcementSnapshots[announcementSnapshots.length - 1]!;
    expect(finalAnnJson).toContain('"spotlights":[]');
    expect(finalAnnJson).toContain("负责接口流量分析与 WAF 规则治理");
    expect(finalAnnJson).toContain("网关流量静默巡检");
    expect(finalAnnJson).toContain("每 15 分钟");
    expect(finalAnnJson).toContain("已完成");
    expect(finalAnnJson).toContain("高频爬虫 WAF 封禁审批");
    expect(store.get("om_pod_topic_1", "bot-pod")?.lifecycle).toBe("closed");
  });

  it("lifecycle bugfix: converges 1-turn dispatched topics (both progress-only in_progress and no-state) and multi-turn continuations cleanly to closed and cancels pending wakes", async () => {
    const runnerKey = `test-lifecycle-fix-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-lc");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    const wakesDir = join(rootDir, "wakes-lc");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    await mkdir(wakesDir, { recursive: true });

    // Pending wake bound to om_topic_progress should be withdrawn once closed
    await writeFile(
      join(wakesDir, "wake-bound.json"),
      JSON.stringify({
        at: new Date(Date.now() + 60_000).toISOString(),
        prompt: "检查进度",
        chat_id: "oc_pod_lc",
        thread_id: "om_topic_progress",
      }),
      "utf8",
    );
    await writeFile(
      join(wakesDir, "wake-other.json"),
      JSON.stringify({
        at: new Date(Date.now() + 60_000).toISOString(),
        prompt: "其他话题提醒",
        chat_id: "oc_pod_lc",
        thread_id: "om_other_topic",
      }),
      "utf8",
    );

    const lifecyclesObservedDuringTurn2: Array<string | undefined> = [];
    let storeRef!: SessionStore;
    let topic2Turns = 0;

    registerRunner(runnerKey, () => ({
      run(opts) {
        const tid = opts.threadId ?? "";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: `sess_${tid}`, raw: {} };
          if (tid === "om_topic_progress") {
            // Simulates real production bug: agent writes card_progress with status:"in_progress"
            // mid-turn, then outputs final answer without rewriting state.json.
            const stateDir = join(sessionsDir, tid, ".larkway");
            await mkdir(stateDir, { recursive: true });
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "in_progress",
                card_progress: {
                  message_id: "om_topic_progress",
                  text: "正在检查慢查询索引…",
                },
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "慢查询根因已定位并修复完成。", raw: {} };
          } else if (tid === "om_topic_plain") {
            topic2Turns += 1;
            if (topic2Turns === 2) {
              // Turn 2 should have persisted lifecycle="processing" at turn start
              lifecyclesObservedDuringTurn2.push(storeRef.get(tid, "bot-lc")?.lifecycle);
            }
            yield { type: "answer_snapshot", text: `第 ${topic2Turns} 轮纯文字回复完成。`, raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess_${tid}` }),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-lc.json"));
    storeRef = store;
    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const closedTopics: string[] = [];
    const humanActivities: Array<{ chatId: string; threadId?: string }> = [];
    const boardSnapshots: string[] = [];

    const statusBoard = new AnnouncementBoardManager({
      botId: "bot-lc",
      sessionStore: store,
      client: {
        getAnnouncementMeta: async () => ({ announcementType: "docx", revisionId: 1 }),
        replaceManagedAnnouncementBoard: async (_chatId, payload) => {
          boardSnapshots.push(JSON.stringify(payload));
        },
      },
      resolveLobbyDir: (chatId) => join(sessionsDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) => resolveStatusBoardPolicy(true, chatId === "oc_pod_lc"),
      throttleMs: 0,
    });

    const { client, queue } = makeQueueClient([
      {
        message_id: "om_topic_progress",
        chat_id: "oc_pod_lc",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_human_1",
        content: JSON.stringify({ text: "排查数据库慢查询" }),
        create_time: String(Date.now()),
      },
      {
        message_id: "om_topic_plain",
        chat_id: "oc_pod_lc",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_human_1",
        content: JSON.stringify({ text: "核对缓存 TTL 配置" }),
        create_time: String(Date.now() + 10),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      statusBoard,
      sessionStore: store,
      onHumanActivity: (chatId, threadId) => {
        humanActivities.push({ chatId, threadId });
      },
      onTopicClosed: async (tid) => {
        closedTopics.push(tid);
        return cancelWakesForThread(wakesDir, tid);
      },
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-lc"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-lc",
        name: "LifecycleBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: { chats: ["oc_pod_lc"], ambient: true, status_board: true },
      },
    });

    const runPromise = handler.run();
    for (let i = 0; i < 100 && finalizedCards.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Turn 1 of om_topic_plain already converged cleanly to lifecycle="closed"
    expect(store.get("om_topic_plain", "bot-lc")?.lifecycle).toBe("closed");

    // Now send sequential Turn 2 in-topic reply to verify closed -> processing -> closed transition
    queue.push({
      message_id: "om_topic_plain_reply2",
      root_id: "om_topic_plain",
      thread_id: "omt_plain_1",
      chat_id: "oc_pod_lc",
      chat_type: "group",
      sender_id: "ou_human_1",
      content: JSON.stringify({ text: "再补看一下 Redis 淘汰策略" }),
      create_time: String(Date.now() + 20),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    // Both topics converged cleanly to lifecycle="closed" (NOT undefined or stuck in processing)
    expect(store.get("om_topic_progress", "bot-lc")?.lifecycle).toBe("closed");
    expect(store.get("om_topic_plain", "bot-lc")?.lifecycle).toBe("closed");
    // Turn 2 persisted lifecycle="processing" at turn start before converging back to closed
    expect(lifecyclesObservedDuringTurn2).toEqual(["processing"]);
    // Progress-only card_progress turn did NOT show false ⏳ 进行中 title
    const progressFinal = finalizedCards.find((c) => c.finalText.includes("慢查询根因已定位"));
    expect(progressFinal?.titleOverride).toBeUndefined();
    // Pending wake bound to closed topic was removed while unrelated wake stayed intact
    expect(closedTopics).toContain("om_topic_progress");
    await expect(readFile(join(wakesDir, "wake-bound.json"), "utf8")).rejects.toThrow();
    await expect(readFile(join(wakesDir, "wake-other.json"), "utf8")).resolves.toContain("om_other_topic");
    // Human activity hook fired for real human in-topic reply (NOT synthetic topic_dispatch)
    expect(humanActivities).toEqual([
      { chatId: "oc_pod_lc", threadId: "om_topic_plain" },
    ]);
    // Announcement board moved topics to 已完成
    expect(boardSnapshots[boardSnapshots.length - 1]).toContain("已完成");
  });

  it("wires multi-question form end-to-end: persists decision.json, rejects empty/missing-required without consuming token, consumes on valid submit, and blocks replay", async () => {
    const runnerKey = `test-qform-e2e-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-qf");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    const promptsSeen: string[] = [];
    let turnNum = 0;
    let queueRef!: AsyncQueue<LarkMessageEvent>;

    registerRunner(runnerKey, () => ({
      run(opts) {
        turnNum += 1;
        promptsSeen.push(opts.prompt);
        const thisTurn = turnNum;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_qf_1", raw: {} };
          const stateDir = join(sessionsDir, "om_qf_root", ".larkway");
          await mkdir(stateDir, { recursive: true });
          if (thisTurn === 1) {
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "ready",
                title: "灰度发布参数确认",
                last_message: "请确认以下发布参数后我立刻执行：",
                choice_prompt: "选择完成后点击提交确认",
                questions: [
                  {
                    id: "env",
                    prompt: "目标环境",
                    allow_skip: false,
                    options: [
                      { label: "测试环境", value: "staging", recommended: true },
                      { label: "生产环境", value: "prod" },
                    ],
                  },
                  {
                    id: "notify",
                    prompt: "是否发全员通知",
                    allow_skip: true,
                    options: [{ label: "是" }, { label: "否" }],
                  },
                ],
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
          } else {
            yield { type: "answer_snapshot", text: "已按确认表单完成测试环境发布。", raw: {} };
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_qf_1" }),
          kill: () => {},
        };
      },
    }));

    const finalizedPayloads: Array<Record<string, unknown>> = [];
    const postReceipts: string[] = [];
    const cardRenderer = {
      start: async (): Promise<CardHandle> => ({
        messageId: "om_qf_card_1",
        handle: () => {},
        finalize: async (opts) => {
          finalizedPayloads.push(opts as unknown as Record<string, unknown>);
        },
      }),
      handleFor: (messageId: string): CardHandle => ({
        messageId,
        handle: () => {},
        finalize: async () => {},
      }),
    } as unknown as CardRenderer;

    const postClient: OutboundPostClient = {
      createPost: async () => ({ messageId: "om_main_post" }),
      createPostReply: async (_anchor, content) => {
        postReceipts.push(content);
        return { messageId: `om_receipt_${postReceipts.length}` };
      },
      updatePost: async (id) => ({ messageId: id }),
    };

    const store = await SessionStore.load(join(rootDir, "sessions-qf.json"));
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_qf_root",
        chat_id: "oc_qf_group",
        chat_type: "group",
        sender_id: "ou_operator_1",
        content: JSON.stringify({ text: "帮我准备发布" }),
        create_time: String(Date.now()),
      },
    ]);
    queueRef = queue;

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-qf"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-qf",
        name: "DeployBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
      },
    });

    const runPromise = handler.run();
    for (let i = 0; i < 100 && finalizedPayloads.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(finalizedPayloads).toHaveLength(1);
    expect(finalizedPayloads[0]?.["titleOverride"]).toBe("⏸ 等待确认");
    expect(finalizedPayloads[0]?.["questionForm"]).toBeDefined();
    expect(store.get("om_qf_root", "bot-qf")?.lifecycle).toBe("suspended");

    const decisionPath = join(sessionsDir, "om_qf_root", ".larkway", "decision.json");
    const persistedDecision = JSON.parse(await readFile(decisionPath, "utf8")) as DecisionFileRecord;
    expect(persistedDecision.kind).toBe("question_form");
    expect(persistedDecision.version).toMatch(/^[0-9a-f]{24}$/);
    const token = persistedDecision.version!;

    // 1) Empty submit → rejected with toast, token NOT consumed, still only 1 runner turn
    const emptyClick = synthesizeCardActionEvent(
      {
        messageId: "om_qf_card_1",
        chatId: "oc_qf_group",
        operator: { openId: "ou_operator_1" },
        action: {
          tag: "button",
          value: { kind: "question_form", token, larkway_thread_id: "om_qf_root" },
          form_value: {},
        },
      },
      new Map(),
    )!;
    queueRef.push(emptyClick);
    for (let i = 0; i < 100 && postReceipts.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(postReceipts[0]).toContain("请至少选择一项或填写补充说明");
    expect(turnNum).toBe(1);
    const afterEmpty = JSON.parse(await readFile(decisionPath, "utf8")) as DecisionFileRecord;
    expect(afterEmpty.version).toBe(token);

    // 2) Missing required question (env) → rejected, token still NOT consumed
    const missingReqClick = synthesizeCardActionEvent(
      {
        messageId: "om_qf_card_1",
        chatId: "oc_qf_group",
        operator: { openId: "ou_operator_1" },
        action: {
          tag: "button",
          value: { kind: "question_form", token, larkway_thread_id: "om_qf_root" },
          form_value: { q_notify: "否" },
        },
      },
      new Map(),
    )!;
    queueRef.push(missingReqClick);
    for (let i = 0; i < 100 && postReceipts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(postReceipts[1]).toContain("请先完成必选项");
    expect(turnNum).toBe(1);

    // 3) Valid submission (Q1 answered, Q2 explicitly skipped, extra note entered)
    const validClick = synthesizeCardActionEvent(
      {
        messageId: "om_qf_card_1",
        chatId: "oc_qf_group",
        operator: { openId: "ou_operator_1" },
        action: {
          tag: "button",
          value: { kind: "question_form", token, larkway_thread_id: "om_qf_root" },
          form_value: {
            q_env: "staging",
            q_notify: QUESTION_FORM_SKIP_VALUE,
            extra_note: "发完顺手看一眼日志",
          },
        },
      },
      new Map(),
    )!;
    queueRef.push(validClick);
    for (let i = 0; i < 100 && (finalizedPayloads.length < 2 || postReceipts.length < 3); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(turnNum).toBe(2);
    expect(promptsSeen[1]).toContain("- [env] 目标环境：测试环境 (value: staging)");
    expect(promptsSeen[1]).toContain("- [notify] 是否发全员通知");
    expect(promptsSeen[1]).toContain(QUESTION_FORM_SKIP_CONTRACT_LINE);
    expect(promptsSeen[1]).toContain("发完顺手看一眼日志");
    expect(store.get("om_qf_root", "bot-qf")?.lifecycle).toBe("closed");

    // Plain-text confirmation summary receipt posted in-thread with zero raw markdown markers
    expect(postReceipts[2]).toContain("✅ 已提交确认");
    expect(postReceipts[2]).toContain("• 目标环境：测试环境");
    expect(postReceipts[2]).toContain("• 是否发全员通知：已跳过");
    expect(postReceipts[2]).toContain("• 补充说明：发完顺手看一眼日志");
    expect(postReceipts[2]).not.toContain("**");
    expect(postReceipts[2]).not.toContain("_已跳过_");

    // 4) Replay of consumed token → rejected, zero extra turns
    queueRef.push(validClick);
    for (let i = 0; i < 100 && postReceipts.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(postReceipts[3]).toContain("已提交或已失效");
    expect(turnNum).toBe(2);

    // 5) Corrupt/truncated decision.json → gracefully rejected as expired (never misleading steering error)
    await writeFile(decisionPath, "{truncated-json", "utf8");
    queueRef.push(validClick);
    for (let i = 0; i < 100 && postReceipts.length < 5; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(postReceipts[4]).toContain("已提交或已失效");
    expect(postReceipts[4]).not.toContain("尚未确认送达");
    expect(turnNum).toBe(2);

    queueRef.close();
    await runPromise;
    await handler.whenAllTurnsSettled();
  });

  it("wires failureTaxonomy (context_overflow preserves session without silent wipe, redacts secrets/flags) and UnconfirmedCleanupGuard (/stop clears lock)", async () => {
    const runnerKey = `test-fail-tax-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-ft");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let runIdx = 0;
    let queueRef!: AsyncQueue<LarkMessageEvent>;
    const neverExit = new Promise<void>(() => {});

    registerRunner(runnerKey, () => ({
      run() {
        runIdx += 1;
        if (runIdx === 1) {
          // Turn 1 throws context_overflow with raw secret & CLI flags
          return {
            events: (async function* (): AsyncGenerator<AgentStreamEvent> {
              yield { type: "system_init", sessionId: "sess_keep_me", raw: {} };
            })(),
            done: Promise.reject(
              new Error("HTTP 413 context_length_exceeded Bearer sk-secret1234567890 --api-key=secret /Users/dev/priv"),
            ),
            kill: () => {},
          };
        }
        if (runIdx === 2) {
          // Turn 2 exits done but processExited never resolves → locks cleanupGuard
          return {
            pid: 42424,
            processExited: neverExit,
            events: (async function* (): AsyncGenerator<AgentStreamEvent> {
              yield { type: "system_init", sessionId: "sess_lock_1", raw: {} };
              yield { type: "answer_snapshot", text: "partial done", raw: {} };
            })(),
            done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_lock_1" }),
            kill: () => {},
          };
        }
        return {
          processExited: Promise.resolve(),
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_lock_1", raw: {} };
            yield { type: "answer_snapshot", text: "已恢复正常执行。", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_lock_1" }),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-ft.json"));
    // Pre-seed session for context_overflow topic so we verify history is NOT silently wiped
    await store.put({
      threadId: "om_overflow_topic",
      sessionId: "sess_keep_me",
      botId: "bot-ft",
      createdTs: Date.now() - 10_000,
      lastActiveTs: Date.now() - 5_000,
      senderOpenId: "ou_u1",
      workspacePath,
      backend: "claude",
      chatId: "oc_ft",
      chatType: "group",
    });

    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const { client, queue } = makeQueueClient([]);
    queueRef = queue;

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-ft"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-ft",
        name: "TaxBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
      },
    });

    const runPromise = handler.run();

    // 1) context_overflow failure: safe redacted card + native session preserved (not wiped!)
    queueRef.push({
      message_id: "om_ovf_2",
      root_id: "om_overflow_topic",
      chat_id: "oc_ft",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "继续分析" }),
      create_time: String(Date.now()),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(finalizedCards[0]?.finalText).toContain("context_overflow");
    expect(finalizedCards[0]?.finalText).toContain("另开新话题");
    expect(finalizedCards[0]?.finalText).not.toContain("sk-secret1234567890");
    expect(finalizedCards[0]?.finalText).not.toContain("--api-key");
    expect(finalizedCards[0]?.finalText).not.toContain("/Users/dev/priv");
    expect(store.get("om_overflow_topic", "bot-ft")?.sessionId).toBe("sess_keep_me");

    // 2) Unconfirmed process exit locks subsequent turn with cleanup_blocked; /stop clears it
    queueRef.push({
      message_id: "om_lock_topic",
      chat_id: "oc_ft",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "第一轮" }),
      create_time: String(Date.now() + 10),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    queueRef.push({
      message_id: "om_lock_reply_blocked",
      root_id: "om_lock_topic",
      chat_id: "oc_ft",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "第二轮应被拦截" }),
      create_time: String(Date.now() + 20),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runIdx).toBe(2); // blocked before spawning runner!
    expect(finalizedCards[2]?.finalText).toContain("cleanup_blocked");

    // Explicit user /stop clears stale unconfirmed cleanup lock, allowing the next retry
    queueRef.push({
      message_id: "om_lock_stop",
      root_id: "om_lock_topic",
      chat_id: "oc_ft",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "/stop" }),
      create_time: String(Date.now() + 30),
    });
    await new Promise((r) => setTimeout(r, 20));
    queueRef.push({
      message_id: "om_lock_retry_ok",
      root_id: "om_lock_topic",
      chat_id: "oc_ft",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "重新执行" }),
      create_time: String(Date.now() + 40),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runIdx).toBe(3);
    expect(finalizedCards[3]?.finalText).toContain("已恢复正常执行");

    queueRef.close();
    await runPromise;
    await handler.whenAllTurnsSettled();
  });

  it("silent_triage with patrol_note records atomic patrol-health.json check-in and refreshes Area 4 with 0 group messages", async () => {
    const runnerKey = `test-silent-patrol-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-sp");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    registerRunner(runnerKey, () => ({
      run() {
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_sp_1", raw: {} };
          const stateDir = join(sessionsDir, "lobby-oc_sp_pod", ".larkway");
          await mkdir(stateDir, { recursive: true });
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              suppress_reply: true,
              patrol_note: "所有核心服务响应正常，0 异常告警",
              updated_at: new Date(Date.now() + 1_000).toISOString(),
            }),
            "utf8",
          );
          yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_sp_1" }),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-sp.json"));
    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const mainPosts: string[] = [];
    const boardSnapshots: string[] = [];

    const postClient: OutboundPostClient = {
      createPost: async (_c, content) => {
        mainPosts.push(content);
        return { messageId: "om_unexpected" };
      },
      createPostReply: async () => ({ messageId: "om_unused" }),
      updatePost: async (id) => ({ messageId: id }),
    };

    const statusBoard = new AnnouncementBoardManager({
      botId: "bot-sp",
      sessionStore: store,
      client: {
        getAnnouncementMeta: async () => ({ announcementType: "docx", revisionId: 1 }),
        replaceManagedAnnouncementBoard: async (_chatId, payload) => {
          boardSnapshots.push(JSON.stringify(payload));
        },
      },
      resolveLobbyDir: (chatId) => join(sessionsDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) => resolveStatusBoardPolicy(true, chatId === "oc_sp_pod"),
      throttleMs: 0,
    });

    const { client, queue } = makeQueueClient([
      {
        message_id: "synthetic-wake-sp-1",
        chat_id: "oc_sp_pod",
        chat_type: "group",
        larkway_trigger_type: "schedule",
        larkway_silent_triage: true,
        sender_id: "larkway-schedule",
        content: JSON.stringify({ text: "巡检核心接口状态" }),
        create_time: String(Date.now()),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      statusBoard,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-sp"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-sp",
        name: "PatrolBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: { chats: ["oc_sp_pod"], ambient: true, status_board: true },
      },
    });

    setTimeout(() => queue.close(), 100);
    await handler.run();
    await handler.whenAllTurnsSettled();
    await statusBoard.drainAll();

    expect(finalizedCards).toHaveLength(0);
    expect(mainPosts).toHaveLength(0);

    const patrolPath = resolveLobbyPatrolHealthPath(sessionsDir, "oc_sp_pod");
    const patrolJson = JSON.parse(await readFile(patrolPath, "utf8")) as {
      summary?: string;
      silentFilteredCount?: number;
      jobs?: Array<{ name?: string; detail?: string; ok?: boolean }>;
    };
    expect(patrolJson.summary).toBe("所有核心服务响应正常，0 异常告警");
    expect(patrolJson.silentFilteredCount).toBe(1);
    expect(patrolJson.jobs?.[0]?.detail).toContain("所有核心服务响应正常，0 异常告警");

    expect(boardSnapshots.length).toBeGreaterThanOrEqual(1);
    const latestBoard = boardSnapshots[boardSnapshots.length - 1]!;
    expect(latestBoard).toContain("所有核心服务响应正常，0 异常告警");
  });

  it("reverts turn-start processing lifecycle on exception and settles the topic back into suspended spotlight", async () => {
    const runnerKey = `test-revert-proc-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-rev");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let storeRef!: SessionStore;
    let lifecycleDuringRun: string | undefined;

    registerRunner(runnerKey, () => ({
      run() {
        lifecycleDuringRun = storeRef.get("om_rev_topic", "bot-rev")?.lifecycle;
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_rev_1", raw: {} };
          })(),
          done: Promise.reject(new Error("HTTP 413 context_length_exceeded")),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-rev.json"));
    storeRef = store;
    await store.put({
      threadId: "om_rev_topic",
      sessionId: "sess_rev_1",
      botId: "bot-rev",
      createdTs: Date.now() - 10_000,
      lastActiveTs: Date.now() - 5_000,
      senderOpenId: "ou_u1",
      workspacePath,
      backend: "claude",
      chatId: "oc_rev_pod",
      chatType: "group",
      title: "生产变更待拍板",
      lifecycle: "suspended",
      blockingReason: "请确认是否放行",
    });

    const boardSnapshots: string[] = [];
    const statusBoard = new AnnouncementBoardManager({
      botId: "bot-rev",
      sessionStore: store,
      client: {
        getAnnouncementMeta: async () => ({ announcementType: "docx", revisionId: 1 }),
        replaceManagedAnnouncementBoard: async (_chatId, payload) => {
          boardSnapshots.push(JSON.stringify(payload));
        },
      },
      resolveLobbyDir: (chatId) => join(sessionsDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) => resolveStatusBoardPolicy(true, chatId === "oc_rev_pod"),
      throttleMs: 0,
    });

    const { cardRenderer } = makeTrackingCardRenderer();
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_rev_reply_2",
        root_id: "om_rev_topic",
        chat_id: "oc_rev_pod",
        chat_type: "group",
        sender_id: "ou_u1",
        content: JSON.stringify({ text: "继续分析细节" }),
        create_time: String(Date.now()),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      statusBoard,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-rev"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-rev",
        name: "RevBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: { chats: ["oc_rev_pod"], ambient: true, status_board: true },
      },
    });

    setTimeout(() => queue.close(), 120);
    await handler.run();
    await handler.whenAllTurnsSettled();
    await statusBoard.drainAll();

    // During turn execution it transitioned to processing, then on exception reverted cleanly to suspended
    expect(lifecycleDuringRun).toBe("processing");
    expect(store.get("om_rev_topic", "bot-rev")?.lifecycle).toBe("suspended");
    expect(store.get("om_rev_topic", "bot-rev")?.sessionId).toBe("sess_rev_1");
    // Final board refresh shows topic back in 待拍板 spotlight (NOT stuck in 进行中)
    const lastBoard = boardSnapshots[boardSnapshots.length - 1]!;
    expect(lastBoard).toContain("待拍板");
    expect(lastBoard).toContain("生产变更待拍板");
  });

  it("scopes UnconfirmedCleanupGuard per attempt so a late-exiting Turn 1 zombie cannot clear Turn 2's live lock", async () => {
    const runnerKey = `test-cleanup-race-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-cr");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let resolveExit1!: () => void;
    let resolveExit2!: () => void;
    const exit1 = new Promise<void>((r) => { resolveExit1 = r; });
    const exit2 = new Promise<void>((r) => { resolveExit2 = r; });
    let runs = 0;

    registerRunner(runnerKey, () => ({
      run() {
        runs += 1;
        const thisRun = runs;
        return {
          pid: 51000 + thisRun,
          processExited: thisRun === 1 ? exit1 : thisRun === 2 ? exit2 : Promise.resolve(),
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess_cr_1", raw: {} };
            yield { type: "answer_snapshot", text: `turn-${thisRun} done`, raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_cr_1" }),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-cr.json"));
    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const { client, queue } = makeQueueClient([]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-cr"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-cr",
        name: "RaceBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
      },
    });

    const runPromise = handler.run();
    const waitCards = async (n: number) => {
      for (let i = 0; i < 100 && finalizedCards.length < n; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(finalizedCards).toHaveLength(n);
    };

    // 1) Turn 1 ends with unconfirmed exit -> locks session
    queue.push({
      message_id: "om_cr_root",
      chat_id: "oc_cr",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "t1" }),
      create_time: String(Date.now()),
    });
    await waitCards(1);

    // 2) User /stop clears Turn 1's lock -> Turn 2 starts and ALSO ends with unconfirmed exit
    queue.push({
      message_id: "om_cr_stop1",
      root_id: "om_cr_root",
      chat_id: "oc_cr",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "/stop" }),
      create_time: String(Date.now() + 5),
    });
    await new Promise((r) => setTimeout(r, 20));
    queue.push({
      message_id: "om_cr_t2",
      root_id: "om_cr_root",
      chat_id: "oc_cr",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "t2" }),
      create_time: String(Date.now() + 10),
    });
    await waitCards(2);
    expect(runs).toBe(2);

    // 3) Turn 1's old zombie FINALLY exits -> must NOT erase Turn 2's live lock!
    resolveExit1();
    await new Promise((r) => setTimeout(r, 25));

    queue.push({
      message_id: "om_cr_t3_blocked",
      root_id: "om_cr_root",
      chat_id: "oc_cr",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "t3 must stay blocked" }),
      create_time: String(Date.now() + 20),
    });
    await waitCards(3);
    expect(runs).toBe(2); // Turn 3 blocked by Turn 2's live lock!
    expect(finalizedCards[2]?.finalText).toContain("cleanup_blocked");

    // 4) Once Turn 2 exits, Turn 4 runs normally
    resolveExit2();
    await new Promise((r) => setTimeout(r, 25));
    queue.push({
      message_id: "om_cr_t4_ok",
      root_id: "om_cr_root",
      chat_id: "oc_cr",
      chat_type: "group",
      sender_id: "ou_u1",
      content: JSON.stringify({ text: "t4 ok" }),
      create_time: String(Date.now() + 30),
    });
    await waitCards(4);
    expect(runs).toBe(3);
    expect(finalizedCards[3]?.finalText).toContain("turn-3 done");

    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();
  });

  it("converges bare mid-turn status:in_progress cleanly to closed, redacts secrets/flags/paths on unknown agent errors, and never lets a failing confirmation receipt block a valid question_form turn", async () => {
    const runnerKey = `test-ux-polish-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-ux");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let qfTurn = 0;

    registerRunner(runnerKey, () => ({
      run(opts) {
        const tid = opts.threadId ?? "";
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: `sess_${tid}`, raw: {} };
          const stateDir = join(sessionsDir, tid, ".larkway");
          await mkdir(stateDir, { recursive: true });
          if (tid === "om_bare_inprog") {
            // Bare {"status":"in_progress","title":"..."} with NO card_progress, then full answer
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "in_progress",
                title: "排查缓存穿透",
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
            yield { type: "answer_snapshot", text: "缓存穿透已定位并修复完成。", raw: {} };
          } else if (tid === "om_unknown_clean") {
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "failed",
                error: "编译失败",
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
          } else if (tid === "om_unknown_leaky") {
            await writeFile(
              join(stateDir, "state.json"),
              JSON.stringify({
                status: "failed",
                error: "构建脚本报错 Bearer tok_secret12345678 --token=abc /Users/dev/private/app.ts",
                updated_at: new Date().toISOString(),
              }),
              "utf8",
            );
          } else if (tid === "om_qf_failpost") {
            qfTurn += 1;
            if (qfTurn === 1) {
              await writeFile(
                join(stateDir, "state.json"),
                JSON.stringify({
                  status: "ready",
                  last_message: "请选一下",
                  questions: [
                    {
                      id: "mode",
                      prompt: "模式",
                      options: [{ label: "快速", value: "fast" }, { label: "完整", value: "full" }],
                    },
                  ],
                  updated_at: new Date().toISOString(),
                }),
                "utf8",
              );
            } else {
              yield { type: "answer_snapshot", text: "确认回执失败也不阻塞主回合。", raw: {} };
            }
          }
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: `sess_${tid}` }),
          kill: () => {},
        };
      },
    }));

    const store = await SessionStore.load(join(rootDir, "sessions-ux.json"));
    const finalized: Array<{ anchorId: string; finalText: string; failureReason?: string; titleOverride?: string }> = [];
    const cardRenderer = {
      start: async (anchorId: string): Promise<CardHandle> => ({
        messageId: `om_card_${anchorId}`,
        handle: () => {},
        finalize: async (opts) => {
          finalized.push({
            anchorId,
            finalText: opts.finalText ?? "",
            failureReason: opts.failureReason,
            titleOverride: opts.titleOverride,
          });
        },
      }),
      handleFor: (messageId: string): CardHandle => ({
        messageId,
        handle: () => {},
        finalize: async () => {},
      }),
    } as unknown as CardRenderer;

    // Post client that ALWAYS fails to verify valid form submit is non-blocking
    const failingPostClient: OutboundPostClient = {
      createPost: async () => { throw new Error("feishu post unavailable"); },
      createPostReply: async () => { throw new Error("feishu post reply unavailable"); },
      updatePost: async () => { throw new Error("feishu post update unavailable"); },
    };

    const { client, queue } = makeQueueClient([
      {
        message_id: "om_bare_inprog",
        chat_id: "oc_ux",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_u1",
        content: JSON.stringify({ text: "查一下缓存穿透" }),
        create_time: String(Date.now()),
      },
      {
        message_id: "om_unknown_clean",
        chat_id: "oc_ux",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_u1",
        content: JSON.stringify({ text: "跑编译" }),
        create_time: String(Date.now() + 5),
      },
      {
        message_id: "om_unknown_leaky",
        chat_id: "oc_ux",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_u1",
        content: JSON.stringify({ text: "跑构建" }),
        create_time: String(Date.now() + 10),
      },
      {
        message_id: "om_qf_failpost",
        chat_id: "oc_ux",
        chat_type: "group",
        larkway_trigger_type: "topic_dispatch",
        sender_id: "ou_u1",
        content: JSON.stringify({ text: "选模式" }),
        create_time: String(Date.now() + 15),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient: failingPostClient,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-ux"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-ux",
        name: "UxBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
      },
    });

    const runPromise = handler.run();
    for (let i = 0; i < 100 && finalized.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // 1) Bare status:"in_progress" converged cleanly to closed with no false ⏳ 进行中
    expect(store.get("om_bare_inprog", "bot-ux")?.lifecycle).toBe("closed");
    const bareCard = finalized.find((f) => f.anchorId === "om_bare_inprog");
    expect(bareCard?.titleOverride).toBeUndefined();

    // 2) Clean short unknown agent error preserved verbatim; leaky secrets/flags/paths redacted
    const cleanErrCard = finalized.find((f) => f.anchorId === "om_unknown_clean");
    expect(cleanErrCard?.failureReason).toBe("编译失败");
    const leakyErrCard = finalized.find((f) => f.anchorId === "om_unknown_leaky");
    expect(leakyErrCard?.failureReason).toContain("构建脚本报错");
    expect(leakyErrCard?.failureReason).not.toContain("tok_secret12345678");
    expect(leakyErrCard?.failureReason).not.toContain("--token");
    expect(leakyErrCard?.failureReason).not.toContain("/Users/dev/private/app.ts");

    // 3) Valid question_form submit succeeds even when confirmation post throws
    const decision = JSON.parse(
      await readFile(join(sessionsDir, "om_qf_failpost", ".larkway", "decision.json"), "utf8"),
    ) as DecisionFileRecord;
    queue.push(
      synthesizeCardActionEvent(
        {
          messageId: "om_card_om_qf_failpost",
          chatId: "oc_ux",
          operator: { openId: "ou_u1" },
          action: {
            tag: "button",
            value: { kind: "question_form", token: decision.version, larkway_thread_id: "om_qf_failpost" },
            form_value: { q_mode: "fast" },
          },
        },
        new Map(),
      )!,
    );
    for (let i = 0; i < 100 && finalized.length < 5; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(qfTurn).toBe(2);
    expect(finalized[4]?.finalText).toContain("确认回执失败也不阻塞主回合");

    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();
  });

  it("formats non-open_id waiting_on cleanly without fake @, attaches notify_users real mentions, and throttles rapid re-escalations within 5 minutes", async () => {
    const runnerKey = `test-escalate-clean-${Date.now()}`;
    const workspacePath = join(rootDir, "ws-esc");
    const sessionsDir = join(workspacePath, "sessions");
    const reposDir = join(workspacePath, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });

    let turnNo = 0;
    registerRunner(runnerKey, () => ({
      run: () => {
        turnNo += 1;
        const currentTurn = turnNo;
        const events = (async function* (): AsyncGenerator<AgentStreamEvent> {
          yield { type: "system_init", sessionId: "sess_esc", raw: {} };
          const stateDir = join(sessionsDir, "om_esc_topic", ".larkway");
          await mkdir(stateDir, { recursive: true });
          await writeFile(
            join(stateDir, "state.json"),
            JSON.stringify({
              status: "ready",
              lifecycle: "suspended",
              title: "灰度验证与发布确认",
              waiting_on: "灰度业务验证负责人",
              notify_users: ["ou_real_owner_01"],
              blocking_reason:
                currentTurn === 1
                  ? "请确认灰度验证是否通过，以便推进全量。"
                  : "再次确认：请核验灰度业务指标后拍板全量。",
              last_message: "等待确认。",
              updated_at: new Date(Date.now() + currentTurn * 1000).toISOString(),
            }),
            "utf8",
          );
          yield { type: "answer_snapshot", text: "等待确认。", raw: {} };
          yield { type: "result", stopReason: "SUCCESS", raw: {} };
        })();
        return {
          events,
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess_esc" }),
          kill: () => {},
        };
      },
    }));

    const mainChatPosts: string[] = [];
    const postClient: OutboundPostClient = {
      createPost: async (_chatId, content) => {
        mainChatPosts.push(content);
        return { messageId: `om_esc_post_${mainChatPosts.length}` };
      },
      createPostReply: async () => ({ messageId: "om_esc_reply" }),
      updatePost: async (id) => ({ messageId: id }),
    };

    const { cardRenderer, finalizedCards } = makeTrackingCardRenderer();
    const store = await SessionStore.load(join(rootDir, "sessions-esc.json"));
    const { client, queue } = makeQueueClient([
      {
        message_id: "om_esc_topic",
        thread_id: "omt_esc_1",
        root_id: "om_esc_topic",
        chat_id: "oc_esc_pod",
        chat_type: "group",
        sender_id: "ou_real_owner_01",
        content: JSON.stringify({ text: "检查灰度发布" }),
        create_time: String(Date.now()),
      },
    ]);

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      sessionStore: store,
      conventions: {
        runtime: "agent_workspace",
        worktreesDir: join(rootDir, "wt-esc"),
        agentWorkspacePath: workspacePath,
        workspaceSessionsDir: sessionsDir,
        workspaceReposPath: reposDir,
        devHostname: "localhost",
        portRangeStart: 3000,
        portRangeEnd: 3100,
        readOnly: false,
      },
      botConfig: {
        id: "bot-esc",
        name: "EscBot",
        backend: "claude",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: { chats: ["oc_esc_pod"], ambient: true },
        response_surface_prototype: {
          enabled: true,
          allow_agent_mentions: true,
          denied_mention_open_ids: [],
        },
      } as never,
    });

    const runPromise = handler.run();
    for (let i = 0; i < 100 && finalizedCards.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Second suspended turn seconds later with slightly different wording must be throttled!
    queue.push({
      message_id: "om_esc_reply_2",
      thread_id: "omt_esc_1",
      root_id: "om_esc_topic",
      chat_id: "oc_esc_pod",
      chat_type: "group",
      sender_id: "ou_real_owner_01",
      content: JSON.stringify({ text: "补充看下" }),
      create_time: String(Date.now() + 2000),
    });
    for (let i = 0; i < 100 && finalizedCards.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    queue.close();
    await runPromise;
    await handler.whenAllTurnsSettled();

    // Only ONE main-chat escalation post emitted (second suppressed by 5-min throttle)
    expect(mainChatPosts).toHaveLength(1);
    const postJson = mainChatPosts[0]!;
    expect(postJson).toContain("待确认方：灰度业务验证负责人");
    expect(postJson).not.toContain("@灰度业务验证负责人");
    expect(postJson).toContain("ou_real_owner_01");
    expect(store.get("om_esc_topic", "bot-esc")?.lastEscalatedAtMs).toBeTypeOf("number");
  });
});
