import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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
import type { OutboundPostClient } from "../lark/outboundPostClient.js";
import type { InboundClient, LarkMessageEvent } from "../lark/transport.js";
import { AsyncQueue } from "../lark/transport.js";
import type { TaskHandleDeclarationPatch } from "../tasklist/types.js";
import { AnnouncementBoardManager, resolveStatusBoardPolicy } from "./announcementBoard.js";
import { BridgeHandler } from "./handler.js";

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
});
