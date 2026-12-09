import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentStreamEvent } from "../agent/runner.js";
import { AntigravityTranscriptTailer, resolveAntigravityTranscriptPath } from "./transcriptTail.js";

const tempDirs: string[] = [];

async function makeTempTranscript(initialLines: unknown[] = []): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "larkway-agy-tail-"));
  tempDirs.push(dir);
  const file = join(dir, "transcript.jsonl");
  const body = initialLines.map((row) => JSON.stringify(row)).join("\n") + (initialLines.length ? "\n" : "");
  await writeFile(file, body, "utf8");
  return file;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AntigravityTranscriptTailer", () => {
  it("rejects path-traversal conversation IDs", async () => {
    expect(await resolveAntigravityTranscriptPath("../etc/passwd")).toBeUndefined();
    expect(await resolveAntigravityTranscriptPath("a/b")).toBeUndefined();
    expect(await resolveAntigravityTranscriptPath("")).toBeUndefined();
  });

  it("seeds at EOF for resumed sessions, stays dormant while stdout flows, and tails new steps when silent", async () => {
    const file = await makeTempTranscript([
      { step_index: 10, type: "PLANNER_RESPONSE", tool_calls: [{ name: "old_tool", args: {} }] },
      { step_index: 11, type: "GENERIC", status: "DONE" },
    ]);

    let silent = false;
    let watermark = 14;
    const events: AgentStreamEvent[] = [];
    const plannerSteps: number[] = [];

    const tailer = new AntigravityTranscriptTailer({
      conversationId: "conv-1",
      resolvePath: () => file,
      getStdoutWatermark: () => watermark,
      onPlannerStep: (idx) => plannerSteps.push(idx),
      isStdoutSilent: () => silent,
      onEvent: (ev) => events.push(ev),
    });

    await tailer.seed();

    // Append steps that overlap stdout (<= 14) and steps after stdout went silent (> 14).
    await appendFile(
      file,
      [
        JSON.stringify({ step_index: 12, type: "USER_INPUT", content: "hello" }),
        JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", tool_calls: [{ name: "already_on_stdout", args: {} }] }),
        JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/a" } }] }),
        JSON.stringify({ step_index: 16, type: "GENERIC", status: "DONE", content: "ok" }),
      ].join("\n") + "\n",
      "utf8",
    );

    // While stdout is active, tailer does nothing.
    expect(await tailer.pollOnce()).toBe(0);
    expect(events).toEqual([]);

    // Once stdout goes silent, only steps > watermark (15, 16) are synthesized; old_tool & step 14 are skipped.
    silent = true;
    expect(await tailer.pollOnce()).toBe(2);
    expect(plannerSteps).toEqual([15]);
    expect(events.map((e) => e.type)).toEqual(["tool_use", "tool_result"]);
    expect(events[0]).toMatchObject({ type: "tool_use", toolName: "read_file" });

    // Backgrounded run_command immediately releases openTailTools so toolsInFlight does not leak.
    await appendFile(
      file,
      [
        JSON.stringify({ step_index: 17, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: {} }] }),
        JSON.stringify({
          step_index: 18,
          type: "GENERIC",
          status: "RUNNING",
          content: "Tool is running as a background task with task id: conv-1/task-18",
        }),
        JSON.stringify({ step_index: 19, type: "SYSTEM_MESSAGE", content: "wakeup" }),
      ].join("\n") + "\n",
      "utf8",
    );

    events.length = 0;
    expect(await tailer.pollOnce()).toBe(3);
    expect(events.map((e) => e.type)).toEqual(["tool_use", "tool_result", "raw"]);
    tailer.stop();
  });

  it("handles partial trailing lines across polls without dropping or corrupting events", async () => {
    const file = await makeTempTranscript([]);
    const events: AgentStreamEvent[] = [];

    const tailer = new AntigravityTranscriptTailer({
      conversationId: "conv-partial",
      resolvePath: () => file,
      isStdoutSilent: () => true,
      onEvent: (ev) => events.push(ev),
    });
    await tailer.seed();

    const fullLine = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: {} }] }) + "\n";
    await appendFile(file, fullLine.slice(0, 30), "utf8");
    expect(await tailer.pollOnce()).toBe(0);
    expect(events).toEqual([]);

    await appendFile(file, fullLine.slice(30), "utf8");
    expect(await tailer.pollOnce()).toBe(1);
    expect(events[0]).toMatchObject({ type: "tool_use", toolName: "edit_file" });
    tailer.stop();
  });
});
