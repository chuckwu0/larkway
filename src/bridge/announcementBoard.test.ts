import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../claude/sessionStore.js";
import {
  ChannelAnnouncementBoardClient,
  computeLegacyDocAnnouncementSplice,
  computeManagedAnnouncementSplice,
  convertPayloadToLegacyDocBlocks,
  type DocxBlock,
  type OutboundAnnouncementBoardClient,
  type OutboundAnnouncementLarkChannel,
  type StructuredAnnouncementBoardPayload,
} from "../lark/channelAnnouncementClient.js";
import {
  AnnouncementBoardManager,
  buildStatusBoardPayload,
  deriveTopicDisplayTitle,
  extractGroupCharterExcerpt,
  formatCronCadence,
  resolveStatusBoardPolicy,
  splitStepProgressChip,
} from "./announcementBoard.js";
import { recordSilentPatrolCheckin } from "./patrolCheckin.js";

describe("AnnouncementBoardManager & ChannelAnnouncementBoardClient — Bento + Spotlight + 3-Col Linear Dashboard", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-ann-board-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("formats cron cadences, splits step progress chips, and extracts group charter bullets cleanly", () => {
    expect(formatCronCadence("*/10 * * * *")).toBe("每 10 分钟");
    expect(formatCronCadence("0 */2 * * *")).toBe("每 2 小时");
    expect(formatCronCadence("0 18 * * *")).toBe("每日 18:00");
    expect(formatCronCadence("30 9 * * 1-5")).toBe("工作日 09:30");

    expect(splitStepProgressChip("步骤 2/4 · 校验 launchd 配置")).toEqual({
      chip: "2/4",
      rest: "校验 launchd 配置",
    });
    expect(splitStepProgressChip("正在读取日志")).toEqual({
      rest: "正在读取日志",
    });

    expect(
      extractGroupCharterExcerpt(
        "# Session Summary\n\nBridge creates this placeholder only.\n",
      ),
    ).toBeUndefined();

    expect(
      extractGroupCharterExcerpt(
        [
          "# 协作群 — 长期规则",
          "> 由 Agent 维护",
          "- **静默前置分诊**：收到唤醒先核实真实日志",
          "- **高风险 MR 交叉审计**：合并前请 peer 复核",
        ].join("\n"),
      ),
    ).toBe("静默前置分诊 · 高风险 MR 交叉审计");

    // Preserve ASCII clock times (e.g. 09:02) and skip bare date bullets
    expect(
      extractGroupCharterExcerpt(
        [
          "# 巡检群 — 规则",
          "- 2026-12-31",
          "- 09:02 每日例行复盘：汇总线上问题与稳定性",
          "- 19:00 高峰后自动巡检",
        ].join("\n"),
      ),
    ).toBe("09:02 每日例行复盘 · 19:00 高峰后自动巡检");
  });

  it("touches zero group announcements for non-proactive ordinary groups and emits zero spotlights in calm healthy state", async () => {
    const store = await SessionStore.load(join(rootDir, "sessions.json"));
    const calls: string[] = [];
    const client: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async (chatId) => {
        calls.push(`meta:${chatId}`);
        return { announcementType: "docx", revisionId: 1 };
      },
      replaceManagedAnnouncementBoard: async (chatId) => {
        calls.push(`replace:${chatId}`);
      },
    };

    const board = new AnnouncementBoardManager({
      botId: "bot-alpha",
      botName: "BotAlpha",
      botDescription: "负责代码审查与自动化巡检",
      sessionStore: store,
      client,
      resolveLobbyDir: (chatId) => join(rootDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) =>
        resolveStatusBoardPolicy(true, chatId === "oc_proactive_only"),
      throttleMs: 0,
    });

    board.noteTopicProcessing({
      chatId: "oc_ordinary_group",
      threadId: "om_topic_1",
      title: "普通群话题",
    });
    await board.refreshNow("oc_ordinary_group");
    await board.drainAll();

    expect(calls).toHaveLength(0);

    // Calm healthy state check: 0 spotlights (strict 90% monochrome surface!)
    const calm = buildStatusBoardPayload({
      agent: { botName: "BotAlpha", roleDescription: "负责代码审查" },
      suspended: [],
      processing: [],
      closed: [],
    });
    expect(calm.payload.spotlights).toHaveLength(0);
    expect(calm.payload.heroBento.widthRatios).toEqual([58, 42]);
    expect(calm.payload.heroBento.leftCard.borderColor).toBe(7);
    expect(calm.payload.heroBento.rightCard.borderColor).toBe(7);
  });

  it("builds 4-zone Bento + conditional Spotlights + 750px 3-col Task Table + Telemetry Rail and skips duplicate writes", async () => {
    const store = await SessionStore.load(join(rootDir, "sessions.json"));
    const lobbyDir = join(rootDir, "lobby-oc_pod");
    await mkdir(join(lobbyDir, ".larkway"), { recursive: true });
    await writeFile(
      join(lobbyDir, "summary.md"),
      [
        "# 专项作战群约定",
        "- **静默前置分诊**：误报不发主群",
        "- **生产发布必审**：上线前需负责人确认",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(lobbyDir, ".larkway", "patrol-health.json"),
      JSON.stringify({
        summary: "定时巡检持续监听网关与错误日志",
        sources: [
          { name: "Nginx", ok: true },
          { name: "Sentry", ok: false, error: "401 Unauthorized" },
        ],
      }),
      "utf8",
    );

    await store.put({
      threadId: "om_suspended_1",
      botId: "bot-alpha",
      sessionId: "sess-1",
      chatId: "oc_pod",
      chatType: "group",
      createdTs: 1500,
      title: "异常高频爬虫封禁阈值确认",
      lifecycle: "suspended",
      waitingOn: "ou_owner12345678",
      blockingReason: "是否将 /api/search 单 IP 阈值下调到 60 req/min？",
      topicLink:
        "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_pod&open_thread_id=omt_real_1",
      lastActiveTs: 2000,
    });
    await store.put({
      threadId: "om_closed_1",
      botId: "bot-alpha",
      sessionId: "sess-2",
      chatId: "oc_pod",
      chatType: "group",
      createdTs: 900,
      title: "昨日慢查询索引回归核查",
      lifecycle: "closed",
      topicLink:
        "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_pod&open_thread_id=omt_real_2",
      lastActiveTs: 1_700_000_000_000,
    });

    let metaChecks = 0;
    const snapshots: StructuredAnnouncementBoardPayload[] = [];
    const client: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async () => {
        metaChecks += 1;
        return { announcementType: "docx", revisionId: 3 };
      },
      replaceManagedAnnouncementBoard: async (_chatId, payload) => {
        snapshots.push(payload);
      },
    };

    const board = new AnnouncementBoardManager({
      botId: "bot-alpha",
      botName: "BotAlpha",
      botDescription: "负责技术方案评估、代码开发、问题排查与 MR 提交；上线必先确认",
      peerNames: ["ReviewerBot", "ProductBot"],
      sessionStore: store,
      client,
      resolveLobbyDir: (chatId) => join(rootDir, `lobby-${chatId}`),
      getChatPolicy: (chatId) => resolveStatusBoardPolicy(true, chatId === "oc_pod"),
      getChatSchedules: () => [
        {
          cron: "0 18 * * *",
          prompt: "生成每日巡检复盘",
          note: "每日安全复盘日报",
          enabled: false,
        },
      ],
      throttleMs: 0,
      now: () => 1_700_000_000_000,
    });

    board.noteTopicProcessing({
      chatId: "oc_pod",
      threadId: "om_running_1",
      title: "核对网关 WAF 白名单",
      progressSummary: "步骤 2/4 · 比对近 1h 命中样本",
      topicLink:
        "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_pod&open_thread_id=omt_real_3",
    });
    await board.drainAll();

    expect(metaChecks).toBe(1);
    expect(snapshots).toHaveLength(1);
    const snap = snapshots[0]!;
    expect(snap.headingText).toBe("驻场 Agent 看板");
    expect(snap.heroBento.widthRatios).toEqual([58, 42]);
    // 2 conditional spotlights: patrol data-source failure (warning) + suspended human decision (bell)
    expect(snap.spotlights).toHaveLength(2);
    expect(snap.spotlights[0]?.emojiId).toBe("warning");
    expect(snap.spotlights[1]?.emojiId).toBe("bell");
    // 3-column task table (`750px` total width) holds processing + closed (suspended lives in Spotlight!)
    expect(snap.taskSection?.columnWidths).toEqual([88, 252, 410]);
    expect(snap.taskSection?.rows).toHaveLength(2);
    expect(snap.telemetrySection?.sectionTitle).toBe("值守与定时巡检");

    const serialized = JSON.stringify(snap);
    expect(serialized).toContain("职责  ");
    expect(serialized).toContain("负责技术方案评估、代码开发");
    expect(serialized).toContain("ReviewerBot");
    expect(serialized).toContain("群约  ");
    expect(serialized).toContain("静默前置分诊 · 生产发布必审");
    expect(serialized).toContain("每日安全复盘日报");
    expect(serialized).toContain("每日 18:00");
    expect(serialized).toContain("数据源异常：Sentry (401 Unauthorized)");
    expect(serialized).toContain(
      encodeURIComponent(
        "https://applink.feishu.cn/client/thread/open?open_chat_id=oc_pod&open_thread_id=omt_real_1",
      ),
    );
    expect(serialized).not.toContain("已结案归档");
    expect(serialized).toContain(" 归档");

    // Redundant refresh with unchanged state skips network write
    await board.refreshNow("oc_pod");
    expect(snapshots).toHaveLength(1);
    expect(metaChecks).toBe(1);
  });

  it("preserves human-authored group rules above the 4-zone board, populates Grid Bento Callouts + 3-Col Table + QuoteContainer, and downgrades cross-app open_id (99992361)", async () => {
    const humanRule0 = {
      block_id: "blk_human_0",
      block_type: 2,
      text: { elements: [{ text_run: { content: "本群守则：高危封禁必须双人复核" } }] },
    };
    const humanRule1 = {
      block_id: "blk_human_1",
      block_type: 12,
      bullet: { elements: [{ text_run: { content: "值班窗口：每日 09:00-22:00" } }] },
    };
    expect(
      computeManagedAnnouncementSplice([humanRule0, humanRule1]),
    ).toEqual({ deleteStart: 2, deleteEnd: 2, insertIndex: 2 });

    let rootBlocks: Array<
      DocxBlock & { block_id?: string; children?: string[]; table?: { cells?: string[] } }
    > = [humanRule0, humanRule1];
    const allBlocks = new Map<
      string,
      DocxBlock & { block_id: string; children?: string[]; table?: { cells?: string[] } }
    >([
      ["blk_human_0", humanRule0],
      ["blk_human_1", humanRule1],
    ]);
    const updatedBlockElements = new Map<string, unknown[]>();
    const updatedGridRatios = new Map<string, number[]>();
    const deleteRanges: Array<{ start_index: number; end_index: number }> = [];
    let idSeq = 1;
    let simulatedCrossAppOnce = false;

    const fakeChannel: OutboundAnnouncementLarkChannel = {
      rawClient: {
        docx: {
          v1: {
            chatAnnouncement: {
              get: async () => ({
                code: 0,
                data: { announcement_type: "docx", revision_id: 5 },
              }),
            },
            chatAnnouncementBlock: {
              list: async () => ({
                code: 0,
                data: { items: [...allBlocks.values()], has_more: false },
              }),
              batchUpdate: async ({ data }) => {
                const rawJson = JSON.stringify(data.requests);
                if (!simulatedCrossAppOnce && rawJson.includes("mention_user")) {
                  simulatedCrossAppOnce = true;
                  const err = new Error("Request failed with status code 400");
                  (err as unknown as Record<string, unknown>)["response"] = {
                    status: 400,
                    data: { code: 99992361, msg: "open_id cross app" },
                  };
                  throw err;
                }
                for (const reqItem of data.requests) {
                  if ("update_grid_column_width_ratio" in reqItem) {
                    updatedGridRatios.set(
                      reqItem.block_id,
                      reqItem.update_grid_column_width_ratio.width_ratios,
                    );
                  } else {
                    updatedBlockElements.set(
                      reqItem.block_id,
                      reqItem.update_text_elements.elements,
                    );
                  }
                }
                return { code: 0 };
              },
            },
            chatAnnouncementBlockChildren: {
              get: async () => ({
                code: 0,
                data: { items: [...rootBlocks], has_more: false },
              }),
              batchDelete: async ({ data }) => {
                deleteRanges.push(data);
                rootBlocks.splice(data.start_index, data.end_index - data.start_index);
                return { code: 0 };
              },
              create: async ({ path: p, data }) => {
                const created = data.children.map((blk) => {
                  const blkId = `blk_gen_${idSeq++}`;
                  if (blk.block_type === 24) {
                    const col0 = `blk_col_${idSeq++}`;
                    const col1 = `blk_col_${idSeq++}`;
                    allBlocks.set(col0, { block_id: col0, block_type: 25, children: [] });
                    allBlocks.set(col1, { block_id: col1, block_type: 25, children: [] });
                    const node = { ...blk, block_id: blkId, children: [col0, col1] };
                    allBlocks.set(blkId, node);
                    return node;
                  }
                  if (blk.block_type === 19 || blk.block_type === 34) {
                    const txtId = `blk_container_txt_${idSeq++}`;
                    allBlocks.set(txtId, { block_id: txtId, block_type: 2 });
                    const node = { ...blk, block_id: blkId, children: [txtId] };
                    allBlocks.set(blkId, node);
                    return node;
                  }
                  if (blk.block_type === 31) {
                    const prop = (
                      blk["table"] as { property: { row_size: number; column_size: number } }
                    ).property;
                    const totalCells = prop.row_size * prop.column_size;
                    const cells: string[] = [];
                    for (let c = 0; c < totalCells; c++) {
                      const cellId = `blk_cell_${idSeq++}`;
                      const cellTxtId = `blk_cell_txt_${idSeq++}`;
                      allBlocks.set(cellTxtId, { block_id: cellTxtId, block_type: 2 });
                      allBlocks.set(cellId, {
                        block_id: cellId,
                        block_type: 32,
                        children: [cellTxtId],
                      });
                      cells.push(cellId);
                    }
                    const node = {
                      ...blk,
                      block_id: blkId,
                      children: cells,
                      table: { ...(blk["table"] as object), cells },
                    };
                    allBlocks.set(blkId, node);
                    return node;
                  }
                  const node = { ...blk, block_id: blkId };
                  allBlocks.set(blkId, node);
                  return node;
                });

                if (p.block_id === p.chat_id) {
                  const idx = data.index ?? rootBlocks.length;
                  rootBlocks.splice(idx, 0, ...created);
                } else {
                  const parentNode = allBlocks.get(p.block_id);
                  if (parentNode) {
                    parentNode.children = [
                      ...(parentNode.children ?? []),
                      ...created.map((c) => c.block_id),
                    ];
                  }
                }
                return { code: 0, data: { children: created } };
              },
            },
          },
        },
      },
    };

    const client = new ChannelAnnouncementBoardClient({
      resolveChannel: () => fakeChannel,
      baseDelayMs: 1,
      interWriteDelayMs: 0,
    });

    const first = buildStatusBoardPayload({
      agent: {
        botName: "PodAgent",
        roleDescription: "负责安全日志监控与代码修复",
      },
      suspended: [
        {
          threadId: "om_1",
          title: "审批项 A",
          lifecycle: "suspended",
          waitingOn: "ou_other_app_id_12345",
          blockingReason: "请确认",
          updatedAtMs: 100,
        },
      ],
      processing: [
        {
          threadId: "om_2",
          title: "网关检查",
          lifecycle: "processing",
          progressSummary: "步骤 1/3 · 拉取近 1h 指标",
          updatedAtMs: 120,
        },
      ],
      closed: [],
      schedules: [
        {
          name: "网关巡检",
          cadence: "每 10 分钟",
          status: "active",
          detail: "运行正常",
        },
      ],
    });

    await client.replaceManagedAnnouncementBoard("oc_test", first.payload);

    expect(deleteRanges).toHaveLength(0);
    expect(rootBlocks[0]?.block_id).toBe("blk_human_0");
    expect(rootBlocks[1]?.block_id).toBe("blk_human_1");
    expect([...updatedGridRatios.values()]).toEqual([[58, 42]]);

    const allUpdatedJson = JSON.stringify([...updatedBlockElements.values()]);
    expect(allUpdatedJson).toContain("负责安全日志监控与代码修复");
    expect(allUpdatedJson).toContain("@ou_other_app_id_12345");
    expect(allUpdatedJson).not.toContain("mention_user");
    expect(allUpdatedJson).toContain("网关巡检");
    expect(allUpdatedJson).toContain("1/3");

    const firstTotalCount = rootBlocks.length;
    // Second refresh (unblocked calm state -> 0 Spotlights!) deletes ONLY [2, firstTotalCount), keeping human blocks [0, 2) untouched!
    const second = buildStatusBoardPayload({
      agent: { botName: "PodAgent", roleDescription: "负责安全日志监控与代码修复" },
      suspended: [],
      processing: [],
      closed: [{ threadId: "om_1", title: "审批项 A", lifecycle: "closed", updatedAtMs: 1_700_000_000_000 }],
    });
    expect(second.payload.spotlights).toHaveLength(0);
    await client.replaceManagedAnnouncementBoard("oc_test", second.payload);

    expect(deleteRanges).toEqual([{ start_index: 2, end_index: firstTotalCount }]);
    expect(rootBlocks[0]?.block_id).toBe("blk_human_0");
    expect(rootBlocks[1]?.block_id).toBe("blk_human_1");
  });

  it("automatically renders legacy 'doc' group announcements via im.v1.chatAnnouncement while backing off on missing 99991672 scopes", async () => {
    const store = await SessionStore.load(join(rootDir, "sessions.json"));
    let nowMs = 1_000_000;
    let metaCalls = 0;
    const replacedCalls: Array<{ chatId: string; announcementType?: "doc" | "docx" }> = [];

    const client: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async (chatId) => {
        metaCalls += 1;
        if (chatId === "oc_legacy_doc") {
          return { announcementType: "doc", revisionId: 0 };
        }
        const err = new Error("Access denied");
        (err as unknown as Record<string, unknown>)["response"] = {
          status: 400,
          data: {
            code: 99991672,
            msg: "One of the following scopes is required: [im:chat.announcement:read]",
          },
        };
        throw err;
      },
      replaceManagedAnnouncementBoard: async (chatId, _payload, opts) => {
        replacedCalls.push({ chatId, announcementType: opts?.announcementType });
      },
    };

    const board = new AnnouncementBoardManager({
      botId: "bot-beta",
      sessionStore: store,
      client,
      resolveLobbyDir: (chatId) => join(rootDir, `lobby-${chatId}`),
      getChatPolicy: () => ({ enabled: true, maxClosed: 3 }),
      throttleMs: 0,
      now: () => nowMs,
    });

    await board.notePatrolHeartbeat({ chatId: "oc_legacy_doc", silentSuppressed: true });
    expect(metaCalls).toBe(1);
    expect(replacedCalls).toEqual([{ chatId: "oc_legacy_doc", announcementType: "doc" }]);

    await board.notePatrolHeartbeat({ chatId: "oc_missing_scope", silentSuppressed: true });
    await board.notePatrolHeartbeat({ chatId: "oc_missing_scope", silentSuppressed: true });
    expect(metaCalls).toBe(2);

    nowMs += 11 * 60_000;
    await board.notePatrolHeartbeat({ chatId: "oc_missing_scope", silentSuppressed: true });
    expect(metaCalls).toBe(3);
  });

  it("splices legacy 'doc' 1.0 announcements atomically, preserves human header blocks, and sanitizes lobby prompt open_ids", async () => {
    expect(
      deriveTopicDisplayTitle({
        rootText:
          "开发者甲（ou_000000000000000000000001）在群主区 @Agent 请求：「帮我排查网关 502 超时配置」",
        threadId: "om_topic_clean",
      }),
    ).toBe("开发者甲：帮我排查网关 502 超时配置");
    expect(
      deriveTopicDisplayTitle({
        rootText: "背景摘要：owner（ou_000000000000000000000002）核对定时巡检日志目录",
        threadId: "om_topic_clean2",
      }),
    ).toBe("owner核对定时巡检日志目录");

    const existingBlocks = [
      {
        type: "paragraph",
        paragraph: {
          elements: [{ type: "textRun", textRun: { text: "本群人工置顶公告" } }],
          location: { zoneId: "0", startIndex: 1, endIndex: 9 },
        },
      },
      {
        type: "paragraph",
        paragraph: {
          elements: [{ type: "textRun", textRun: { text: "驻场 Agent 看板" } }],
          location: { zoneId: "0", startIndex: 10, endIndex: 21 },
        },
      },
      {
        type: "callout",
        callout: {
          location: { zoneId: "0", startIndex: 22, endIndex: 23 },
        },
      },
      {
        type: "paragraph",
        paragraph: {
          elements: [],
          location: { zoneId: "0", startIndex: 24, endIndex: 24 },
        },
      },
    ];
    expect(computeLegacyDocAnnouncementSplice(existingBlocks)).toEqual({
      anchorStartIndex: 10,
      docEndIndex: 24,
    });

    const built = buildStatusBoardPayload({
      agent: {
        botName: "PodAgent",
        roleDescription: "负责代码审查与巡检",
        groupCharterExcerpt: "对线保持静默 · 高危操作先确认",
      },
      suspended: [],
      processing: [],
      closed: [
        {
          threadId: "om_1",
          title: "网关超时排查",
          lifecycle: "closed",
          topicLink: "https://applink.feishu.cn/client/thread/open?open_thread_id=omt_1",
          updatedAtMs: 1_700_000_000_000,
        },
      ],
      schedules: [
        {
          name: "安全日志巡检",
          cadence: "每 10 分钟",
          status: "active",
          detail: "运行正常",
        },
      ],
    });
    const converted = convertPayloadToLegacyDocBlocks(built.payload);
    expect(converted.blocks.map((b) => b["type"])).toEqual([
      "paragraph",
      "callout",
      "paragraph",
      "table",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect(JSON.stringify(converted.blocks)).toContain("快捷指令与用法");
    expect(JSON.stringify(converted.blocks)).toContain("/charter");

    const patchPayloads: Array<{ revision: string; requests?: string[] }> = [];
    const fakeChannel: OutboundAnnouncementLarkChannel = {
      rawClient: {
        im: {
          v1: {
            chatAnnouncement: {
              get: async () => ({
                code: 0,
                data: {
                  revision: "7",
                  content: JSON.stringify({ body: { blocks: existingBlocks } }),
                },
              }),
              patch: async ({ data }) => {
                patchPayloads.push(data);
                return { code: 0 };
              },
            },
          },
        },
        docx: {
          v1: {
            chatAnnouncement: {
              get: async () => ({ code: 0, data: { announcement_type: "doc", revision_id: 7 } }),
            },
            chatAnnouncementBlock: {
              list: async () => ({ code: 0, data: { items: [] } }),
              batchUpdate: async () => ({ code: 0 }),
            },
            chatAnnouncementBlockChildren: {
              get: async () => ({ code: 0, data: { items: [] } }),
              batchDelete: async () => ({ code: 0 }),
              create: async () => ({ code: 0, data: { children: [] } }),
            },
          },
        },
      },
    };
    const client = new ChannelAnnouncementBoardClient({
      resolveChannel: () => fakeChannel,
      baseDelayMs: 1,
      interWriteDelayMs: 0,
    });
    await client.replaceManagedAnnouncementBoard("oc_legacy_doc", built.payload, {
      announcementType: "doc",
    });
    expect(patchPayloads).toHaveLength(1);
    expect(patchPayloads[0]?.revision).toBe("7");
    expect(patchPayloads[0]?.requests).toHaveLength(2);
    const delReq = JSON.parse(patchPayloads[0]!.requests![0]!);
    const insReq = JSON.parse(patchPayloads[0]!.requests![1]!);
    expect(delReq.deleteContentRangeRequest.deleteRange).toEqual({
      zoneId: "0",
      startIndex: 10,
      endIndex: 24,
    });
    expect(insReq.insertBlocksRequest.location).toEqual({
      zoneId: "0",
      index: 10,
    });
  });

  it("reflects silent patrol check-in notes and silentFilteredCount from patrol-health.json without double-counting", async () => {
    const store = await SessionStore.load(join(rootDir, "sessions-patrol.json"));
    const lobbyDir = join(rootDir, "lobby-oc_patrol_board");
    const patrolPath = join(lobbyDir, ".larkway", "patrol-health.json");
    await recordSilentPatrolCheckin(patrolPath, {
      note: "全部接口 P99 正常，无误报",
      ok: true,
      timestamp: 1_700_000_120_000,
    });

    const snapshots: string[] = [];
    const client: OutboundAnnouncementBoardClient = {
      getAnnouncementMeta: async () => ({ announcementType: "docx", revisionId: 1 }),
      replaceManagedAnnouncementBoard: async (_chatId, payload) => {
        snapshots.push(JSON.stringify(payload));
      },
    };

    const board = new AnnouncementBoardManager({
      botId: "bot-patrol",
      sessionStore: store,
      client,
      resolveLobbyDir: () => lobbyDir,
      getChatPolicy: () => ({ enabled: true, maxClosed: 3 }),
      throttleMs: 0,
    });

    await board.refreshNow("oc_patrol_board");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toContain("全部接口 P99 正常，无误报");
    expect(snapshots[0]).toContain("静默过滤 ");
    expect(snapshots[0]).toContain("\"content\":\"1\"");

    // notePatrolHeartbeat increments state.silentFilteredCount to 1 — Math.max(1, 1) stays 1 (no double-count)
    await board.notePatrolHeartbeat({
      chatId: "oc_patrol_board",
      silentSuppressed: true,
      summary: "全部接口 P99 正常，无误报",
    });
    const latest = snapshots[snapshots.length - 1]!;
    expect(latest).toContain("\"content\":\"1\"");
    expect(latest).not.toContain("\"content\":\"2\"");
  });
});
