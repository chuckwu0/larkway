/**
 * Tests for src/lark/channelClient.ts — channelMsgToLarkEvent mapping.
 *
 * The fidelity guarantee: the SDK's raw im.message.receive_v1 body must be
 * reconstructed into a lark-cli-identical LarkMessageEvent so lark/message.ts
 * gets the routing fields, mentions, text and attachment keys it parses.
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
// The REAL SDK module (no hoisted vi.mock of it in this file). Every vi.doMock
// of the SDK below passes DefaultCache through, since connect() builds one
// cache per channel (a mock without it would throw); realCreateLarkChannel
// backs the WP-3 tests that drive the SDK's own inbound pipeline, and
// EventDispatcher + normalize pin the live raw shape.
import {
  DefaultCache,
  EventDispatcher,
  LoggerLevel,
  createLarkChannel as realCreateLarkChannel,
  normalize,
} from "@larksuiteoapi/node-sdk";
import {
  CHANNEL_CACHE_SWEEP_MS,
  ExpiringChannelCache,
  channelMsgToLarkEvent,
  extractCardActionFormValue,
  inboundBatchDelayLogLine,
  installQuestionFormResubmitAllowance,
  normalizeChannelCardAction,
  resolveInboundBatchDelayMs,
  resolveOpenChatDiscoveryMs,
  resolveRecoveredThreadId,
  synthesizeCardActionEvent,
  type ChannelCardAction,
} from "./channelClient.js";
import { silentSdkLogger } from "./sdkLogger.js";
import type { LarkMessageEvent } from "./transport.js";

/**
 * A message whose raw has the LIVE delivery's shape: the SDK's EventDispatcher
 * flattens the v2 envelope, so `sender` / `message` sit at the top of raw —
 * there is no `event` wrapper. (The old nested fixture here is what hid the
 * live raw path never matching.) It carries no SDK text, so its content is
 * the raw JSON verbatim; for a full live message use `liveSdkMessage`, which
 * pins the shape to the real SDK.
 */
function rawEvent(message: Record<string, unknown>, openId = "ou_sender") {
  return {
    raw: {
      schema: "2.0",
      event_id: "ev_test",
      event_type: "im.message.receive_v1",
      sender: { sender_id: { open_id: openId }, sender_type: "user" },
      message,
    },
  };
}

/** The unflattened envelope form — what gap-fill builds around a list item. */
function nestedRawEvent(message: Record<string, unknown>, openId = "ou_sender") {
  return {
    raw: { event: { message, sender: { sender_id: { open_id: openId } } } },
  };
}

const TEST_BOT = { openId: "ou_bot", name: "bot" };

/**
 * What createLarkChannel hands its "message" handler for a single (un-merged)
 * message: the v2 WS envelope run through the SDK's own EventDispatcher (which
 * flattens it) and normalize (with the raw kept, as includeRawEvent does).
 */
async function liveSdkMessage(message: Record<string, unknown>, openId = "ou_sender") {
  const envelope = {
    schema: "2.0",
    header: {
      event_id: `ev_${String(message["message_id"])}`,
      event_type: "im.message.receive_v1",
      app_id: "cli_test",
      tenant_key: "tenant_test",
      create_time: "1780000000000",
    },
    event: { sender: { sender_id: { open_id: openId }, sender_type: "user" }, message },
  };
  let raw: unknown;
  const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
    "im.message.receive_v1": async (data: unknown) => {
      raw = data;
    },
  } as Parameters<EventDispatcher["register"]>[0]);
  await dispatcher.invoke(envelope, { needCheck: false });
  return normalize(raw as Parameters<typeof normalize>[0], {
    botIdentity: TEST_BOT,
    stripBotMentions: true,
    includeRaw: true,
  });
}

/**
 * node-sdk 1.67.0 mergeBatch: the LAST message's fields (ids, raw), texts
 * joined by a blank line, resources unioned by file key.
 */
function sdkMerged<T extends { content: string; resources: Array<{ fileKey: string }> }>(...batch: T[]): T {
  const last = batch[batch.length - 1]!;
  const resources = batch
    .flatMap((m) => m.resources)
    .filter((r, i, all) => all.findIndex((o) => o.fileKey === r.fileKey) === i);
  return { ...last, content: batch.map((m) => m.content).filter(Boolean).join("\n\n"), resources };
}

const POST_WITH_IMAGE = JSON.stringify({
  title: "",
  content: [
    [{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " see the screenshot" }],
    [{ tag: "text", text: "then ask " }, { tag: "at", user_id: "@_user_2" }],
    [{ tag: "code_block", language: "ts", text: "const a = 1;\nconst b = 2;" }],
    [{ tag: "img", image_key: "img_test_1" }],
  ],
});
const BOT_MENTION = [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }];
const BOT_AND_PEER_MENTIONS = [
  ...BOT_MENTION,
  { key: "@_user_2", id: { open_id: "ou_peer" }, name: "Reviewer" },
];

// Round-2 adversarial review fix: exported so main.ts's v3.2 handoff-
// threshold floor warning checks against the REAL resolved discovery
// cadence (env-override-aware), not the raw compile-time default constant.
describe("resolveOpenChatDiscoveryMs", () => {
  const ENV_KEY = "LARKWAY_OPEN_CHAT_DISCOVERY_MS";
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  it("returns the 300s default when neither a ctor value nor the env var is set", () => {
    delete process.env[ENV_KEY];
    expect(resolveOpenChatDiscoveryMs(undefined)).toBe(300_000);
  });

  it("prefers the env var override when no ctor value is given", () => {
    process.env[ENV_KEY] = "900000";
    expect(resolveOpenChatDiscoveryMs(undefined)).toBe(900_000);
  });

  it("prefers an explicit ctor value over the env var", () => {
    process.env[ENV_KEY] = "900000";
    expect(resolveOpenChatDiscoveryMs(60_000)).toBe(60_000);
  });

  it("falls back to the default when the env var is present but not a valid number", () => {
    process.env[ENV_KEY] = "not-a-number";
    expect(resolveOpenChatDiscoveryMs(undefined)).toBe(300_000);
  });
});

describe("channelMsgToLarkEvent", () => {
  it("reconstructs a lark-cli-shaped event from the raw body (no SDK text: post + mentions verbatim)", () => {
    const content = JSON.stringify({ title: "", content: [[{ tag: "at", user_id: "ou_bot" }, { tag: "text", text: " hi" }]] });
    const ev = channelMsgToLarkEvent(
      rawEvent({
        message_id: "om_1",
        chat_id: "oc_1",
        chat_type: "group",
        content,
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }],
        create_time: "1780000000000",
        thread_id: "omt_1",
      }),
    );
    expect(ev).not.toBeNull();
    expect(ev!.message_id).toBe("om_1");
    expect(ev!.chat_id).toBe("oc_1");
    expect(ev!.thread_id).toBe("omt_1");
    expect(ev!.sender_id).toBe("ou_sender");
    expect(ev!.content).toBe(content); // RAW string passed through verbatim
    expect(ev!.mentions?.[0]?.id.open_id).toBe("ou_bot");
  });

  it("falls back to message_id as thread anchor for a top-level @ (no thread_id/root_id)", () => {
    const ev = channelMsgToLarkEvent(
      rawEvent({ message_id: "om_top", chat_id: "oc_1", chat_type: "group", content: "{}" }),
    );
    expect(ev!.thread_id).toBe("om_top");
  });

  it("prefers thread_id, then root_id, for thread anchor", () => {
    const ev = channelMsgToLarkEvent(
      rawEvent({ message_id: "om_2", chat_id: "oc_1", content: "{}", root_id: "om_root" }),
    );
    expect(ev!.thread_id).toBe("om_root");
  });

  it("carries root_id so the worktree/session key unifies a top-level @ + its in-thread replies", async () => {
    // Regression (2026-05-30 full-flow E2E): a top-level @ is keyed by message_id;
    // its in-thread reply carries thread_id=omt_… AND root_id=<the top-level msg>.
    // root_id MUST land on the event so parseMessage's threadId = root_id ??
    // message_id resolves the reply to the SAME key (= the top-level msg id),
    // not a fresh per-reply worktree. Tie channelMsgToLarkEvent → parseMessage.
    const { parseMessage } = await import("./message.js");

    const top = channelMsgToLarkEvent(
      rawEvent({ message_id: "om_root", chat_id: "oc_1", chat_type: "group", content: "{}" }),
    );
    const reply = channelMsgToLarkEvent(
      rawEvent({
        message_id: "om_reply",
        chat_id: "oc_1",
        chat_type: "group",
        content: "{}",
        thread_id: "omt_xyz",
        root_id: "om_root",
      }),
    );
    expect(top!.root_id).toBeUndefined();
    expect(reply!.root_id).toBe("om_root");
    // The actual worktree/session key — both resolve to the SAME thread root.
    expect(parseMessage(top!).threadId).toBe("om_root");
    expect(parseMessage(reply!).threadId).toBe("om_root"); // NOT om_reply
  });

  it("returns null when routing essentials are missing (no message_id/chat/sender)", () => {
    expect(channelMsgToLarkEvent({ raw: { message: {} } })).toBeNull();
    expect(channelMsgToLarkEvent({ raw: { event: { message: {} } } })).toBeNull();
  });

  it("still reads the nested { event: { message, sender } } shape gap-fill builds", () => {
    const content = JSON.stringify({ text: "@_user_1 recovered" });
    const ev = channelMsgToLarkEvent(
      nestedRawEvent(
        { message_id: "om_gap", chat_id: "oc_1", chat_type: "group", content, root_id: "om_root" },
        "ou_gap_sender",
      ),
    );
    expect(ev!.content).toBe(content);
    expect(ev!.sender_id).toBe("ou_gap_sender");
    expect(ev!.root_id).toBe("om_root");
  });

  it("reads the FLAT raw the live SDK delivers (no `event` key): routing + mentions from raw", async () => {
    const msg = await liveSdkMessage({
      message_id: "om_live",
      root_id: "om_root",
      parent_id: "om_parent",
      thread_id: "omt_1",
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 hi" }),
      create_time: "1780000000000",
      mentions: BOT_MENTION,
    });
    // The shape contract this module depends on — pinned to the real SDK.
    expect(msg.raw).toMatchObject({ event_type: "im.message.receive_v1", message: { message_id: "om_live" } });
    expect((msg.raw as Record<string, unknown>)["event"]).toBeUndefined();

    const ev = channelMsgToLarkEvent(msg);
    expect(ev!.mentions?.[0]?.id.open_id).toBe("ou_bot"); // was always undefined on live traffic
    expect(ev!.sender_id).toBe("ou_sender");
    expect(ev!.root_id).toBe("om_root");
    expect(ev!.parent_id).toBe("om_parent");
    expect(ev!.thread_id).toBe("omt_1");
    expect(ev!.create_time).toBe("1780000000000");
  });

  it("a live text message keeps the SDK text, which keeps a peer's @name (raw text would lose it)", async () => {
    const msg = await liveSdkMessage({
      message_id: "om_text",
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 ask @_user_2 about it" }),
      mentions: BOT_AND_PEER_MENTIONS,
    });
    const { parseMessage } = await import("./message.js");
    expect(parseMessage(channelMsgToLarkEvent(msg)!).text).toBe("ask @Reviewer about it");
  });

  it("a live post keeps the SDK's markdown text AND attaches its inline images", async () => {
    const msg = await liveSdkMessage({
      message_id: "om_post",
      chat_id: "oc_1",
      chat_type: "group",
      message_type: "post",
      content: POST_WITH_IMAGE,
      mentions: BOT_AND_PEER_MENTIONS,
    });
    const { parseMessage } = await import("./message.js");
    const parsed = parseMessage(channelMsgToLarkEvent(msg)!);
    expect(parsed.attachments).toEqual([{ fileKey: "img_test_1", fileType: "image" }]);
    // Paragraphs, the code block's lines and the peer's @name survive — the raw
    // post through message.ts would be one space-joined line without "Reviewer".
    // (node-sdk 1.67.0 renders a post `at` node holding an `@_user_N`
    // placeholder as "@" + placeholder, hence "@@Reviewer"; not pinned here.)
    expect(parsed.text).toMatch(/see the screenshot\nthen ask @+Reviewer/);
    expect(parsed.text).toContain("const a = 1;\nconst b = 2;");
  });

  it("a live image message keeps its image_key (was synthesized as markdown text)", async () => {
    const msg = await liveSdkMessage({
      message_id: "om_live_img",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "image",
      content: JSON.stringify({ image_key: "img_test_2" }),
      create_time: "1780000000000",
    });
    const ev = channelMsgToLarkEvent(msg);
    expect(ev!.chat_type).toBe("p2p");

    const { parseMessage } = await import("./message.js");
    const parsed = parseMessage(ev!);
    expect(parsed.attachments).toEqual([{ fileKey: "img_test_2", fileType: "image" }]);
    expect(parsed.text).toBe("![image](img_test_2)"); // the SDK tag, as before
  });

  it("a live file message is attached AND keeps the SDK tag with its file name as text", async () => {
    const msg = await liveSdkMessage({
      message_id: "om_live_file",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "file",
      content: JSON.stringify({ file_key: "file_test_1", file_name: "report.pdf" }),
    });
    const { parseMessage } = await import("./message.js");
    const parsed = parseMessage(channelMsgToLarkEvent(msg)!);
    expect(parsed.attachments).toEqual([{ fileKey: "file_test_1", fileType: "file", fileName: "report.pdf" }]);
    expect(parsed.text).toBe('<file key="file_test_1" name="report.pdf"/>');
  });

  it("a live task share keeps its raw keys, so the task guid reaches the agent", async () => {
    const content = JSON.stringify({
      task_id: "task-guid-test",
      summary: { title: "", content: [[{ tag: "text", text: "Ship the fix" }]] },
      due_time: "0000",
    });
    const msg = await liveSdkMessage({
      message_id: "om_todo",
      chat_id: "oc_1",
      chat_type: "p2p",
      message_type: "todo",
      content,
    });
    const ev = channelMsgToLarkEvent(msg);
    expect(JSON.parse(ev!.content)).toMatchObject(JSON.parse(content) as object);

    const { parseMessage } = await import("./message.js");
    expect(parseMessage(ev!).text).toBe("[飞书任务] Ship the fix (task_guid=task-guid-test)");
  });

  it("a debounce-merged burst keeps every message's text and attaches every image in it", async () => {
    // The SDK folds a same-chat burst into ONE message whose raw is only the
    // LAST message's — here the second image. Raw content alone would drop
    // the first image and the question.
    const burst = sdkMerged(
      await liveSdkMessage({
        message_id: "om_b1",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_burst_1" }),
      }),
      await liveSdkMessage({
        message_id: "om_b2",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "what changed between these two?" }),
      }),
      await liveSdkMessage({
        message_id: "om_b3",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_burst_2" }),
      }),
    );
    const ev = channelMsgToLarkEvent(burst);
    expect(ev!.message_id).toBe("om_b3"); // the SDK reports the burst under its last message

    const { parseMessage } = await import("./message.js");
    const parsed = parseMessage(ev!);
    expect(parsed.text).toBe(
      "![image](img_burst_1)\n\nwhat changed between these two?\n\n![image](img_burst_2)",
    );
    expect(parsed.attachments).toEqual([
      { fileKey: "img_burst_2", fileType: "image" },
      { fileKey: "img_burst_1", fileType: "image" },
    ]);
  });

  it("a burst ending in a file keeps the earlier text and still attaches the file", async () => {
    const burst = sdkMerged(
      await liveSdkMessage({
        message_id: "om_f1",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "summarize this" }),
      }),
      await liveSdkMessage({
        message_id: "om_f2",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "file",
        content: JSON.stringify({ file_key: "file_burst", file_name: "notes.txt" }),
      }),
    );
    const { parseMessage } = await import("./message.js");
    const parsed = parseMessage(channelMsgToLarkEvent(burst)!);
    expect(parsed.text).toBe('summarize this\n\n<file key="file_burst" name="notes.txt"/>');
    expect(parsed.attachments).toEqual([{ fileKey: "file_burst", fileType: "file", fileName: "notes.txt" }]);
  });

  it("a burst ending in a task share keeps the earlier text and still carries the guid", async () => {
    const burst = sdkMerged(
      await liveSdkMessage({
        message_id: "om_t1",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "please take this one" }),
      }),
      await liveSdkMessage({
        message_id: "om_t2",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "todo",
        content: JSON.stringify({
          task_id: "task-guid-burst",
          summary: { title: "", content: [[{ tag: "text", text: "Fix login" }]] },
          due_time: "0000",
        }),
      }),
    );
    const { parseMessage } = await import("./message.js");
    const text = parseMessage(channelMsgToLarkEvent(burst)!).text;
    expect(text).toContain("please take this one");
    expect(text).toContain("Fix login");
    expect(text).toContain("task_guid=task-guid-burst");
  });

  it("falls back to normalized fields when raw is absent + synthesizes text content", () => {
    const ev = channelMsgToLarkEvent({
      messageId: "om_n",
      chatId: "oc_n",
      senderId: "ou_n",
      chatType: "group",
      content: "<at user_id=\"ou_bot\">Lee-QA</at> 帮我 review MR 4025",
      createTime: 123,
    });
    expect(ev).not.toBeNull();
    expect(ev!.message_id).toBe("om_n");
    expect(ev!.thread_id).toBe("om_n");
    // content synthesized as lark TEXT json with @-markup stripped — message.ts
    // JSON.parses it and extracts the text (the bug was empty content here).
    const parsed = JSON.parse(ev!.content) as { text: string };
    expect(parsed.text).toBe("帮我 review MR 4025");
  });
});

describe("ChannelClient live message → inbound queue (SDK raw shape)", () => {
  afterEach(() => {
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("queues a live flat-raw image with its key, and a burst ending in one with every message's text", async () => {
    const lone = await liveSdkMessage({
      message_id: "om_lone",
      chat_id: "oc_a",
      chat_type: "p2p",
      message_type: "image",
      content: JSON.stringify({ image_key: "img_lone" }),
    });
    const burst = sdkMerged(
      await liveSdkMessage({
        message_id: "om_burst_1",
        chat_id: "oc_b",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 first question" }),
        mentions: BOT_MENTION,
      }),
      // Last in the burst is an image: its raw is all the SDK keeps.
      await liveSdkMessage({
        message_id: "om_burst_2",
        chat_id: "oc_b",
        chat_type: "p2p",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_burst" }),
      }),
    );

    const handlers: Record<string, ((arg: unknown) => unknown) | undefined> = {};
    const ch = {
      botIdentity: TEST_BOT,
      on(event: string, handler: (arg: unknown) => unknown) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (_cmd: string, _args: string[], cb: (err: null, r: { stdout: string; stderr: string }) => void) =>
        cb(null, { stdout: "[]", stderr: "" }),
    }));
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => ch }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    const queued: LarkMessageEvent[] = [];
    void (async () => {
      for await (const ev of client.events()) queued.push(ev);
    })();
    for (let i = 0; i < 100 && !handlers["message"]; i++) await new Promise((r) => setTimeout(r, 10));

    handlers["message"]!(lone);
    handlers["message"]!(burst);
    for (let i = 0; i < 50 && queued.length < 2; i++) await new Promise((r) => setTimeout(r, 10));

    expect(queued.map((e) => e.message_id)).toEqual(["om_lone", "om_burst_2"]);
    const { parseMessage } = await import("./message.js");
    expect(parseMessage(queued[0]!).attachments).toEqual([{ fileKey: "img_lone", fileType: "image" }]);
    const burstParsed = parseMessage(queued[1]!);
    expect(burstParsed.text).toBe("first question\n\n![image](img_burst)");
    expect(burstParsed.attachments).toEqual([{ fileKey: "img_burst", fileType: "image" }]);

    await client.close();
  });
});

// ---------------------------------------------------------------------------
// cardAction synthesis (the new card-button interaction)
// ---------------------------------------------------------------------------

function cardAction(value: unknown, messageId = "om_card"): ChannelCardAction {
  return {
    messageId,
    chatId: "oc_1",
    operator: { openId: "ou_clicker", name: "运营" },
    action: { value, tag: "button" },
  };
}

describe("synthesizeCardActionEvent", () => {
  it("recovers the agent-declared choice value verbatim + routes to the RECORDED thread", async () => {
    const { parseMessage } = await import("./message.js");
    const cardThreads = new Map<string, string>([["om_card", "omt_thread"]]);
    // card.ts emits value={larkway_choice:<value>}; the agent declared this value.
    const ev = synthesizeCardActionEvent(
      cardAction({ larkway_choice: "采用方案A" }),
      cardThreads,
    );
    expect(ev).not.toBeNull();
    expect(ev!.thread_id).toBe("omt_thread"); // routed to the card's recorded thread
    expect(ev!.root_id).toBe("omt_thread"); // parseMessage must resume this session key
    expect(ev!["larkway_trigger_type"]).toBe("card_action");
    expect(parseMessage(ev!).threadId).toBe("omt_thread");
    expect(ev!.message_id).toBe("om_card");
    expect(ev!.chat_id).toBe("oc_1");
    expect(ev!.sender_id).toBe("ou_clicker");
    const parsed = JSON.parse(ev!.content) as { text: string };
    expect(parsed.text).toBe("采用方案A"); // agent's declared value, verbatim
  });

  it("tolerates a bare-string value (forward-compat / hand-rolled cards)", () => {
    const cardThreads = new Map([["om_card", "omt_thread"]]);
    const ev = synthesizeCardActionEvent(cardAction("继续重构这个组件"), cardThreads);
    expect(JSON.parse(ev!.content).text).toBe("继续重构这个组件");
  });

  it("NO-OPS (returns null) when the thread cannot be resolved — never wrong-routes", () => {
    const cardThreads = new Map<string, string>(); // empty: card unknown to this process
    const ev = synthesizeCardActionEvent(
      cardAction({ larkway_choice: "采用方案A" }),
      cardThreads,
    );
    expect(ev).toBeNull();
  });

  it("NO-OPS when the action value is unusable (null / non-string / empty / unrecognized object)", () => {
    const cardThreads = new Map([["om_card", "omt_thread"]]);
    expect(synthesizeCardActionEvent(cardAction(null), cardThreads)).toBeNull();
    expect(synthesizeCardActionEvent(cardAction(42), cardThreads)).toBeNull();
    expect(synthesizeCardActionEvent(cardAction(""), cardThreads)).toBeNull();
    expect(
      synthesizeCardActionEvent(cardAction({ larkway_choice: "" }), cardThreads),
    ).toBeNull();
    expect(
      synthesizeCardActionEvent(cardAction({ other: "x" }), cardThreads),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Integration: a cardAction click PUSHES a synthesized turn onto the inbound
// queue (consumed via events()); an unresolvable click pushes NOTHING.
// ---------------------------------------------------------------------------

describe("ChannelClient cardAction → inbound queue (integration)", () => {
  it("pushes a synthesized LarkMessageEvent for a card created by this client", async () => {
    // Capture the cardAction handler the client registers + the reply call,
    // by faking createLarkChannel.
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const fakeChannel = {
      botIdentity: { openId: "ou_bot", name: "Lee-QA" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: {
              async reply() {
                return { data: { message_id: "om_card" } };
              },
            },
          },
        },
      },
    };

    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fakeChannel,
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0, // disable pre-connect grace so handler registration is immediate
      channelStaleMs: 0, // disable silent-deaf watchdog so no real-timer interval arms in tests
    });

    // Start consuming → connects the (fake) channel and registers handlers.
    const it = client.events()[Symbol.asyncIterator]();
    const firstEvent = it.next(); // pending until something is pushed
    // Wait a tick for connectChannel() to run + register handlers.
    await new Promise((r) => setTimeout(r, 0));

    // Create a card so cardThreads records om_card -> om_user_anchor.
    await client.outboundCardClient().createCard("om_user_anchor", "{}", { replyInThread: true });

    // Fire a cardAction on that card → should push a synthesized turn. The
    // value is the {larkway_choice:<value>} object card.ts emits per choice.
    handlers["cardAction"]!({
      messageId: "om_card",
      chatId: "oc_1",
      operator: { openId: "ou_clicker" },
      action: { value: { larkway_choice: "继续" }, tag: "button" },
    });

    const { value, done } = await firstEvent;
    expect(done).toBe(false);
    expect(value!.message_id).toBe("om_card");
    expect(value!.thread_id).toBe("om_user_anchor"); // recorded reply anchor
    expect(JSON.parse(value!.content).text).toBe("继续"); // agent-declared value verbatim

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("does NOT push for a cardAction on an unknown card (unresolvable thread)", async () => {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const fakeChannel = {
      botIdentity: { openId: "ou_bot", name: "Lee-QA" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: {} }; } } } } },
    };

    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fakeChannel }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0, // disable pre-connect grace so handler registration is immediate
      channelStaleMs: 0, // disable silent-deaf watchdog so no real-timer interval arms in tests
    });

    const it = client.events()[Symbol.asyncIterator]();
    let pushed = false;
    void it.next().then(() => {
      pushed = true;
    });
    await new Promise((r) => setTimeout(r, 0));

    // Fire on a card never created here → cardThreads has no entry → no-op.
    handlers["cardAction"]!({
      messageId: "om_unknown",
      chatId: "oc_1",
      operator: { openId: "ou_clicker" },
      action: { value: "continue", tag: "button" },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(pushed).toBe(false); // nothing pushed → iterator still pending

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// Constructor validation — recovers the credential-required coverage that
// lived in the deleted client.test.ts. The Channel SDK uses raw credentials,
// so both appId AND appSecret are required.
// ---------------------------------------------------------------------------

describe("ChannelClient — constructor credential validation", () => {
  it("throws when appId is missing", async () => {
    const { ChannelClient } = await import("./channelClient.js");
    expect(
      () =>
        new ChannelClient({
          allowedChatIds: new Set(["oc_1"]),
          botOpenId: "ou_bot",
          // appId intentionally omitted
          appSecret: "secret",
        }),
    ).toThrow(/appId \+ appSecret are required/);
  });

  it("throws when appSecret is missing", async () => {
    const { ChannelClient } = await import("./channelClient.js");
    expect(
      () =>
        new ChannelClient({
          allowedChatIds: new Set(["oc_1"]),
          botOpenId: "ou_bot",
          appId: "cli_x",
          // appSecret intentionally omitted
        }),
    ).toThrow(/appId \+ appSecret are required/);
  });

  it("does NOT throw when both appId and appSecret are provided", async () => {
    const { ChannelClient } = await import("./channelClient.js");
    expect(
      () =>
        new ChannelClient({
          allowedChatIds: new Set(["oc_1"]),
          botOpenId: "ou_bot",
          appId: "cli_x",
          appSecret: "secret",
        }),
    ).not.toThrow();
  });
});

describe("ChannelClient — open chat policy", () => {
  function makeFakeChannel() {
    return {
      botIdentity: { openId: "ou_bot", name: "Lee-QA" },
      on() {},
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: { async reply() { return { data: {} }; } },
            messageReaction: {
              async create() { return { data: { reaction_id: "reaction_1" } }; },
              async delete() {},
            },
          },
        },
      },
    };
  }

  it("does not pass groupAllowlist when chats are empty (default open mode)", async () => {
    let captured: unknown;
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: (opts: unknown) => {
        captured = opts;
        return makeFakeChannel();
      },
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    await client.connect();
    expect((captured as { policy?: Record<string, unknown> }).policy?.["requireMention"]).toBe(true);
    expect((captured as { policy?: Record<string, unknown> }).policy).not.toHaveProperty("groupAllowlist");

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("passes groupAllowlist only when chats are explicitly configured", async () => {
    let captured: unknown;
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: (opts: unknown) => {
        captured = opts;
        return makeFakeChannel();
      },
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    await client.connect();
    expect((captured as { policy?: Record<string, unknown> }).policy?.["groupAllowlist"]).toEqual(["oc_1"]);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("enforces per-chat ambient allowlist, drops bot/non-allowlisted unmentioned messages, and fail-closes prefilter", async () => {
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const fake = {
      ...makeFakeChannel(),
      on(evt: string, fn: (payload: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fake,
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const prefilterCalls: string[] = [];
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      ambientChatIds: new Set(["oc_ambient"]),
      ambientPrefilter: async (ev) => {
        prefilterCalls.push(ev.message_id);
        if (ev.message_id === "om_noise") return { action: "drop" };
        if (ev.message_id === "om_err") throw new Error("timeout");
        return { action: "deliver", mergedText: "merged burst: unusual archive download spike" };
      },
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const received: Array<{ id: string; content: string }> = [];
    const pump = (async () => {
      for await (const ev of client.events()) {
        received.push({ id: ev.message_id, content: ev.content });
      }
    })();
    await client.connect();

    // 1) Unmentioned message in non-ambient group -> dropped before prefilter
    fake.emit("message", {
      messageId: "om_other_grp",
      chatId: "oc_normal",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: false,
      content: "hello",
    });
    // 2) Bot/app message in ambient group -> dropped (anti-self-excitation)
    fake.emit("message", {
      messageId: "om_bot_self",
      chatId: "oc_ambient",
      chatType: "group",
      senderId: "ou_other_bot",
      senderType: "app",
      mentionedBot: false,
      content: "bot status",
    });
    // 3) Prefilter drop + prefilter error (fail-closed)
    fake.emit("message", {
      messageId: "om_noise",
      chatId: "oc_ambient",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: false,
      content: "哈哈",
    });
    fake.emit("message", {
      messageId: "om_err",
      chatId: "oc_ambient",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: false,
      content: "test error",
    });
    // 4) Prefilter deliver with mergedText
    fake.emit("message", {
      messageId: "om_signal",
      chatId: "oc_ambient",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: false,
      content: "unusual archive download spike",
    });
    // 5) Explicit @bot in non-ambient group -> bypasses prefilter and delivers
    fake.emit("message", {
      messageId: "om_at_normal",
      chatId: "oc_normal",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: true,
      content: "please check",
    });

    await new Promise((r) => setTimeout(r, 30));
    await client.close();
    await pump;

    expect(prefilterCalls).toEqual(["om_noise", "om_err", "om_signal"]);
    expect(received.map((r) => r.id).sort()).toEqual(["om_at_normal", "om_signal"]);
    const signalItem = received.find((r) => r.id === "om_signal");
    expect(JSON.parse(signalItem!.content).text).toBe("merged burst: unusual archive download spike");

    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("hot-updates inbound chat allowlists and ambient Personal Agent policy live via updateInboundConfig without reconnecting WS", async () => {
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const policyUpdates: Array<Record<string, unknown>> = [];
    const fake = {
      ...makeFakeChannel(),
      updatePolicy(partial: Record<string, unknown>) {
        policyUpdates.push(partial);
      },
      on(evt: string, fn: (payload: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fake,
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_initial"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const received: string[] = [];
    const pump = (async () => {
      for await (const ev of client.events()) {
        received.push(ev.message_id);
      }
    })();
    await client.connect();

    // Before hot-update: oc_upgraded is rejected by allowedChatIds
    fake.emit("message", {
      messageId: "om_before_upgrade",
      chatId: "oc_upgraded",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: true,
      content: "hello before upgrade",
    });

    // Live hot-reload upgrades oc_upgraded to ambient Personal Agent mode without restart!
    client.updateInboundConfig({
      allowedChatIds: new Set(["oc_initial", "oc_upgraded"]),
      ambientChatIds: new Set(["oc_upgraded"]),
      ambientPrefilter: async () => ({ action: "deliver" }),
    });
    expect(policyUpdates).toEqual([
      {
        requireMention: false,
        groupAllowlist: ["oc_initial", "oc_upgraded"],
      },
    ]);

    fake.emit("message", {
      messageId: "om_after_upgrade_ambient",
      chatId: "oc_upgraded",
      chatType: "group",
      senderId: "ou_human",
      mentionedBot: false,
      content: "ambient request after hot-reload",
    });

    await new Promise((r) => setTimeout(r, 30));
    await client.close();
    await pump;

    expect(received).toEqual(["om_after_upgrade_ambient"]);

    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("allows allowlisted external alerting bots into ambient prefilter (even when @-ing another human) while strictly blocking self and unlisted bots", async () => {
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const fake = {
      ...makeFakeChannel(),
      on(evt: string, fn: (payload: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fake,
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const prefilterSeen: Array<{ id: string; senderType?: string }> = [];
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      ambientChatIds: new Set(["oc_incident"]),
      // Deliberately include own botOpenId & appId alongside trusted alert bot to verify self-excitation guard.
      ambientAllowedBotSenders: new Set(["ou_alert_bot", "ou_self_bot", "cli_self_app"]),
      ambientPrefilter: async (ev) => {
        prefilterSeen.push({ id: ev.message_id, senderType: ev.sender_type });
        return { action: "deliver" };
      },
      botOpenId: "ou_self_bot",
      appId: "cli_self_app",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const received: string[] = [];
    const pump = (async () => {
      for await (const ev of client.events()) {
        received.push(ev.message_id);
      }
    })();
    await client.connect();

    // 1) Self bot message (even though misconfigured in allowlist) -> 0ms drop
    fake.emit("message", {
      messageId: "om_self",
      chatId: "oc_incident",
      chatType: "group",
      senderId: "ou_self_bot",
      senderType: "bot",
      mentionedBot: false,
      content: "self message loop guard",
    });
    // 2) Unlisted external bot -> 0ms drop
    fake.emit("message", {
      messageId: "om_unlisted_bot",
      chatId: "oc_incident",
      chatType: "group",
      senderId: "ou_other_bot",
      senderType: "bot",
      mentionedBot: false,
      content: "random bot chatter",
    });
    // 3) Allowlisted alert bot mentioning an on-call human -> passes to prefilter with sender_type intact
    fake.emit("message", {
      messageId: "om_alert_bot",
      chatId: "oc_incident",
      chatType: "group",
      senderId: "ou_alert_bot",
      senderType: "bot",
      mentionedBot: false,
      content: "P0 security alert on endpoint",
      raw: {
        sender: { sender_type: "bot", sender_id: { open_id: "ou_alert_bot" } },
        message: {
          message_id: "om_alert_bot",
          chat_id: "oc_incident",
          chat_type: "group",
          message_type: "post",
          content: JSON.stringify({ text: "P0 security alert on endpoint" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_oncall_human" }, name: "OnCall" }],
        },
      },
    });
    // 4) Hot-remove alert bot from allowlist -> next alert message is dropped
    await new Promise((r) => setTimeout(r, 20));
    client.updateInboundConfig({
      allowedChatIds: new Set(),
      ambientChatIds: new Set(["oc_incident"]),
      ambientAllowedBotSenders: undefined,
      ambientPrefilter: async (ev) => {
        prefilterSeen.push({ id: ev.message_id, senderType: ev.sender_type });
        return { action: "deliver" };
      },
    });
    fake.emit("message", {
      messageId: "om_alert_after_remove",
      chatId: "oc_incident",
      chatType: "group",
      senderId: "ou_alert_bot",
      senderType: "bot",
      mentionedBot: false,
      content: "alert after removal",
    });

    await new Promise((r) => setTimeout(r, 30));
    await client.close();
    await pump;

    expect(prefilterSeen).toEqual([{ id: "om_alert_bot", senderType: "bot" }]);
    expect(received).toEqual(["om_alert_bot"]);

    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("bypasses ambientPrefilter for in-thread bare /stop from a human (even in Mode 1 groups) while dropping non-/stop unmentioned thread replies", async () => {
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const fake = {
      botIdentity: { openId: "ou_bot", name: "Test Bot" },
      async connect() {},
      async disconnect() {},
      on(evt: string, fn: (payload: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fake }));

    const { ChannelClient } = await import("./channelClient.js");
    const prefilterCalls: string[] = [];
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_mode1", "oc_mode2"]),
      ambientChatIds: new Set(["oc_mode2"]),
      ambientPrefilter: async (ev) => {
        prefilterCalls.push(ev.message_id);
        return { action: "drop", reason: "should_not_run_for_stop" };
      },
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const received: string[] = [];
    const pump = (async () => {
      for await (const ev of client.events()) received.push(ev.message_id);
    })();
    await client.connect();

    // 1) Bare /stop inside an omt_* topic in Mode 2 group -> delivered directly without calling prefilter
    fake.emit("message", {
      messageId: "om_stop_m2",
      chatId: "oc_mode2",
      chatType: "group",
      senderId: "ou_human",
      senderType: "user",
      mentionedBot: false,
      content: "/stop",
      raw: {
        message: {
          message_id: "om_stop_m2",
          chat_id: "oc_mode2",
          chat_type: "group",
          root_id: "om_topic_root_1",
          thread_id: "omt_topic_1",
          message_type: "text",
          content: JSON.stringify({ text: "/stop" }),
        },
        sender: { sender_type: "user", sender_id: { open_id: "ou_human" } },
      },
    });
    // 2) Bare /stop inside an omt_* topic in Mode 1 group -> also delivered directly (silent when idle)
    fake.emit("message", {
      messageId: "om_stop_m1",
      chatId: "oc_mode1",
      chatType: "group",
      senderId: "ou_human",
      senderType: "user",
      mentionedBot: false,
      content: "/stop",
      raw: {
        message: {
          message_id: "om_stop_m1",
          chat_id: "oc_mode1",
          chat_type: "group",
          root_id: "om_topic_root_2",
          thread_id: "omt_topic_2",
          message_type: "text",
          content: JSON.stringify({ text: "/stop" }),
        },
        sender: { sender_type: "user", sender_id: { open_id: "ou_human" } },
      },
    });
    // 3) Regular unmentioned human chat inside an omt_* topic -> stays dropped (never dispatched)
    fake.emit("message", {
      messageId: "om_chatter_in_thread",
      chatId: "oc_mode2",
      chatType: "group",
      senderId: "ou_human",
      senderType: "user",
      mentionedBot: false,
      content: "等下我再看看",
      raw: {
        message: {
          message_id: "om_chatter_in_thread",
          chat_id: "oc_mode2",
          chat_type: "group",
          root_id: "om_topic_root_1",
          thread_id: "omt_topic_1",
          message_type: "text",
          content: JSON.stringify({ text: "等下我再看看" }),
        },
        sender: { sender_type: "user", sender_id: { open_id: "ou_human" } },
      },
    });
    // 4) In-thread /stop explicitly @-ing another human -> dropped (targeted elsewhere)
    fake.emit("message", {
      messageId: "om_stop_other_human",
      chatId: "oc_mode2",
      chatType: "group",
      senderId: "ou_human",
      senderType: "user",
      mentionedBot: false,
      content: "@Other /stop",
      raw: {
        message: {
          message_id: "om_stop_other_human",
          chat_id: "oc_mode2",
          chat_type: "group",
          root_id: "om_topic_root_1",
          thread_id: "omt_topic_1",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 /stop" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_other_human" }, name: "Other" }],
        },
        sender: { sender_type: "user", sender_id: { open_id: "ou_human" } },
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    await client.close();
    await pump;

    expect(received).toEqual(["om_stop_m2", "om_stop_m1"]);
    expect(prefilterCalls).toEqual([]);

    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

describe("ChannelClient — processing reaction ack", () => {
  interface ReactionCall {
    op: "create" | "delete";
    messageId: string;
    reactionId?: string;
    emoji?: string;
  }

  /**
   * Fake channel whose reaction calls stay pending until the test settles
   * them, so "returns before the round trip" and "removal lands after its
   * add" are observable without timers.
   */
  function makeReactionChannel(opts: { createThrowsSync?: boolean } = {}) {
    const calls: ReactionCall[] = [];
    const creates: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const deletes: Array<() => void> = [];
    const deleteFailures: Array<(e: unknown) => void> = [];
    const fakeChannel = {
      botIdentity: { openId: "ou_bot", name: "Test Bot" },
      on() {},
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: { async reply() { return { data: {} }; } },
            messageReaction: {
              create(payload: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) {
                calls.push({
                  op: "create",
                  messageId: payload.path.message_id,
                  emoji: payload.data.reaction_type.emoji_type,
                });
                if (opts.createThrowsSync) throw new Error("sync SDK failure");
                return new Promise((resolve, reject) => creates.push({ resolve, reject }));
              },
              delete(payload: { path: { message_id: string; reaction_id: string } }) {
                calls.push({
                  op: "delete",
                  messageId: payload.path.message_id,
                  reactionId: payload.path.reaction_id,
                });
                return new Promise<void>((resolve, reject) => {
                  deletes.push(resolve);
                  deleteFailures.push(reject);
                });
              },
            },
          },
        },
      },
    };
    return { calls, creates, deletes, deleteFailures, fakeChannel };
  }

  async function connectedClient(fakeChannel: unknown) {
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fakeChannel }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      openChatDiscoveryMs: 0,
    });
    await client.connect();
    return client;
  }

  /** Let chained promise callbacks run (no timers involved). */
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  /**
   * Unhandled rejections raised while `body` runs. The reaction calls are no
   * longer awaited by the handler, so a rejection on one of their floating
   * chains would surface here (and in production as crash-guard noise).
   */
  async function unhandledRejectionsDuring(body: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = [];
    const onRejection = (reason: unknown) => {
      seen.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      await body();
      await flush();
      await flush();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    return seen;
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("adds a temporary reaction and removes the same reaction id", async () => {
    const { calls, creates, deletes, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    await client.addProcessingReaction("om_user");
    await flush();
    creates[0]!.resolve({ data: { reaction_id: "reaction_1" } });
    await client.removeProcessingReaction("om_user");
    await flush();
    deletes[0]!();
    await client.close();

    expect(calls).toEqual([
      { op: "create", messageId: "om_user", emoji: "Typing" },
      { op: "delete", messageId: "om_user", reactionId: "reaction_1" },
    ]);
  });

  it("is a zero-call no-op for synthetic-* message IDs (topic_dispatch / wake)", async () => {
    const { calls, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    await client.addProcessingReaction("synthetic-topic-dispatch-om_1-0");
    await client.removeProcessingReaction("synthetic-topic-dispatch-om_1-0");
    await client.addProcessingReaction("synthetic-wake-abc123");
    await client.removeProcessingReaction("synthetic-wake-abc123");
    await flush();
    await client.close();

    expect(calls).toEqual([]);
  });

  it("returns before either round trip lands, and a removal made mid-add still removes it", async () => {
    const { calls, creates, deletes, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    // Both calls resolve while the create is still on the wire.
    await client.addProcessingReaction("om_user");
    await client.removeProcessingReaction("om_user");
    await flush();
    expect(calls).toEqual([{ op: "create", messageId: "om_user", emoji: "Typing" }]);

    // The delete is chained behind the add: it fires once the id is known.
    creates[0]!.resolve({ data: { reaction_id: "reaction_1" } });
    await flush();
    expect(calls).toEqual([
      { op: "create", messageId: "om_user", emoji: "Typing" },
      { op: "delete", messageId: "om_user", reactionId: "reaction_1" },
    ]);
    deletes[0]!();
    await client.close();
  });

  it("swallows reaction add failures so message handling can continue", async () => {
    const { calls, creates, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    // A removal chained behind an add that then fails has nothing to delete.
    await expect(client.addProcessingReaction("om_user")).resolves.toBeUndefined();
    await expect(client.removeProcessingReaction("om_user")).resolves.toBeUndefined();
    creates[0]!.reject(new Error("permission denied"));
    await flush();
    expect(calls.map((c) => c.op)).toEqual(["create"]);
    await client.close();
  });

  it("forgets a failed add, so the next add for the message tries again", async () => {
    const { calls, creates, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    await client.addProcessingReaction("om_user");
    await flush();
    creates[0]!.reject(new Error("rate limited"));
    await flush();
    await client.addProcessingReaction("om_user");
    await flush();
    expect(calls.map((c) => c.op)).toEqual(["create", "create"]);
    creates[1]!.resolve({ data: { reaction_id: "reaction_2" } });
    await client.close();
  });

  it("absorbs a synchronous SDK throw from the add", async () => {
    const { calls, fakeChannel } = makeReactionChannel({ createThrowsSync: true });
    const client = await connectedClient(fakeChannel);

    await expect(client.addProcessingReaction("om_user")).resolves.toBeUndefined();
    await expect(client.removeProcessingReaction("om_user")).resolves.toBeUndefined();
    await flush();

    expect(calls.map((c) => c.op)).toEqual(["create"]);
    await client.close();
  });

  it("treats a create that resolves without a result as a failed add", async () => {
    const { calls, creates, deletes, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    const rejections = await unhandledRejectionsDuring(async () => {
      await client.addProcessingReaction("om_user");
      await flush();
      creates[0]!.resolve(undefined);
      await flush();
      // Forgotten like any failed add: the next add creates again, and a
      // removal chained behind that one deletes what it made.
      await client.addProcessingReaction("om_user");
      await client.removeProcessingReaction("om_user");
      await flush();
      creates[1]!.resolve({ data: { reaction_id: "reaction_2" } });
      await flush();
      deletes[0]!();
    });

    expect(rejections).toEqual([]);
    expect(calls).toEqual([
      { op: "create", messageId: "om_user", emoji: "Typing" },
      { op: "create", messageId: "om_user", emoji: "Typing" },
      { op: "delete", messageId: "om_user", reactionId: "reaction_2" },
    ]);
    await client.close();
  });

  it("contains non-Error rejections from create and delete", async () => {
    const { calls, creates, deleteFailures, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    const rejections = await unhandledRejectionsDuring(async () => {
      await client.addProcessingReaction("om_a");
      creates[0]!.reject(undefined);
      await flush();
      await client.addProcessingReaction("om_b");
      creates[1]!.resolve({ data: { reaction_id: "reaction_b" } });
      await client.removeProcessingReaction("om_b");
      await flush();
      deleteFailures[0]!(undefined);
      await flush();
    });

    expect(rejections).toEqual([]);
    expect(calls.map((c) => c.op)).toEqual(["create", "create", "delete"]);
    await client.close();
  });

  it("logs the duration of each reaction round trip", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { creates, deletes, fakeChannel } = makeReactionChannel();
      const client = await connectedClient(fakeChannel);

      await client.addProcessingReaction("om_user");
      await client.removeProcessingReaction("om_user");
      await client.addProcessingReaction("om_other");
      await flush();
      creates[0]!.resolve({ data: { reaction_id: "reaction_1" } });
      creates[1]!.reject(new Error("rate limited"));
      await flush();
      deletes[0]!();
      await client.close();

      const infoLines = info.mock.calls.map((args) => String(args[0]));
      expect(infoLines).toContainEqual(
        expect.stringMatching(/processing reaction added message=om_user reaction=reaction_1 emoji=Typing ms=\d+$/),
      );
      expect(infoLines).toContainEqual(
        expect.stringMatching(/processing reaction removed message=om_user reaction=reaction_1 ms=\d+$/),
      );
      expect(warn.mock.calls.map((args) => String(args[0]))).toContainEqual(
        expect.stringMatching(/add processing reaction failed for om_other after \d+ms: rate limited$/),
      );
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it("treats a repeated add or remove as a no-op", async () => {
    const { calls, creates, deletes, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);

    await client.addProcessingReaction("om_user");
    await client.addProcessingReaction("om_user");
    await flush();
    creates[0]!.resolve({ data: { reaction_id: "reaction_1" } });
    await client.removeProcessingReaction("om_user");
    await client.removeProcessingReaction("om_user");
    await flush();
    deletes.forEach((resolve) => resolve());
    await client.close();

    expect(calls.map((c) => c.op)).toEqual(["create", "delete"]);
  });

  it("close() waits for a removal still on the wire", async () => {
    const { calls, creates, deletes, fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);
    await client.addProcessingReaction("om_user");
    await flush();
    creates[0]!.resolve({ data: { reaction_id: "reaction_1" } });
    await client.removeProcessingReaction("om_user");
    await flush();
    expect(calls.map((c) => c.op)).toEqual(["create", "delete"]);

    let closed = false;
    const closing = client.close().then(() => {
      closed = true;
    });
    await flush();
    expect(closed).toBe(false);
    deletes[0]!();
    await closing;
    expect(closed).toBe(true);
  });

  it("close() gives up on a hung reaction call after the drain bound", async () => {
    const { fakeChannel } = makeReactionChannel();
    const client = await connectedClient(fakeChannel);
    await client.addProcessingReaction("om_user"); // create never settles

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let closed = false;
    const closing = client.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(closed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// WP-3 inbound safety options. Each bot gets its own SDK cache (multi-bot
// dedup fix) and LARKWAY_INBOUND_BATCH_DELAY_MS sets the SDK's inbound
// debounce (larkway default 0; "sdk" keeps the SDK's own). The last tests feed the options ChannelClient
// actually built into REAL SDK channels (no network: connect() is never
// called) and drive the SDK's inbound pipeline directly — the entry its WS
// event handler calls — to pin how node-sdk 1.67.0 treats them.
// ---------------------------------------------------------------------------
describe("ChannelClient — inbound safety options (WP-3)", () => {
  const ENV_KEY = "LARKWAY_INBOUND_BATCH_DELAY_MS";
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
    vi.useRealTimers();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  function makeFakeChannel() {
    return {
      botIdentity: { openId: "ou_bot", name: "Test Bot" },
      on() {},
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: {} }; } } } } },
    };
  }

  /** Connect `count` ChannelClients (one per bot) and return the options each passed to the SDK. */
  async function capturedChannelOptions(count: number): Promise<Array<Record<string, unknown>>> {
    const captured: Array<Record<string, unknown>> = [];
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: (opts: Record<string, unknown>) => {
        captured.push(opts);
        return makeFakeChannel();
      },
    }));
    const { ChannelClient } = await import("./channelClient.js");
    for (let i = 0; i < count; i++) {
      const client = new ChannelClient({
        allowedChatIds: new Set(),
        botOpenId: `ou_test_bot_${i}`,
        appId: `cli_test_bot_${i}`,
        appSecret: "secret",
        connectGraceMs: 0,
        openChatDiscoveryMs: 0,
      });
      await client.connect();
      await client.close();
    }
    return captured;
  }

  interface SdkInbound {
    on(event: "message", handler: (msg: { messageId: string; content: string }) => void): void;
    /** SDK-private inbound pipeline entry (stale → dedup → policy → batch → dispatch). */
    safety: { pushMessage(msg: Record<string, unknown>): Promise<void> };
  }

  function realChannel(opts: Record<string, unknown>): SdkInbound {
    return realCreateLarkChannel({
      ...(opts as unknown as Parameters<typeof realCreateLarkChannel>[0]),
      logger: silentSdkLogger,
    }) as unknown as SdkInbound;
  }

  function groupMessage(messageId: string, content = "hi") {
    return {
      messageId,
      chatId: "oc_test_group",
      chatType: "group",
      senderId: "ou_test_user",
      content,
      rawContentType: "text",
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: Date.now(),
      raw: {},
    };
  }

  /** The same @-both-bots message reaches bot A's WS, then bot B's `gapMs` later. */
  async function deliverToBothBots(
    optsA: Record<string, unknown>,
    optsB: Record<string, unknown>,
    messageId: string,
    gapMs: number,
  ): Promise<string[]> {
    const got: string[] = [];
    const a = realChannel(optsA);
    const b = realChannel(optsB);
    a.on("message", () => got.push("botA"));
    b.on("message", () => got.push("botB"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await a.safety.pushMessage(groupMessage(messageId));
    await vi.advanceTimersByTimeAsync(gapMs);
    await b.safety.pushMessage(groupMessage(messageId));
    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();
    return got;
  }

  it("resolveInboundBatchDelayMs: unset/empty/non-numeric default to 0; \"sdk\" keeps the SDK default; negatives clamp to 0", () => {
    delete process.env[ENV_KEY];
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "";
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "  ";
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "abc";
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "sdk";
    expect(resolveInboundBatchDelayMs()).toBeUndefined();
    process.env[ENV_KEY] = " SDK ";
    expect(resolveInboundBatchDelayMs()).toBeUndefined();
    process.env[ENV_KEY] = "0";
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "-5";
    expect(resolveInboundBatchDelayMs()).toBe(0);
    process.env[ENV_KEY] = "250";
    expect(resolveInboundBatchDelayMs()).toBe(250);
  });

  it("the boot line says whether the delay is the default and how to get the SDK timing back", () => {
    expect(inboundBatchDelayLogLine(0, undefined)).toBe(
      "inbound debounce 0ms (default; LARKWAY_INBOUND_BATCH_DELAY_MS=sdk restores the SDK's 600ms / 2000ms)",
    );
    expect(inboundBatchDelayLogLine(0, "abc")).toContain("(LARKWAY_INBOUND_BATCH_DELAY_MS;");
    expect(inboundBatchDelayLogLine(250, "250")).toMatch(/^inbound debounce 250ms \(LARKWAY_INBOUND_BATCH_DELAY_MS;/);
    expect(inboundBatchDelayLogLine(undefined, "sdk")).toContain("SDK default 600ms / 2000ms");
  });

  it("gives every bot its own cache instance and defaults the debounce to 0 when the env is unset", async () => {
    delete process.env[ENV_KEY];
    const [a, b] = await capturedChannelOptions(2);
    expect(a!["cache"]).toBeInstanceOf(DefaultCache);
    expect(b!["cache"]).toBeInstanceOf(DefaultCache);
    // A fresh module instance (resetModules), so compare by class name.
    expect((a!["cache"] as object).constructor.name).toBe(ExpiringChannelCache.name);
    expect(a!["cache"]).not.toBe(b!["cache"]);
    expect(a!["safety"]).toEqual({ batch: { text: { delayMs: 0 } } });
    expect(b!["safety"]).toEqual({ batch: { text: { delayMs: 0 } } });
  });

  it("passes no safety config (SDK default timing) when the env is \"sdk\"", async () => {
    process.env[ENV_KEY] = "sdk";
    const [opts] = await capturedChannelOptions(1);
    expect(opts).not.toHaveProperty("safety");
  });

  it("the per-bot cache drops expired entries (the dedup ids) on a write after the sweep interval; unexpired and non-expiring entries stay", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const cache = new ExpiringChannelCache();
      const t0 = Date.now();
      await cache.set("om_test_old", "1", t0 + 1_000, { namespace: "channel:seen" });
      await cache.set("om_test_live", "1", t0 + 12 * 3_600_000, { namespace: "channel:seen" });
      await cache.set("app_ticket", "ticket");
      vi.setSystemTime(t0 + CHANNEL_CACHE_SWEEP_MS - 1);
      await cache.set("om_test_next", "1", t0 + 12 * 3_600_000, { namespace: "channel:seen" });
      expect(cache.values.size).toBe(4); // expired but not swept yet (reads ignore it)
      expect(await cache.get("om_test_old", { namespace: "channel:seen" })).toBeUndefined();
      vi.setSystemTime(t0 + CHANNEL_CACHE_SWEEP_MS);
      await cache.set("om_test_later", "1", t0 + 13 * 3_600_000, { namespace: "channel:seen" });
      expect([...cache.values.keys()].sort()).toEqual([
        "app_ticket",
        "channel:seen/om_test_later",
        "channel:seen/om_test_live",
        "channel:seen/om_test_next",
      ]);
      expect(await cache.get("om_test_live", { namespace: "channel:seen" })).toBe("1");
      expect(await cache.get("app_ticket")).toBe("ticket");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the SDK's dedup ids land in the per-bot cache, still dedup a redelivery, and are swept once expired", async () => {
    delete process.env[ENV_KEY];
    const [opts] = await capturedChannelOptions(1);
    const cache = opts!["cache"] as DefaultCache;
    const seenKeys = () => [...cache.values.keys()].filter((k) => String(k).startsWith("channel:seen/"));
    const got: string[] = [];
    const ch = realChannel(opts!);
    ch.on("message", (msg) => got.push(msg.messageId));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await ch.safety.pushMessage(groupMessage("om_test_first"));
      await vi.advanceTimersByTimeAsync(3_000);
      await ch.safety.pushMessage(groupMessage("om_test_first")); // WS redelivery
      await vi.advanceTimersByTimeAsync(3_000);
      expect(got).toEqual(["om_test_first"]);
      expect(seenKeys()).toEqual(["channel:seen/om_test_first"]);

      // Past the SDK's 12h dedup TTL and a sweep interval: the next write drops it.
      vi.setSystemTime(Date.now() + 12 * 3_600_000 + CHANNEL_CACHE_SWEEP_MS);
      await ch.safety.pushMessage(groupMessage("om_test_second"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(got).toEqual(["om_test_first", "om_test_second"]);
      expect(seenKeys()).toEqual(["channel:seen/om_test_second"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes only batch.text.delayMs when LARKWAY_INBOUND_BATCH_DELAY_MS is set", async () => {
    process.env[ENV_KEY] = "0";
    const [opts] = await capturedChannelOptions(1);
    expect(opts!["safety"]).toEqual({ batch: { text: { delayMs: 0 } } });
  });

  it("two bots both receive a message that @-mentions both, 700ms apart, under the SDK's default debounce", async () => {
    process.env[ENV_KEY] = "sdk";
    const [a, b] = await capturedChannelOptions(2);
    expect(await deliverToBothBots(a!, b!, "om_test_multibot_default", 700)).toEqual(["botA", "botB"]);

    // Control: the pre-fix options (no cache → the SDK's process-global one)
    // drop bot B's copy as a duplicate — the bug the per-bot cache fixes.
    const withoutCache = (opts: Record<string, unknown>) => {
      const copy = { ...opts };
      delete copy["cache"];
      return copy;
    };
    expect(
      await deliverToBothBots(withoutCache(a!), withoutCache(b!), "om_test_multibot_shared", 700),
    ).toEqual(["botA"]);
  });

  it("two bots both receive it 50ms apart with the debounce at 0", async () => {
    process.env[ENV_KEY] = "0";
    const [a, b] = await capturedChannelOptions(2);
    expect(await deliverToBothBots(a!, b!, "om_test_multibot_zero", 50)).toEqual(["botA", "botB"]);
  });

  it("the SDK keeps its other batch defaults around the override", async () => {
    // "sdk": the SDK's own default — short text waits 600ms.
    process.env[ENV_KEY] = "sdk";
    const [dflt] = await capturedChannelOptions(1);
    // Unset: larkway's default 0.
    delete process.env[ENV_KEY];
    const [unset] = await capturedChannelOptions(1);
    // 0: dispatch at once — the 2000ms long-message wait is skipped too.
    process.env[ENV_KEY] = "0";
    const [zero] = await capturedChannelOptions(1);
    // 250: only the short window changes; long text keeps the SDK's 2000ms.
    process.env[ENV_KEY] = "250";
    const [custom] = await capturedChannelOptions(1);

    async function dispatchDelayMs(opts: Record<string, unknown>, messageId: string, content: string) {
      const channel = realChannel(opts);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const t0 = Date.now();
      let at: number | undefined;
      channel.on("message", () => {
        at ??= Date.now() - t0;
      });
      await channel.safety.pushMessage(groupMessage(messageId, content));
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      return at;
    }

    const long = "x".repeat(1_200);
    expect(await dispatchDelayMs(dflt!, "om_test_batch_default", "hi")).toBe(600);
    expect(await dispatchDelayMs(unset!, "om_test_batch_unset_short", "hi")).toBe(0);
    expect(await dispatchDelayMs(unset!, "om_test_batch_unset_long", long)).toBe(0);
    expect(await dispatchDelayMs(zero!, "om_test_batch_zero_short", "hi")).toBe(0);
    expect(await dispatchDelayMs(zero!, "om_test_batch_zero_long", long)).toBe(0);
    expect(await dispatchDelayMs(custom!, "om_test_batch_custom_short", "hi")).toBe(250);
    expect(await dispatchDelayMs(custom!, "om_test_batch_custom_long", long)).toBe(2_000);
  });
});


// ---------------------------------------------------------------------------
// Pre-connect restart grace — the one-shot delay before opening the WS so a
// stale Feishu long-conn slot from a just-killed bridge releases first.
// Precedence: ctor option > env LARKWAY_CONNECT_GRACE_MS > default 3000;
// value 0 disables.
// ---------------------------------------------------------------------------

describe("ChannelClient — pre-connect restart grace", () => {
  /** Build a fake channel that records when connect() was actually called. */
  function makeFakeChannel(connectLog: { calledAt: number | null }) {
    return {
      botIdentity: { openId: "ou_bot", name: "Lee-QA" },
      on() {},
      async connect() {
        connectLog.calledAt = Date.now();
      },
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: {} }; } } } } },
    };
  }

  it("grace=0 connects immediately (no delay)", async () => {
    const connectLog = { calledAt: null as number | null };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => makeFakeChannel(connectLog),
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0, // disable silent-deaf watchdog so no real-timer interval arms in tests
    });

    await client.connect();
    expect(connectLog.calledAt).not.toBeNull(); // channel.connect() ran

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("grace>0 delays the connect by ~graceMs (fake timers)", async () => {
    const connectLog = { calledAt: null as number | null };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => makeFakeChannel(connectLog),
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 1000,
      channelStaleMs: 0, // disable silent-deaf watchdog so no real-timer interval arms in tests
    });

    vi.useFakeTimers();
    const p = client.connect();
    // Before the grace elapses, the underlying channel.connect() has NOT run.
    await Promise.resolve();
    expect(connectLog.calledAt).toBeNull();
    // Advance past the grace window → the delayed connect proceeds.
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(connectLog.calledAt).not.toBeNull();
    vi.useRealTimers();

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("grace is applied at most once across repeated connect() calls", async () => {
    const connectLog = { calledAt: null as number | null };
    let createCount = 0;
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => {
        createCount++;
        return makeFakeChannel(connectLog);
      },
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0, // disable silent-deaf watchdog so no real-timer interval arms in tests
    });

    await client.connect();
    await client.connect(); // idempotent: already connected → no second channel
    expect(createCount).toBe(1);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// BL-15: WS reconnect gap-fill — after "reconnected", messages that arrived
// during the gap are fetched from history and dispatched. Dedup prevents a
// message delivered live over WS from being double-dispatched.
// ---------------------------------------------------------------------------

describe("ChannelClient — gap-fill after reconnect (BL-15)", () => {
  /** Build a fake channel whose handlers can be fired by tests. */
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: {
              async reply() { return { data: { message_id: "om_reply" } }; },
            },
          },
        },
      },
    };
    return { ch, handlers };
  }

  it("dispatches a gap message that @-mentions the bot and was NOT delivered live", async () => {
    // The gap message is in the lark-cli list output but never came over the WS.
    const gapMessageId = "om_gap_1";
    const gapContent = JSON.stringify({ text: "@bot 帮我处理一下" });

    // Mock lark-cli to return one gap message that mentions the bot.
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const items = [
          {
            message_id: gapMessageId,
            chat_id: "oc_1",
            chat_type: "group",
            content: gapContent,
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
        ];
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
      },
    }));
    // Single doMock bound to chObj — the client's createLarkChannel returns THIS
    // channel, so chObj.handlers gets populated when the client registers. (A prior
    // throwaway doMock here created a race under load where the import sometimes
    // bound to a channel nobody captured → handlers never registered → flaky.)
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    // Drain dispatched events into an array (don't rely on "the first event IS the
    // gap message" — that ordering is fragile under full-suite parallel load and
    // made this test flaky).
    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();
    // Wait until the client has registered its channel handlers. setTimeout(0) is
    // NOT enough under full-suite parallel load (the async connect may not have run
    // yet → handlers["reconnected"] undefined → `!(undefined)` throws, a 6ms flaky
    // fail). Poll until the handler exists.
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Simulate reconnecting (records lastDisconnectAt) then reconnected (triggers gap-fill).
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    // gap-fill is async; poll until it dispatches (generous 2s deadline — passes as
    // soon as gap-fill completes, only fails if it genuinely never dispatches).
    for (let i = 0; i < 100 && !dispatched.includes(gapMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dispatched).toContain(gapMessageId);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("dispatches a gap thread reply nested under chat-messages-list thread_replies", async () => {
    const rootMessageId = "om_thread_root";
    const replyMessageId = "om_thread_reply";

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const items = [
          {
            message_id: rootMessageId,
            chat_id: "oc_1",
            chat_type: "group",
            content: JSON.stringify({ text: "@other root task" }),
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [{ id: { open_id: "ou_other" } }],
            thread_id: "omt_topic",
            thread_replies: [
              {
                message_id: replyMessageId,
                chat_id: "oc_1",
                chat_type: "group",
                content: JSON.stringify({ text: "@bot 断线期间在旧话题里被@了" }),
                sender: { id: "ou_sender" },
                create_time: String(Date.now()),
                mentions: [{ id: { open_id: "ou_bot" } }],
                thread_id: "omt_topic",
                root_id: "",
              },
              "malformed-reply",
            ],
          },
        ];
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched: Array<{ messageId: string; rootId?: string }> = [];
    void (async () => {
      for await (const ev of client.events()) {
        dispatched.push({
          messageId: ev.message_id,
          rootId: typeof ev.root_id === "string" ? ev.root_id : undefined,
        });
      }
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 100 && !dispatched.some((ev) => ev.messageId === replyMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(dispatched).toContainEqual({ messageId: replyMessageId, rootId: rootMessageId });
    expect(dispatched.map((ev) => ev.messageId)).not.toContain(rootMessageId);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("uses live-seen chats for gap-fill when allowedChatIds is empty (open bot)", async () => {
    const liveMessageId = "om_live_open";
    const gapMessageId = "om_gap_open";
    const execArgs: string[][] = [];

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        execArgs.push(args);
        const items = [
          {
            message_id: gapMessageId,
            chat_id: "oc_open",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot 断线期间的新消息" }),
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
        ];
        cb(null, { stdout: JSON.stringify(items), stderr: "" });
      },
    }));

    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();
    for (let i = 0; i < 100 && !chObj.handlers["message"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: liveMessageId,
            chat_id: "oc_open",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot 先实时见过这个群" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 100 && !dispatched.includes(gapMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dispatched).toContain(liveMessageId);
    expect(dispatched).toContain(gapMessageId);
    expect(execArgs.some((args) => args.includes("--chat-id") && args.includes("oc_open"))).toBe(true);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("WP-0: stamps ws_at on live deliveries only (gap-fill replays carry none)", async () => {
    const liveMessageId = "om_live_ws_at";
    const gapMessageId = "om_gap_ws_at";

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const items = [
          {
            message_id: gapMessageId,
            chat_id: "oc_open",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot 断线期间的消息" }),
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
        ];
        cb(null, { stdout: JSON.stringify(items), stderr: "" });
      },
    }));

    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched = new Map<string, unknown>();
    void (async () => {
      for await (const ev of client.events()) dispatched.set(ev.message_id, ev.ws_at);
    })();
    for (let i = 0; i < 100 && !chObj.handlers["message"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const before = Date.now();
    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: liveMessageId,
            chat_id: "oc_open",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot 实时消息" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    const after = Date.now();
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 100 && !dispatched.has(gapMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const liveWsAt = dispatched.get(liveMessageId);
    expect(typeof liveWsAt).toBe("number");
    expect(liveWsAt as number).toBeGreaterThanOrEqual(before);
    expect(liveWsAt as number).toBeLessThanOrEqual(after);
    expect(dispatched.has(gapMessageId)).toBe(true);
    expect(dispatched.get(gapMessageId)).toBeUndefined();

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("persists live-seen chats so open-bot gap-fill survives bridge restart", async () => {
    const larkwayDir = await mkdtemp(path.join(tmpdir(), "larkway-seen-chats-"));

    vi.resetModules();
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      larkwayDir,
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    void (async () => {
      for await (const _ev of client.events()) {
        // drain events
      }
    })();
    for (let i = 0; i < 100 && !chObj.handlers["message"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: "om_persist",
            chat_id: "oc_persist",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot 记住这个群" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });

    const cachePath = path.join(larkwayDir, "runtime", "channel-seen-chats", "cli_x.json");
    let cached = "";
    for (let i = 0; i < 100; i++) {
      try {
        cached = await readFile(cachePath, "utf8");
        if (cached.includes("oc_persist")) break;
      } catch {
        // wait below
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    // Persisted shape: { chats, chatTypes } — types ride along so p2p chats
    // stay p2p-dispatchable across restarts (2026-07-17 message-loss fix).
    const parsedCache = JSON.parse(cached) as { chats: string[]; chatTypes: Record<string, string> };
    expect(parsedCache.chats).toContain("oc_persist");
    expect(parsedCache.chatTypes["oc_persist"]).toBe("group");

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("discovers bot-joined chats and gap-fills recent @ messages in open mode", async () => {
    const gapMessageId = "om_open_discovered";
    const execArgs: string[][] = [];

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        execArgs.push(args);
        if (args.includes("+chat-list")) {
          cb(null, {
            stdout: JSON.stringify({
              ok: true,
              data: {
                chats: [{ chat_id: "oc_discovered", name: "新加入的群" }],
                has_more: false,
                page_token: "",
              },
            }),
            stderr: "",
          });
          return;
        }
        if (args.includes("+chat-messages-list")) {
          cb(null, {
            stdout: JSON.stringify({
              ok: true,
              data: {
                messages: [
                  {
                    message_id: gapMessageId,
                    chat_id: "oc_discovered",
                    chat_type: "group",
                    content: "@bot 介绍下你自己",
                    sender: { id: "ou_sender" },
                    create_time: String(Date.now()),
                    // lark-cli currently returns this compact string shape,
                    // while raw WS events use { id: { open_id } }.
                    mentions: [{ id: "ou_bot" }],
                  },
                ],
              },
            }),
            stderr: "",
          });
          return;
        }
        cb(null, { stdout: "{}", stderr: "" });
      },
    }));

    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 60_000,
    });
    // Fire the first discovery run immediately (no startup jitter) so the poll
    // below doesn't race the per-instance jitter delay.
    client.setOpenChatDiscoveryJitterForTest(0);

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();

    for (let i = 0; i < 100 && !dispatched.includes(gapMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(dispatched).toContain(gapMessageId);
    expect(execArgs.some((args) => args.includes("+chat-list"))).toBe(true);
    expect(
      execArgs.some((args) => args.includes("+chat-messages-list") && args.includes("oc_discovered")),
    ).toBe(true);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("does NOT double-dispatch a message that was already delivered live over WS", async () => {
    // Same message_id arrives both live (via WS 'message') AND in the gap-fill list.
    const liveMessageId = "om_live_1";
    const liveContent = JSON.stringify({ text: "@bot 已经实时到了" });

    vi.resetModules();
    // lark-cli returns the same message that was already delivered live.
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const items = [
          {
            message_id: liveMessageId,
            chat_id: "oc_1",
            chat_type: "group",
            content: liveContent,
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
        ];
        cb(null, { stdout: JSON.stringify(items), stderr: "" });
      },
    }));

    const chObj2 = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj2.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
    });

    // Collect all dispatched events.
    const dispatched: string[] = [];
    const collectLoop = async () => {
      for await (const ev of client.events()) {
        dispatched.push(ev.message_id);
        if (dispatched.length >= 1) break; // stop after first
      }
    };
    void collectLoop();
    await new Promise((r) => setTimeout(r, 0)); // let handlers register

    // Deliver the message LIVE via the WS 'message' handler → marks as seen.
    chObj2.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: liveMessageId,
            chat_id: "oc_1",
            chat_type: "group",
            content: liveContent,
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });

    // Now trigger reconnect → gap-fill. The same message_id is in the list
    // but seenMessageIds already has it → must NOT dispatch again.
    chObj2.handlers["reconnecting"]!(undefined);
    chObj2.handlers["reconnected"]!(undefined);

    // Give gap-fill time to run.
    await new Promise((r) => setTimeout(r, 100));

    // Only one dispatch (the live one), NOT two.
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toBe(liveMessageId);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("skips gap-fill and logs when lark-cli returns non-@-bot messages", async () => {
    // Message in history but does NOT mention the bot → should not be dispatched.
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const items = [
          {
            message_id: "om_no_mention",
            chat_id: "oc_1",
            chat_type: "group",
            content: JSON.stringify({ text: "普通消息,没有@bot" }),
            sender: { id: "ou_sender" },
            create_time: String(Date.now()),
            mentions: [], // empty — does NOT mention the bot
          },
        ];
        cb(null, { stdout: JSON.stringify(items), stderr: "" });
      },
    }));

    const chObj3 = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj3.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
    });

    let pushed = false;
    const iter = client.events()[Symbol.asyncIterator]();
    void iter.next().then(() => { pushed = true; });
    await new Promise((r) => setTimeout(r, 0));

    chObj3.handlers["reconnecting"]!(undefined);
    chObj3.handlers["reconnected"]!(undefined);

    // Wait long enough for gap-fill to run.
    await new Promise((r) => setTimeout(r, 150));

    // Nothing dispatched — non-@-bot messages skipped.
    expect(pushed).toBe(false);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// 2026-07-17 p2p message-loss fix:
//   (a) a p2p chat seeded from durable session history (sessions.json) is
//       gap-filled after a restart, and its messages dispatch WITHOUT a
//       mentions match (p2p messages carry no mentions at all — the old gate
//       silently dropped every one of them, so a p2p @ lost during a WS
//       outage was unrecoverable);
//   (b) the bot's OWN p2p replies in the pulled window are not re-dispatched;
//   (c) a chat whose pull fails with 230002 (bot removed from the chat) fails
//       fast (no in-cycle retries), never queues a replay window (the quota
//       amplifier), and is untracked after 3 consecutive cycles.
// ---------------------------------------------------------------------------

describe("ChannelClient — p2p gap-fill across restart + 230002 untracking", () => {
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    return { ch, handlers };
  }

  it("recovers p2p messages after a restart: seeded p2p chat gap-fills without mentions, bot's own replies skipped", async () => {
    const humanMessageId = "om_p2p_gap_human";
    const botOwnMessageId = "om_p2p_gap_botown";

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        // Realistic +chat-messages-list items: NO chat_type field, NO mentions
        // (p2p messages never carry them) — the human message and the bot's
        // own earlier reply both appear in the pulled window.
        const items = [
          {
            message_id: humanMessageId,
            chat_id: "oc_p2ptest",
            content: JSON.stringify({ text: "断线期间发的私聊消息" }),
            sender: { id: "ou_user", sender_type: "user" },
            create_time: String(Date.now()),
          },
          {
            message_id: botOwnMessageId,
            chat_id: "oc_p2ptest",
            content: JSON.stringify({ text: "bot 自己之前的回复" }),
            sender: { id: "ou_bot", sender_type: "app" },
            create_time: String(Date.now()),
          },
        ];
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    // Fresh process = post-restart: no live traffic has taught this client
    // anything. The ONLY knowledge of the p2p chat comes from the seed
    // (main.ts feeds it from sessions.json's chatId/chatType).
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    client.seedTrackedChats([{ chatId: "oc_p2ptest", chatType: "p2p" }]);

    const dispatched: Array<{ messageId: string; chatType?: string }> = [];
    void (async () => {
      for await (const ev of client.events()) {
        dispatched.push({ messageId: ev.message_id, chatType: ev.chat_type });
      }
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 100 && !dispatched.some((d) => d.messageId === humanMessageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // The human p2p message is recovered — reconstructed as chat_type "p2p"
    // (from the seeded type) so session-key derivation matches a live delivery.
    expect(dispatched).toContainEqual({ messageId: humanMessageId, chatType: "p2p" });
    // The bot's own reply is NOT re-dispatched.
    expect(dispatched.map((d) => d.messageId)).not.toContain(botOwnMessageId);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("a chat still keeps the mentions gate when its type is unknown", async () => {
    let execCalls = 0;
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        execCalls++;
        const items = [
          {
            message_id: "om_unknown_type",
            chat_id: "oc_unknowntype",
            content: JSON.stringify({ text: "没有@bot 的普通消息" }),
            sender: { id: "ou_user", sender_type: "user" },
            create_time: String(Date.now()),
          },
        ];
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => chObj.ch,
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    // Seeded WITHOUT a chatType (e.g. an old session record) → the safe
    // pre-existing behavior (mentions gate) applies.
    client.seedTrackedChats([{ chatId: "oc_unknowntype" }]);

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);
    // Wait until gap-fill has actually pulled the chat (execFile called), so a
    // zero-dispatch assertion can't pass vacuously if gap-fill never ran.
    for (let i = 0; i < 100 && execCalls === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 100));

    expect(execCalls).toBeGreaterThan(0);
    expect(dispatched).toHaveLength(0);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("230002 fails fast (no retries), queues no replay window, and untracks the chat after 3 cycles", async () => {
    let execCalls = 0;

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
      ) => {
        execCalls++;
        cb(
          Object.assign(
            new Error(
              "Command failed: lark-cli im +chat-messages-list — " +
                "code: 230002, msg: Bot/User can NOT be out of the chat",
            ),
            { stderr: "code: 230002, msg: Bot/User can NOT be out of the chat" },
          ),
        );
      },
    }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    // If fail-fast regressed, the in-cycle retry backoff would be observable here.
    const backoffs: number[] = [];
    client.setGapFillSleepForTest(async (ms) => {
      backoffs.push(ms);
    });
    client.seedTrackedChats([{ chatId: "oc_gonetest" }]);

    // Cycles 1-2: strikes accumulate; the chat stays tracked, and — the
    // amplifier fix — NO unresolved window is ever queued for replay.
    await client.gapFillForTest(Date.now() - 1000, new Set(["oc_gonetest"]));
    await client.gapFillForTest(Date.now() - 1000, new Set(["oc_gonetest"]));
    expect(client.trackedChatIdsForTest().has("oc_gonetest")).toBe(true);
    expect(client.unresolvedGapWindowsForTest().size).toBe(0);

    // Cycle 3: third consecutive 230002 → untracked.
    await client.gapFillForTest(Date.now() - 1000, new Set(["oc_gonetest"]));
    expect(client.trackedChatIdsForTest().has("oc_gonetest")).toBe(false);
    expect(client.unresolvedGapWindowsForTest().size).toBe(0);

    // Fail-fast: exactly ONE lark-cli attempt per cycle (the old behavior
    // burned 3 retries per cycle against the same deterministic error).
    expect(execCalls).toBe(3);
    expect(backoffs).toHaveLength(0);

    await client.close();
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// resolveRecoveredThreadId — pure thread-anchor resolution for recovered items.
// ---------------------------------------------------------------------------

describe("resolveRecoveredThreadId", () => {
  it("prefers an explicit thread_id over everything else", () => {
    expect(
      resolveRecoveredThreadId({ thread_id: "omt_test_thread", root_id: "om_root" }),
    ).toBe("omt_test_thread");
  });

  it("falls through to root_id when no thread_id", () => {
    expect(resolveRecoveredThreadId({ root_id: "om_root" })).toBe("om_root");
  });

  it("parses open_thread_id=omt_… from message_app_link when no explicit field", () => {
    const link =
      "https://applink.feishu.cn/client/chat/open?openChatId=oc_test_chat&open_thread_id=omt_test_thread&foo=bar";
    expect(resolveRecoveredThreadId({ message_app_link: link })).toBe("omt_test_thread");
  });

  it("ignores parent_id / upper_message_id — an ordinary quote-reply (not in a topic thread) is NOT a thread_reply", () => {
    // Feishu sets parent_id on ANY reply, including a quote-reply with no
    // root_id / open_thread_id. Consulting it would misclassify this as a
    // thread_reply; the live WS path treats it as a plain mention → null here.
    expect(resolveRecoveredThreadId({ parent_id: "om_parent" })).toBeNull();
    expect(resolveRecoveredThreadId({ upper_message_id: "om_upper" })).toBeNull();
  });

  it("returns null when nothing thread-like is present (true top-level @)", () => {
    expect(resolveRecoveredThreadId({ message_id: "om_test_msg" })).toBeNull();
    expect(resolveRecoveredThreadId({ message_app_link: "https://x/y?z=1" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// In-flight self-heal: markHandled / markUnhandled gate gap-fill re-dispatch.
//   (a) failed turn (markUnhandled) → re-dispatchable next gap-fill
//   (b) successful turn (markHandled) → NOT re-dispatched
//   (c) an in-flight message is never double-dispatched (live + gap-fill)
//   (d) gap-fill resolves a real omt_ thread from message_app_link
// All pure: createLarkChannel + node:child_process (lark-cli) are mocked.
// ---------------------------------------------------------------------------

describe("ChannelClient — in-flight self-heal (markHandled/markUnhandled)", () => {
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    return { ch, handlers };
  }

  /** lark-cli stub returning a single gap message that @s the bot. Optional
   *  extra fields (e.g. message_app_link) are merged onto the item. */
  function gapItemMock(messageId: string, extra: Record<string, unknown> = {}) {
    return (
      _cmd: string,
      _args: string[],
      cb: (err: null, result: { stdout: string; stderr: string }) => void,
    ) => {
      const items = [
        {
          message_id: messageId,
          chat_id: "oc_test_chat",
          chat_type: "group",
          content: JSON.stringify({ text: "@bot 断线期间被@了" }),
          sender: { id: "ou_sender" },
          create_time: String(Date.now()),
          mentions: [{ id: { open_id: "ou_bot" } }],
          ...extra,
        },
      ];
      cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
    };
  }

  async function bootClient(execMock: ReturnType<typeof gapItemMock>, larkwayDir?: string) {
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ execFile: execMock }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_test_chat"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      ...(larkwayDir ? { larkwayDir } : {}),
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched: Array<{ messageId: string; rootId?: string; threadId?: string }> = [];
    void (async () => {
      for await (const ev of client.events()) {
        dispatched.push({
          messageId: ev.message_id,
          rootId: typeof ev.root_id === "string" ? ev.root_id : undefined,
          threadId: typeof ev.thread_id === "string" ? ev.thread_id : undefined,
        });
      }
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { client, chObj, dispatched };
  }

  function triggerGapFill(chObj: { handlers: Record<string, ((arg: unknown) => void) | undefined> }) {
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);
  }

  function cleanup() {
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }

  it("(a) a FAILED turn (markUnhandled) is re-dispatchable on the next gap-fill", async () => {
    const messageId = "om_test_msg";
    const { client, chObj, dispatched } = await bootClient(gapItemMock(messageId));

    // First WS delivery → in-flight, dispatched once.
    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    // Turn FAILS → release from in-flight (not seen).
    client.markUnhandled(messageId);

    // Next gap-fill returns the SAME message → it IS re-dispatched (self-heal).
    triggerGapFill(chObj);
    for (let i = 0; i < 100 && dispatched.filter((d) => d.messageId === messageId).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(2);

    await client.close();
    cleanup();
  });

  it("(b) a SUCCESSFUL turn (markHandled) is NOT re-dispatched by gap-fill", async () => {
    const messageId = "om_test_msg";
    const { client, chObj, dispatched } = await bootClient(gapItemMock(messageId));

    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    // Turn SUCCEEDS → promote into the persisted seen set.
    client.markHandled(messageId);

    // Gap-fill returns the same message → it must be skipped (already seen).
    triggerGapFill(chObj);
    await new Promise((r) => setTimeout(r, 150));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    await client.close();
    cleanup();
  });

  it("(c) an in-flight message (live, not yet terminal) is never double-dispatched", async () => {
    const messageId = "om_test_msg";
    const { client, chObj, dispatched } = await bootClient(gapItemMock(messageId));

    // Live WS delivery → in-flight. No terminal call yet (turn still running).
    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));

    // Gap-fill overlaps while the turn is still in-flight → must NOT re-dispatch.
    triggerGapFill(chObj);
    await new Promise((r) => setTimeout(r, 150));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    await client.close();
    cleanup();
  });

  it("(d) gap-fill resolves the real omt_ thread from message_app_link", async () => {
    const messageId = "om_test_msg";
    const link =
      "https://applink.feishu.cn/client/chat/open?openChatId=oc_test_chat&open_thread_id=omt_test_thread";
    // Item carries NO root_id/thread_id — only the app link encodes the thread.
    const { client, chObj, dispatched } = await bootClient(
      gapItemMock(messageId, { message_app_link: link }),
    );

    triggerGapFill(chObj);
    for (let i = 0; i < 100 && !dispatched.some((d) => d.messageId === messageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const ev = dispatched.find((d) => d.messageId === messageId);
    expect(ev).toBeDefined();
    // root_id (→ handler triggerType "thread_reply") and thread_id both resolve
    // to the real topic anchor parsed from the app link, not the message's own id.
    expect(ev!.rootId).toBe("omt_test_thread");
    expect(ev!.threadId).toBe("omt_test_thread");

    await client.close();
    cleanup();
  });

  it("(e) poison-message guard: after the attempt cap, markUnhandled GIVES UP (promotes to seen, warns) and stops re-dispatching", async () => {
    const messageId = "om_poison_msg";
    const { client, chObj, dispatched } = await bootClient(gapItemMock(messageId));

    // Live WS delivery → attempt #1 (dispatched once).
    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Attempt accounting (cap = MAX_MESSAGE_ATTEMPTS = 5): the counter is
    // bumped ONCE PER DISPATCH — never on failure — so the cap means "5 real
    // tries" (dispatch → fail → re-dispatch, five times), not the 2-3 the old
    // double-counting allowed. Cycle: fail the current dispatch, then a
    // gap-fill re-dispatches it.
    client.markUnhandled(messageId); // fail #1 (dispatches=1 < 5 → re-dispatchable)
    for (let n = 2; n <= 5; n++) {
      expect(warnSpy).not.toHaveBeenCalled(); // below cap → no give-up yet
      triggerGapFill(chObj);
      for (
        let i = 0;
        i < 50 && dispatched.filter((d) => d.messageId === messageId).length < n;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(n);
      client.markUnhandled(messageId); // fail #n
    }

    // fail #5 hit the cap → give up. The warning must be visible and name the
    // message + attempt count.
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnMsg = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(warnMsg).toContain(messageId);
    expect(warnMsg).toContain("5");

    // After give-up the message is in the persisted seen set → a fresh gap-fill
    // returning the same message must NOT re-dispatch it (no infinite loop).
    triggerGapFill(chObj);
    await new Promise((r) => setTimeout(r, 150));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(5);

    warnSpy.mockRestore();
    await client.close();
    cleanup();
  });

  it("(f) below the attempt cap, a failed message is still re-dispatchable", async () => {
    const messageId = "om_below_cap_msg";
    const { client, chObj, dispatched } = await bootClient(gapItemMock(messageId));

    // WS dispatch → attempt #1.
    chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    // Two failed turns (attempts 2 and 3) — both well below the cap of 5.
    client.markUnhandled(messageId);

    // Next gap-fill re-dispatches (self-heal) → attempt #3, still below cap.
    triggerGapFill(chObj);
    for (let i = 0; i < 100 && dispatched.filter((d) => d.messageId === messageId).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(dispatched.filter((d) => d.messageId === messageId)).toHaveLength(2);

    await client.close();
    cleanup();
  });

  // --- Cross-restart survival ------------------------------------------------
  // The self-heal state machine spans two dimensions: in-flight (NON-persisted →
  // re-dispatchable after a crash) and seen (persisted → never replayed). Tests
  // (a)–(f) exercise one ChannelClient. (g)/(h) exercise a SECOND, fresh
  // ChannelClient (with larkwayDir so seen-state persists/loads) to lock down
  // what survives a restart.

  it("(g) restart re-dispatch: an interrupted in-flight message is re-dispatched after a fresh ChannelClient boots", async () => {
    const messageId = "om_restart_inflight";
    const larkwayDir = await mkdtemp(path.join(tmpdir(), "larkway-seen-msgs-"));

    // --- Process 1: dispatch into in-flight, then "crash" (never settle). ---
    const boot1 = await bootClient(gapItemMock(messageId), larkwayDir);
    boot1.chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && boot1.dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(boot1.dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);
    // CRASH mid-turn: NO markHandled / markUnhandled. in-flight is non-persisted,
    // so nothing about this message should reach the seen json.
    await boot1.client.close();
    cleanup();

    // The seen json must NOT contain the message (it never reached markHandled).
    const seenPath = path.join(larkwayDir, "runtime", "channel-seen-messages", "cli_x.json");
    let seenRaw = "";
    try {
      seenRaw = await readFile(seenPath, "utf8");
    } catch {
      // ENOENT is fine: nothing was ever persisted.
    }
    expect(seenRaw.includes(messageId)).toBe(false);

    // --- Process 2: fresh ChannelClient loads persisted state, then gap-fills.
    const boot2 = await bootClient(gapItemMock(messageId), larkwayDir);
    triggerGapFill(boot2.chObj);
    for (let i = 0; i < 100 && !boot2.dispatched.some((d) => d.messageId === messageId); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Re-dispatched: in-flight didn't persist + was never promoted to seen.
    expect(boot2.dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);

    await boot2.client.close();
    cleanup();
  });

  it("(h) completed-not-replayed: a markHandled message is persisted and NOT re-dispatched after a fresh ChannelClient boots", async () => {
    const messageId = "om_restart_done";
    const larkwayDir = await mkdtemp(path.join(tmpdir(), "larkway-seen-msgs-"));

    // --- Process 1: dispatch, then complete the turn (markHandled). ---
    const boot1 = await bootClient(gapItemMock(messageId), larkwayDir);
    boot1.chObj.handlers["message"]!({
      raw: {
        event: {
          message: {
            message_id: messageId,
            chat_id: "oc_test_chat",
            chat_type: "group",
            content: JSON.stringify({ text: "@bot do it" }),
            mentions: [{ id: { open_id: "ou_bot" } }],
          },
          sender: { sender_id: { open_id: "ou_sender" } },
        },
      },
    });
    for (let i = 0; i < 50 && boot1.dispatched.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    expect(boot1.dispatched.filter((d) => d.messageId === messageId)).toHaveLength(1);
    // Turn SUCCEEDS → promoted to the persisted seen set.
    boot1.client.markHandled(messageId);

    // Assert the persistence write actually happens for MESSAGES (not just chats).
    const seenPath = path.join(larkwayDir, "runtime", "channel-seen-messages", "cli_x.json");
    let seenRaw = "";
    for (let i = 0; i < 100; i++) {
      try {
        seenRaw = await readFile(seenPath, "utf8");
        if (seenRaw.includes(messageId)) break;
      } catch {
        // wait below
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(JSON.parse(seenRaw)).toContain(messageId);
    await boot1.client.close();
    cleanup();

    // --- Process 2: fresh ChannelClient loads the seen json, then gap-fills. ---
    const boot2 = await bootClient(gapItemMock(messageId), larkwayDir);
    triggerGapFill(boot2.chObj);
    await new Promise((r) => setTimeout(r, 150));
    // Already-seen across restart → must NOT re-dispatch.
    expect(boot2.dispatched.filter((d) => d.messageId === messageId)).toHaveLength(0);

    await boot2.client.close();
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// 0.3.17 gap-fill resilience (root cause B):
//   - lark-cli history pull is retried with exponential backoff (not abandoned
//     on the first TLS-timeout).
//   - a window whose chat keeps failing is queued and replayed on the next
//     gap-fill (look-back extended to cover it).
// All pure: createLarkChannel + node:child_process (lark-cli) are mocked.
// GAP_FILL_MAX_ATTEMPTS is 3 in channelClient.ts (kept in sync below).
// ---------------------------------------------------------------------------

describe("ChannelClient — gap-fill retry + failed-window replay (0.3.17)", () => {
  const GAP_FILL_MAX_ATTEMPTS = 3; // mirror of the const in channelClient.ts

  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    return { ch, handlers };
  }

  function gapItemStdout(messageId: string, chatId: string): string {
    const items = [
      {
        message_id: messageId,
        chat_id: chatId,
        chat_type: "group",
        content: JSON.stringify({ text: "@bot 断线期间被@了" }),
        sender: { id: "ou_sender" },
        create_time: String(Date.now()),
        mentions: [{ id: { open_id: "ou_bot" } }],
      },
    ];
    return JSON.stringify({ ok: true, data: { messages: items } });
  }

  /** Pull `--chat-id <X>` and `--start <iso>` out of a captured lark-cli argv. */
  function chatIdOf(args: string[]): string {
    const i = args.indexOf("--chat-id");
    return i >= 0 ? args[i + 1]! : "";
  }
  function startOf(args: string[]): string {
    const i = args.indexOf("--start");
    return i >= 0 ? args[i + 1]! : "";
  }

  async function bootClient(
    execMock: (
      cmd: string,
      args: string[],
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => void,
    allowedChatIds: string[] = ["oc_test_chat"],
  ) {
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ execFile: execMock }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(allowedChatIds),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return { client, chObj, dispatched };
  }

  function triggerGapFill(chObj: { handlers: Record<string, ((arg: unknown) => void) | undefined> }) {
    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);
  }

  function cleanup() {
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }

  it("retries the lark-cli pull on transient failure (backoff observed) then dispatches", async () => {
    const messageId = "om_retry_msg";
    let calls = 0;
    // Fail the first 2 calls, succeed on the 3rd (== GAP_FILL_MAX_ATTEMPTS).
    const execMock = (
      _cmd: string,
      args: string[],
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      calls++;
      if (calls < 3) {
        cb(new Error("TLS handshake timeout"));
        return;
      }
      cb(null, { stdout: gapItemStdout(messageId, chatIdOf(args)), stderr: "" });
    };

    const { client, chObj, dispatched } = await bootClient(execMock);

    // Observe (and skip the real wait of) the backoff sleeps.
    const backoffs: number[] = [];
    client.setGapFillSleepForTest(async (ms) => {
      backoffs.push(ms);
    });

    triggerGapFill(chObj);

    for (let i = 0; i < 200 && !dispatched.includes(messageId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(dispatched).toContain(messageId); // recovered after retries
    expect(calls).toBe(3); // 2 failures + 1 success
    // Exponential backoff between the 3 attempts: ~1s then ~2s.
    expect(backoffs).toEqual([1000, 2000]);

    await client.close();
    cleanup();
  });

  // Locks down the look-back EXTENSION (kills BLOCKER 2's silent-clear too): the
  // replay run's `--start` must reach back to (≤) the earlier failed window's
  // lower bound. If the extension is reverted, `--start` stays at the newer
  // reconnect window and this assertion goes RED.
  it("replay run extends `--start` back to the previously-failed (older) window", async () => {
    const messageId = "om_replay_start_msg";
    const starts: string[] = [];
    let phaseAlwaysFail = true;
    const execMock = (
      _cmd: string,
      args: string[],
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      starts.push(startOf(args));
      if (phaseAlwaysFail) {
        cb(new Error("TLS handshake timeout"));
        return;
      }
      cb(null, { stdout: gapItemStdout(messageId, chatIdOf(args)), stderr: "" });
    };

    const { client, chObj, dispatched } = await bootClient(execMock);
    client.setGapFillSleepForTest(async () => {});

    // Run 1 fails for an OLD disconnect (8 min ago) → window queued at ~8min-buffer.
    const oldDisconnect = Date.now() - 8 * 60 * 1000;
    await client.gapFillForTest(oldDisconnect, new Set(["oc_test_chat"]));
    expect(client.unresolvedGapWindowsForTest().get("oc_test_chat")).toBeDefined();
    const failedWindowStart = client.unresolvedGapWindowsForTest().get("oc_test_chat")!;
    const startsBeforeReplay = starts.length;

    // Run 2 succeeds for a RECENT reconnect (now). Without the look-back
    // extension its `--start` would be ~now; WITH it, `--start` must reach back
    // to cover the older failed window.
    phaseAlwaysFail = false;
    triggerGapFill(chObj);
    for (let i = 0; i < 200 && !dispatched.includes(messageId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(dispatched).toContain(messageId);

    const replayStarts = starts.slice(startsBeforeReplay).map((s) => Date.parse(s));
    const earliestReplayStart = Math.min(...replayStarts);
    // The replay actually reached back to the old failed window (not just "now").
    expect(earliestReplayStart).toBeLessThanOrEqual(failedWindowStart);
    // And once truly covered, the per-chat window is cleared.
    expect(client.unresolvedGapWindowsForTest().get("oc_test_chat")).toBeUndefined();

    await client.close();
    cleanup();
  });

  // BLOCKER 1 direct repro: chatA fails (queued); a SEPARATE successful gapFill
  // over only {chatB} must NOT clear chatA's unresolved window. With the old
  // shared-queue clear-up-to-now logic, chatA was wrongly resolved → its @ lost.
  it("a success over {chatB} does NOT falsely resolve chatA's failed window (cross-chat-set)", async () => {
    const chatA = "oc_chat_a";
    const chatB = "oc_chat_b";
    const msgB = "om_b_msg";
    // chatA always fails; chatB always succeeds.
    const execMock = (
      _cmd: string,
      args: string[],
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      if (chatIdOf(args) === chatA) {
        cb(new Error("TLS handshake timeout"));
        return;
      }
      cb(null, { stdout: gapItemStdout(msgB, chatIdOf(args)), stderr: "" });
    };

    const { client, dispatched } = await bootClient(execMock, [chatA, chatB]);
    client.setGapFillSleepForTest(async () => {});

    // Run 1 over ONLY {chatA} → fails → chatA window queued.
    await client.gapFillForTest(Date.now() - 60_000, new Set([chatA]));
    expect(client.unresolvedGapWindowsForTest().get(chatA)).toBeDefined();

    // Run 2 over ONLY {chatB} → succeeds. Must leave chatA's window UNTOUCHED.
    await client.gapFillForTest(Date.now(), new Set([chatB]));
    for (let i = 0; i < 100 && !dispatched.includes(msgB); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(dispatched).toContain(msgB); // chatB recovered fine
    expect(client.unresolvedGapWindowsForTest().get(chatA)).toBeDefined(); // chatA NOT falsely cleared

    await client.close();
    cleanup();
  });

  it("queues a window for replay when a chat keeps failing, then replays it once the pull recovers", async () => {
    const messageId = "om_replay_msg";
    let phaseAlwaysFail = true;
    let calls = 0;
    const execMock = (
      _cmd: string,
      args: string[],
      cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
    ) => {
      calls++;
      if (phaseAlwaysFail) {
        cb(new Error("TLS handshake timeout"));
        return;
      }
      cb(null, { stdout: gapItemStdout(messageId, chatIdOf(args)), stderr: "" });
    };

    const { client, chObj, dispatched } = await bootClient(execMock);
    client.setGapFillSleepForTest(async () => {}); // no real waiting

    // First gap-fill: every attempt fails → window queued, nothing dispatched.
    triggerGapFill(chObj);
    for (let i = 0; i < 200 && client.unresolvedGapWindowsForTest().size === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(client.unresolvedGapWindowsForTest().get("oc_test_chat")).toBeDefined();
    expect(dispatched).not.toContain(messageId);
    expect(calls).toBe(GAP_FILL_MAX_ATTEMPTS); // retried, didn't abandon after 1

    // Recovery: pull now succeeds. Next gap-fill must replay the queued window.
    phaseAlwaysFail = false;
    triggerGapFill(chObj);
    for (let i = 0; i < 200 && !dispatched.includes(messageId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(dispatched).toContain(messageId); // the previously-dropped @ is recovered
    // Per-chat window cleared after the fully-successful replay.
    expect(client.unresolvedGapWindowsForTest().get("oc_test_chat")).toBeUndefined();

    await client.close();
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// 0.3.28 multi-bot storm + half-open detection + atomic state writes.
// ---------------------------------------------------------------------------

describe("ChannelClient — keep half-open WS detection (0.3.28)", () => {
  function makeFakeChannel() {
    return {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on() {},
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: {} }; } } } } },
    };
  }

  // REGRESSION GUARD: pingTimeout is the SDK's half-open detection (verified in
  // node-sdk 1.67.0 source: clearLiveness runs on every inbound frame → never
  // mis-fires on healthy idle connections; armLiveness is a no-op when unset →
  // unsetting removes half-open detection entirely). Removing it would let a
  // silently-half-open WS on a KNOWN chat drop an @ that neither reconnect-gap-fill
  // nor the (now targeted) steady-state discovery could recover. If someone drops
  // `wsConfig.pingTimeout`, the first assertion goes RED. The handshakeTimeoutMs
  // assertion guards the harmless abort timeout stays too.
  it("passes wsConfig.pingTimeout=60 (half-open detection) AND handshakeTimeoutMs=15000", async () => {
    let captured: Record<string, unknown> | undefined;
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: (opts: Record<string, unknown>) => {
        captured = opts;
        return makeFakeChannel();
      },
    }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    await client.connect();
    expect(captured).toBeDefined();
    const wsConfig = captured!["wsConfig"] as { pingTimeout?: number } | undefined;
    expect(wsConfig?.pingTimeout).toBe(60); // half-open detection kept
    expect(captured!["handshakeTimeoutMs"]).toBe(15_000); // abort timeout kept

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

describe("ChannelClient — open-chat discovery storm controls (0.3.28)", () => {
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    return { ch, handlers };
  }

  function cleanup() {
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }

  /**
   * STORM FIX: at steady state (no newly-joined chats, no pending windows) a
   * discovery cycle must list chats but issue ZERO +chat-messages-list history
   * pulls. Reverting the targeting (gap-fill ALL discovered chats every cycle)
   * makes the second-cycle pull count > 0 → this test goes RED.
   */
  it("steady-state cycle lists chats but issues NO history pull when nothing is new", async () => {
    const chatListCalls: number[] = [];
    const messageListCalls: string[] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        if (args.includes("+chat-list")) {
          chatListCalls.push(Date.now());
          cb(null, {
            stdout: JSON.stringify({
              ok: true,
              data: { chats: [{ chat_id: "oc_known" }], has_more: false, page_token: "" },
            }),
            stderr: "",
          });
          return;
        }
        if (args.includes("+chat-messages-list")) {
          messageListCalls.push("pull");
          cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "" });
          return;
        }
        cb(null, { stdout: "{}", stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 5_000,
    });
    client.setOpenChatDiscoveryJitterForTest(0);

    void (async () => {
      for await (const _ev of client.events()) {
        // drain
      }
    })();

    // Wait for the BOOTSTRAP cycle (cycle 1): it pulls history for oc_known once.
    for (let i = 0; i < 100 && chatListCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 100 && messageListCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(chatListCalls.length).toBeGreaterThanOrEqual(1);
    expect(messageListCalls.length).toBe(1); // bootstrap pulled the known chat once
    const pullsAfterBootstrap = messageListCalls.length;

    // Run a STEADY-STATE cycle directly (same chat, already known, no pending
    // window). It must list chats again but pull NO history.
    await client.discoverOpenChatsForTest();
    expect(chatListCalls.length).toBeGreaterThanOrEqual(2); // listed again
    expect(messageListCalls.length).toBe(pullsAfterBootstrap); // but NO new pull

    await client.close();
    cleanup();
  });

  /**
   * A chat seen for the FIRST time on a later cycle (newly-invited group) MUST
   * still be gap-filled — this is the correctness invariant the storm fix must
   * not break. If the targeting wrongly excluded new chats, this goes RED.
   */
  it("a newly-discovered chat on a later cycle IS gap-filled with a look-back covering the interval", async () => {
    let knownChats = [{ chat_id: "oc_old" }] as Array<{ chat_id: string }>;
    const pulledChatIds: string[] = [];
    const newChatStarts: number[] = []; // captured `--start` (ms) for oc_new pulls
    // Interval deliberately ABOVE the gapFill 5-min (300s) normal clamp so the
    // look-back assertion below truly exercises BOTH the widened lookback and the
    // clamp floor (minWindowMs). The explicit discoverOpenChatsForTest() seam runs
    // a cycle on demand and does NOT wait this interval, so the big value is free.
    const discoveryIntervalMs = 400_000;
    const gapMessageId = "om_new_group";
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        if (args.includes("+chat-list")) {
          cb(null, {
            stdout: JSON.stringify({
              ok: true,
              data: { chats: knownChats, has_more: false, page_token: "" },
            }),
            stderr: "",
          });
          return;
        }
        if (args.includes("+chat-messages-list")) {
          const i = args.indexOf("--chat-id");
          const chatId = i >= 0 ? args[i + 1]! : "";
          pulledChatIds.push(chatId);
          if (chatId === "oc_new") {
            const si = args.indexOf("--start");
            if (si >= 0) newChatStarts.push(Date.parse(args[si + 1]!));
          }
          const items =
            chatId === "oc_new"
              ? [
                  {
                    message_id: gapMessageId,
                    chat_id: "oc_new",
                    chat_type: "group",
                    content: JSON.stringify({ text: "@bot 新群里第一次叫你" }),
                    sender: { id: "ou_sender" },
                    create_time: String(Date.now()),
                    mentions: [{ id: { open_id: "ou_bot" } }],
                  },
                ]
              : [];
          cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: items } }), stderr: "" });
          return;
        }
        cb(null, { stdout: "{}", stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: discoveryIntervalMs,
    });
    client.setOpenChatDiscoveryJitterForTest(0);

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();

    // Bootstrap cycle over the old chat only.
    for (let i = 0; i < 100 && !pulledChatIds.includes("oc_old"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // A new group joins → appears on the next discovery cycle.
    knownChats = [{ chat_id: "oc_old" }, { chat_id: "oc_new" }];
    const cycleAt = Date.now();
    await client.discoverOpenChatsForTest();

    for (let i = 0; i < 100 && !dispatched.includes(gapMessageId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(pulledChatIds).toContain("oc_new"); // the new group WAS pulled
    expect(dispatched).toContain(gapMessageId); // its pending @ recovered

    // LOOK-BACK GUARD: the new chat's pull `--start` must reach back AT LEAST one
    // discovery interval before the cycle (a group joined+@'d anytime since the
    // previous cycle, up to `interval` ago, must be inside the window). Interval
    // (400s) > the 5-min normal clamp, so this is RED if EITHER the lookback is
    // reverted to a fixed value below the interval OR the clamp floor (minWindowMs)
    // is dropped and truncates the window back to 5 min.
    expect(newChatStarts.length).toBeGreaterThanOrEqual(1);
    const earliestNewStart = Math.min(...newChatStarts);
    expect(earliestNewStart).toBeLessThanOrEqual(cycleAt - discoveryIntervalMs);

    await client.close();
    cleanup();
  });

  /**
   * FAILURE BACKOFF: a cycle that throws must cause the NEXT cycle to be skipped
   * (no +chat-list call), instead of re-hammering a failing endpoint every
   * interval. Reverting the skip logic makes the post-failure cycle list again →
   * RED.
   */
  it("skips the next cycle after a failed cycle (backoff)", async () => {
    let failNext = false;
    const chatListCalls: number[] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
      ) => {
        if (args.includes("+chat-list")) {
          chatListCalls.push(Date.now());
          if (failNext) {
            cb(new Error("TLS handshake timeout"));
            return;
          }
          cb(null, {
            stdout: JSON.stringify({
              ok: true,
              data: { chats: [{ chat_id: "oc_known" }], has_more: false, page_token: "" },
            }),
            stderr: "",
          });
          return;
        }
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 5_000,
    });
    client.setOpenChatDiscoveryJitterForTest(0);

    void (async () => {
      for await (const _ev of client.events()) {
        // drain
      }
    })();
    for (let i = 0; i < 100 && chatListCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterBootstrap = chatListCalls.length;

    // A failing cycle → records a backoff that skips ≥1 subsequent cycle.
    failNext = true;
    await client.discoverOpenChatsForTest();
    const afterFailure = chatListCalls.length;
    expect(afterFailure).toBe(afterBootstrap + 1); // the failed cycle did list

    // The very next cycle must be SKIPPED (no new +chat-list) due to backoff.
    failNext = false;
    await client.discoverOpenChatsForTest();
    expect(chatListCalls.length).toBe(afterFailure); // skipped: no extra list call

    await client.close();
    cleanup();
  });
});

describe("ChannelClient — atomic seen-state writes (0.3.28)", () => {
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
    };
    return { ch, handlers };
  }

  /**
   * Concurrent fire-and-forget persists to the SAME path must never leave a
   * half-written / corrupt file (the "Bad control character" failure). With
   * tmp+rename every write lands atomically, so the file always parses and
   * contains a complete message set, and no stray .tmp survives. Reverting to a
   * direct writeFile re-introduces the interleave risk this test pins.
   */
  it("many overlapping seen-message persists keep the file valid JSON + leave no .tmp", async () => {
    const larkwayDir = await mkdtemp(path.join(tmpdir(), "larkway-atomic-"));
    vi.resetModules();
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      larkwayDir,
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    await client.connect();

    // markHandled triggers persistSeenMessageIds (fire-and-forget). Fire a burst
    // so multiple writes to the same path overlap in time.
    const ids: string[] = [];
    for (let i = 0; i < 80; i++) {
      const id = `om_atomic_${i}`;
      ids.push(id);
      client.markHandled(id);
    }

    const dir = path.join(larkwayDir, "runtime", "channel-seen-messages");
    const file = path.join(dir, "cli_x.json");
    const idSet = new Set(ids);

    // Let all the overlapping fire-and-forget writes drain. On EVERY read the
    // file MUST parse cleanly — a single SyntaxError is the exact "Bad control
    // character" corruption this fix prevents. (We intentionally do NOT require
    // last-writer-wins: concurrent atomic writes can land in any rename order, so
    // the file may reflect any one COMPLETE snapshot — never a torn one.)
    let parsed: unknown = [];
    for (let i = 0; i < 200; i++) {
      try {
        const raw = await readFile(file, "utf8");
        parsed = JSON.parse(raw); // MUST never throw on a half-written file
      } catch (err) {
        if (err instanceof SyntaxError) {
          throw new Error(`seen-messages file was corrupt mid-write: ${err.message}`);
        }
        // ENOENT before first rename → keep waiting.
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    // Whatever snapshot landed is a COMPLETE, valid one: an array whose every
    // entry is one of our full ids (no truncated/garbage element from a torn
    // write). At least one id is present (a real snapshot, not the empty seed).
    expect(Array.isArray(parsed)).toBe(true);
    const arr = parsed as string[];
    expect(arr.length).toBeGreaterThan(0);
    for (const entry of arr) expect(idSet.has(entry)).toBe(true);

    // No stray temp files left behind by the atomic write.
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(dir);
    expect(entries.filter((e) => e.includes(".tmp"))).toEqual([]);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// ingestLocalEvent — peer-handoff local dispatch dedup (vs the later WS copy)
// ---------------------------------------------------------------------------

describe("ChannelClient ingestLocalEvent — local dispatch + WS-copy dedup", () => {
  function makeFakeChannel(handlers: Record<string, ((arg: unknown) => void) | undefined>) {
    return {
      botIdentity: { openId: "ou_bot", name: "ReviewBot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: {} }; } } } } },
    };
  }

  const localEvent = {
    message_id: "om_mirror_1",
    chat_id: "oc_1",
    chat_type: "group",
    thread_id: "om_root",
    root_id: "om_root",
    sender_id: "dev-bot",
    content: JSON.stringify({ text: "@_user_1 请 review" }),
    create_time: String(1_784_000_000_000),
  };

  it("dispatches the local copy once; a second local ingest of the same id is deduped", async () => {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => makeFakeChannel(handlers) }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
    });

    const iterator = client.events()[Symbol.asyncIterator]();
    const firstEvent = iterator.next();
    await new Promise((r) => setTimeout(r, 0));

    expect(client.ingestLocalEvent({ ...localEvent }, "dev-bot")).toBe(true);
    expect(client.ingestLocalEvent({ ...localEvent }, "dev-bot")).toBe(false); // dedup

    const { value, done } = await firstEvent;
    expect(done).toBe(false);
    expect(value!.message_id).toBe("om_mirror_1");

    // No second event pending: a follow-up next() must still be waiting.
    let secondArrived = false;
    void iterator.next().then(() => { secondArrived = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(secondArrived).toBe(false);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });

  it("the WS copy of a locally-dispatched message is deduped (and vice versa)", async () => {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => makeFakeChannel(handlers) }));
    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
    });

    const iterator = client.events()[Symbol.asyncIterator]();
    const firstEvent = iterator.next();
    await new Promise((r) => setTimeout(r, 0));

    // Local dispatch wins the race…
    expect(client.ingestLocalEvent({ ...localEvent }, "dev-bot")).toBe(true);

    // …then the same message arrives over the live WS (raw SDK shape).
    handlers["message"]!({
      messageId: "om_mirror_1",
      chatId: "oc_1",
      chatType: "group",
      raw: {
        event: {
          message: {
            message_id: "om_mirror_1",
            chat_id: "oc_1",
            chat_type: "group",
            thread_id: "om_root",
            root_id: "om_root",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 请 review" }),
            create_time: "1784000000000",
          },
          sender: { sender_id: { open_id: "ou_dev_bot" } },
        },
      },
    });

    const { value } = await firstEvent;
    expect(value!.message_id).toBe("om_mirror_1");

    let secondArrived = false;
    void iterator.next().then(() => { secondArrived = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(secondArrived).toBe(false); // WS copy was deduped

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.resetModules();
  });
});

// ---------------------------------------------------------------------------
// BL-55 洞 A + 洞 E — the reconnect gap-fill window must be anchored at the last
// CONFIRMED-healthy moment (not at the moment the socket's death was noticed),
// and a chat's history pull must PAGINATE (a single asc page of 50 keeps the
// oldest 50 and drops exactly the recent @ the pull exists to recover).
// ---------------------------------------------------------------------------

describe("ChannelClient — gap-fill window + paging (BL-55)", () => {
  function makeFakeChannelWithHandlers() {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const ch = {
      botIdentity: { openId: "ou_bot", name: "test-bot" },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: { im: { v1: { message: { async reply() { return { data: { message_id: "om_r" } }; } } } } },
    };
    return { ch, handlers };
  }

  const gapMsg = (id: string) => ({
    message_id: id,
    chat_id: "oc_1",
    chat_type: "group",
    content: JSON.stringify({ text: "@bot 在吗" }),
    sender: { id: "ou_sender" },
    create_time: String(Date.now()),
    mentions: [{ id: { open_id: "ou_bot" } }],
  });

  it("洞 E: follows page_token and dispatches a message that only appears on page 2", async () => {
    const page2Id = "om_on_page_2";
    const seenTokens: string[] = [];

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const tokenIdx = args.indexOf("--page-token");
        const token = tokenIdx >= 0 ? args[tokenIdx + 1]! : "";
        seenTokens.push(token);
        // Page 1: a filler message + has_more. Page 2: the message we care about.
        const body =
          token === "p2"
            ? { ok: true, data: { messages: [gapMsg(page2Id)], has_more: false, page_token: "" } }
            : { ok: true, data: { messages: [gapMsg("om_on_page_1")], has_more: true, page_token: "p2" } };
        // CLI 1.0.98 retains data cursors and adds authoritative meta.pagination.
        const envelope = { ...body, meta: { pagination: {
          complete: token === "p2", pages: 1, items: 1,
          ...(token === "p2" ? {} : { next_token: "p2" }),
        } } };
        cb(null, { stdout: JSON.stringify(envelope), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });

    const dispatched: string[] = [];
    void (async () => {
      for await (const ev of client.events()) dispatched.push(ev.message_id);
    })();
    for (let i = 0; i < 100 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 100 && !dispatched.includes(page2Id); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // The whole point: page 2 was actually requested, and its message landed.
    expect(seenTokens).toContain("p2");
    expect(dispatched).toContain(page2Id);
    expect(dispatched).toContain("om_on_page_1");

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("洞 E/回归: an incomplete pull must NOT mark the chat's replay window resolved", async () => {
    // Review finding: converting the parse-failure branch from `continue` to a
    // page-loop `break` made control fall through to resolveUnresolvedGapWindow,
    // so a chat that yielded NOTHING was recorded as covered — silently dropping
    // a queued replay. The window must survive an incomplete pull.
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        _args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        // Unparseable stdout → parseLarkCliMessages throws on page 1.
        cb(null, { stdout: "not json at all <<<", stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    const { ChannelClient } = await import("./channelClient.js");
    const client = new ChannelClient({
      allowedChatIds: new Set(["oc_1"]),
      botOpenId: "ou_bot",
      appId: "cli_x",
      appSecret: "secret",
      connectGraceMs: 0,
      channelStaleMs: 0,
      openChatDiscoveryMs: 0,
    });
    void (async () => {
      for await (const _ev of client.events()) { /* drain */ }
    })();
    for (let i = 0; i < 200 && !chObj.handlers["reconnected"]; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    chObj.handlers["reconnecting"]!(undefined);
    chObj.handlers["reconnected"]!(undefined);

    for (let i = 0; i < 200 && client.unresolvedGapWindowsForTest().size === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // The chat stays queued for a later, wider replay instead of being
    // considered covered by a pull that returned nothing.
    expect(client.unresolvedGapWindowsForTest().has("oc_1")).toBe(true);

    await client.close();
    vi.doUnmock("@larksuiteoapi/node-sdk");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  it("洞 A: anchors the window at the last healthy moment, not at the noticed-disconnect moment", async () => {
    const starts: string[] = [];

    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (
        _cmd: string,
        args: string[],
        cb: (err: null, result: { stdout: string; stderr: string }) => void,
      ) => {
        const i = args.indexOf("--start");
        if (i >= 0) starts.push(args[i + 1]!);
        cb(null, { stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: "" });
      },
    }));
    const chObj = makeFakeChannelWithHandlers();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => chObj.ch }));

    // shouldAdvanceTime keeps the test's own async polling alive while letting
    // us jump the wall clock to simulate a suspended machine.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(["oc_1"]),
        botOpenId: "ou_bot",
        appId: "cli_x",
        appSecret: "secret",
        connectGraceMs: 0,
        channelStaleMs: 0,
        openChatDiscoveryMs: 0,
      });
      void (async () => {
        for await (const _ev of client.events()) { /* drain */ }
      })();
      for (let i = 0; i < 200 && !chObj.handlers["reconnected"]; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // Let the sampler run a few ON-SCHEDULE ticks first (30s interval), so the
      // anchor is genuinely being advanced by a live process — this is the state
      // an idle-but-healthy bot is in, and it must NOT produce a wide window.
      for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(30_000);
      const lastHealthyTick = Date.now();

      // Now suspend the machine: the wall clock jumps but NO timer fires (that
      // is what a sleeping process looks like). The next tick therefore arrives
      // impossibly late, which is the evidence the sampler keys off — no
      // dependence on what the SDK reports about the socket, because
      // getConnectionStatus() says "connected" for a half-open socket too.
      const SLEEP_MS = 90 * 60 * 1000; // 90 min — inside the 2h reconnect ceiling
      vi.setSystemTime(lastHealthyTick + SLEEP_MS);
      await vi.advanceTimersByTimeAsync(30_000); // the first post-wake tick

      // Several more on-schedule ticks BEFORE the reconnect is noticed. The
      // anchor must stay pinned at the pre-sleep moment across all of them —
      // this is the regression the sticky flag exists for (an unpinned anchor
      // would be dragged forward to "now" and the window would collapse).
      for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(30_000);

      // Only now does the SDK notice the socket is dead.
      chObj.handlers["reconnecting"]!(undefined);
      chObj.handlers["reconnected"]!(undefined);

      for (let i = 0; i < 200 && starts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(starts.length).toBeGreaterThan(0);

      const startMs = Date.parse(starts[0]!);
      // Reaches back to ~the pre-sleep tick. Unfixed (anchor = when the
      // disconnect was NOTICED) this would be ~90min later, covering ~30s of a
      // 90-minute blind window and declaring the gap closed.
      expect(startMs).toBeLessThanOrEqual(lastHealthyTick + 60_000);
      expect(startMs).toBeGreaterThan(lastHealthyTick - 5 * 60_000);

      await client.close();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("supersedes in-flight ambient messages, inherits prior text on bare @ follow-up, and dedupes near-duplicate @ resends", async () => {
    const listeners = new Map<string, Array<(p: unknown) => void>>();
    const fake = {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      on(evt: string, fn: (p: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fake,
    }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      let resolvePendingPrefilter: ((d: { action: "deliver" | "drop" }) => void) | undefined;
      const supersededEvents: Array<{ chatId: string; senderId: string; messageId: string }> = [];
      const client = new ChannelClient({
        allowedChatIds: new Set(),
        ambientChatIds: new Set(["oc_lobby"]),
        ambientPrefilter: async (ev) => {
          if (ev.message_id === "om_amb_slow") {
            return new Promise((resolve) => {
              resolvePendingPrefilter = resolve;
            });
          }
          return { action: "deliver" };
        },
        onAmbientSuperseded: (info) => {
          supersededEvents.push(info);
        },
        botOpenId: "ou_bot",
        appId: "cli_x",
        appSecret: "secret",
        connectGraceMs: 0,
        channelStaleMs: 0,
        openChatDiscoveryMs: 0,
      });

      const received: Array<{ id: string; content: string }> = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push({ id: ev.message_id, content: ev.content });
        }
      })();
      for (let i = 0; i < 50 && !listeners.has("message"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }

      // Scenario 1: User sends unmentioned text, fears no reply while prefilter is in-flight,
      // and sends bare `@bot` -> prefilter ambient is superseded & bare `@bot` inherits text!
      fake.emit("message", {
        messageId: "om_amb_slow",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_alice",
        mentionedBot: false,
        content: "disable clickhouse completely",
      });
      await new Promise((r) => setTimeout(r, 10));
      fake.emit("message", {
        messageId: "om_bare_at_alice",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_alice",
        mentionedBot: true,
        content: "@_user_1",
        raw: {
          message: {
            message_id: "om_bare_at_alice",
            chat_id: "oc_lobby",
            chat_type: "group",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_alice" } },
        },
      });
      resolvePendingPrefilter?.({ action: "deliver" });
      await new Promise((r) => setTimeout(r, 20));

      // Scenario 2: User sends ambient question that already passed prefilter & dispatched,
      // then sends bare `@bot` and near-duplicate `@bot <same question>` within 15s -> both deduped!
      fake.emit("message", {
        messageId: "om_amb_fast_bob",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_bob",
        mentionedBot: false,
        content: "which nginx 403 paths are safe to reopen now",
      });
      await new Promise((r) => setTimeout(r, 20));
      fake.emit("message", {
        messageId: "om_bob_bare_at",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_bob",
        mentionedBot: true,
        content: "@_user_1",
        raw: {
          message: {
            message_id: "om_bob_bare_at",
            chat_id: "oc_lobby",
            chat_type: "group",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
        },
      });
      fake.emit("message", {
        messageId: "om_bob_dup_resend",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_bob",
        mentionedBot: true,
        content: "@_user_1 which nginx 403 paths are safe to reopen now",
        raw: {
          message: {
            message_id: "om_bob_dup_resend",
            chat_id: "oc_lobby",
            chat_type: "group",
            content: JSON.stringify({ text: "@_user_1 which nginx 403 paths are safe to reopen now" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      await client.close();
      await pump;

      expect(supersededEvents).toEqual([
        { chatId: "oc_lobby", senderId: "ou_alice", messageId: "om_amb_slow" },
      ]);
      // Alice gets exactly 1 turn (om_bare_at_alice inheriting "disable clickhouse completely"),
      // Bob gets exactly 1 turn (om_amb_fast_bob); bare @ and duplicate resend are deduped!
      expect(received.map((r) => r.id)).toEqual(["om_bare_at_alice", "om_amb_fast_bob"]);
      expect(received[0]!.content).toContain("disable clickhouse completely");
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });

  it("handles prefilter action='absorb' without dispatching a turn, invokes onAmbientAbsorbed, and lets a bare @ inherit the text", async () => {
    vi.resetModules();
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const fake = {
      on(ev: string, fn: (...args: unknown[]) => void) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      emit(ev: string, ...args: unknown[]) {
        for (const fn of listeners.get(ev) ?? []) fn(...args);
      },
      async connect() {},
      async disconnect() {},
      updatePolicy() {},
    };
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fake,
    }));

    try {
      const { ChannelClient } = await import("./channelClient.js");
      const absorbed: Array<{ messageId: string; text: string; reason?: string }> = [];
      const client = new ChannelClient({
        allowedChatIds: new Set(),
        ambientChatIds: new Set(["oc_pod"]),
        ambientPrefilter: async () => ({
          action: "absorb",
          mergedText: "load test host 198.51.100.10 active today",
          reason: "external_context",
        }),
        onAmbientAbsorbed: (info) => {
          absorbed.push({
            messageId: info.event.message_id,
            text: info.text,
            reason: info.reason,
          });
        },
        botOpenId: "ou_bot",
        appId: "cli_x",
        appSecret: "secret",
        connectGraceMs: 0,
        channelStaleMs: 0,
        openChatDiscoveryMs: 0,
      });

      const received: Array<{ id: string; content: string }> = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push({ id: ev.message_id, content: ev.content });
        }
      })();
      for (let i = 0; i < 50 && !listeners.has("message"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }

      fake.emit("message", {
        messageId: "om_absorb_1",
        chatId: "oc_pod",
        chatType: "group",
        senderId: "ou_ops",
        mentionedBot: false,
        content: "198.51.100.10 active today",
      });
      await new Promise((r) => setTimeout(r, 25));

      // Zero turns dispatched for absorb; hook invoked once with mergedText.
      expect(received).toHaveLength(0);
      expect(absorbed).toEqual([
        {
          messageId: "om_absorb_1",
          text: "load test host 198.51.100.10 active today",
          reason: "external_context",
        },
      ]);

      // If the same user immediately sends a bare `@bot`, it inherits the absorbed text and dispatches!
      fake.emit("message", {
        messageId: "om_bare_after_absorb",
        chatId: "oc_pod",
        chatType: "group",
        senderId: "ou_ops",
        mentionedBot: true,
        content: "@_user_1",
        raw: {
          message: {
            message_id: "om_bare_after_absorb",
            chat_id: "oc_pod",
            chat_type: "group",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_ops" } },
        },
      });
      await new Promise((r) => setTimeout(r, 25));

      await client.close();
      await pump;

      expect(received.map((r) => r.id)).toEqual(["om_bare_after_absorb"]);
      expect(received[0]!.content).toContain("load test host 198.51.100.10 active today");
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });
});

describe("ChannelClient — CardKit 2.0 form_value parsing & question_form callbacks", () => {
  it("extractCardActionFormValue reads form_value from action.form_value, action.formValue, flat raw, and nested raw", () => {
    const direct = extractCardActionFormValue({
      messageId: "om_c1",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: {}, form_value: { q_env: "staging", extra_note: "ok" } },
    });
    expect(direct).toEqual({ q_env: "staging", extra_note: "ok" });

    const camel = extractCardActionFormValue({
      messageId: "om_c1",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: {}, formValue: { q_env: "pre" } },
    });
    expect(camel).toEqual({ q_env: "pre" });

    // Exact runtime shape from @larksuiteoapi/node-sdk@1.76.0 (includeRawEvent: true)
    const flatRaw = extractCardActionFormValue({
      messageId: "om_c1",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", name: "larkway_question_form_submit", value: { kind: "question_form", token: "tok1" } },
      raw: {
        schema: "2.0",
        event_id: "ev_form_1",
        action: {
          tag: "button",
          name: "larkway_question_form_submit",
          form_action_type: "submit",
          form_value: { q_env: "staging", q_cache: "__larkway_skip__", extra_note: "先跑单测" },
        },
      },
    });
    expect(flatRaw).toEqual({ q_env: "staging", q_cache: "__larkway_skip__", extra_note: "先跑单测" });

    const nestedRaw = extractCardActionFormValue({
      messageId: "om_c1",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: {} },
      raw: {
        event: {
          action: {
            form_value: { q_env: "prod" },
          },
        },
      },
    });
    expect(nestedRaw).toEqual({ q_env: "prod" });

    const absent = extractCardActionFormValue({
      messageId: "om_c1",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: { larkway_choice: "A" } },
    });
    expect(absent).toBeUndefined();
  });

  it("normalizeChannelCardAction attaches raw form_value without altering legacy button actions", () => {
    const legacy: ChannelCardAction = {
      messageId: "om_legacy",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: { larkway_choice: "继续" } },
    };
    expect(normalizeChannelCardAction(legacy)).toBe(legacy);

    const rawFormEvt: ChannelCardAction = {
      messageId: "om_form",
      chatId: "oc_1",
      operator: { openId: "ou_1" },
      action: { tag: "button", value: { kind: "question_form", token: "abc123" } },
      raw: { action: { form_value: { q_a: "1" } } },
    };
    const normalized = normalizeChannelCardAction(rawFormEvt);
    expect(normalized.action.form_value).toEqual({ q_a: "1" });
  });

  it("synthesizeCardActionEvent preserves form_value, token, and restart-safe thread/chat_type metadata for question_form", () => {
    const ev = synthesizeCardActionEvent(
      {
        messageId: "om_card_after_restart",
        chatId: "oc_p2p_1",
        operator: { openId: "ou_clicker" },
        action: {
          tag: "button",
          name: "larkway_question_form_submit",
          value: {
            kind: "question_form",
            token: "0123456789abcdef01234567",
            larkway_thread_id: "om_root_p2p_1",
            larkway_chat_type: "p2p",
          },
        },
        raw: {
          event_id: "ev_submit_1",
          action: {
            form_value: { q_env: "staging", extra_note: "先发布灰度" },
          },
        },
      },
      new Map(), // empty after restart — recovered via larkway_thread_id!
    );

    expect(ev).not.toBeNull();
    expect(ev!.message_id).toBe("om_card_after_restart");
    expect(ev!.chat_id).toBe("oc_p2p_1");
    expect(ev!.chat_type).toBe("p2p");
    expect(ev!.thread_id).toBe("om_root_p2p_1");
    expect(ev!.root_id).toBe("om_root_p2p_1");
    expect(ev!["larkway_trigger_type"]).toBe("card_action");
    expect(ev!["larkway_card_action_kind"]).toBe("question_form");
    expect(ev!["larkway_question_form_token"]).toBe("0123456789abcdef01234567");
    expect(ev!["larkway_decision_version"]).toBe("0123456789abcdef01234567");
    expect(ev!["larkway_form_value"]).toEqual({ q_env: "staging", extra_note: "先发布灰度" });

    // Empty submission still emits larkway_form_value: {} so handler can return a toast
    const emptySubmit = synthesizeCardActionEvent(
      {
        messageId: "om_card_empty",
        chatId: "oc_group_1",
        operator: { openId: "ou_clicker" },
        action: {
          tag: "button",
          value: {
            kind: "question_form",
            token: "tok_empty",
            larkway_thread_id: "om_root_group_1",
          },
        },
      },
      new Map(),
    );
    expect(emptySubmit).not.toBeNull();
    expect(emptySubmit!["larkway_card_action_kind"]).toBe("question_form");
    expect(emptySubmit!["larkway_form_value"]).toEqual({});

    // Legacy button clicks stay 100% backward-compatible (no form keys added)
    const legacy = synthesizeCardActionEvent(
      {
        messageId: "om_legacy_btn",
        chatId: "oc_group_1",
        operator: { openId: "ou_clicker" },
        action: {
          tag: "button",
          value: { larkway_choice: "批准", larkway_decision_version: "ver_1", larkway_thread_id: "om_root_1" },
        },
      },
      new Map(),
    );
    expect(legacy).not.toBeNull();
    expect(legacy!["larkway_form_value"]).toBeUndefined();
    expect(legacy!["larkway_card_action_kind"]).toBeUndefined();
    expect(JSON.parse(legacy!.content).text).toBe("批准");
  });

  it("ChannelClient emits form_value on question_form cardAction, dedups identical event_id, and allows resubmission with a new event_id", async () => {
    const handlers: Record<string, ((arg: unknown) => void) | undefined> = {};
    const seenIds = new Set<string>();
    const fakeChannel = {
      botIdentity: { openId: "ou_bot", name: "TestBot" },
      safety: {
        seenCache: {
          async has(id: string) {
            return seenIds.has(id);
          },
          async add(id: string) {
            seenIds.add(id);
          },
        },
      },
      on(event: string, handler: (arg: unknown) => void) {
        handlers[event] = handler;
      },
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: {
              async reply() {
                return { data: { message_id: "om_form_card" } };
              },
            },
          },
        },
      },
    };

    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({
      DefaultCache,
      createLarkChannel: () => fakeChannel,
    }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(["oc_1"]),
        botOpenId: "ou_bot",
        appId: "cli_x",
        appSecret: "secret",
        connectGraceMs: 0,
        channelStaleMs: 0,
        openChatDiscoveryMs: 0,
      });

      const received: LarkMessageEvent[] = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push(ev);
        }
      })();
      await new Promise((r) => setTimeout(r, 5));

      // Verify installQuestionFormResubmitAllowance bypassed SDK value-only SeenCache for question_form submits
      const formKey = 'card:om_form_card:ou_user:button|larkway_question_form_submit||{"kind":"question_form","token":"t1"}';
      await fakeChannel.safety.seenCache.add(formKey);
      expect(await fakeChannel.safety.seenCache.has(formKey)).toBe(false);
      // Regular choice button key is still cached by SDK SeenCache
      const choiceKey = 'card:om_choice_card:ou_user:button|||{"larkway_choice":"A"}';
      await fakeChannel.safety.seenCache.add(choiceKey);
      expect(await fakeChannel.safety.seenCache.has(choiceKey)).toBe(true);

      // 1) First click (empty) with event_id ev_1
      const emptyEvt = {
        messageId: "om_form_card",
        chatId: "oc_1",
        operator: { openId: "ou_user" },
        action: {
          tag: "button",
          name: "larkway_question_form_submit",
          value: { kind: "question_form", token: "tok_1", larkway_thread_id: "om_root_1" },
        },
        raw: { event_id: "ev_1", action: { form_value: {} } },
      };
      handlers["cardAction"]!(emptyEvt);
      // Duplicate WS redelivery with SAME event_id ev_1 is deduped
      handlers["cardAction"]!(emptyEvt);

      // 2) Second click after user fills form (NEW event_id ev_2) passes through!
      handlers["cardAction"]!({
        messageId: "om_form_card",
        chatId: "oc_1",
        operator: { openId: "ou_user" },
        action: {
          tag: "button",
          name: "larkway_question_form_submit",
          value: { kind: "question_form", token: "tok_1", larkway_thread_id: "om_root_1" },
        },
        raw: { event_id: "ev_2", action: { form_value: { q_env: "staging" } } },
      });

      await new Promise((r) => setTimeout(r, 15));
      await client.close();
      await pump;

      expect(received).toHaveLength(2);
      expect(received[0]!["larkway_form_value"]).toEqual({});
      expect(received[1]!["larkway_form_value"]).toEqual({ q_env: "staging" });
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });

  it("installQuestionFormResubmitAllowance returns false safely when SDK shape lacks seenCache", () => {
    expect(installQuestionFormResubmitAllowance(null)).toBe(false);
    expect(installQuestionFormResubmitAllowance({})).toBe(false);
  });

  it("deleteMessage calls rawClient.im.v1.message.delete and fails closed on non-zero code, throws, or synthetic ids", async () => {
    const deletedIds: string[] = [];
    let nextResult: { code?: number; msg?: string } | Error = { code: 0 };
    const fakeChannel = {
      botIdentity: { openId: "ou_bot", name: "TestBot" },
      on() {},
      async connect() {},
      async disconnect() {},
      async updateCard() {},
      rawClient: {
        im: {
          v1: {
            message: {
              async reply() { return { data: {} }; },
              async delete(payload: { path: { message_id: string } }) {
                deletedIds.push(payload.path.message_id);
                if (nextResult instanceof Error) throw nextResult;
                return nextResult;
              },
            },
            messageReaction: {
              async create() { return { data: { reaction_id: "r1" } }; },
              async delete() {},
            },
          },
        },
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fakeChannel }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(),
        botOpenId: "ou_bot",
        appId: "cli_test",
        appSecret: "secret",
        connectGraceMs: 0,
        openChatDiscoveryMs: 0,
      });
      await client.connect();

      expect(await client.deleteMessage("synthetic-wake-1")).toBe(false);
      expect(deletedIds).toEqual([]);

      expect(await client.deleteMessage("om_placeholder_1")).toBe(true);
      nextResult = { code: 230001, msg: "cannot recall" };
      expect(await client.deleteMessage("om_placeholder_2")).toBe(false);
      nextResult = new Error("network timeout");
      expect(await client.deleteMessage("om_placeholder_3")).toBe(false);
      expect(deletedIds).toEqual(["om_placeholder_1", "om_placeholder_2", "om_placeholder_3"]);
      await client.close();
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });

  it("invokes onAmbientDedupedByExplicitMention when bare @ or near-duplicate @ is deduped against a dispatched ambient message", async () => {
    const listeners = new Map<string, Array<(p: unknown) => void>>();
    const fake = {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      on(evt: string, fn: (p: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
      updateCard: vi.fn(async () => {}),
      rawClient: {
        im: { v1: { message: { reply: vi.fn() }, messageReaction: { create: vi.fn(), delete: vi.fn() } } },
      },
    };
    const promoted: Array<{ msgId: string; originalId: string }> = [];
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fake }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(["oc_lobby"]),
        ambientChatIds: new Set(["oc_lobby"]),
        ambientPrefilter: async () => ({ action: "deliver" }),
        onAmbientDedupedByExplicitMention: ({ event, originalMessageId }) => {
          promoted.push({ msgId: event.message_id, originalId: originalMessageId });
        },
        botOpenId: "ou_bot",
        appId: "cli_test",
        appSecret: "secret",
        connectGraceMs: 0,
        openChatDiscoveryMs: 0,
      });
      const received: string[] = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push(ev.message_id);
        }
      })();
      for (let i = 0; i < 50 && !listeners.has("message"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      fake.emit("message", {
        messageId: "om_amb_p0",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_user1",
        mentionedBot: false,
        content: "P0 alert: high error rate on /api/v1/search",
      });
      await new Promise((r) => setTimeout(r, 20));
      fake.emit("message", {
        messageId: "om_bare_at_1",
        chatId: "oc_lobby",
        chatType: "group",
        senderId: "ou_user1",
        mentionedBot: true,
        content: "@_user_1",
        raw: {
          message: {
            message_id: "om_bare_at_1",
            chat_id: "oc_lobby",
            chat_type: "group",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamAgent" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_user1" } },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await client.close();
      await pump;

      expect(received).toEqual(["om_amb_p0"]);
      expect(promoted).toEqual([{ msgId: "om_bare_at_1", originalId: "om_amb_p0" }]);
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });

  it("auto-dispatches unmentioned in-topic replies in solo 1-human+1-bot groups and dedupes reflexive bare-@ follow-ups", async () => {
    const listeners = new Map<string, Array<(p: unknown) => void>>();
    const chatGet = vi.fn(async () => ({ code: 0, data: { user_count: "1", bot_count: "1" } }));
    const fake = {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      on(evt: string, fn: (p: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
      updateCard: vi.fn(async () => {}),
      rawClient: {
        im: { v1: { chat: { get: chatGet }, message: { reply: vi.fn() }, messageReaction: { create: vi.fn(), delete: vi.fn() } } },
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fake }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(["oc_solo"]),
        ambientChatIds: new Set(["oc_solo"]),
        botOpenId: "ou_bot",
        appId: "cli_test",
        appSecret: "secret",
        connectGraceMs: 0,
        openChatDiscoveryMs: 0,
      });
      const received: Array<{ id: string; text: string; rootId?: string }> = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push({ id: ev.message_id, text: ev.content, rootId: ev.root_id });
        }
      })();
      for (let i = 0; i < 50 && !listeners.has("message"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      // Wait for boot-time warmChatMemberCounts to populate cache
      await new Promise((r) => setTimeout(r, 20));
      expect(await client.getChatMemberCounts("oc_solo")).toEqual({ userCount: 1, botCount: 1 });
      // Cached: only one im.v1.chat.get call
      expect(chatGet).toHaveBeenCalledTimes(1);

      // Unmentioned reply inside an omt_* topic in a solo 1-human+1-bot group -> auto-dispatched!
      fake.emit("message", {
        messageId: "om_topic_reply_1",
        chatId: "oc_solo",
        chatType: "group",
        threadId: "omt_topic_1",
        rootId: "om_topic_root",
        senderId: "ou_owner",
        mentionedBot: false,
        content: "Go with Plan C",
        raw: {
          message: {
            message_id: "om_topic_reply_1",
            chat_id: "oc_solo",
            chat_type: "group",
            thread_id: "omt_topic_1",
            root_id: "om_topic_root",
            content: JSON.stringify({ text: "Go with Plan C" }),
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        },
      });
      // Reflexive bare @bot 3s later in same topic -> deduped cleanly!
      fake.emit("message", {
        messageId: "om_topic_bare_at",
        chatId: "oc_solo",
        chatType: "group",
        threadId: "omt_topic_1",
        rootId: "om_topic_root",
        senderId: "ou_owner",
        mentionedBot: true,
        content: "",
        raw: {
          message: {
            message_id: "om_topic_bare_at",
            chat_id: "oc_solo",
            chat_type: "group",
            thread_id: "omt_topic_1",
            root_id: "om_topic_root",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "SoloBot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await client.close();
      await pump;

      expect(received).toHaveLength(1);
      expect(received[0]?.id).toBe("om_topic_reply_1");
      expect(received[0]?.rootId).toBe("om_topic_root");
      expect(JSON.parse(received[0]!.text).text).toBe("Go with Plan C");
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });

  it("drops unmentioned in-topic replies in multi-human groups, then inherits that text when the sender follows up with bare @bot within 15s", async () => {
    const listeners = new Map<string, Array<(p: unknown) => void>>();
    const chatGet = vi.fn(async () => ({ code: 0, data: { user_count: "8", bot_count: "1" } }));
    const fake = {
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      on(evt: string, fn: (p: unknown) => void) {
        const list = listeners.get(evt) ?? [];
        list.push(fn);
        listeners.set(evt, list);
      },
      emit(evt: string, payload: unknown) {
        for (const fn of listeners.get(evt) ?? []) fn(payload);
      },
      updateCard: vi.fn(async () => {}),
      rawClient: {
        im: { v1: { chat: { get: chatGet }, message: { reply: vi.fn() }, messageReaction: { create: vi.fn(), delete: vi.fn() } } },
      },
    };
    vi.resetModules();
    vi.doMock("@larksuiteoapi/node-sdk", () => ({ DefaultCache, createLarkChannel: () => fake }));
    try {
      const { ChannelClient } = await import("./channelClient.js");
      const client = new ChannelClient({
        allowedChatIds: new Set(["oc_team"]),
        ambientChatIds: new Set(["oc_team"]),
        botOpenId: "ou_bot",
        appId: "cli_test",
        appSecret: "secret",
        connectGraceMs: 0,
        openChatDiscoveryMs: 0,
      });
      const received: Array<{ id: string; text: string }> = [];
      const pump = (async () => {
        for await (const ev of client.events()) {
          received.push({ id: ev.message_id, text: JSON.parse(ev.content).text });
        }
      })();
      for (let i = 0; i < 50 && !listeners.has("message"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 20));

      // Unmentioned reply in multi-human group topic -> NOT dispatched, but cached for 15s
      fake.emit("message", {
        messageId: "om_team_topic_1",
        chatId: "oc_team",
        chatType: "group",
        threadId: "omt_team_1",
        rootId: "om_team_root",
        senderId: "ou_user1",
        mentionedBot: false,
        content: "Let us go with option C and include primary sources",
        raw: {
          message: {
            message_id: "om_team_topic_1",
            chat_id: "oc_team",
            chat_type: "group",
            thread_id: "omt_team_1",
            root_id: "om_team_root",
            content: JSON.stringify({ text: "Let us go with option C and include primary sources" }),
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_user1" } },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(received).toEqual([]);

      // Sender realizes they forgot @bot and sends a bare @bot 8s later -> inherits exact text!
      fake.emit("message", {
        messageId: "om_team_bare_at",
        chatId: "oc_team",
        chatType: "group",
        threadId: "omt_team_1",
        rootId: "om_team_root",
        senderId: "ou_user1",
        mentionedBot: true,
        content: "",
        raw: {
          message: {
            message_id: "om_team_bare_at",
            chat_id: "oc_team",
            chat_type: "group",
            thread_id: "omt_team_1",
            root_id: "om_team_root",
            content: JSON.stringify({ text: "@_user_1" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "TeamBot" }],
          },
          sender: { sender_type: "user", sender_id: { open_id: "ou_user1" } },
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      await client.close();
      await pump;

      expect(received).toEqual([
        { id: "om_team_bare_at", text: "Let us go with option C and include primary sources" },
      ]);
    } finally {
      vi.doUnmock("@larksuiteoapi/node-sdk");
      vi.resetModules();
    }
  });
});
