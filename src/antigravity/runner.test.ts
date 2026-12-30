import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentStreamEvent, RunHandle, RunOptions } from "../agent/runner.js";
import {
  AGY_CLI_DISABLE_AUTO_UPDATE_KEY,
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY,
  AGY_EMPTY_OUTPUT_RETRY_NOTICE,
  AGY_NETWORK_ISSUE_ERROR,
  AGY_STREAM_INTERRUPTED_ERROR,
  AntigravityRunner,
  AntigravityTurnDecoder,
  antigravityArgs,
  applyAntigravityEnvGuards,
  isAntigravityReplyBoundary,
  isAntigravityStepTerminal,
  isRetryableStartupAuthError,
  isRetryableTransientNetworkError,
  probeLinuxSecretServiceAvailable,
  stripAntigravityRetryNotices,
  type AntigravityAttempt,
  type SecretServiceProbeExec,
} from "./runner.js";
import { AGY_HOOKS_REL_PATH, type AntigravitySupplementSession } from "./supplement.js";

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

describe("Task 1A — Antigravity driver hardening", () => {
  it("1A.1: treats DONE and ERROR (case-insensitive) as terminal tool states and releases openToolCount", () => {
    expect(isAntigravityStepTerminal("DONE")).toBe(true);
    expect(isAntigravityStepTerminal("done")).toBe(true);
    expect(isAntigravityStepTerminal("ERROR")).toBe(true);
    expect(isAntigravityStepTerminal("error")).toBe(true);
    expect(isAntigravityStepTerminal("ACTIVE")).toBe(false);

    const decoder = new AntigravityTurnDecoder();
    const read = (value: unknown) => [...decoder.decodeLine(JSON.stringify(value))];

    // Tool starts ACTIVE -> openToolCount === 1
    expect(
      read({
        event: "step_update",
        conversation_id: "conv-tool-err",
        step_update: { step_index: 1, step_type: "tool", tool_name: "run_command", state: "ACTIVE" },
      }).map((e) => e.type),
    ).toEqual(["system_init", "tool_use"]);
    expect(decoder.openToolCount()).toBe(1);

    // Tool fails with ERROR -> emits tool_result and releases openToolCount to 0
    expect(
      read({
        event: "step_update",
        step_update: { step_index: 1, step_type: "tool", tool_name: "run_command", state: "ERROR" },
      }).map((e) => e.type),
    ).toEqual(["tool_result"]);
    expect(decoder.openToolCount()).toBe(0);

    // Repeated lowercase error snapshot is deduplicated
    expect(
      read({
        event: "step_update",
        step_update: { step_index: 1, step_type: "tool", tool_name: "run_command", state: "error" },
      }),
    ).toEqual([]);

    // One-shot lowercase failed tool with tool_info.name fallback emits both tool_use and tool_result
    expect(
      read({
        event: "step_update",
        step_update: { step_index: 2, step_type: "tool", tool_info: { name: "read_file" }, state: "error" },
      }).map((e) => e.type),
    ).toEqual(["tool_use", "tool_result"]);
    expect(decoder.openToolCount()).toBe(0);
  });

  it("1A.2: applies safe env guards (strips API keys, disables auto-update, forces file token storage only on headless Linux)", () => {
    const base: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "secret-1",
      GOOGLE_API_KEY: "secret-2",
      AGY_ADC_AUTH: "1",
      PATH: "/usr/bin",
    };

    // macOS: strips keys & sets AGY_CLI_DISABLE_AUTO_UPDATE=true, does NOT force file storage
    const darwinEnv = applyAntigravityEnvGuards({ ...base }, {
      platform: "darwin",
      unifiedTokenExists: () => true,
      isSecretServiceAvailable: () => false,
    });
    expect(darwinEnv.GEMINI_API_KEY).toBeUndefined();
    expect(darwinEnv.GOOGLE_API_KEY).toBeUndefined();
    expect(darwinEnv.AGY_ADC_AUTH).toBeUndefined();
    expect(darwinEnv[AGY_CLI_DISABLE_AUTO_UPDATE_KEY]).toBe("true");
    expect(darwinEnv[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBeUndefined();

    // Respects explicit user overrides for both guards
    const overridden = applyAntigravityEnvGuards(
      {
        ...base,
        [AGY_CLI_DISABLE_AUTO_UPDATE_KEY]: "false",
        [AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]: "false",
      },
      {
        platform: "linux",
        unifiedTokenExists: () => true,
        isSecretServiceAvailable: () => false,
      },
    );
    expect(overridden[AGY_CLI_DISABLE_AUTO_UPDATE_KEY]).toBe("false");
    expect(overridden[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBe("false");

    // Linux with unified token + Secret Service unavailable -> injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true
    const headlessLinux = applyAntigravityEnvGuards({ ...base }, {
      platform: "linux",
      unifiedTokenExists: () => true,
      isSecretServiceAvailable: () => false,
    });
    expect(headlessLinux[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBe("true");

    // Linux with unified token + Secret Service available -> does NOT force file storage
    const desktopLinux = applyAntigravityEnvGuards({ ...base }, {
      platform: "linux",
      unifiedTokenExists: () => true,
      isSecretServiceAvailable: () => true,
    });
    expect(desktopLinux[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBeUndefined();

    // Linux without unified token -> does NOT force file storage
    const noTokenLinux = applyAntigravityEnvGuards({ ...base }, {
      platform: "linux",
      unifiedTokenExists: () => false,
      isSecretServiceAvailable: () => false,
    });
    expect(noTokenLinux[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBeUndefined();
  });

  it("1A.2: probes Linux org.freedesktop.secrets cleanly via injectable execProbe with zero subprocesses", () => {
    // No session bus -> immediately false without calling probe
    let probeCalls = 0;
    const neverExec: SecretServiceProbeExec = () => {
      probeCalls += 1;
      return { ok: true, stdout: "" };
    };
    expect(probeLinuxSecretServiceAvailable({}, neverExec)).toBe(false);
    expect(probeCalls).toBe(0);

    const busEnv = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };

    // busctl: service unowned and not activatable -> false
    expect(
      probeLinuxSecretServiceAvailable(busEnv, (_bin, args) => {
        if (args.includes("NameHasOwner")) return { ok: true, stdout: "b false\n" };
        if (args.includes("ListActivatableNames")) return { ok: true, stdout: 'as 1 "org.freedesktop.DBus"\n' };
        return { ok: false, stdout: "" };
      }),
    ).toBe(false);

    // busctl: owned, ReadAlias("default") == "/" and Collections lacks login -> false
    expect(
      probeLinuxSecretServiceAvailable(busEnv, (_bin, args) => {
        if (args.includes("NameHasOwner")) return { ok: true, stdout: "b true\n" };
        if (args.includes("ReadAlias")) return { ok: true, stdout: 'o "/"\n' };
        if (args.includes("Collections")) return { ok: true, stdout: "ao 0\n" };
        return { ok: false, stdout: "" };
      }),
    ).toBe(false);

    // busctl: owned, ReadAlias("default") == "/" but login collection exists -> true
    expect(
      probeLinuxSecretServiceAvailable(busEnv, (_bin, args) => {
        if (args.includes("NameHasOwner")) return { ok: true, stdout: "b true\n" };
        if (args.includes("ReadAlias")) return { ok: true, stdout: 'o "/"\n' };
        if (args.includes("Collections")) {
          return { ok: true, stdout: 'ao 1 "/org/freedesktop/secrets/collection/login"\n' };
        }
        return { ok: false, stdout: "" };
      }),
    ).toBe(true);

    // busctl timed out -> fail-safe true (never bypass working desktop keyring)
    expect(
      probeLinuxSecretServiceAvailable(busEnv, () => ({ ok: false, stdout: "", timedOut: true })),
    ).toBe(true);

    // dbus-send fallback when busctl is not installed
    expect(
      probeLinuxSecretServiceAvailable(busEnv, (bin, args) => {
        if (bin === "busctl") return { ok: false, stdout: "", notFound: true };
        if (args.some((a) => a.includes("NameHasOwner"))) return { ok: true, stdout: "   boolean true\n" };
        if (args.some((a) => a.includes("ReadAlias"))) return { ok: true, stdout: '   object path "/"\n' };
        if (args.some((a) => a.includes("Properties.Get"))) {
          return { ok: true, stdout: "method return\n   variant array []\n" };
        }
        return { ok: false, stdout: "" };
      }),
    ).toBe(false);
  });

  it("1A.2: AntigravityRunner.run() passes guarded env into startAttempt", async () => {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const runner = new AntigravityRunner({
      envGuards: {
        platform: "linux",
        unifiedTokenExists: () => true,
        isSecretServiceAvailable: () => false,
      },
      startAttempt: (_opts, env) => {
        capturedEnv = env;
        return fakeAttempt({
          sessionId: "conv-env",
          events: [
            { type: "system_init", sessionId: "conv-env", raw: {} },
            { type: "answer_snapshot", text: "ok", raw: {} },
            { type: "result", stopReason: "SUCCESS", raw: {} },
          ],
        });
      },
    });

    const handle = runner.run({ prompt: "env test" });
    await collectEvents(handle.events);
    await handle.done;

    expect(capturedEnv?.[AGY_CLI_DISABLE_AUTO_UPDATE_KEY]).toBe("true");
    expect(capturedEnv?.[AGY_CLI_FORCE_FILE_TOKEN_STORAGE_KEY]).toBe("true");
    expect(capturedEnv?.GEMINI_API_KEY).toBeUndefined();
    expect(capturedEnv?.GOOGLE_API_KEY).toBeUndefined();
    expect(capturedEnv?.AGY_ADC_AUTH).toBeUndefined();
  });

  it("1A.3: filters out agy 1.5+ empty-output retry notices from steps and result.response", () => {
    expect(stripAntigravityRetryNotices(`${AGY_EMPTY_OUTPUT_RETRY_NOTICE}\n\nReal answer.`)).toBe("Real answer.");
    expect(stripAntigravityRetryNotices(AGY_EMPTY_OUTPUT_RETRY_NOTICE)).toBe("");

    // Streamed retry notice step followed by valid final step
    const decoder = new AntigravityTurnDecoder();
    const out = [
      ...decoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-retry-notice" })),
      ...decoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, step_type: "agent_response", text_delta: "⚠ Model " },
      })),
      ...decoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, step_type: "agent_response", text_delta: "produced invalid output.", state: "DONE" },
      })),
      ...decoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 2, step_type: "agent_response", text_delta: "Clean final answer.", state: "DONE" },
      })),
      ...decoder.decodeLine(JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          conversation_id: "conv-retry-notice",
          response: `${AGY_EMPTY_OUTPUT_RETRY_NOTICE}\n\nClean final answer.`,
        },
      })),
    ];
    expect(out.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: "Clean final answer." });

    // Standalone retry notice with no actual answer must never leak into answer_snapshot
    const decoder2 = new AntigravityTurnDecoder();
    const out2 = [
      ...decoder2.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-only-notice" })),
      ...decoder2.decodeLine(JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          conversation_id: "conv-only-notice",
          response: AGY_EMPTY_OUTPUT_RETRY_NOTICE,
        },
      })),
    ];
    expect(out2.find((e) => e.type === "answer_snapshot")).toBeUndefined();
  });

  it("1A.3: treats tool, subagent, system_message, user_input, and error_message as reply boundaries", () => {
    for (const kind of ["tool", "subagent", "system_message", "user_input", "error_message"]) {
      expect(isAntigravityReplyBoundary(kind)).toBe(true);
    }
    expect(isAntigravityReplyBoundary("agent_response")).toBe(false);
    expect(isAntigravityReplyBoundary("checkpoint")).toBe(false);

    for (const boundary of ["tool", "subagent", "system_message", "user_input", "error_message"]) {
      const decoder = new AntigravityTurnDecoder();
      const events = [
        ...decoder.decodeLine(JSON.stringify({ event: "init", conversation_id: `conv-b-${boundary}` })),
        ...decoder.decodeLine(JSON.stringify({
          event: "step_update",
          step_update: { step_index: 1, step_type: "agent_response", text_delta: "Earlier narration before boundary.", state: "DONE" },
        })),
        ...decoder.decodeLine(JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 2,
            step_type: boundary,
            ...(boundary === "tool" ? { tool_name: "read_file" } : {}),
            state: "DONE",
          },
        })),
        ...decoder.decodeLine(JSON.stringify({
          event: "step_update",
          step_update: { step_index: 3, step_type: "agent_response", text_delta: "Done.", state: "DONE" },
        })),
        ...decoder.decodeLine(JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: `conv-b-${boundary}`,
            response: "Earlier narration before boundary.\n\nDone.",
          },
        })),
      ];
      expect(events.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: "Done." });
    }

    // Superseded pre-boundary narration with NO post-boundary answer must not leak
    const decoderNoFinal = new AntigravityTurnDecoder();
    const noFinalEvents = [
      ...decoderNoFinal.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-no-final" })),
      ...decoderNoFinal.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, step_type: "agent_response", text_delta: "Let me run a check.", state: "DONE" },
      })),
      ...decoderNoFinal.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 2, step_type: "tool", tool_name: "run_command", state: "DONE" },
      })),
      ...decoderNoFinal.decodeLine(JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", conversation_id: "conv-no-final", response: "Let me run a check." },
      })),
    ];
    expect(noFinalEvents.find((e) => e.type === "answer_snapshot")).toBeUndefined();
  });

  it("1A.3: recovers agy 1.4.6+ resumed stream-interrupted residual error only when final response succeeded cleanly", () => {
    // Cleanly settled resumed turn -> recovers cleanly
    const decoder = new AntigravityTurnDecoder("conv-resumed");
    const recovered = [
      ...decoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-resumed" })),
      ...decoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 10, step_type: "user_input", state: "DONE" },
      })),
      ...decoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 11, step_type: "agent_response", text_delta: "Clean resumed answer.", state: "DONE" },
      })),
      ...decoder.decodeLine(JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          conversation_id: "conv-resumed",
          error: AGY_STREAM_INTERRUPTED_ERROR,
          response: "Clean resumed answer.",
        },
      })),
    ];
    expect(decoder.assistantError).toBeUndefined();
    expect(decoder.recoveredResidualError).toBe(AGY_STREAM_INTERRUPTED_ERROR);
    expect(recovered.find((e) => e.type === "answer_snapshot")).toMatchObject({ text: "Clean resumed answer." });
    expect(recovered.find((e) => e.type === "result")).toMatchObject({ stopReason: "SUCCESS" });

    // Still ACTIVE agent_response -> NOT recovered (genuinely interrupted mid-stream)
    const activeDecoder = new AntigravityTurnDecoder("conv-active");
    const notRecovered = [
      ...activeDecoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-active" })),
      ...activeDecoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 10, step_type: "user_input", state: "DONE" },
      })),
      ...activeDecoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 11, step_type: "agent_response", text_delta: "Partial...", state: "ACTIVE" },
      })),
      ...activeDecoder.decodeLine(JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          conversation_id: "conv-active",
          error: AGY_STREAM_INTERRUPTED_ERROR,
          response: "Partial...",
        },
      })),
    ];
    expect(activeDecoder.assistantError).toBe(AGY_STREAM_INTERRUPTED_ERROR);
    expect(notRecovered.find((e) => e.type === "answer_snapshot")).toBeUndefined();

    // Truncation suffix attached -> NEVER recovered as clean completion
    const truncDecoder = new AntigravityTurnDecoder("conv-trunc");
    const truncOut = [
      ...truncDecoder.decodeLine(JSON.stringify({ event: "init", conversation_id: "conv-trunc" })),
      ...truncDecoder.decodeLine(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 11, step_type: "agent_response", text_delta: "Maybe cut.", state: "DONE" },
      })),
      ...truncDecoder.decodeLine(JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          conversation_id: "conv-trunc",
          error: `${AGY_STREAM_INTERRUPTED_ERROR} (response may be truncated)`,
          response: "Maybe cut.",
        },
      })),
    ];
    expect(truncDecoder.assistantError).toContain("response may be truncated");
    expect(truncOut.find((e) => e.type === "answer_snapshot")).toBeUndefined();
  });

  it("1A.4: classifies and retries transient pre-answer network/truncation errors without retrying quota/auth/content-filter", async () => {
    // Classification checks
    expect(isRetryableTransientNetworkError(new Error(`agy provider error: ${AGY_NETWORK_ISSUE_ERROR}`))).toBe(true);
    expect(
      isRetryableTransientNetworkError(
        new Error(`agy provider error: ${AGY_NETWORK_ISSUE_ERROR} (response may be truncated)`),
      ),
    ).toBe(true);
    expect(
      isRetryableTransientNetworkError(
        new Error(
          'agy provider error: API error (attempt 2): request failed: Post "https://cloudcode-pa.googleapis.com/v1:stream": unexpected EOF (response may be truncated)',
        ),
      ),
    ).toBe(true);
    expect(
      isRetryableTransientNetworkError(new Error("agy provider error: http2: client connection lost")),
    ).toBe(true);

    // Must NEVER retry quota, auth, content filter, or missing entity (even with truncation note)
    expect(isRetryableTransientNetworkError(new Error("agy provider error: RESOURCE_EXHAUSTED: quota exceeded"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error("agy provider error: RESOURCE_EXHAUSTED (response may be truncated)"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error("agy provider error: authentication required"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error("agy provider error: authentication failed or timed out"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error("agy provider error: blocked by content filter (PROHIBITED_CONTENT)"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error("agy provider error: 429 Too Many Requests"))).toBe(false);
    expect(isRetryableTransientNetworkError(new Error('agy exited with code 1: conversation "abc" not found'))).toBe(false);

    // Bounded pre-answer retry succeeds on attempt 2 (even when system_init arrived before the network drop)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      const delays: number[] = [];
      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [75, 150],
        sleep: async (ms) => {
          delays.push(ms);
          return true;
        },
        startAttempt: () => {
          calls += 1;
          if (calls === 1) {
            return fakeAttempt({
              sessionId: "conv-net-1",
              events: [
                { type: "system_init", sessionId: "conv-net-1", raw: {} },
                { type: "result", stopReason: "ERROR", raw: { error: AGY_NETWORK_ISSUE_ERROR } },
              ],
              assistantError: `${AGY_NETWORK_ISSUE_ERROR} (response may be truncated)`,
              error: new Error(`agy provider error: ${AGY_NETWORK_ISSUE_ERROR} (response may be truncated)`),
            });
          }
          return fakeAttempt({
            sessionId: "conv-net-2",
            events: [
              { type: "system_init", sessionId: "conv-net-2", raw: {} },
              { type: "answer_snapshot", text: "Recovered after network blip", raw: {} },
              { type: "result", stopReason: "SUCCESS", raw: {} },
            ],
          });
        },
      });

      const handle = runner.run({ prompt: "hello" });
      const events = await collectEvents(handle.events);
      const outcome = await handle.done;

      expect(calls).toBe(2);
      expect(delays).toEqual([75]);
      expect(outcome).toEqual({ exitCode: 0, sessionId: "conv-net-2" });
      // Failed attempt's ERROR result was suppressed; only final SUCCESS result surfaced
      expect(events.filter((e) => e.type === "result")).toEqual([
        { type: "result", stopReason: "SUCCESS", raw: {} },
      ]);
      expect(events.find((e) => e.type === "answer_snapshot")).toMatchObject({
        text: "Recovered after network blip",
      });

      // Must NOT retry after a tool_use occurred (avoids repeating side effects)
      let toolCalls = 0;
      const toolRunner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [50],
        sleep: async () => true,
        startAttempt: () => {
          toolCalls += 1;
          return fakeAttempt({
            sessionId: "conv-post-tool",
            events: [
              { type: "system_init", sessionId: "conv-post-tool", raw: {} },
              { type: "tool_use", toolName: "edit_file", toolInput: {}, raw: {} },
              { type: "result", stopReason: "ERROR", raw: {} },
            ],
            assistantError: AGY_NETWORK_ISSUE_ERROR,
            error: new Error(`agy provider error: ${AGY_NETWORK_ISSUE_ERROR}`),
          });
        },
      });
      const h2 = toolRunner.run({ prompt: "edit" });
      await expect(Promise.all([collectEvents(h2.events), h2.done])).rejects.toThrow(/network issue/i);
      expect(toolCalls).toBe(1);

      // Must NOT retry quota errors
      let quotaCalls = 0;
      const quotaRunner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [50],
        sleep: async () => true,
        startAttempt: () => {
          quotaCalls += 1;
          return fakeAttempt({
            events: [{ type: "result", stopReason: "ERROR", raw: {} }],
            assistantError: "RESOURCE_EXHAUSTED: quota exceeded",
            error: new Error("agy provider error: RESOURCE_EXHAUSTED: quota exceeded"),
          });
        },
      });
      const h3 = quotaRunner.run({ prompt: "hi" });
      await expect(Promise.all([collectEvents(h3.events), h3.done])).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(quotaCalls).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Task 1B — AntigravityRunner live steering (RunHandle.steer)", () => {
  it("wires RunHandle.steer via PreInvocation hook, settles accepted on USER_INPUT receipt, and cleans up hooks.json", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "larkway-agy-steer-runner-"));
    const transcriptFile = join(cwd, "transcript.jsonl");
    await writeFile(transcriptFile, "", "utf8");

    try {
      let capturedSession: AntigravitySupplementSession | undefined;
      let releaseTurn!: () => void;
      const allowFinish = new Promise<void>((r) => { releaseTurn = r; });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [],
        transcriptTail: {
          enabled: true,
          silenceThresholdMs: 60_000,
          pollIntervalMs: 60_000,
          resolvePath: () => transcriptFile,
        },
        supplement: {
          enabled: true,
          inProcessOnly: true,
          hookCommand: ["larkway", "agy-hook-relay"],
          receiptTimeoutMs: 2_000,
          onSessionCreated: (s) => { capturedSession = s; },
        },
        startAttempt: () => {
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "conv-live-1", raw: {} };
            yield { type: "tool_use", toolName: "read_file", toolInput: {}, raw: {} };
            await allowFinish;
            yield {
              type: "raw",
              raw: {
                event: "step_update",
                conversation_id: "conv-live-1",
                step_update: { step_index: 7, step_type: "user_input", state: "DONE" },
              },
            };
            yield { type: "answer_snapshot", text: "Incorporated your steer.", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          }
          return {
            decoder: { sessionId: "conv-live-1" },
            handle: {
              pid: 4242,
              events: gen(),
              done: allowFinish.then(() => ({ exitCode: 0, sessionId: "conv-live-1" })),
              processExited: allowFinish,
              kill: () => releaseTurn(),
            },
          };
        },
      });

      const handle = runner.run({ prompt: "initial task", cwd });
      expect(handle.pid).toBe(4242);
      expect(typeof handle.steer).toBe("function");
      expect(existsSync(join(cwd, AGY_HOOKS_REL_PATH))).toBe(true);

      const eventsPromise = collectEvents(handle.events);
      // Wait for system_init to activate the supplement session
      await new Promise((r) => setTimeout(r, 15));

      const steerPromise = handle.steer!("also verify pagination");

      // Simulate agy calling the PreInvocation hook
      const hookReply = capturedSession!.handleHookPayload({
        conversationId: "conv-live-1",
        hookEventName: "PreInvocation",
        transcriptPath: transcriptFile,
      });
      expect(hookReply.injectSteps).toHaveLength(1);
      const injected = hookReply.injectSteps![0]!.userMessage;

      // Write USER_INPUT to transcript.jsonl and let the turn emit the user_input step_update + finish
      await writeFile(
        transcriptFile,
        JSON.stringify({ step_index: 7, type: "USER_INPUT", content: injected }) + "\n",
        "utf8",
      );
      releaseTurn();

      const [steerRes, events, doneRes] = await Promise.all([steerPromise, eventsPromise, handle.done]);
      expect(steerRes).toEqual({
        status: "accepted",
        threadId: "conv-live-1",
        turnId: "agy-step-7",
      });
      expect(doneRes).toEqual({ exitCode: 0, sessionId: "conv-live-1" });
      expect(events.find((e) => e.type === "answer_snapshot")).toMatchObject({
        text: "Incorporated your steer.",
      });
      // Managed .agents/hooks.json MUST be removed on run end
      expect(existsSync(join(cwd, AGY_HOOKS_REL_PATH))).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("skips hook installation and rejects steer() when workspace already has user-authored .agents/hooks.json", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "larkway-agy-byo-runner-"));
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);
    const userHooks = '{"custom":{"PreInvocation":[{"type":"command","command":"./my-hook.sh"}]}}\n';
    await mkdir(join(cwd, ".agents"), { recursive: true });
    await writeFile(hooksPath, userHooks, "utf8");

    try {
      let releaseTurn!: () => void;
      const allowFinish = new Promise<void>((r) => { releaseTurn = r; });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [],
        startAttempt: () => {
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "conv-byo-run", raw: {} };
            await allowFinish;
            yield { type: "answer_snapshot", text: "done", raw: {} };
            yield { type: "result", stopReason: "SUCCESS", raw: {} };
          }
          return {
            decoder: { sessionId: "conv-byo-run" },
            handle: {
              events: gen(),
              done: allowFinish.then(() => ({ exitCode: 0, sessionId: "conv-byo-run" })),
              processExited: allowFinish,
              kill: () => releaseTurn(),
            },
          };
        },
      });

      const handle = runner.run({ prompt: "run", cwd });
      const eventsPromise = collectEvents(handle.events);
      await new Promise((r) => setTimeout(r, 15));

      const steerRes = await handle.steer!("follow-up");
      expect(steerRes.status).toBe("rejected");
      releaseTurn();

      await eventsPromise;
      await handle.done;
      expect(await readFile(hooksPath, "utf8")).toBe(userHooks);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("settles claimed steer as 'unknown' and unclaimed steer as 'rejected' on kill(), and cleans up hooks.json", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "larkway-agy-abort-steer-"));
    try {
      let capturedSession: AntigravitySupplementSession | undefined;
      let releaseTurn!: () => void;
      const allowFinish = new Promise<void>((r) => { releaseTurn = r; });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [],
        supplement: {
          enabled: true,
          inProcessOnly: true,
          hookCommand: ["larkway", "agy-hook-relay"],
          receiptTimeoutMs: 5_000,
          onSessionCreated: (s) => { capturedSession = s; },
        },
        startAttempt: () => {
          async function* gen(): AsyncGenerator<AgentStreamEvent> {
            yield { type: "system_init", sessionId: "conv-abort-steer", raw: {} };
            await allowFinish;
          }
          return {
            decoder: { sessionId: "conv-abort-steer" },
            handle: {
              events: gen(),
              done: allowFinish.then(() => ({ exitCode: 1, interrupted: true, interruptionReason: "cancel" as const })),
              processExited: allowFinish,
              kill: () => releaseTurn(),
            },
          };
        },
      });

      const handle = runner.run({ prompt: "long run", cwd });
      const eventsPromise = collectEvents(handle.events);
      await new Promise((r) => setTimeout(r, 15));

      const claimedP = handle.steer!("claimed before abort");
      const unclaimedP = handle.steer!("unclaimed before abort");
      const reply = capturedSession!.handleHookPayload({
        conversationId: "conv-abort-steer",
        hookEventName: "PreInvocation",
      });
      expect(reply.injectSteps).toHaveLength(1);

      handle.kill();
      const [claimedRes, unclaimedRes] = await Promise.all([claimedP, unclaimedP, eventsPromise, handle.done]);
      expect(claimedRes.status).toBe("unknown");
      expect(unclaimedRes.status).toBe("rejected");
      expect(existsSync(join(cwd, AGY_HOOKS_REL_PATH))).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects steer() immediately during retry backoff instead of stalling until backoff ends", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "larkway-agy-retry-steer-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      let enterSleep!: () => void;
      const sleepEntered = new Promise<void>((r) => { enterSleep = r; });
      let releaseSleep!: () => void;
      const sleepReleased = new Promise<boolean>((r) => { releaseSleep = () => r(true); });

      const runner = new AntigravityRunner({
        authRetryDelaysMs: [],
        networkRetryDelaysMs: [5_000],
        sleep: () => {
          enterSleep();
          return sleepReleased;
        },
        supplement: {
          enabled: true,
          inProcessOnly: true,
          hookCommand: ["larkway", "agy-hook-relay"],
        },
        startAttempt: () => {
          calls += 1;
          if (calls === 1) {
            return fakeAttempt({
              sessionId: "conv-retry-1",
              events: [
                { type: "system_init", sessionId: "conv-retry-1", raw: {} },
                { type: "result", stopReason: "ERROR", raw: {} },
              ],
              assistantError: AGY_NETWORK_ISSUE_ERROR,
              error: new Error(`agy provider error: ${AGY_NETWORK_ISSUE_ERROR}`),
            });
          }
          return fakeAttempt({
            sessionId: "conv-retry-2",
            events: [
              { type: "system_init", sessionId: "conv-retry-2", raw: {} },
              { type: "answer_snapshot", text: "ok after retry", raw: {} },
              { type: "result", stopReason: "SUCCESS", raw: {} },
            ],
          });
        },
      });

      const handle = runner.run({ prompt: "run", cwd });
      const eventsPromise = collectEvents(handle.events);
      await sleepEntered;

      // While stuck in backoff sleep, steer() must reject immediately (before releaseSleep is called).
      const steerRes = await handle.steer!("arrived during retry backoff");
      expect(steerRes.status).toBe("rejected");

      releaseSleep();
      await eventsPromise;
      await handle.done;
      expect(calls).toBe(2);
    } finally {
      warn.mockRestore();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
