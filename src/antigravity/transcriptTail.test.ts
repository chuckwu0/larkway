import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentStreamEvent } from "../agent/runner.js";
import {
  AntigravityTranscriptTailer,
  extractChildConversationIds,
  extractCreatedSubagentId,
  resolveAntigravityTranscriptPath,
} from "./transcriptTail.js";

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

  it("tracks spawned subagents even when created before stdout went silent, emitting heartbeats while subagent transcript grows", async () => {
    expect(
      extractCreatedSubagentId(
        'Created At: 2026-12-11T18:59:01+08:00\nCreated the following subagent:\n{\n  "conversationId":  "7481f83b-62a4-49e3-ba3d-c83543648d87"\n}',
      ),
    ).toBe("7481f83b-62a4-49e3-ba3d-c83543648d87");
    expect(extractCreatedSubagentId("unrelated tool output")).toBeUndefined();

    const parentFile = await makeTempTranscript([
      {
        step_index: 5,
        type: "GENERIC",
        status: "DONE",
        content:
          'Created the following subagent:\n{\n  "conversationId": "sub-conv-1"\n}',
      },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "正在等待子任务返回结果。",
      },
    ]);
    const subFile = await makeTempTranscript([
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "working" },
    ]);

    let clock = 10_000;
    const events: AgentStreamEvent[] = [];
    const tailer = new AntigravityTranscriptTailer({
      conversationId: "parent-conv",
      skipSeed: true,
      // Parent steps 5 & 6 were already seen on stdout before silence began.
      getStdoutWatermark: () => 6,
      resolvePath: (cid) => (cid === "parent-conv" ? parentFile : cid === "sub-conv-1" ? subFile : undefined),
      isStdoutSilent: () => true,
      onEvent: (ev) => events.push(ev),
      now: () => clock,
    });

    // First silent poll discovers sub-conv-1 from step 5 and observes its initial activity.
    expect(await tailer.pollOnce()).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "raw",
      raw: { source: "transcript_tail_subagent", subagentId: "sub-conv-1" },
    });
    expect(tailer.getExitStallSnapshot().lastActivityAtMs).toBe(10_000);

    // Next poll with no growth emits nothing (real stalls are never masked).
    clock = 20_000;
    expect(await tailer.pollOnce()).toBe(0);
    expect(tailer.getExitStallSnapshot().lastActivityAtMs).toBe(10_000);

    // Subagent writes another step → heartbeat fires and advances lastActivityAtMs.
    clock = 30_000;
    await appendFile(
      subFile,
      JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE", content: "step 2" }) + "\n",
      "utf8",
    );
    expect(await tailer.pollOnce()).toBe(1);
    expect(events).toHaveLength(2);
    expect(tailer.getExitStallSnapshot().lastActivityAtMs).toBe(30_000);
    tailer.stop();
  });

  it("tracks swarm child conversation IDs and .system_generated/swarm/ mutations as live heartbeats", async () => {
    expect(
      extractChildConversationIds(
        '{"members":[{"name":"parser","conversationId":"worker-conv-1"},{"name":"verifier","conversation_id":"worker-conv-2"}]}',
      ),
    ).toEqual(["worker-conv-1", "worker-conv-2"]);

    const rootDir = await mkdtemp(join(tmpdir(), "larkway-agy-swarm-tail-"));
    tempDirs.push(rootDir);
    const logsDir = join(rootDir, ".system_generated", "logs");
    const swarmDir = join(rootDir, ".system_generated", "swarm");
    await mkdir(logsDir, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    const parentFile = join(logsDir, "transcript.jsonl");
    await writeFile(
      parentFile,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "waiting" }) + "\n",
      "utf8",
    );
    await writeFile(join(swarmDir, "plan.json"), JSON.stringify({ goal: { title: "v1" } }), "utf8");

    let clock = 50_000;
    const events: AgentStreamEvent[] = [];
    const tailer = new AntigravityTranscriptTailer({
      conversationId: "swarm-coord-1",
      skipSeed: true,
      getStdoutWatermark: () => 5,
      resolvePath: () => parentFile,
      isStdoutSilent: () => true,
      onEvent: (ev) => events.push(ev),
      now: () => clock,
    });

    // First poll baselines the swarm dir fingerprint (0 emitted).
    expect(await tailer.pollOnce()).toBe(0);

    // Swarm plan.json changes → heartbeat fires and advances lastActivityAtMs.
    clock = 60_000;
    await writeFile(
      join(swarmDir, "plan.json"),
      JSON.stringify({ goal: { title: "v2", line: "worker updated" } }),
      "utf8",
    );
    expect(await tailer.pollOnce()).toBe(1);
    expect(events[0]).toMatchObject({
      type: "raw",
      raw: { source: "transcript_tail_swarm" },
    });
    expect(tailer.getExitStallSnapshot().lastActivityAtMs).toBe(60_000);
    tailer.stop();
  });
});
