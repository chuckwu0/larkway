import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentStreamEvent, RunHandle, RunOptions } from "../agent/runner.js";
import {
  AntigravityRunner,
  AntigravityTurnDecoder,
  antigravityArgs,
  isRetryableStartupAuthError,
  type AntigravityAttempt,
} from "./runner.js";

function fakeAttempt(spec: {
  pid?: number;
  events: AgentStreamEvent[];
  sessionId?: string;
  assistantError?: string;
  error?: Error;
  exitCode?: number;
  processExited?: Promise<void>;
  onKill?: () => void;
}): AntigravityAttempt {
  async function* gen(): AsyncGenerator<AgentStreamEvent> {
    for (const ev of spec.events) yield ev;
  }
  const done = spec.error
    ? Promise.reject(spec.error)
    : Promise.resolve({ exitCode: spec.exitCode ?? 0, sessionId: spec.sessionId });
  // Prevent Node unhandledRejection warnings before the runner attaches its handler.
  done.catch(() => undefined);
  const handle: RunHandle = {
    events: gen(),
    done,
    processExited: spec.processExited ?? Promise.resolve(),
    kill: spec.onKill ?? (() => {}),
    pid: spec.pid,
  };
  return {
    handle,
    decoder: { sessionId: spec.sessionId, assistantError: spec.assistantError },
  };
}

async function collectEvents(iter: AsyncIterable<AgentStreamEvent>): Promise<AgentStreamEvent[]> {
  const out: AgentStreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

describe("Antigravity cold turns", () => {
  it("resumes a specific conversation and keeps the prompt out of argv", () => {
    expect(antigravityArgs({ prompt: "/usage\nhello", resumeSessionId: "topic-a",
      permissionMode: "ask", model: "gemini-4-neon", effort: "high", addDirs: ["/repo"] })).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--conversation", "topic-a",
      "--model", "gemini-4-neon", "--effort", "high", "--add-dir", "/repo", "--mode", "plan",
    ]);
    expect(antigravityArgs({ prompt: "x" })).toContain("accept-edits");
    expect(antigravityArgs({ prompt: "x", permissionMode: "bypassPermissions" })).toContain("--dangerously-skip-permissions");
  });

  it("uses the terminal response as the only answer and emits a tool once", () => {
    const decoder = new AntigravityTurnDecoder();
    const read = (value: unknown) => [...decoder.decodeLine(JSON.stringify(value))];
    expect(read({ event: "init", conversation_id: "topic-a" })[0]).toMatchObject({ type: "system_init", sessionId: "topic-a" });
    expect(read({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "draft" } })[0].type).toBe("raw");
    const tool = { step_index: 2, step_type: "tool", tool_name: "write_to_file" };
    expect(read({ event: "step_update", step_update: { ...tool, state: "ACTIVE" } })[0].type).toBe("tool_use");
    expect(read({ event: "step_update", step_update: { ...tool, state: "DONE" } }).map(e => e.type)).toEqual(["tool_result"]);
    const resEvents = read({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "topic-a",
        response: "final",
        usage: { input_tokens: 120, output_tokens: 45, cached_tokens: 80, reasoning_tokens: 15 },
      },
    });
    expect(resEvents.map(e => e.type)).toEqual(["answer_snapshot", "result"]);
    expect(resEvents[1]).toMatchObject({
      type: "result",
      stopReason: "SUCCESS",
      usage: {
        inputTokens: 120,
        cacheCreationTokens: 0,
        cacheReadTokens: 80,
        outputTokens: 45,
        reasoningTokens: 15,
      },
    });
    expect(decoder.assistantError).toBeUndefined();

    // Inclusive prompt_tokens schema subtracts both cache read & creation buckets.
    const decoder2 = new AntigravityTurnDecoder();
    const res2 = [...decoder2.decodeLine(JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "topic-b",
        response: "ok",
        usage: {
          prompt_tokens: 100,
          cached_tokens: 20,
          cache_creation_input_tokens: 10,
          completion_tokens: 30,
        },
      },
    }))];
    expect(res2.find((e) => e.type === "result")).toMatchObject({
      type: "result",
      usage: {
        inputTokens: 70,
        cacheCreationTokens: 10,
        cacheReadTokens: 20,
        outputTokens: 30,
      },
    });
  });

  it("rejects truncated, failed and mismatched conversations", () => {
    const decoder = new AntigravityTurnDecoder("expected");
    expect(decoder.assistantError).toMatch(/without a terminal result/);
    const failed = { event: "result", result: { status: "ERROR", error: "authentication required" } };
    expect([...decoder.decodeLine(JSON.stringify(failed))].map(e => e.type)).toEqual(["result"]);
    expect(decoder.assistantError).toBe("authentication required");
    expect([...decoder.decodeLine('{"event":"init","conversation_id":"other"}')]).toEqual([]);
    expect([...decoder.decodeLine('{"event":"result","result":{"status":"SUCCESS","response":"wrong"}}')]).toEqual([]);
    expect(decoder.sessionId).toBeUndefined();
    expect(decoder.assistantError).toMatch(/unexpected conversation/);
  });

  it("retries pre-session startup auth timeouts and suppresses the failed attempt's error result", async () => {
    expect(isRetryableStartupAuthError(new Error("agy exited with code 1: authentication failed or timed out"))).toBe(true);
    expect(isRetryableStartupAuthError(new Error("agy exited with code 1: rate limit"))).toBe(false);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let attempt1Exited = false;
      let releaseAttempt2Exit!: () => void;
      const attempt2ExitPromise = new Promise<void>((r) => { releaseAttempt2Exit = r; });
      const seenDelays: number[] = [];
      let calls = 0;

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [100, 200],
        sleep: async (ms) => {
          expect(attempt1Exited).toBe(true);
          seenDelays.push(ms);
          return true;
        },
        startAttempt: (_opts: RunOptions) => {
          calls += 1;
          if (calls === 1) {
            return fakeAttempt({
              pid: 1001,
              events: [{ type: "result", stopReason: "ERROR", raw: { error: "authentication failed or timed out" } }],
              assistantError: "authentication failed or timed out",
              error: new Error(
                "agy exited with code 1: authentication failed or timed out\n" +
                  "stderr: Error: authentication required. Run 'agy' to log in, then retry.",
              ),
              processExited: Promise.resolve().then(() => { attempt1Exited = true; }),
            });
          }
          return fakeAttempt({
            pid: 1002,
            sessionId: "conv-1",
            events: [
              { type: "system_init", sessionId: "conv-1", raw: {} },
              { type: "answer_snapshot", text: "recovered", raw: {} },
              { type: "result", stopReason: "SUCCESS", raw: {} },
            ],
            processExited: attempt2ExitPromise,
          });
        },
      });

      const handle = runner.run({ prompt: "retry" });
      expect(handle.pid).toBe(1001);

      let outerExited = false;
      void handle.processExited?.then(() => { outerExited = true; });

      const events = await collectEvents(handle.events);
      const result = await handle.done;

      expect(calls).toBe(2);
      expect(seenDelays).toEqual([100]);
      expect(result).toEqual({ exitCode: 0, sessionId: "conv-1" });
      expect(events.map((e) => e.type)).toEqual(["system_init", "answer_snapshot", "result"]);
      expect(outerExited).toBe(false);

      releaseAttempt2Exit();
      await handle.processExited;
      expect(outerExited).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("surfaces the error and buffered result event after exhausting startup auth retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      const authErr = new Error("agy exited with code 1: authentication failed or timed out");
      const runner = new AntigravityRunner({
        authRetryDelaysMs: [50, 100],
        sleep: async () => true,
        startAttempt: () => {
          calls += 1;
          return fakeAttempt({
            events: [{ type: "result", stopReason: "ERROR", raw: { attempt: calls } }],
            assistantError: "authentication failed or timed out",
            error: authErr,
          });
        },
      });

      const handle = runner.run({ prompt: "hello" });
      const [events, outcome] = await Promise.all([
        collectEvents(handle.events),
        handle.done.then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ]);

      expect(calls).toBe(3);
      expect(outcome).toEqual({ ok: false, error: authErr });
      expect(events).toEqual([{ type: "result", stopReason: "ERROR", raw: { attempt: 3 } }]);
    } finally {
      warn.mockRestore();
    }
  });

  it("never retries after session init or on non-auth errors", async () => {
    let calls = 0;
    const runner = new AntigravityRunner({
      authRetryDelaysMs: [50],
      sleep: async () => true,
      startAttempt: () => {
        calls += 1;
        return fakeAttempt({
          sessionId: "conv-started",
          events: [
            { type: "system_init", sessionId: "conv-started", raw: {} },
            { type: "tool_use", toolName: "shell", toolInput: {}, raw: {} },
          ],
          assistantError: "authentication failed or timed out",
          error: new Error("agy exited with code 1: authentication failed or timed out"),
        });
      },
    });

    const handle = runner.run({ prompt: "run" });
    await expect(Promise.all([collectEvents(handle.events), handle.done])).rejects.toThrow(/authentication failed/);
    expect(calls).toBe(1);
  });

  it("cancels cleanly during retry backoff without spawning another attempt", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      let sleepStarted!: () => void;
      const inSleep = new Promise<void>((r) => { sleepStarted = r; });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [10_000],
        sleep: (_ms, signal) => new Promise<boolean>((resolve) => {
          sleepStarted();
          signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
        startAttempt: () => {
          calls += 1;
          return fakeAttempt({
            events: [{ type: "result", stopReason: "ERROR", raw: {} }],
            assistantError: "authentication failed or timed out",
            error: new Error("agy exited with code 1: authentication failed or timed out"),
          });
        },
      });

      const handle = runner.run({ prompt: "hello" });
      await inSleep;
      handle.kill();

      const events = await collectEvents(handle.events);
      const result = await handle.done;
      await handle.processExited;

      expect(calls).toBe(1);
      expect(events).toEqual([]);
      expect(result).toEqual({ exitCode: 1, interrupted: true, interruptionReason: "cancel" });
    } finally {
      warn.mockRestore();
    }
  });

  it("skips startup auth retry when remaining timeoutMs cannot cover the backoff", async () => {
    let calls = 0;
    const runner = new AntigravityRunner({
      authRetryDelaysMs: [5_000],
      sleep: async () => true,
      startAttempt: () => {
        calls += 1;
        return fakeAttempt({
          events: [{ type: "result", stopReason: "ERROR", raw: {} }],
          assistantError: "authentication failed or timed out",
          error: new Error("agy exited with code 1: authentication failed or timed out"),
        });
      },
    });

    const handle = runner.run({ prompt: "hello", timeoutMs: 1_000 });
    await expect(Promise.all([collectEvents(handle.events), handle.done])).rejects.toThrow(/authentication failed/);
    expect(calls).toBe(1);
  });

  it("deduplicates repeated DONE states and releases earlier backgrounded tools when agent_response advances", () => {
    const decoder = new AntigravityTurnDecoder();
    const read = (value: unknown) => [...decoder.decodeLine(JSON.stringify(value))];

    // Step 10: a daemonized run_command starts and never emits DONE.
    expect(read({ event: "step_update", step_update: { step_index: 10, step_type: "tool", tool_name: "run_command", state: "ACTIVE" } }).map((e) => e.type)).toEqual(["tool_use"]);
    // Step 11: a normal tool finishes and emits DONE twice — only one tool_result should fire.
    expect(read({ event: "step_update", step_update: { step_index: 11, step_type: "tool", tool_name: "read_file", state: "DONE" } }).map((e) => e.type)).toEqual(["tool_use", "tool_result"]);
    expect(read({ event: "step_update", step_update: { step_index: 11, step_type: "tool", tool_name: "read_file", state: "DONE" } })).toEqual([]);
    // Step 12: planner resumes with agent_response -> earlier open step 10 is released cleanly.
    expect(read({ event: "step_update", step_update: { step_index: 12, step_type: "agent_response", text_delta: "next" } }).map((e) => e.type)).toEqual(["tool_result", "raw"]);
    expect(decoder.maxStepIndex).toBe(12);
  });

  it("tails transcript.jsonl sideband progress when stdout goes silent mid-turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "larkway-agy-runner-tail-"));
    const transcriptFile = join(dir, "transcript.jsonl");
    await writeFile(transcriptFile, "", "utf8");

    try {
      const decoder = new AntigravityTurnDecoder();
      let releaseTail!: () => void;
      const allowFinish = new Promise<void>((r) => { releaseTail = r; });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        transcriptTail: {
          enabled: true,
          silenceThresholdMs: 20,
          pollIntervalMs: 15,
          resolvePath: () => transcriptFile,
        },
        startAttempt: () => {
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            for (const ev of decoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-silent" }))) yield ev;
            for (const ev of decoder.decodeLine(JSON.stringify({
              event: "step_update",
              step_update: { step_index: 10, step_type: "tool", tool_name: "run_command", state: "ACTIVE" },
            }))) yield ev;
            // Stdout goes silent here while the agent keeps appending to transcript.jsonl.
            await allowFinish;
            for (const ev of decoder.decodeLine(JSON.stringify({
              event: "result",
              result: { status: "SUCCESS", conversation_id: "conv-silent", response: "all done" },
            }))) yield ev;
          }
          return {
            decoder,
            handle: {
              events: gen(),
              done: allowFinish.then(() => ({ exitCode: 0, sessionId: "conv-silent" })),
              processExited: allowFinish,
              kill: () => releaseTail(),
            },
          };
        },
      });

      const handle = runner.run({ prompt: "run" });
      const seen: AgentStreamEvent[] = [];
      const consumer = (async () => {
        for await (const ev of handle.events) {
          seen.push(ev);
          if (ev.type === "tool_use" && ev.toolName === "edit_file") {
            releaseTail();
          }
        }
      })();

      // Append new steps after stdout went silent (> step_index 10).
      await new Promise((r) => setTimeout(r, 35));
      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file", args: {} }] }),
          JSON.stringify({ step_index: 13, type: "GENERIC", status: "DONE" }),
        ].join("\n") + "\n",
        "utf8",
      );

      await consumer;
      await handle.done;

      // Step 10's backgrounded tool was released, edit_file was surfaced, and final answer arrived cleanly.
      const toolUses = seen.filter((e) => e.type === "tool_use").map((e) => e.toolName);
      expect(toolUses).toEqual(["run_command", "edit_file"]);
      expect(seen.some((e) => e.type === "tool_result")).toBe(true);
      expect(seen.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: "all done" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reaps a stalled 0%-CPU orphan child branch after final PLANNER_RESPONSE DONE and unlocks the authoritative result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-runner-stall-"));
    const transcriptFile = join(dir, "transcript.jsonl");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await writeFile(
        transcriptFile,
        [
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: {} }] }),
          JSON.stringify({ step_index: 2, type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: x/task-2" }),
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content:
              "结论先行：全站结算已完成，用户反馈的两篇链接实为 0 元，已核实明细与规则，请按此更新客服口径后再同步用户。",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const decoder = new AntigravityTurnDecoder();
      let releaseChild!: () => void;
      const childExited = new Promise<void>((r) => { releaseChild = r; });
      const reapedBranches: Array<{ root: number; branch: number }> = [];

      const runner = new AntigravityRunner({
        transcriptTail: {
          enabled: true,
          silenceThresholdMs: 10,
          pollIntervalMs: 15,
          resolvePath: () => transcriptFile,
        },
        exitStallGuard: {
          mode: "auto",
          graceMs: 15,
          sampleIntervalMs: 10,
          requiredLowCpuSamples: 2,
          inspectBranches: async () => [
            { branchRootPid: 88007, label: "find", maxBranchCpu: 0.0, isServerProcess: false, pids: [88011, 88007] },
          ],
          reapBranch: async (root, branch) => {
            reapedBranches.push({ root, branch });
            releaseChild();
            return { reaped: true, signaledPids: [88011, 88007], escalatedKillPids: [] };
          },
        },
        startAttempt: () => {
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            for (const ev of decoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-stall" }))) yield ev;
            for (const ev of decoder.decodeLine(JSON.stringify({
              event: "step_update",
              step_update: { step_index: 1, step_type: "tool", tool_name: "run_command", state: "ACTIVE" },
            }))) yield ev;
            for (const ev of decoder.decodeLine(JSON.stringify({
              event: "step_update",
              step_update: { step_index: 3, step_type: "agent_response", state: "DONE" },
            }))) yield ev;
            // Stuck waiting for hung child branch 88007 to exit before emitting result.
            await childExited;
            for (const ev of decoder.decodeLine(JSON.stringify({
              event: "result",
              result: { status: "SUCCESS", conversation_id: "conv-stall", response: "最终权威结论" },
            }))) yield ev;
          }
          return {
            decoder,
            handle: {
              pid: 87415,
              events: gen(),
              done: childExited.then(() => ({ exitCode: 0, sessionId: "conv-stall" })),
              processExited: childExited,
              kill: () => releaseChild(),
            },
          };
        },
      });

      const handle = runner.run({ prompt: "run" });
      const seen = await collectEvents(handle.events);
      const outcome = await handle.done;

      expect(outcome).toEqual({ exitCode: 0, sessionId: "conv-stall" });
      expect(reapedBranches).toEqual([{ root: 87415, branch: 88007 }]);
      expect(
        seen.some(
          (e) =>
            e.type === "raw" &&
            typeof e.raw === "object" &&
            e.raw !== null &&
            (e.raw as Record<string, unknown>).source === "antigravity_exit_stall_guard" &&
            (e.raw as Record<string, unknown>).action === "reaped" &&
            (e.raw as Record<string, unknown>).label === "find",
        ),
      ).toBe(true);
      expect(seen.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: "最终权威结论" });
    } finally {
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes --disable-slash-commands only when requested and strips GOAL_COMPLETE markers from final responses", () => {
    expect(antigravityArgs({ prompt: "normal", disableSlashCommands: true })).toContain("--disable-slash-commands");
    expect(antigravityArgs({ prompt: "/swarm task" })).not.toContain("--disable-slash-commands");

    const decoder = new AntigravityTurnDecoder();
    const out = [
      ...decoder.decodeLine(
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: "goal-conv-1",
            response: "全部单测已修完并构建通过。\n\n<!-- GOAL_COMPLETE -->\n",
          },
        }),
      ),
    ];
    expect(out.find((e) => e.type === "answer_snapshot")).toMatchObject({
      text: "全部单测已修完并构建通过。",
    });
  });

  it("slices multi-wakeup stdout agent_response steps to only the final step on result.response", () => {
    const decoder = new AntigravityTurnDecoder();
    const step1 = "正在并行深入分析推荐引擎与内容网关全链路代码，待代码链路汇总完成后继续核验现状。";
    const step2 = "已完成部分模块的梳理，正等待最核心的首页推荐引擎调研结果返回。";
    const step3 = "以下结合核心代码链路与线上实测数据，系统梳理分发策略与现状。\n\n## 一、核心结论总览\n\n1. 分发阵地已收敛。";

    const r1 = [
      ...decoder.decodeLine(JSON.stringify({ event: "step_update", conversation_id: "multi-1", step_update: { step_index: 79, step_type: "agent_response", text_delta: step1 } })),
      ...decoder.decodeLine(JSON.stringify({ event: "step_update", conversation_id: "multi-1", step_update: { step_index: 90, step_type: "agent_response", text_delta: step2 } })),
      ...decoder.decodeLine(JSON.stringify({ event: "step_update", conversation_id: "multi-1", step_update: { step_index: 106, step_type: "agent_response", text_delta: step3 } })),
      ...decoder.decodeLine(
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: "multi-1",
            response: `${step1}\n\n${step2}\n\n${step3}`,
          },
        }),
      ),
    ];

    expect(r1.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: step3 });
  });

  it("slices concatenated multi-wakeup result.response via sideband transcript.jsonl step boundaries when stdout went silent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-slice-test-"));
    const transcriptPath = join(dir, "transcript.jsonl");
    const step79 = "正在并行深入分析网关与编排全链路代码，待代码链路汇总完成后继续核验现状。";
    const step90 = "已拿到近 7 天真实曝光数据，正在等待其余两条代码链路的调研汇总。";
    const step106 = "以下结合核心代码链路与线上实测数据，系统梳理分发策略与现状。\n\n## 一、核心结论总览\n\n1. 全链路表现清晰。";

    try {
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({ step_index: 79, type: "PLANNER_RESPONSE", status: "DONE", content: step79, tool_calls: [] }),
          JSON.stringify({ step_index: 90, type: "PLANNER_RESPONSE", status: "DONE", content: step90, tool_calls: [] }),
          JSON.stringify({ step_index: 106, type: "PLANNER_RESPONSE", status: "DONE", content: step106, tool_calls: [] }),
        ].join("\n") + "\n",
        "utf8",
      );

      const runner = new AntigravityRunner({
        transcriptTail: {
          enabled: true,
          silenceThresholdMs: 60_000, // stdout never triggers timer; flushOnce reads boundaries at answer_snapshot!
          pollIntervalMs: 60_000,
          resolvePath: () => transcriptPath,
        },
        startAttempt: () =>
          fakeAttempt({
            events: [
              { type: "system_init", sessionId: "conv-silent-multi", raw: {} },
              {
                type: "answer_snapshot",
                text: `${step79}\n\n${step90}\n\n${step106}`,
                raw: {},
              },
              { type: "result", stopReason: "SUCCESS", raw: {} },
            ],
            sessionId: "conv-silent-multi",
            exitCode: 0,
          }),
      });

      const handle = runner.run({ prompt: "梳理策略", cwd: dir });
      const seen: AgentStreamEvent[] = [];
      for await (const ev of handle.events) seen.push(ev);
      await handle.done;

      expect(seen.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: step106 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("defensively strips leading provisional wait chatter in fallback path without touching standalone short replies", () => {
    const decoder = new AntigravityTurnDecoder();
    const body =
      "以下结合核心代码链路与线上数据，系统梳理当前策略表现。\n\n## 一、核心结论\n\n1. 已完成全量核验，数据表现稳定且无明显回退。";
    const stripped = [
      ...decoder.decodeLine(
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: "fallback-wait-1",
            response:
              "正在并行深入分析推荐与网关全链路代码，待代码链路汇总完成后继续核验现状。\n" +
              "已拿到近 7 天真实曝光数据，正在等待其余两条代码链路的调研汇总。\n" +
              body,
          },
        }),
      ),
    ];
    expect(stripped.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: body });

    // Standalone short wait message with no substantive body after must remain untouched
    const standalone = "正在等待运维确认放量窗口，确认后继续推进。";
    const decoder2 = new AntigravityTurnDecoder();
    const kept = [
      ...decoder2.decodeLine(
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: "fallback-wait-2",
            response: standalone,
          },
        }),
      ),
    ];
    expect(kept.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: standalone });
  });
});
