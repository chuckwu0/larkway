import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRunner, type AgentRunner, type AgentStreamEvent } from "../agent/runner.js";
import { SessionStore } from "../claude/sessionStore.js";
import { CardRenderer } from "../lark/card.js";
import { buildCardKitFinalCard } from "../lark/cardkitSurface.js";
import { synthesizeCardActionEvent } from "../lark/channelClient.js";
import {
  batchConvertedBlocksForDescendant,
  buildDeliverableDocSummaryCardBody,
  ChannelDeliverableDocClient,
  chunkMarkdownForConvert,
  DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS,
  deriveDeliverableDocTitle,
  sanitizeConvertedBlocksForDescendant,
} from "../lark/channelDeliverableDocClient.js";
import {
  decodeSingleMessageBody,
  formatUnpackedMessageContext,
  type MessageInfo,
} from "../lark/messageLookupClient.js";
import type { OutboundPostClient } from "../lark/outboundPostClient.js";
import type { InboundClient, LarkMessageEvent } from "../lark/transport.js";
import { buildStatusBoardPayload } from "./announcementBoard.js";
import { BridgeHandler } from "./handler.js";

describe("v0.3.117 Borrowables — Quick-Usage Board, 1-Tap Approval, Quote/MergeForward Unpack, /charter & Cloud Doc Delivery", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-borrowables-v2-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("1. renders quick-command & usage cheat sheet in Group Announcement payload (adapting to supportsAgyCommands)", () => {
    const agyBoard = buildStatusBoardPayload({
      agent: {
        botName: "PodLead",
        roleDescription: "代码排查与修复",
        supportsAgyCommands: true,
      },
      suspended: [],
      processing: [],
      closed: [],
    });
    expect(agyBoard.payload.usageSection?.sectionTitle).toBe("快捷指令与用法");
    const agyText = JSON.stringify(agyBoard.payload.usageSection?.elements);
    expect(agyText).toContain("@PodLead /charter");
    expect(agyText).toContain("@PodLead /ambient off|on");
    expect(agyText).toContain("@PodLead /effort low|medium|high");
    expect(agyText).toContain("/swarm");
    expect(agyText).toContain("/goal");
    expect(agyText).toContain("/stop");

    const stdBoard = buildStatusBoardPayload({
      agent: {
        botName: "CodeBot",
        supportsAgyCommands: false,
      },
      suspended: [],
      processing: [],
      closed: [],
    });
    const stdText = JSON.stringify(stdBoard.payload.usageSection?.elements);
    expect(stdText).toContain("@CodeBot /charter");
    expect(stdText).not.toContain("/swarm");
  });

  it("2. renders orange ⏸ 等待确认 CardKit header, embeds restart-safe larkway_thread_id in choice callbacks, and blocks double-click re-execution", async () => {
    const card = buildCardKitFinalCard({
      headerTitle: "⏸ 等待确认",
      headerTemplate: "orange",
      threadId: "om_suspended_root_1",
      finalText: "发现高频异常请求，请选择处置方式：",
      choices: [
        { label: "批准按 60 req/min 封禁", value: "批准立即按 60 req/min 下发限流" },
        { label: "仅加入观察名单", value: "暂不封禁，仅加入观察名单" },
      ],
    });

    expect(card["header"]).toEqual({
      title: { tag: "plain_text", content: "⏸ 等待确认" },
      template: "orange",
    });

    // Simulate bridge restart: in-memory `cardThreads` is empty, yet `larkway_thread_id` recovers routing!
    const cardRaw = JSON.stringify(card);
    expect(cardRaw).toContain("om_suspended_root_1");
    const versionMatch = /"larkway_decision_version":"([0-9a-f]+)"/.exec(cardRaw);
    expect(versionMatch?.[1]).toBeTruthy();

    const recovered = synthesizeCardActionEvent(
      {
        messageId: "om_card_after_restart",
        chatId: "oc_group_1",
        operator: { openId: "ou_approver_1" },
        action: {
          tag: "button",
          value: {
            larkway_choice: "批准立即按 60 req/min 下发限流",
            larkway_decision_version: versionMatch![1]!,
            larkway_thread_id: "om_suspended_root_1",
          },
        },
      },
      new Map(), // empty after restart!
    );
    expect(recovered).not.toBeNull();
    expect(recovered?.thread_id).toBe("om_suspended_root_1");
    expect(recovered?.larkway_trigger_type).toBe("card_action");

    // Verify atomic single-click consumption in BridgeHandler prevents double-click re-firing
    const workspaceDir = join(rootDir, "ws");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const store = await SessionStore.load(join(rootDir, "sessions.json"));

    let turnCount = 0;
    const runnerKey = `test-1tap-${Date.now()}`;
    const runner: AgentRunner = {
      run: () => {
        turnCount += 1;
        const turnNo = turnCount;
        const sessionDir = join(sessionsDir, "om_topic_start");
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess-1", raw: {} };
            await mkdir(join(sessionDir, ".larkway"), { recursive: true });
            if (turnNo === 1) {
              await writeFile(
                join(sessionDir, ".larkway", "state.json"),
                JSON.stringify({
                  status: "in_progress",
                  lifecycle: "suspended",
                  waiting_on: "ou_approver_1",
                  blocking_reason: "确认限流阈值",
                  choices: [{ label: "批准", value: "确认批准执行" }],
                  last_message: "请点击下方按钮拍板：",
                  updated_at: new Date().toISOString(),
                }),
                "utf8",
              );
              yield { type: "answer_snapshot", text: "请点击下方按钮拍板：", raw: {} };
              yield { type: "result", stopReason: "SUCCESS", raw: {} };
            } else {
              await writeFile(
                join(sessionDir, ".larkway", "state.json"),
                JSON.stringify({
                  status: "ready",
                  lifecycle: "closed",
                  last_message: "已按拍板执行完毕。",
                  updated_at: new Date().toISOString(),
                }),
                "utf8",
              );
              yield { type: "answer_snapshot", text: "已按拍板执行完毕。", raw: {} };
              yield { type: "result", stopReason: "SUCCESS", raw: {} };
            }
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess-1" }),
          kill: () => {},
        };
      },
    };
    registerRunner(runnerKey, () => runner);

    const cardThreads = new Map<string, string>();
    const finalizedPayloads: Array<Record<string, unknown>> = [];
    const sentReplies: string[] = [];
    let cardSeq = 1;

    const cardRenderer = new CardRenderer({
      patchIntervalMs: 50,
      botName: "PodBot",
      outbound: {
        createCard: async (_replyTo, _cardJson, createOpts) => {
          const mid = `om_card_${cardSeq++}`;
          cardThreads.set(mid, createOpts?.threadId ?? _replyTo);
          return { messageId: mid };
        },
        patchCard: async (_mid, cardJson) => {
          finalizedPayloads.push(JSON.parse(cardJson) as Record<string, unknown>);
        },
      },
    });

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
      acknowledgeMessage: () => {},
      markHandled: () => {},
      close: async () => closeQueue(),
    };

    const postClient: OutboundPostClient = {
      createPost: async (_cid, content) => {
        sentReplies.push(content);
        return { messageId: "om_post_1" };
      },
      createPostReply: async (_mid, content) => {
        sentReplies.push(content);
        return { messageId: "om_post_reply_1" };
      },
      updatePost: async (id) => ({ messageId: id }),
    };

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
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
        id: "bot-1tap",
        name: "PodBot",
        backend: "codex",
        runnerKey,
        runtime: "agent_workspace",
      } as never,
    });

    const runPromise = handler.run();
    pushEvent({
      message_id: "om_topic_start",
      chat_id: "oc_group_1",
      chat_type: "group",
      sender_id: "ou_requester",
      content: JSON.stringify({ text: "@_user_1 检查限流" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PodBot" }],
      create_time: "1700000000000",
    });
    await new Promise((r) => setTimeout(r, 80));
    await handler.whenAllTurnsSettled();
    expect(turnCount).toBe(1);

    const lastCardStr = JSON.stringify(finalizedPayloads[finalizedPayloads.length - 1]);
    const dv = /"larkway_decision_version":"([0-9a-f]+)"/.exec(lastCardStr)?.[1];
    expect(dv).toBeTruthy();

    // Emit TWO identical button clicks back-to-back (simulating double-tap)
    const click1 = synthesizeCardActionEvent(
      {
        messageId: "om_card_1",
        chatId: "oc_group_1",
        operator: { openId: "ou_approver_1" },
        action: {
          tag: "button",
          value: {
            larkway_choice: "确认批准执行",
            larkway_decision_version: dv,
            larkway_thread_id: "om_topic_start",
          },
        },
      },
      new Map(),
    )!;
    pushEvent(click1);
    pushEvent({ ...click1 });

    await new Promise((r) => setTimeout(r, 100));
    await handler.whenAllTurnsSettled();
    handler.close();
    closeQueue();
    await runPromise;

    // Only ONE continuation turn ran; the duplicate click was rejected with an expired/consumed receipt!
    expect(turnCount).toBe(2);
    expect(sentReplies.some((t) => t.includes("已处理或已失效"))).toBe(true);
  });

  it("3. decodes quoted messages (text/post/card) and merge_forward sub-messages into bounded prompt excerpts", () => {
    expect(
      decodeSingleMessageBody(
        "post",
        JSON.stringify({
          zh_cn: {
            title: "网关 502 告警",
            content: [
              [
                { tag: "text", text: "上游超时率升至 18% " },
                { tag: "a", text: "查看监控", href: "https://example.com/metrics" },
                { tag: "img", image_key: "img_v3_001" },
              ],
            ],
          },
        }),
      ),
    ).toContain("网关 502 告警\n上游超时率升至 18% 查看监控 (https://example.com/metrics)[图片 image_key=img_v3_001]");

    const mergedInfo: MessageInfo = {
      msgType: "merge_forward",
      content: "Merged and Forwarded Message",
      subMessages: [
        {
          messageId: "om_sub_1",
          senderId: "ou_user_a",
          msgType: "text",
          content: JSON.stringify({ text: "客户反馈安卓 6.3 登录转圈" }),
        },
        {
          messageId: "om_sub_2",
          senderId: "ou_user_b",
          msgType: "image",
          content: JSON.stringify({ image_key: "img_v3_login_err" }),
        },
      ],
    };
    const unpacked = formatUnpackedMessageContext(mergedInfo);
    expect(unpacked).toContain("[1] ou_user_a (om_sub_1): 客户反馈安卓 6.3 登录转圈");
    expect(unpacked).toContain("[2] ou_user_b (om_sub_2): [图片 image_key=img_v3_login_err]");
  });

  it("4. handles zero-token /charter out-of-band, injects unpacked quoted context on Turn 1, and auto-publishes long deliverables to Feishu Cloud Docs", async () => {
    const workspaceDir = join(rootDir, "ws2");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    const lobbyDir = join(sessionsDir, "lobby-oc_pod_2");
    await mkdir(join(lobbyDir, ".larkway"), { recursive: true });
    await mkdir(reposDir, { recursive: true });
    await writeFile(
      join(lobbyDir, "summary.md"),
      "# 本群目标契约\n- 严禁未经审批直接发生产\n- 内部压测白名单 198.51.100.8\n",
      "utf8",
    );
    await writeFile(
      join(lobbyDir, "context-inbox.md"),
      "- [12-29 14:00] ou_member (msg:om_ctx_1): 今晚 20:00-22:00 封网窗口只提 MR\n",
      "utf8",
    );

    const store = await SessionStore.load(join(rootDir, "sessions2.json"));
    const capturedPrompts: string[] = [];
    const runnerKey = `test-doc-charter-${Date.now()}`;
    const longReport =
      "# 网关超时深度复盘报告\n\n## 一、核心结论\n\n根因已定位为连接池耗尽，修复补丁已通过回归验证。\n\n" +
      "```ts\nconst maxSockets = 256;\n```\n\n" +
      "## 二、详细调用链取证\n\n" +
      Array.from({ length: 120 }, (_, i) => `- 取证条目 ${i + 1}：上游连接耗时与重试分布正常。`).join("\n");

    const runner: AgentRunner = {
      run: (opts) => {
        capturedPrompts.push(opts.prompt);
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess-doc-1", raw: {} };
            yield { type: "answer_snapshot", text: longReport, raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess-doc-1" }),
          kill: () => {},
        };
      },
    };
    registerRunner(runnerKey, () => runner);

    const finalizedCards: string[] = [];
    const slashReplies: string[] = [];
    const apiRequests: Array<{ method: string; url: string; data?: unknown }> = [];

    const deliverableDocClient = new ChannelDeliverableDocClient({
      resolveChannel: () => ({
        rawClient: {
          request: async <T>(req: { method: string; url: string; data?: unknown }): Promise<T> => {
            apiRequests.push(req);
            if (req.url === "/open-apis/docx/v1/documents/blocks/convert") {
              return {
                code: 0,
                data: {
                  first_level_block_ids: ["blk_h1", "blk_tbl"],
                  blocks: [
                    {
                      block_id: "blk_h1",
                      block_type: 3,
                      heading1: { elements: [{ text_run: { content: "网关超时深度复盘报告" } }] },
                      children: [],
                    },
                    {
                      block_id: "blk_tbl",
                      block_type: 31,
                      table: {
                        property: {
                          row_size: 2,
                          column_size: 2,
                          merge_info: [{ row_span: 1, col_span: 1 }],
                        },
                      },
                      children: ["blk_c1"],
                    },
                    {
                      block_id: "blk_c1",
                      block_type: 32,
                      table_cell: {},
                      children: [],
                    },
                  ],
                },
              } as T;
            }
            if (req.url === "/open-apis/docx/v1/documents") {
              return {
                code: 0,
                data: { document: { document_id: "DocxTokenExample123" } },
              } as T;
            }
            return { code: 0, data: {} } as T;
          },
        },
      }),
    });

    expect(DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS).toBe(24_000);
    expect(chunkMarkdownForConvert(longReport, 2_000).length).toBeGreaterThanOrEqual(2);

    const cardRenderer = new CardRenderer({
      patchIntervalMs: 50,
      botName: "PodBot",
      outbound: {
        createCard: async () => ({ messageId: "om_card_out_1" }),
        patchCard: async (_mid, cardJson) => {
          finalizedCards.push(cardJson);
        },
      },
    });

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
      acknowledgeMessage: () => {},
      markHandled: () => {},
      close: async () => closeQueue(),
    };

    const postClient: OutboundPostClient = {
      createPost: async (_cid, content) => {
        slashReplies.push(content);
        return { messageId: "om_slash_post_1" };
      },
      createPostReply: async (_mid, content) => {
        slashReplies.push(content);
        return { messageId: "om_slash_reply_1" };
      },
      updatePost: async (id) => ({ messageId: id }),
    };

    const handler = new BridgeHandler({
      client,
      cardRenderer,
      postClient,
      sessionStore: store,
      deliverableDocClient,
      deliverableDocThresholdChars: 1_500,
      messageLookup: {
        get: async (mid) => {
          if (mid === "om_quoted_err_1") {
            return {
              msgType: "text",
              senderId: "ou_teammate",
              content: JSON.stringify({ text: "ERROR: ETIMEDOUT connecting to upstream pool" }),
            };
          }
          return undefined;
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
        portRangeEnd: 3010,
      },
      botConfig: {
        id: "bot-pod2",
        name: "PodBot",
        backend: "codex",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: {
          chats: ["oc_pod_2"],
          ambient: true,
        },
      } as never,
    });

    const runPromise = handler.run();

    // A) Zero-token `/charter` executes instantly with 0 runner turns!
    pushEvent({
      message_id: "om_charter_cmd",
      chat_id: "oc_pod_2",
      chat_type: "group",
      sender_id: "ou_user_1",
      content: JSON.stringify({ text: "@_user_1 /charter" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PodBot" }],
      create_time: "1700000001000",
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(capturedPrompts).toHaveLength(0);
    expect(slashReplies).toHaveLength(1);
    expect(slashReplies[0]).toContain("严禁未经审批直接发生产");
    expect(slashReplies[0]).toContain("今晚 20:00-22:00 封网窗口只提 MR");

    // B) Quote-reply in a topic unpacks `om_quoted_err_1` into `<referenced-messages>` AND auto-publishes the long report to Feishu Cloud Doc!
    pushEvent({
      message_id: "om_quote_ask",
      root_id: "om_topic_root_9",
      thread_id: "omt_topic_9",
      parent_id: "om_quoted_err_1",
      chat_id: "oc_pod_2",
      chat_type: "group",
      sender_id: "ou_user_1",
      content: JSON.stringify({ text: "@_user_1 帮出份完整复盘" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PodBot" }],
      create_time: "1700000002000",
    });
    await new Promise((r) => setTimeout(r, 100));
    await handler.whenAllTurnsSettled();
    handler.close();
    closeQueue();
    await runPromise;

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain("<referenced-messages>");
    expect(capturedPrompts[0]).toContain("ERROR: ETIMEDOUT connecting to upstream pool");

    // Deliverable Cloud Doc converted via official blocks/convert + descendant (merge_info stripped) + collaborative edit permission granted!
    expect(apiRequests.some((r) => r.url === "/open-apis/docx/v1/documents/blocks/convert")).toBe(true);
    expect(apiRequests.some((r) => r.url === "/open-apis/docx/v1/documents")).toBe(true);
    const descendantReq = apiRequests.find((r) =>
      r.url.includes("/open-apis/docx/v1/documents/DocxTokenExample123/blocks/DocxTokenExample123/descendant"),
    );
    expect(descendantReq).toBeDefined();
    expect(JSON.stringify(descendantReq?.data)).not.toContain("merge_info");
    expect(
      apiRequests.some(
        (r) =>
          r.url.includes("/open-apis/drive/v1/permissions/DocxTokenExample123/members") &&
          JSON.stringify(r.data).includes('"member_type":"openchat"') &&
          JSON.stringify(r.data).includes('"perm":"edit"'),
      ),
    ).toBe(true);
    const finalCardText = finalizedCards[finalizedCards.length - 1] ?? "";
    expect(finalCardText).toContain("https://feishu.cn/docx/DocxTokenExample123");
    expect(finalCardText).toContain("完整交付物已生成飞书云文档");
  });

  it("5. never leaves a dangling Typing processing reaction when an unmentioned lobby message queues behind an active turn and exits [SILENT]", async () => {
    const workspaceDir = join(rootDir, "ws5");
    const sessionsDir = join(workspaceDir, "sessions");
    const reposDir = join(workspaceDir, "repos");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(reposDir, { recursive: true });
    const store = await SessionStore.load(join(rootDir, "sessions5.json"));

    let releaseFirstTurn: (() => void) | undefined;
    const firstTurnGate = new Promise<void>((res) => {
      releaseFirstTurn = res;
    });
    let turnNo = 0;
    const runnerKey = `test-lobby-reaction-${Date.now()}`;
    registerRunner(runnerKey, () => ({
      run: () => {
        turnNo += 1;
        const current = turnNo;
        return {
          events: (async function* (): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "sess-lobby-1", raw: {} };
            if (current === 1) {
              await firstTurnGate;
              yield { type: "answer_snapshot", text: "任务一处理完毕。", raw: {} };
            } else {
              yield { type: "answer_snapshot", text: "[SILENT]", raw: {} };
            }
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          })(),
          done: Promise.resolve({ exitCode: 0, interrupted: false, sessionId: "sess-lobby-1" }),
          kill: () => {},
        };
      },
    }));

    const activeReactions = new Set<string>();
    const reactionAdds: string[] = [];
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
        reactionAdds.push(mid);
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
      botName: "PodBot",
      outbound: {
        createCard: async () => ({ messageId: "om_card_lobby_1" }),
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
        id: "bot-pod5",
        name: "PodBot",
        bot_open_id: "ou_pod_bot",
        backend: "codex",
        runnerKey,
        runtime: "agent_workspace",
        group_lobby: {
          chats: ["oc_pod_5"],
          ambient: true,
        },
      } as never,
    });

    const runPromise = handler.run();

    // Turn 1: explicit @bot starts running and holds the lobby queue
    pushEvent({
      message_id: "om_explicit_1",
      chat_id: "oc_pod_5",
      chat_type: "group",
      sender_id: "ou_user_a",
      content: JSON.stringify({ text: "@_user_1 查一下推送比例" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_pod_bot" }, name: "PodBot" }],
      create_time: "1700000010000",
    });
    await new Promise((r) => setTimeout(r, 40));

    // Turn 2: unmentioned ambient message arrives WHILE Turn 1 is still running!
    pushEvent({
      message_id: "om_ambient_queued_2",
      chat_id: "oc_pod_5",
      chat_type: "group",
      sender_id: "ou_user_b",
      content: JSON.stringify({ text: "机器人自己判断，重活开话题，简单的直接群里答" }),
      create_time: "1700000012000",
    });
    await new Promise((r) => setTimeout(r, 40));

    releaseFirstTurn?.();
    await new Promise((r) => setTimeout(r, 80));
    await handler.whenAllTurnsSettled();
    handler.close();
    closeQueue();
    await runPromise;

    expect(turnNo).toBe(2);
    expect(reactionAdds).not.toContain("om_ambient_queued_2");
    expect(activeReactions.size).toBe(0);
  });

  it("6. thin-channel deliverableDoc avoids generic headings, strips orphan headings in summary cards, cleans up on convert/append error, and preserves p2p chat_type across restart", async () => {
    // A) Generic section headings ("一、核心结论总览") never hijack document title over topicTitle
    expect(
      deriveDeliverableDocTitle({
        topicTitle: "用户（张三，ou_123456）请求：帮忙分析节假日热点话题表现与排位建议",
        markdown: "前言介绍。\n\n---\n\n### 一、核心结论速览\n\n1. 内容",
      }),
    ).toBe("节假日热点话题表现与排位建议");

    expect(
      deriveDeliverableDocTitle({
        topicTitle: "系统梳理推荐流分发策略与现状",
        markdown: "以下结合代码与数据梳理。\n\n## 一、核心结论总览\n\n1. 内容",
      }),
    ).toBe("系统梳理推荐流分发策略与现状");

    // Genuine document-level H1 still wins over topicTitle; explicitTitle always wins
    expect(
      deriveDeliverableDocTitle({
        topicTitle: "随便问下",
        markdown: "# 2027 假期热点推荐策略复盘\n\n## 一、核心结论总览\n",
      }),
    ).toBe("2027 假期热点推荐策略复盘");
    expect(
      deriveDeliverableDocTitle({
        explicitTitle: "显式指定文档名",
        topicTitle: "话题名",
        markdown: "# 另一个标题",
      }),
    ).toBe("显式指定文档名");

    // B) Summary card never ends with a dangling orphan heading or colliding divider before `…`
    const orphanReport =
      "这是背景简介段落，".repeat(38) +
      "\n\n---\n\n## 一、核心结论总览\n\n" +
      "1. 第一条详细结论内容非常长，超出预览上限。".repeat(25);
    const summary = buildDeliverableDocSummaryCardBody({
      title: "推荐流分发策略与现状",
      docUrl: "https://feishu.cn/docx/DocxSample1",
      fullMarkdown: orphanReport,
      previewMaxChars: 380,
    });
    expect(summary).not.toMatch(/一、核心结论总览\s*\n\s*…/);
    expect(summary).not.toMatch(/---\s*\n\s*…/);
    expect(summary).toContain("👉 [《推荐流分发策略与现状》](https://feishu.cn/docx/DocxSample1)");

    // C) sanitizeConvertedBlocksForDescendant strips read-only merge_info and batches subtrees cleanly
    const blocks = [
      { block_id: "b1", block_type: 2, children: [] },
      {
        block_id: "b2",
        block_type: 31,
        table: { property: { row_size: 2, column_size: 2, merge_info: [{ row_span: 1, col_span: 1 }] } },
        children: ["c1", "c2"],
      },
      { block_id: "c1", block_type: 32, children: ["p1"] },
      { block_id: "p1", block_type: 2, children: [] },
      { block_id: "c2", block_type: 32, children: ["p2"] },
      { block_id: "p2", block_type: 2, children: [] },
    ];
    const clean = sanitizeConvertedBlocksForDescendant(blocks);
    expect(clean[1]?.table?.property).not.toHaveProperty("merge_info");
    const batches = batchConvertedBlocksForDescendant(["b1", "b2"], blocks, 3);
    expect(batches).toHaveLength(2);
    expect(batches[0]?.children_id).toEqual(["b1"]);
    expect(batches[1]?.children_id).toEqual(["b2"]);
    expect(batches[1]?.descendants.map((d) => d.block_id)).toEqual(["b2", "c1", "c2", "p1", "p2"]);

    // D) Missing convert scope fails fast BEFORE creating any empty doc, then backs off
    const calls: string[] = [];
    const clientNoScope = new ChannelDeliverableDocClient({
      resolveChannel: () => ({
        rawClient: {
          request: async <T>(req: { method: string; url: string }): Promise<T> => {
            calls.push(`${req.method} ${req.url}`);
            if (req.url === "/open-apis/docx/v1/documents/blocks/convert") {
              return { code: 99991672, msg: "missing docx:document.block:convert" } as T;
            }
            return { code: 0, data: {} } as T;
          },
        },
      }),
    });
    const res1 = await clientNoScope.publishMarkdownDoc({
      chatId: "oc_g1",
      title: "T",
      markdown: "# Hello\n\nWorld",
    });
    expect(res1).toBeNull();
    expect(calls).toEqual(["POST /open-apis/docx/v1/documents/blocks/convert"]);
    // Backoff prevents repeat calls within 10m
    const res2 = await clientNoScope.publishMarkdownDoc({
      chatId: "oc_g1",
      title: "T",
      markdown: "# Hello",
    });
    expect(res2).toBeNull();
    expect(calls).toHaveLength(1);

    // E) Post-restart non-sticky P2P card_action preserves chat_type: "p2p"
    const p2pCard = buildCardKitFinalCard({
      threadId: "om_p2p_msg_1",
      chatType: "p2p",
      finalText: "请确认操作：",
      choices: [{ label: "继续", value: "继续执行" }],
    });
    const p2pRaw = JSON.stringify(p2pCard);
    expect(p2pRaw).toContain('"larkway_chat_type":"p2p"');
    const p2pEvent = synthesizeCardActionEvent(
      {
        messageId: "om_card_p2p_9",
        chatId: "oc_p2p_chat_1",
        operator: { openId: "ou_me" },
        action: {
          tag: "button",
          value: {
            larkway_choice: "继续执行",
            larkway_thread_id: "om_p2p_msg_1",
            larkway_chat_type: "p2p",
          },
        },
      },
      new Map(),
    );
    expect(p2pEvent?.chat_type).toBe("p2p");
    expect(p2pEvent?.root_id).toBe("om_p2p_msg_1");
  });
});
