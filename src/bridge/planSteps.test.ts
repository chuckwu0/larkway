import { describe, expect, it } from "vitest";
import {
  extractPlanStepsFromToolUse,
  formatPlanStepsChecklist,
  MAX_PLAN_STEPS,
  summarizePlanStepsForBoard,
} from "./planSteps.js";

describe("planSteps — structured CLI plan extraction & compact rendering", () => {
  it("extracts steps from Claude TodoWrite, Codex update_plan, and Antigravity update_steps (capped at 6)", () => {
    const claudeSteps = extractPlanStepsFromToolUse("TodoWrite", {
      todos: [
        { content: "拉取错误日志", status: "completed" },
        { content: "定位鉴权中间件回归", status: "in_progress" },
        { content: "补充单测并验证", status: "pending" },
      ],
    });
    expect(claudeSteps).toEqual([
      { title: "拉取错误日志", status: "completed" },
      { title: "定位鉴权中间件回归", status: "in_progress" },
      { title: "补充单测并验证", status: "pending" },
    ]);
    expect(formatPlanStepsChecklist(claudeSteps!)).toBe(
      "✓ 拉取错误日志\n▶ **定位鉴权中间件回归**\n○ 补充单测并验证",
    );
    expect(summarizePlanStepsForBoard(claudeSteps!)).toBe(
      "步骤 2/3 · 定位鉴权中间件回归",
    );

    const codexSteps = extractPlanStepsFromToolUse("update_plan", {
      plan: [
        { step: "Inspect schema", status: "completed" },
        { step: "Patch handler", status: "completed" },
      ],
    });
    expect(summarizePlanStepsForBoard(codexSteps!)).toBe("已完成 2/2 步");

    const agySteps = extractPlanStepsFromToolUse("update_steps", {
      steps: Array.from({ length: 9 }, (_, i) => ({
        title: `Step ${i + 1}`,
        status: i === 0 ? "done" : "pending",
      })),
    });
    expect(agySteps).toHaveLength(MAX_PLAN_STEPS);
    expect(agySteps?.[0]).toEqual({ title: "Step 1", status: "completed" });
  });

  it("ignores ordinary non-planning tools and malformed payloads", () => {
    expect(extractPlanStepsFromToolUse("Bash", { command: "ls -la" })).toBeNull();
    expect(extractPlanStepsFromToolUse("TodoWrite", { todos: [] })).toBeNull();
    expect(extractPlanStepsFromToolUse("update_steps", "invalid")).toBeNull();
  });
});
