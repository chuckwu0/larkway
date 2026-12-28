/**
 * src/bridge/planSteps.ts
 *
 * Pure normalization and compact presentation helpers for in-flight plan/todo
 * step lists. Steps come from either:
 *   1. Explicit `card_progress.plan_steps` in `.larkway/state.json`, or
 *   2. Structured planning tool calls emitted by native agent CLIs during a turn
 *      (`TodoWrite` on Claude Code, `update_plan` on Codex, `update_steps` on
 *      Antigravity/Gemini).
 *
 * Thin-channel invariant (docs/principles.md):
 *   - Rendered ONLY in the temporary in-flight progress surface (and as a 1-line
 *     step summary on the proactive group's pinned status board).
 *   - Unconditionally omitted/cleared on `finalize()`, so settled cards retain
 *     zero execution process history.
 *   - Pure mechanical extraction from structured tool schemas — never regex-parsed
 *     from free-form agent prose.
 */

import { z } from "zod";

export const MAX_PLAN_STEPS = 6;
const MAX_STEP_TITLE_CHARS = 80;

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  title: string;
  status: PlanStepStatus;
}

export function normalizePlanStepStatus(raw: unknown): PlanStepStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (
    norm === "completed" ||
    norm === "complete" ||
    norm === "done" ||
    norm === "finished"
  ) {
    return "completed";
  }
  if (
    norm === "in_progress" ||
    norm === "in-progress" ||
    norm === "running" ||
    norm === "active" ||
    norm === "working"
  ) {
    return "in_progress";
  }
  if (
    norm === "pending" ||
    norm === "todo" ||
    norm === "queued" ||
    norm === "skipped" ||
    norm === "cancelled" ||
    norm === "canceled" ||
    norm === "failed"
  ) {
    return "pending";
  }
  return undefined;
}

function cleanStepTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > MAX_STEP_TITLE_CHARS
    ? `${singleLine.slice(0, MAX_STEP_TITLE_CHARS - 1)}…`
    : singleLine;
}

const SinglePlanStepSchema = z.object({
  title: z.preprocess(
    (v) => cleanStepTitle(v),
    z.string().min(1).max(MAX_STEP_TITLE_CHARS),
  ),
  status: z.preprocess(
    (v) => normalizePlanStepStatus(v) ?? "pending",
    z.enum(["pending", "in_progress", "completed"]),
  ),
});

/**
 * Lenient schema for `card_progress.plan_steps`: filters malformed step entries
 * instead of failing the outer `card_progress` declaration, and caps at 6 items.
 */
export const PlanStepsSchema = z.preprocess((raw) => {
  if (!Array.isArray(raw)) return raw;
  const out: PlanStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const titleCandidate = rec["title"] ?? rec["step"] ?? rec["content"];
    const parsed = SinglePlanStepSchema.safeParse({
      title: titleCandidate,
      status: rec["status"],
    });
    if (parsed.success) {
      out.push(parsed.data);
      if (out.length >= MAX_PLAN_STEPS) break;
    }
  }
  return out;
}, z.array(SinglePlanStepSchema).max(MAX_PLAN_STEPS));

/**
 * Extract structured plan steps from a native CLI planning tool call.
 * Returns `null` for any non-planning tool or empty/malformed payload.
 */
export function extractPlanStepsFromToolUse(
  toolName: string,
  toolInput: unknown,
): PlanStep[] | null {
  if (!toolInput || typeof toolInput !== "object") return null;
  const normalizedTool = toolName.trim();
  const input = toolInput as Record<string, unknown>;

  let rawItems: unknown[] | undefined;
  if (normalizedTool === "TodoWrite" && Array.isArray(input["todos"])) {
    rawItems = input["todos"];
  } else if (normalizedTool === "update_plan" && Array.isArray(input["plan"])) {
    rawItems = input["plan"];
  } else if (normalizedTool === "update_steps" && Array.isArray(input["steps"])) {
    rawItems = input["steps"];
  }

  if (!rawItems || rawItems.length === 0) return null;

  const parsed = PlanStepsSchema.safeParse(rawItems);
  if (!parsed.success || parsed.data.length === 0) return null;
  return parsed.data;
}

/**
 * Render a compact markdown checklist for the live in-progress card area.
 */
export function formatPlanStepsChecklist(steps: readonly PlanStep[]): string {
  if (steps.length === 0) return "";
  return steps
    .slice(0, MAX_PLAN_STEPS)
    .map((step) => {
      if (step.status === "completed") return `✓ ${step.title}`;
      if (step.status === "in_progress") return `▶ **${step.title}**`;
      return `○ ${step.title}`;
    })
    .join("\n");
}

/**
 * Render a concise 1-line summary (e.g. `步骤 2/4 · 核对鉴权逻辑`) for the
 * proactive group's Pinned Live Mission Board.
 */
export function summarizePlanStepsForBoard(steps: readonly PlanStep[]): string {
  if (steps.length === 0) return "";
  const capped = steps.slice(0, MAX_PLAN_STEPS);
  const total = capped.length;
  const completedCount = capped.filter((s) => s.status === "completed").length;
  const activeIndex = capped.findIndex((s) => s.status === "in_progress");
  if (activeIndex >= 0) {
    return `步骤 ${activeIndex + 1}/${total} · ${capped[activeIndex]!.title}`;
  }
  if (completedCount >= total) {
    return `已完成 ${total}/${total} 步`;
  }
  const nextPending = capped.find((s) => s.status === "pending");
  const currentNum = Math.min(total, completedCount + 1);
  return nextPending
    ? `步骤 ${currentNum}/${total} · ${nextPending.title}`
    : `步骤 ${completedCount}/${total}`;
}
