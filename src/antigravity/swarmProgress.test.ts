import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatSwarmProgressMarkdown,
  readSwarmLiveSnapshot,
  readWorkerTranscriptTail,
  summarizeBoardText,
} from "./swarmProgress.js";

describe("swarmProgress", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "larkway-swarm-progress-"));
    dirs.push(dir);
    return dir;
  }

  it("summarizes board posts cleanly without @mentions, status tags, headings, or unbalanced backticks", () => {
    expect(
      summarizeBoardText(
        "@verifier [done] `business-content` internal self-call fixes & full server audit complete\n\n### Details\n- file A",
      ),
    ).toBe("business-content internal self-call fixes & full server audit compl…");
    expect(summarizeBoardText("@coordinator [done]\n### Finished API migration cleanly")).toBe(
      "Finished API migration cleanly",
    );
    expect(summarizeBoardText("@coordinator [blocked] Waiting on DB migration approval")).toBe(
      "Waiting on DB migration approval",
    );
  });

  it("reads step index and latest tool name from worker transcript tail in O(1) slice", async () => {
    const root = await makeTmp();
    const tp = join(root, "transcript.jsonl");
    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "start" }),
      JSON.stringify({
        step_index: 41,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "default_api:edit_file", args: { Path: "/a" } }],
      }),
      JSON.stringify({ step_index: 42, type: "GENERIC", status: "DONE", content: "ok" }),
    ];
    await writeFile(tp, lines.join("\n") + "\n", "utf8");
    const stats = await readWorkerTranscriptTail(tp);
    expect(stats).toMatchObject({ stepCount: 43, activeTool: "edit_file" });
  });

  it("reads real Swarm members.json + board.jsonl + worker tails and formats live Feishu markdown", async () => {
    const root = await makeTmp();
    const swarmDir = join(root, "coord", ".system_generated", "swarm");
    await mkdir(swarmDir, { recursive: true });

    const workerTranscripts = new Map<string, string>();
    for (const [cid, steps, tool] of [
      ["worker-online-1111", 137, "edit_file"],
      ["worker-verifier-2222", 45, "run_command"],
    ] as const) {
      const logDir = join(root, cid, ".system_generated", "logs");
      await mkdir(logDir, { recursive: true });
      const tp = join(logDir, "transcript.jsonl");
      await writeFile(
        tp,
        JSON.stringify({ step_index: steps, type: "PLANNER_RESPONSE", tool_calls: [{ name: tool }] }) + "\n",
        "utf8",
      );
      workerTranscripts.set(cid, tp);
    }

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Parallel P0 Fix",
        members: {
          coordinator: { conversation_id: "coord-0000", role: "coordinator", phase: "RUNNING", wake_mode: "mentions", killed: false },
          "content-fix": { conversation_id: "worker-content-0000", role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
          "online-fix": { conversation_id: "worker-online-1111", role: "worker", phase: "RUNNING", wake_mode: "working", killed: false },
          verifier: { conversation_id: "worker-verifier-2222", role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
          monitor: { conversation_id: "worker-monitor-3333", role: "worker", phase: "RUNNING", wake_mode: "mentions", killed: false },
        },
      }),
      "utf8",
    );

    await writeFile(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", text: "@content-fix fix content", time: "2026-12-22 18:28:00" }),
        JSON.stringify({ seq: 2, agent: "coordinator", kind: "brief", text: "@monitor Load swarm_monitor skill", time: "2026-12-22 18:28:05" }),
        JSON.stringify({ seq: 6, agent: "content-fix", text: "@verifier [done] business-content fixes complete", time: "2026-12-22 18:37:14" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const snap = await readSwarmLiveSnapshot(swarmDir, async (cid) => workerTranscripts.get(cid));
    expect(snap).toBeDefined();
    expect(snap!.boardMaxSeq).toBe(6);
    expect(snap!.memberConversationIds).toEqual([
      "worker-content-0000",
      "worker-online-1111",
      "worker-verifier-2222",
      "worker-monitor-3333",
    ]);
    // 3 non-monitor workers (content-fix, online-fix, verifier): 1 done, 1 working
    expect(snap!.markdown).toContain("**🐝 Swarm 实时进展**（已完成 1/3 · 1 个执行中 · 看板 #6）");
    expect(snap!.markdown).toContain("- 🔄 `online-fix`：执行中（第 138 步 · edit_file）");
    expect(snap!.markdown).toContain("- ✅ `content-fix`：business-content fixes complete（18:37）");
    expect(snap!.markdown).toContain("- ⏳ `verifier`：待命中（已 46 步）");
    expect(snap!.markdown).toContain("- 👁️ `monitor`：巡检待命中");
  });

  it("preserves done status after worker is killed, prioritizes active/blocked first, and caps huge teams", () => {
    const md = formatSwarmProgressMarkdown({
      boardMaxSeq: 12,
      members: [
        { name: "z-worker", status: "waiting", isMonitor: false, stepCount: 0 },
        { name: "a-blocker", status: "blocked", isMonitor: false, stepCount: 10, summary: "等待权限确认", lastPostTime: "18:41" },
        { name: "b-active", status: "working", isMonitor: false, stepCount: 25, activeTool: "run_command" },
        { name: "c-done", status: "done", isMonitor: false, stepCount: 0, summary: "修复完成", lastPostTime: "18:39" },
      ],
    });
    const lines = md.split("\n");
    expect(lines[0]).toBe("**🐝 Swarm 实时进展**（已完成 1/4 · 1 个执行中 · 看板 #12）");
    expect(lines[1]).toContain("🔄 `b-active`");
    expect(lines[2]).toContain("⚠️ `a-blocker`：等待权限确认（18:41）");
    expect(lines[3]).toContain("✅ `c-done`：修复完成（18:39）");
    expect(lines[4]).toContain("⏳ `z-worker`：待命中");
  });

  it("returns undefined gracefully when members.json has only coordinator or is malformed", async () => {
    const root = await makeTmp();
    const swarmDir = join(root, "swarm");
    await mkdir(swarmDir, { recursive: true });
    await writeFile(join(swarmDir, "members.json"), "{broken json", "utf8");
    expect(await readSwarmLiveSnapshot(swarmDir, async () => undefined)).toBeUndefined();

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({ members: { coordinator: { role: "coordinator" } } }),
      "utf8",
    );
    expect(await readSwarmLiveSnapshot(swarmDir, async () => undefined)).toBeUndefined();
  });
});
