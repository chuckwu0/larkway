import { describe, expect, it } from "vitest";
import type { LarkMessageEvent } from "../lark/transport.js";
import {
  buildTurnStatusSuffix,
  formatAgyModeFinalTailLine,
  hasLeadingBridgeCommand,
  hasLeadingCommandPayload,
  hoistAgyModePrompt,
  parseLeadingCommands,
  parseLeadingCommandsText,
  resolveAgyModeCommand,
  sanitizeAntigravityControlMarkers,
} from "./agyModeCommand.js";

function makeTextEvent(text: string, extra?: Partial<LarkMessageEvent>): LarkMessageEvent {
  return {
    message_id: "om_agy_1",
    chat_id: "oc_agy_1",
    chat_type: "group",
    sender_id: "ou_user_1",
    create_time: "1700000000000",
    message_type: "text",
    content: JSON.stringify({ text }),
    ...extra,
  };
}

describe("parseLeadingCommandsText / parseLeadingCommands", () => {
  it("parses standalone /swarm, /goal, /effort, and 2-/3-way combos in any order", () => {
    expect(parseLeadingCommandsText("/swarm 并行重构 auth 与 billing")).toEqual({
      effortCmd: null,
      agyMode: "swarm",
      prompt: "并行重构 auth 与 billing",
    });

    expect(parseLeadingCommandsText("/goal 修完所有单测直到全绿")).toEqual({
      effortCmd: null,
      agyMode: "goal",
      prompt: "修完所有单测直到全绿",
    });

    expect(parseLeadingCommandsText("/swarm /goal 端到端并行迁移直到单测全绿")).toEqual({
      effortCmd: null,
      agyMode: "swarm+goal",
      prompt: "端到端并行迁移直到单测全绿",
    });

    expect(parseLeadingCommandsText("/goal /swarm 端到端并行迁移直到单测全绿")).toEqual({
      effortCmd: null,
      agyMode: "swarm+goal",
      prompt: "端到端并行迁移直到单测全绿",
    });

    expect(parseLeadingCommandsText("/effort xhigh /swarm 并行评审方案")).toEqual({
      effortCmd: { kind: "set", rawArg: "xhigh", prompt: "并行评审方案" },
      agyMode: "swarm",
      prompt: "并行评审方案",
    });

    expect(parseLeadingCommandsText("/swarm /effort xhigh 并行评审方案")).toEqual({
      effortCmd: { kind: "set", rawArg: "xhigh", prompt: "并行评审方案" },
      agyMode: "swarm",
      prompt: "并行评审方案",
    });

    // All triple-combo orderings normalize identically
    for (const raw of [
      "/effort xhigh /swarm /goal 攻坚并跑绿全量验证",
      "/effort xhigh /goal /swarm 攻坚并跑绿全量验证",
      "/swarm /goal /effort xhigh 攻坚并跑绿全量验证",
      "/goal /swarm /effort xhigh 攻坚并跑绿全量验证",
      "/swarm /effort xhigh /goal 攻坚并跑绿全量验证",
      "/goal /effort xhigh /swarm 攻坚并跑绿全量验证",
    ]) {
      expect(parseLeadingCommandsText(raw)).toEqual({
        effortCmd: { kind: "set", rawArg: "xhigh", prompt: "攻坚并跑绿全量验证" },
        agyMode: "swarm+goal",
        prompt: "攻坚并跑绿全量验证",
      });
    }

    expect(parseLeadingCommandsText("/goal /effort default 跑完构建验收")).toEqual({
      effortCmd: { kind: "reset", rawArg: "default", prompt: "跑完构建验收" },
      agyMode: "goal",
      prompt: "跑完构建验收",
    });
  });

  it("ignores mid-sentence mentions or prefix collisions", () => {
    expect(parseLeadingCommandsText("/swarms test")).toEqual({
      effortCmd: null,
      agyMode: null,
      prompt: "/swarms test",
    });
    expect(parseLeadingCommandsText("/goalie test")).toEqual({
      effortCmd: null,
      agyMode: null,
      prompt: "/goalie test",
    });
    expect(parseLeadingCommandsText("介绍一下 /goal 和 /swarm 是干嘛的")).toEqual({
      effortCmd: null,
      agyMode: null,
      prompt: "介绍一下 /goal 和 /swarm 是干嘛的",
    });
    expect(hasLeadingBridgeCommand(makeTextEvent("介绍一下 /goal 和 /swarm"))).toBe(false);
    expect(hasLeadingBridgeCommand(makeTextEvent("@_user_1 /swarm 并行分析"))).toBe(true);
    expect(hasLeadingBridgeCommand(makeTextEvent("@_user_1 /goal /swarm 联合攻坚"))).toBe(true);
  });

  it("recognizes image attachments as payload for /swarm without text", () => {
    const ev = makeTextEvent("", {
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          content: [
            [{ tag: "text", text: "/swarm /goal" }],
            [{ tag: "img", image_key: "img_v2_demo" }],
          ],
        },
      }),
    });
    const parsed = parseLeadingCommands(ev);
    expect(parsed.agyMode).toBe("swarm+goal");
    expect(parsed.prompt).toBe("");
    expect(hasLeadingCommandPayload(parsed, ev)).toBe(true);
  });
});

describe("resolveAgyModeCommand", () => {
  it("accepts antigravity single & swarm+goal modes and enforces backend, payload, and dual owner_only policies", () => {
    const swarm = parseLeadingCommandsText("/swarm 并行开发 A 和 B");
    const combo = parseLeadingCommandsText("/goal /swarm 端到端并行迁移");

    expect(resolveAgyModeCommand(swarm, { backend: "antigravity", hasPayload: true })).toEqual({
      ok: true,
      mode: "swarm",
    });
    expect(resolveAgyModeCommand(combo, { backend: "antigravity", hasPayload: true })).toEqual({
      ok: true,
      mode: "swarm+goal",
    });

    expect(resolveAgyModeCommand(combo, { backend: "codex", hasPayload: true })).toMatchObject({
      ok: false,
      code: "unsupported_backend",
    });

    expect(
      resolveAgyModeCommand(parseLeadingCommandsText("/swarm /goal"), { backend: "antigravity", hasPayload: false }),
    ).toMatchObject({ ok: false, code: "empty_task" });

    expect(
      resolveAgyModeCommand(combo, { backend: "antigravity", hasPayload: true, policy: { enabled: false } }),
    ).toMatchObject({ ok: false, code: "disabled" });

    // Both swarm_owner_only and goal_owner_only are checked on swarm+goal
    expect(
      resolveAgyModeCommand(combo, {
        backend: "antigravity",
        hasPayload: true,
        policy: { goal_owner_only: true },
        senderOpenId: "ou_other",
        ownerOpenId: "ou_owner",
      }),
    ).toMatchObject({ ok: false, code: "owner_only" });

    expect(
      resolveAgyModeCommand(combo, {
        backend: "antigravity",
        hasPayload: true,
        policy: { swarm_owner_only: true, goal_owner_only: true },
        senderOpenId: "ou_other",
        ownerOpenId: "ou_owner",
      }),
    ).toMatchObject({ ok: false, code: "owner_only" });

    expect(
      resolveAgyModeCommand(combo, {
        backend: "antigravity",
        hasPayload: true,
        policy: { swarm_owner_only: true, goal_owner_only: true },
        senderOpenId: "ou_owner",
        ownerOpenId: "ou_owner",
      }),
    ).toEqual({ ok: true, mode: "swarm+goal" });
  });
});

describe("hoistAgyModePrompt, sanitizeAntigravityControlMarkers, and card hints", () => {
  it("hoists /swarm, /goal, and /swarm /goal (with /swarm always at byte 0) with Feishu headless contract", () => {
    const hoistedSwarm = hoistAgyModePrompt("swarm", "并行重构两个模块", "<thread-context>\nx\n</thread-context>");
    expect(hoistedSwarm.startsWith("/swarm 并行重构两个模块\n\n<feishu-mode-contract>")).toBe(true);
    expect(hoistedSwarm).toContain("swarm_wait");
    expect(hoistedSwarm).toContain("card_progress");
    expect(hoistedSwarm).toContain("不要输出 open_board 链接");
    expect(hoistedSwarm).toContain("不豁免当前 workspace 已约定的工程与协作门禁");
    expect(hoistedSwarm).toContain("<thread-context>");

    const hoistedGoal = hoistAgyModePrompt("goal", "修完全部单测", "<thread-context>\nx\n</thread-context>");
    expect(hoistedGoal.startsWith("/goal 修完全部单测\n\n<feishu-mode-contract>")).toBe(true);
    expect(hoistedGoal).toContain("不豁免当前 workspace 已约定的工程与协作门禁");
    expect(hoistedGoal).toContain("<thread-context>");

    const hoistedBoth = hoistAgyModePrompt("swarm+goal", "并行重构并跑绿全量回归", "<thread-context>\nx\n</thread-context>");
    expect(hoistedBoth.startsWith("/swarm /goal 并行重构并跑绿全量回归\n\n<feishu-mode-contract>")).toBe(true);
    expect(hoistedBoth).toContain("swarm_wait");
    expect(hoistedBoth).toContain("Goal 审计");
    expect(hoistedBoth).toContain("card_progress");
    expect(hoistedBoth).toContain("不豁免当前 workspace 已约定的工程与协作门禁");
    expect(hoistedBoth).toContain("<thread-context>");
  });

  it("strips internal GOAL_COMPLETE / GOAL_CANCELLED HTML comments cleanly", () => {
    expect(sanitizeAntigravityControlMarkers("已完成全部修复。\n\n<!-- GOAL_COMPLETE -->\n")).toBe("已完成全部修复。");
    expect(sanitizeAntigravityControlMarkers("已按要求取消。 <!-- goal_cancelled -->")).toBe("已按要求取消。");
    expect(sanitizeAntigravityControlMarkers("普通正文\n第二行")).toBe("普通正文\n第二行");
  });

  it("composes status suffix and final tail lines cleanly for single and combined modes", () => {
    expect(buildTurnStatusSuffix({})).toBe("");
    expect(buildTurnStatusSuffix({ nonDefaultEffort: "xhigh" })).toBe(" · 🧠 思考深度: xhigh（话题锁定）");
    expect(buildTurnStatusSuffix({ agyMode: "swarm" })).toBe(" · 🐝 Swarm 协作中");
    expect(buildTurnStatusSuffix({ agyMode: "goal" })).toBe(" · 🎯 Goal 模式");
    expect(buildTurnStatusSuffix({ agyMode: "swarm+goal" })).toBe(" · 🐝 Swarm + 🎯 Goal 协作中");
    expect(buildTurnStatusSuffix({ nonDefaultEffort: "xhigh", agyMode: "swarm" })).toBe(" · 🧠 xhigh · 🐝 Swarm 协作中");
    expect(buildTurnStatusSuffix({ nonDefaultEffort: "xhigh", agyMode: "goal" })).toBe(" · 🧠 xhigh · 🎯 Goal 模式");
    expect(buildTurnStatusSuffix({ nonDefaultEffort: "xhigh", agyMode: "swarm+goal" })).toBe(" · 🧠 xhigh · 🐝 Swarm + 🎯 Goal 协作中");
    expect(formatAgyModeFinalTailLine("swarm")).toBe("🐝 Swarm 多智能体协作完成");
    expect(formatAgyModeFinalTailLine("goal")).toBe("🎯 Goal 模式已完成验收");
    expect(formatAgyModeFinalTailLine("swarm+goal")).toBe("🐝 Swarm + 🎯 Goal 协作完成");
  });
});
