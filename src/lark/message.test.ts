/**
 * Tests for src/lark/message.ts — parseMessage + extractAttachments
 *
 * Focus:
 *   - Backward compat: top-level image_key still extracted
 *   - New: post inline images recursively extracted from content tree
 *   - No breakage for text / at-mention messages
 *   - Deduplication of image_key across top-level and inline
 */

import { describe, it, expect, vi } from "vitest";
import { extractText, isStopCommand, parseMessage } from "./message.js";
import type { LarkMessageEvent } from "./transport.js";

// ---------------------------------------------------------------------------
// Minimal LarkMessageEvent factory
// ---------------------------------------------------------------------------

function makeEvent(
  content: unknown,
  overrides: Partial<LarkMessageEvent> = {},
): LarkMessageEvent {
  return {
    message_id: "om_msg001",
    root_id: "",
    chat_id: "oc_chat001",
    sender_id: "ou_sender001",
    content: typeof content === "string" ? content : JSON.stringify(content),
    message_type: "text",
    ...overrides,
  } as unknown as LarkMessageEvent;
}

// ---------------------------------------------------------------------------
// Top-level image_key (existing behaviour — backward compat)
// ---------------------------------------------------------------------------

describe("extractAttachments — top-level image_key (backward compat)", () => {
  it("extracts image_key from a plain image message", () => {
    const event = makeEvent(
      { image_key: "img_abc123" },
      { message_type: "image" },
    );
    const parsed = parseMessage(event);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      fileKey: "img_abc123",
      fileType: "image",
    });
  });

  it("extracts file_key from a file message", () => {
    const event = makeEvent(
      { file_key: "file_xyz", file_name: "report.pdf" },
      { message_type: "file" },
    );
    const parsed = parseMessage(event);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      fileKey: "file_xyz",
      fileType: "file",
      fileName: "report.pdf",
    });
  });

  it("returns empty attachments for plain text message", () => {
    const event = makeEvent({ text: "hello world" });
    const parsed = parseMessage(event);
    expect(parsed.attachments).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Post inline image recursive extraction
// ---------------------------------------------------------------------------

describe("extractAttachments — post inline image recursive extraction", () => {
  it("extracts image_key from a single-paragraph post with one inline image", () => {
    // Feishu post structure: { content: [[{tag: "text", text: "..."}, {tag: "img", image_key: "k1"}]] }
    const event = makeEvent(
      {
        content: [
          [
            { tag: "text", text: "看一下这个截图" },
            { tag: "img", image_key: "img_inline_k1" },
          ],
        ],
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);
    const imgAttachments = parsed.attachments.filter(
      (a) => a.fileType === "image",
    );
    expect(imgAttachments).toHaveLength(1);
    expect(imgAttachments[0]?.fileKey).toBe("img_inline_k1");
  });

  it("extracts image_keys from multi-paragraph post", () => {
    const event = makeEvent(
      {
        content: [
          [
            { tag: "text", text: "第一段" },
            { tag: "img", image_key: "img_para1" },
          ],
          [
            { tag: "text", text: "第二段" },
            { tag: "img", image_key: "img_para2" },
          ],
          [
            { tag: "at", user_id: "ou_someone" },
          ],
        ],
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);
    const imgKeys = parsed.attachments
      .filter((a) => a.fileType === "image")
      .map((a) => a.fileKey);
    expect(imgKeys).toContain("img_para1");
    expect(imgKeys).toContain("img_para2");
    expect(imgKeys).toHaveLength(2);
  });

  it("deduplicates image_key when same key appears in multiple paragraphs", () => {
    const event = makeEvent(
      {
        content: [
          [{ tag: "img", image_key: "img_dup" }],
          [{ tag: "img", image_key: "img_dup" }],
        ],
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);
    const imgKeys = parsed.attachments
      .filter((a) => a.fileType === "image")
      .map((a) => a.fileKey);
    expect(imgKeys).toHaveLength(1);
    expect(imgKeys[0]).toBe("img_dup");
  });

  it("does not include at-mention content as attachment", () => {
    const event = makeEvent(
      {
        content: [
          [
            { tag: "at", user_id: "ou_mentioned" },
            { tag: "text", text: "请审一下" },
          ],
        ],
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);
    expect(parsed.attachments).toHaveLength(0);
  });

  it("extracts images from locale-keyed post (zh_cn)", () => {
    const event = makeEvent(
      {
        zh_cn: {
          title: "标题",
          content: [
            [{ tag: "img", image_key: "img_zh_cn_k1" }],
          ],
        },
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);
    const imgKeys = parsed.attachments
      .filter((a) => a.fileType === "image")
      .map((a) => a.fileKey);
    expect(imgKeys).toContain("img_zh_cn_k1");
  });
});

// ---------------------------------------------------------------------------
// Mixed message: image + at-mention in same post
// ---------------------------------------------------------------------------

describe("parseMessage — mixed content (image + at-mention)", () => {
  it("extracts image attachment and strips at-mention from text, no at-mention in attachments", () => {
    const event = makeEvent(
      {
        content: [
          [
            { tag: "at", user_id: "ou_bot123" },
            { tag: "text", text: "看这个截图" },
            { tag: "img", image_key: "img_mixed" },
          ],
        ],
      },
      { message_type: "post" },
    );
    const parsed = parseMessage(event);

    // Text should have at stripped (via AT_PLACEHOLDER_RE on final string)
    expect(parsed.text).toContain("看这个截图");

    // Image should appear in attachments
    const imgAttachments = parsed.attachments.filter(
      (a) => a.fileType === "image",
    );
    expect(imgAttachments).toHaveLength(1);
    expect(imgAttachments[0]?.fileKey).toBe("img_mixed");

    // No "at" attachment
    const atAttachments = parsed.attachments.filter(
      (a) => a.fileType === "at",
    );
    expect(atAttachments).toHaveLength(0);
  });
});

describe("parseMessage — sender id normalization", () => {
  it("normalizes raw Feishu sender_id object to open_id string", () => {
    const parsed = parseMessage(makeEvent(
      { text: "hello" },
      {
        sender_id: {
          id: "ou_sender_from_object",
          id_type: "open_id",
          sender_type: "user",
        },
      } as Partial<LarkMessageEvent>,
    ));
    expect(parsed.senderOpenId).toBe("ou_sender_from_object");
  });
});

// Real-deployment bug fix: purely-synthetic events (StallDetector's
// task_stall, CommentPoller's task_comment) carry a fake message_id needed
// only for dedup — replying against it 400s ("not a valid open_message_id"),
// so the turn ran and did real work but nobody saw the reply land. main.ts
// now supplies reply_anchor_message_id (the topic's real root message id) on
// these events; parseMessage must prefer it for messageId.
describe("parseMessage — reply_anchor_message_id (synthetic-event reply anchor fix)", () => {
  it("uses reply_anchor_message_id for messageId when present (synthetic events)", () => {
    const parsed = parseMessage(makeEvent(
      { text: "停滞提醒" },
      { message_id: "synthetic-task-stall-om_realroot001-1234567890", reply_anchor_message_id: "om_realroot001" },
    ));
    expect(parsed.messageId).toBe("om_realroot001");
  });

  it("falls back to event.message_id when reply_anchor_message_id is absent (real inbound events, unchanged)", () => {
    const parsed = parseMessage(makeEvent({ text: "hello" }, { message_id: "om_msg001" }));
    expect(parsed.messageId).toBe("om_msg001");
  });

  it("does NOT change threadId or any other field — only messageId is affected", () => {
    const parsed = parseMessage(makeEvent(
      { text: "停滞提醒" },
      {
        message_id: "synthetic-task-stall-om_realroot001-1234567890",
        reply_anchor_message_id: "om_realroot001",
        root_id: "om_realroot001",
      },
    ));
    expect(parsed.threadId).toBe("om_realroot001"); // derived from root_id, untouched by this fix
    expect(parsed.messageId).toBe("om_realroot001");
  });

  it("ignores a non-string reply_anchor_message_id and falls back to event.message_id", () => {
    const parsed = parseMessage(makeEvent(
      { text: "hello" },
      { message_id: "om_msg001", reply_anchor_message_id: 12345 as unknown as string },
    ));
    expect(parsed.messageId).toBe("om_msg001");
  });

  it("preserves the ORIGINAL (fake) message_id on parsed.raw — handler.ts's dedup key reads event.message_id directly, never parsed.messageId, and must not collide with a real message id", () => {
    const parsed = parseMessage(makeEvent(
      { text: "停滞提醒" },
      { message_id: "synthetic-task-stall-om_realroot001-1234567890", reply_anchor_message_id: "om_realroot001" },
    ));
    expect(parsed.raw.message_id).toBe("synthetic-task-stall-om_realroot001-1234567890");
    expect(parsed.messageId).toBe("om_realroot001");
    expect(parsed.raw.message_id).not.toBe(parsed.messageId); // the two concerns stay decoupled
  });
});

// ---------------------------------------------------------------------------
// v4 任务派单 (docs/task-handle.md §15/§9.13) — task-share (todo) messages
// ---------------------------------------------------------------------------

import { parseTodoShareContent } from "./message.js";

describe("parseTodoShareContent", () => {
  // Exact real-world shape captured from a live GET /im/v1/messages/:id
  // (2026-07-07 — see docs/task-handle.md §9.13).
  const REAL_TODO_CONTENT = JSON.stringify({
    task_id: "ba8e2db6-0000-4fe9-a1e3-000000000000",
    summary: { title: "", content: [[{ tag: "text", text: "hello", style: [] }]] },
    due_time: "0000",
  });

  it("extracts the task guid and summary text from a real task-share body", () => {
    const todo = parseTodoShareContent(REAL_TODO_CONTENT);
    expect(todo).not.toBeNull();
    expect(todo!.taskGuid).toBe("ba8e2db6-0000-4fe9-a1e3-000000000000");
    expect(todo!.summaryText).toBe("hello");
  });

  it("tolerates a missing/empty summary (guid alone is enough)", () => {
    const todo = parseTodoShareContent(JSON.stringify({ task_id: "g-1" }));
    expect(todo).toEqual({ taskGuid: "g-1", summaryText: "" });
  });

  it("returns null for malformed JSON (the §9.13 'Invalid todo JSON' variant)", () => {
    expect(parseTodoShareContent("not-json{{")).toBeNull();
  });

  it("returns null when task_id is absent or not a string", () => {
    expect(parseTodoShareContent(JSON.stringify({ summary: "x" }))).toBeNull();
    expect(parseTodoShareContent(JSON.stringify({ task_id: 42 }))).toBeNull();
  });
});

describe("parseMessage — todo (task-share) messages", () => {
  it("renders the task summary + guid as the message text", () => {
    const event = makeEvent(
      {
        task_id: "guid-t1",
        summary: { title: "", content: [[{ tag: "text", text: "修复登录页" }]] },
        due_time: "0",
      },
      { message_type: "todo" } as Partial<LarkMessageEvent>,
    );
    const parsed = parseMessage(event);
    expect(parsed.text).toContain("[飞书任务]");
    expect(parsed.text).toContain("修复登录页");
    expect(parsed.text).toContain("task_guid=guid-t1");
  });

  it("uses a placeholder for an empty summary", () => {
    const event = makeEvent({ task_id: "guid-t2" }, { message_type: "todo" } as Partial<LarkMessageEvent>);
    const parsed = parseMessage(event);
    expect(parsed.text).toContain("(无标题)");
    expect(parsed.text).toContain("task_guid=guid-t2");
  });
});

// ---------------------------------------------------------------------------
// BL-42 — isStopCommand
// ---------------------------------------------------------------------------

describe("isStopCommand (BL-42 /stop)", () => {
  const textEvent = (text: string): Parameters<typeof isStopCommand>[0] => ({
    message_id: "om_t",
    chat_id: "oc_c",
    chat_type: "topic_group",
    sender_id: "ou_s",
    content: JSON.stringify({ text }),
    create_time: "1700000000000",
  });

  it("matches the COT ⏹ button shape: leading @mention placeholder + /stop", () => {
    expect(isStopCommand(textEvent("@_user_1 /stop"))).toBe(true);
  });

  it("matches bare /stop, case-insensitively, with surrounding whitespace", () => {
    expect(isStopCommand(textEvent("/stop"))).toBe(true);
    expect(isStopCommand(textEvent("  /STOP  "))).toBe(true);
  });

  it("does NOT match a message with more text — that's a prompt, not a control command", () => {
    expect(isStopCommand(textEvent("/stop 然后改做另一件事"))).toBe(false);
    expect(isStopCommand(textEvent("请 /stop"))).toBe(false);
  });

  it("does NOT match unrelated text or non-command words", () => {
    expect(isStopCommand(textEvent("stop"))).toBe(false);
    expect(isStopCommand(textEvent("帮我跑个任务"))).toBe(false);
  });

  it("does NOT match a todo share (non-text content)", () => {
    expect(
      isStopCommand({
        message_id: "om_todo",
        chat_id: "oc_c",
        chat_type: "group",
        sender_id: "ou_s",
        content: JSON.stringify({ task_id: "guid-1", summary: { content: [] } }),
        create_time: "1700000000000",
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 批F (F1) — deriveSessionKey / isSyntheticSessionKey
// ---------------------------------------------------------------------------

import { deriveSessionKey, isGroupLobbySessionKey, isMainChatQuoteReply, isSyntheticSessionKey } from "./message.js";

describe("deriveSessionKey (批F F1 sticky p2p sessions)", () => {
  const base = {
    message_id: "om_msg1",
    chat_id: "oc_chat1",
    chat_type: "p2p",
  };

  it("root_id always wins — thread replies stay on their topic's session", () => {
    expect(
      deriveSessionKey({ ...base, root_id: "om_root" }, { p2pStickySession: true }),
    ).toBe("om_root");
  });

  it("pure top-level p2p message + sticky flag → chat-level key", () => {
    expect(deriveSessionKey(base, { p2pStickySession: true })).toBe("p2p-oc_chat1");
  });

  it("sticky key derivation is a pure function — replays agree byte-for-byte", () => {
    const a = deriveSessionKey(base, { p2pStickySession: true });
    const b = deriveSessionKey({ ...base }, { p2pStickySession: true });
    expect(a).toBe(b);
  });

  it("flag off (default) → per-message key, the historical behavior", () => {
    expect(deriveSessionKey(base)).toBe("om_msg1");
    expect(deriveSessionKey(base, {})).toBe("om_msg1");
    expect(deriveSessionKey(base, { p2pStickySession: false })).toBe("om_msg1");
  });

  it("quote reply (parent_id, no root_id) is NOT sticky — keeps per-message key so the v4 task-card rekey keyspace is untouched", () => {
    expect(
      deriveSessionKey({ ...base, parent_id: "om_quoted" }, { p2pStickySession: true }),
    ).toBe("om_msg1");
  });

  it("group chat is never sticky", () => {
    expect(
      deriveSessionKey({ ...base, chat_type: "group" }, { p2pStickySession: true }),
    ).toBe("om_msg1");
  });

  it("missing/empty chat_id degrades to per-message key", () => {
    expect(
      deriveSessionKey({ message_id: "om_m", chat_id: "", chat_type: "p2p" }, { p2pStickySession: true }),
    ).toBe("om_m");
  });

  it("sticky key stays within the GC-safe charset [A-Za-z0-9_-]", () => {
    const key = deriveSessionKey(base, { p2pStickySession: true });
    expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("isSyntheticSessionKey", () => {
  it("recognizes sticky keys and nothing else", () => {
    expect(isSyntheticSessionKey("p2p-oc_chat1")).toBe(true);
    expect(isSyntheticSessionKey("lobby-oc_group1")).toBe(true);
    expect(isGroupLobbySessionKey("lobby-oc_group1")).toBe(true);
    expect(isGroupLobbySessionKey("p2p-oc_chat1")).toBe(false);
    expect(isSyntheticSessionKey("om_msg1")).toBe(false);
    expect(isSyntheticSessionKey("omt_topic1")).toBe(false);
  });
});

describe("deriveSessionKey — groupLobbyChats", () => {
  const baseGroup = {
    message_id: "om_top1",
    chat_id: "oc_tl_group",
    chat_type: "group",
    sender_id: "ou_sender",
    content: JSON.stringify({ text: "现在几个专项进展咋样了" }),
    create_time: "1797218295625",
  };

  it("maps top-level messages in configured groupLobbyChats to lobby-<chat_id>", () => {
    expect(deriveSessionKey(baseGroup, { groupLobbyChats: ["oc_tl_group"] })).toBe("lobby-oc_tl_group");
    expect(deriveSessionKey(baseGroup, { groupLobbyChats: new Set(["oc_tl_group"]) })).toBe("lobby-oc_tl_group");
  });

  it("keeps non-allowlisted groups on per-message session keys", () => {
    expect(deriveSessionKey(baseGroup, { groupLobbyChats: ["oc_other"] })).toBe("om_top1");
  });

  it("keeps in-topic replies (root_id set) on their topic root session key", () => {
    const inTopic = { ...baseGroup, message_id: "om_reply2", root_id: "om_root0", thread_id: "omt_123" };
    expect(deriveSessionKey(inTopic, { groupLobbyChats: ["oc_tl_group"] })).toBe("om_root0");
  });

  it("keeps synthetic topic_dispatch turns on their anchored topic message id", () => {
    const dispatched = {
      ...baseGroup,
      message_id: "synthetic-topic-dispatch-1",
      root_id: "om_top1",
      thread_id: "om_top1",
      larkway_trigger_type: "topic_dispatch",
    };
    expect(deriveSessionKey(dispatched, { groupLobbyChats: ["oc_tl_group"] })).toBe("om_top1");
  });

  it("maps main-chat quote-replies in upgraded groupLobbyChats to lobby-<chat_id> while legacy groups open om_<quote>", () => {
    const mainChatQuote = {
      ...baseGroup,
      message_id: "om_quote_reply",
      parent_id: "om_question",
      root_id: "om_question",
      thread_id: "om_question",
    };
    // Mode 2 (upgraded Personal Agent group): main-chat quote-reply continues in lobby-<chat_id>
    expect(deriveSessionKey(mainChatQuote, { groupLobbyChats: ["oc_tl_group"] })).toBe("lobby-oc_tl_group");
    // Mode 1 (legacy group): main-chat quote-reply opens a new topic on om_quote_reply
    expect(deriveSessionKey(mainChatQuote, { groupLobbyChats: ["oc_other_upgraded"] })).toBe("om_quote_reply");
  });
});

describe("isMainChatQuoteReply & main-chat quote-reply session keying", () => {
  const base = {
    message_id: "om_quote",
    chat_id: "oc_group1",
    chat_type: "group",
    sender_id: "ou_sender",
    content: JSON.stringify({ text: "查一下原因" }),
    create_time: "1797218295625",
  };

  it("treats a main-chat quote-reply (parent_id + root_id, no omt_* thread_id) as a new per-message session", () => {
    const ev = { ...base, parent_id: "om_fwd", root_id: "om_fwd", thread_id: "om_fwd" };
    expect(isMainChatQuoteReply(ev)).toBe(true);
    expect(deriveSessionKey(ev)).toBe("om_quote");
    expect(parseMessage(ev).threadId).toBe("om_quote");
  });

  it("treats a live quote-reply without root_id (parent_id only) as a main-chat quote-reply", () => {
    const ev = { ...base, parent_id: "om_fwd" };
    expect(isMainChatQuoteReply(ev)).toBe(true);
    expect(deriveSessionKey(ev)).toBe("om_quote");
    expect(parseMessage(ev).threadId).toBe("om_quote");
  });

  it("keeps an in-topic quote-reply (omt_* thread_id) on root_id", () => {
    const ev = { ...base, parent_id: "om_earlier", root_id: "om_topic_root", thread_id: "omt_real123" };
    expect(isMainChatQuoteReply(ev)).toBe(false);
    expect(deriveSessionKey(ev)).toBe("om_topic_root");
    expect(parseMessage(ev).threadId).toBe("om_topic_root");
  });

  it("never misclassifies synthetic triggers or root_id-only continuations without parent_id", () => {
    const rootOnly: LarkMessageEvent = { ...base, root_id: "om_root" };
    const synthetic: LarkMessageEvent = {
      ...base,
      parent_id: "om_card",
      root_id: "om_root",
      larkway_trigger_type: "card_action",
    };
    expect(isMainChatQuoteReply(rootOnly)).toBe(false);
    expect(isMainChatQuoteReply(synthetic)).toBe(false);
  });

  it("keeps p2p main-chat quote-replies non-sticky even when root_id is present", () => {
    const ev = { ...base, chat_type: "p2p", parent_id: "om_quoted", root_id: "om_quoted", thread_id: "om_quoted" };
    expect(deriveSessionKey(ev, { p2pStickySession: true })).toBe("om_quote");
  });

  it("uses reply_anchor_message_id for anchored synthetic wakes in non-lobby groups while routing lobby groups to lobby-<chat_id>", () => {
    const anchoredWake = {
      ...base,
      message_id: "synthetic-wake-abc123",
      reply_anchor_message_id: "om_alert_root",
      larkway_trigger_type: "schedule",
    };
    expect(deriveSessionKey(anchoredWake)).toBe("om_alert_root");
    expect(deriveSessionKey(anchoredWake, { groupLobbyChats: ["oc_group1"] })).toBe("lobby-oc_group1");
  });

  it("does not emit false 'Could not extract text' warnings for bare-@ empty text or pure attachment payloads, while still warning on unknown shapes", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        extractText({ ...base, content: JSON.stringify({ text: "" }) }),
      ).toBe("");
      expect(
        extractText({ ...base, content: JSON.stringify({ text: "@_user_1" }) }),
      ).toBe("");
      expect(
        extractText({ ...base, content: JSON.stringify({ image_key: "img_v3_123" }) }),
      ).toBe("");
      expect(warnSpy).not.toHaveBeenCalled();

      expect(
        extractText({ ...base, content: JSON.stringify({ unknown_field: 42 }) }),
      ).toBe("");
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
