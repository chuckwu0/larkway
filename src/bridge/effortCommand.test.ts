import { describe, expect, it } from "vitest";
import type { LarkMessageEvent } from "../lark/transport.js";
import {
  formatEffortFinalTailLine,
  formatEffortProgressSuffix,
  formatEffortResetReply,
  formatEffortSetReply,
  formatEffortStatusReply,
  hasEffortInlinePayload,
  isEffortCommand,
  normalizeEffortForBackend,
  parseEffortCommand,
  parseEffortCommandText,
  resolveBackendEffortSpec,
  resolveEffortCommand,
} from "./effortCommand.js";

function makeTextEvent(text: string, extra?: Partial<LarkMessageEvent>): LarkMessageEvent {
  return {
    message_id: "om_test_1",
    chat_id: "oc_test_1",
    chat_type: "group",
    sender_id: "ou_user_1",
    create_time: "1700000000000",
    message_type: "text",
    content: JSON.stringify({ text }),
    ...extra,
  };
}

describe("parseEffortCommandText / parseEffortCommand", () => {
  it("parses bare query, bare set, inline set (single & multiline), and reset", () => {
    expect(parseEffortCommandText("/effort")).toEqual({ kind: "query" });
    expect(parseEffortCommandText("  /EFFORT   ")).toEqual({ kind: "query" });
    expect(parseEffortCommandText("/effort xhigh")).toEqual({
      kind: "set",
      rawArg: "xhigh",
      prompt: "",
    });
    expect(parseEffortCommandText("/effort xhigh 帮我评审方案")).toEqual({
      kind: "set",
      rawArg: "xhigh",
      prompt: "帮我评审方案",
    });
    expect(parseEffortCommandText("/effort xhigh\n第一行需求\n第二行需求")).toEqual({
      kind: "set",
      rawArg: "xhigh",
      prompt: "第一行需求\n第二行需求",
    });
    expect(parseEffortCommandText("/effort default")).toEqual({
      kind: "reset",
      rawArg: "default",
      prompt: "",
    });
    expect(parseEffortCommandText("/effort RESET 继续合并上线")).toEqual({
      kind: "reset",
      rawArg: "RESET",
      prompt: "继续合并上线",
    });
  });

  it("ignores non-matching text and mid-sentence /effort mentions", () => {
    expect(parseEffortCommandText("/effortless")).toBeNull();
    expect(parseEffortCommandText("/efforts xhigh")).toBeNull();
    expect(parseEffortCommandText("帮我看下 /effort xhigh 怎么实现")).toBeNull();
    expect(parseEffortCommandText("hello world")).toBeNull();
  });

  it("strips Feishu @_user_N mentions and detects attachment inline payload", () => {
    const mentioned = makeTextEvent("@_user_1 /effort xhigh 帮我看看");
    expect(isEffortCommand(mentioned)).toBe(true);
    const parsed = parseEffortCommand(mentioned)!;
    expect(parsed).toEqual({ kind: "set", rawArg: "xhigh", prompt: "帮我看看" });
    expect(hasEffortInlinePayload(parsed, mentioned)).toBe(true);

    const bare = makeTextEvent("@_user_1 /effort xhigh");
    const parsedBare = parseEffortCommand(bare)!;
    expect(hasEffortInlinePayload(parsedBare, bare)).toBe(false);

    const withImagePost = makeTextEvent("", {
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          content: [
            [{ tag: "at", user_id: "ou_bot", user_name: "Bot" }, { tag: "text", text: " /effort xhigh" }],
            [{ tag: "img", image_key: "img_v2_abc123" }],
          ],
        },
      }),
    });
    const parsedPost = parseEffortCommand(withImagePost)!;
    expect(parsedPost).toEqual({ kind: "set", rawArg: "xhigh", prompt: "" });
    expect(hasEffortInlinePayload(parsedPost, withImagePost)).toBe(true);
  });
});

describe("resolveBackendEffortSpec & resolveEffortCommand", () => {
  it("enforces model-specific antigravity capabilities", () => {
    const neonSpec = resolveBackendEffortSpec("antigravity", "gemini-4-neon");
    expect(neonSpec.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(
      resolveEffortCommand({ kind: "set", rawArg: "extra", prompt: "" }, { backend: "antigravity", model: "gemini-4-neon" }),
    ).toMatchObject({ ok: true, kind: "set", level: "xhigh", aliasedFrom: "extra" });
    expect(
      resolveEffortCommand({ kind: "set", rawArg: "max", prompt: "" }, { backend: "antigravity", model: "gemini-4-neon" }),
    ).toMatchObject({ ok: false, code: "invalid_level" });

    const carbonSpec = resolveBackendEffortSpec("antigravity", "gemini-4-carbon");
    expect(carbonSpec.levels).toEqual(["low", "medium", "high"]);
    expect(
      resolveEffortCommand({ kind: "set", rawArg: "xhigh", prompt: "" }, { backend: "antigravity", model: "gemini-4-carbon" }),
    ).toMatchObject({ ok: false, code: "invalid_level" });

    const orchRes = resolveEffortCommand(
      { kind: "set", rawArg: "high", prompt: "" },
      { backend: "antigravity", model: "gemini-pro-orchestrator-neon" },
    );
    expect(orchRes).toMatchObject({ ok: false, code: "fixed_model" });
  });

  it("normalizes aliases across codex, claude, and pi backends", () => {
    expect(
      resolveEffortCommand({ kind: "set", rawArg: "max", prompt: "" }, { backend: "codex", model: "gpt-5.4" }),
    ).toMatchObject({ ok: true, level: "xhigh", aliasedFrom: "max" });
    expect(
      resolveEffortCommand({ kind: "set", rawArg: "light", prompt: "" }, { backend: "codex" }),
    ).toMatchObject({ ok: true, level: "low", aliasedFrom: "light" });
    expect(normalizeEffortForBackend("max", "codex")).toBe("xhigh");

    expect(
      resolveEffortCommand({ kind: "set", rawArg: "xhigh", prompt: "" }, { backend: "claude" }),
    ).toMatchObject({ ok: true, level: "max", aliasedFrom: "xhigh" });

    expect(
      resolveEffortCommand({ kind: "set", rawArg: "extra", prompt: "" }, { backend: "pi" }),
    ).toMatchObject({ ok: true, level: "xhigh", aliasedFrom: "extra" });
  });

  it("respects optional effort_override YAML gates", () => {
    expect(
      resolveEffortCommand(
        { kind: "set", rawArg: "xhigh", prompt: "" },
        { backend: "antigravity", model: "gemini-4-neon", policy: { enabled: false } },
      ),
    ).toMatchObject({ ok: false, code: "disabled" });

    expect(
      resolveEffortCommand(
        { kind: "set", rawArg: "xhigh", prompt: "" },
        { backend: "antigravity", model: "gemini-4-neon", policy: { allowed_levels: ["low", "medium", "high"] } },
      ),
    ).toMatchObject({ ok: false, code: "not_allowed" });

    expect(
      resolveEffortCommand(
        { kind: "set", rawArg: "xhigh", prompt: "" },
        {
          backend: "antigravity",
          model: "gemini-4-neon",
          policy: { xhigh_owner_only: true },
          senderOpenId: "ou_colleague",
          ownerOpenId: "ou_owner",
        },
      ),
    ).toMatchObject({ ok: false, code: "owner_only" });

    expect(
      resolveEffortCommand(
        { kind: "set", rawArg: "xhigh", prompt: "" },
        {
          backend: "antigravity",
          model: "gemini-4-neon",
          policy: { xhigh_owner_only: true },
          senderOpenId: "ou_owner",
          ownerOpenId: "ou_owner",
        },
      ),
    ).toMatchObject({ ok: true, level: "xhigh" });
  });
});

describe("effort reply & card hint formatters", () => {
  it("formats status, set, reset, progress suffix, and final tail lines", () => {
    const spec = resolveBackendEffortSpec("antigravity", "gemini-4-neon");
    const statusDefault = formatEffortStatusReply({
      defaultEffort: "high",
      model: "gemini-4-neon",
      spec,
      allowedLevels: spec.levels,
      enabled: true,
    });
    expect(statusDefault).toContain("当前思考深度：high（跟随默认 · gemini-4-neon）");
    expect(statusDefault).toContain("low · medium · high · xhigh");

    const statusLocked = formatEffortStatusReply({
      threadOverride: "xhigh",
      defaultEffort: "high",
      model: "gemini-4-neon",
      spec,
      allowedLevels: spec.levels,
      enabled: true,
    });
    expect(statusLocked).toContain("xhigh（本话题已锁定 · Bot 默认 high · gemini-4-neon）");
    expect(statusLocked).toContain("/effort default");

    expect(
      formatEffortSetReply({
        level: "xhigh",
        defaultEffort: "high",
        inFlight: true,
        openedNewTopic: false,
        stickyP2p: false,
      }),
    ).toContain("下一轮起生效");

    expect(
      formatEffortSetReply({
        level: "xhigh",
        defaultEffort: "high",
        inFlight: false,
        openedNewTopic: true,
        stickyP2p: false,
      }),
    ).toContain("已在此话题锁定思考深度为 xhigh");

    expect(
      formatEffortResetReply({
        defaultEffort: "high",
        hadOverride: true,
        inFlight: false,
        stickyP2p: true,
      }),
    ).toContain("当前单聊粘性会话已恢复跟随 Bot 默认思考深度（high）");

    expect(formatEffortProgressSuffix("xhigh")).toBe(" · 🧠 思考深度: xhigh（话题锁定）");
    expect(formatEffortFinalTailLine("xhigh", "high")).toBe(
      "🧠 当前话题已锁定 xhigh · 发 /effort default 恢复默认 high",
    );
    expect(formatEffortFinalTailLine("xhigh", undefined)).toBe(
      "🧠 当前话题已锁定 xhigh · 发 /effort default 恢复默认",
    );
  });
});
