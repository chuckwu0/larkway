import { describe, expect, it } from "vitest";
import {
  AntigravityExitStallGuard,
  resolveExitStallGuardMode,
  type ExitStallGuardNotice,
} from "./exitStallGuard.js";
import { classifyPlannerResponse } from "./transcriptTail.js";

const SUBSTANTIVE_FINAL = classifyPlannerResponse(
  {
    step_index: 131,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-12-10T05:57:04Z",
    content:
      "结论先行：12-09 批次全站已正常结算，但用户反馈的两篇链接在 12-09 批次均未产生分成（实为 0 元）；经核实实时明细与标签归属规则，需更正口径后再回复用户。",
  },
  1_000,
);

const PROVISIONAL_WAIT = classifyPlannerResponse(
  {
    step_index: 29,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    content: "正在等待代码库调研结果返回。",
  },
  1_000,
);

describe("classifyPlannerResponse", () => {
  it("distinguishes substantive final answers from short provisional waiting messages", () => {
    expect(SUBSTANTIVE_FINAL.isSubstantiveFinal).toBe(true);
    expect(PROVISIONAL_WAIT.looksProvisionalWait).toBe(true);
    expect(PROVISIONAL_WAIT.isSubstantiveFinal).toBe(false);

    const toolCalling = classifyPlannerResponse({
      step_index: 30,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "这是一段超过八十个字符的完整过程说明，但本步仍携带 tool_calls，因此绝对不能判定为最终答复，否则会误伤正在进行中的工作流。",
      tool_calls: [{ name: "run_command", args: { CommandLine: "pnpm test" } }],
    });
    expect(toolCalling.isSubstantiveFinal).toBe(false);

    const explicitMarker = classifyPlannerResponse({
      step_index: 31,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "LARKWAY_ANSWER_BEGIN\nOK\nLARKWAY_ANSWER_END",
    });
    expect(explicitMarker.hasExplicitAnswerMarker).toBe(true);
    expect(explicitMarker.isSubstantiveFinal).toBe(true);

    const retryNotice = classifyPlannerResponse({
      step_index: 32,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "⚠ Model produced invalid output.",
    });
    expect(retryNotice.isSubstantiveFinal).toBe(false);
  });
});

describe("resolveExitStallGuardMode", () => {
  it("defaults to auto and honors explicit or env overrides", () => {
    expect(resolveExitStallGuardMode(undefined, "")).toBe("auto");
    expect(resolveExitStallGuardMode(undefined, "warn")).toBe("warn");
    expect(resolveExitStallGuardMode(undefined, "off")).toBe("off");
    expect(resolveExitStallGuardMode("warn", "off")).toBe("warn");
  });
});

describe("AntigravityExitStallGuard", () => {
  it("reaps a 0%-CPU orphan branch after grace + 2 low-CPU confirmations in auto mode", async () => {
    let clock = 1_000;
    const reapedCalls: Array<{ root: number; branch: number }> = [];
    const notices: ExitStallGuardNotice[] = [];

    const guard = new AntigravityExitStallGuard({
      mode: "auto",
      graceMs: 180_000,
      sampleIntervalMs: 30_000,
      requiredLowCpuSamples: 2,
      now: () => clock,
      inspectBranches: async () => [
        { branchRootPid: 88007, label: "find", maxBranchCpu: 0.0, isServerProcess: false, pids: [88011, 88007] },
      ],
      reapBranch: async (root, branch) => {
        reapedCalls.push({ root, branch });
        return { reaped: true, signaledPids: [88011, 88007], escalatedKillPids: [] };
      },
    });

    const baseInput = {
      rootPid: 87415,
      toolsInFlight: 0,
      lastStdoutEventAt: 1_000,
      lastTranscriptActivityAt: 1_000,
      finalPlanner: SUBSTANTIVE_FINAL,
    };

    // Within grace window → hold.
    clock = 100_000;
    expect((await guard.check(baseInput, (n) => notices.push(n))).outcome).toBe("hold_within_grace");
    expect(reapedCalls).toHaveLength(0);

    // Past grace window, sample 1 → awaiting confirmation.
    clock = 190_000;
    expect((await guard.check(baseInput, (n) => notices.push(n))).outcome).toBe("hold_awaiting_confirmation");
    expect(reapedCalls).toHaveLength(0);

    // Too soon (<30s since sample 1) → still awaiting confirmation.
    clock = 205_000;
    expect((await guard.check(baseInput, (n) => notices.push(n))).outcome).toBe("hold_awaiting_confirmation");
    expect(reapedCalls).toHaveLength(0);

    // Sample 2 (>=30s later) → reap ONLY the child branch.
    clock = 225_000;
    const res = await guard.check(baseInput, (n) => notices.push(n));
    expect(res.outcome).toBe("reaped");
    expect(reapedCalls).toEqual([{ root: 87415, branch: 88007 }]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ action: "reaped", label: "find", branchRootPid: 88007 });
  });

  it("never reaps high-CPU active builds and resets low-CPU counter if CPU spikes back", async () => {
    let clock = 200_000;
    let cpu = 0.2;
    let reaped = 0;

    const guard = new AntigravityExitStallGuard({
      mode: "auto",
      graceMs: 180_000,
      sampleIntervalMs: 30_000,
      requiredLowCpuSamples: 2,
      now: () => clock,
      inspectBranches: async () => [
        { branchRootPid: 90000, label: "gradlew assembleDebug", maxBranchCpu: cpu, isServerProcess: false, pids: [90005, 90000] },
      ],
      reapBranch: async () => {
        reaped += 1;
        return { reaped: true, signaledPids: [90005], escalatedKillPids: [] };
      },
    });

    const input = {
      rootPid: 87415,
      toolsInFlight: 0,
      lastStdoutEventAt: 1_000,
      lastTranscriptActivityAt: 1_000,
      finalPlanner: SUBSTANTIVE_FINAL,
    };

    // Sample 1 sees momentary low CPU.
    expect((await guard.check(input)).outcome).toBe("hold_awaiting_confirmation");

    // 35s later CPU is 84% → active build, resets sample count!
    clock = 235_000;
    cpu = 84.0;
    expect((await guard.check(input)).outcome).toBe("hold_active_cpu");

    // Next dip back to 0.1% starts over at sample 1 (does NOT reap immediately).
    clock = 270_000;
    cpu = 0.1;
    expect((await guard.check(input)).outcome).toBe("hold_awaiting_confirmation");
    expect(reaped).toBe(0);
  });

  it("never auto-reaps undetached dev/preview server branches and emits a single warn_server notice", async () => {
    const notices: ExitStallGuardNotice[] = [];
    let reaped = 0;
    const guard = new AntigravityExitStallGuard({
      mode: "auto",
      graceMs: 180_000,
      now: () => 250_000,
      inspectBranches: async () => [
        { branchRootPid: 89000, label: "next dev", maxBranchCpu: 0.0, isServerProcess: true, pids: [89005, 89000] },
      ],
      reapBranch: async () => {
        reaped += 1;
        return { reaped: true, signaledPids: [], escalatedKillPids: [] };
      },
    });

    const input = {
      rootPid: 87415,
      toolsInFlight: 0,
      lastStdoutEventAt: 1_000,
      lastTranscriptActivityAt: 1_000,
      finalPlanner: SUBSTANTIVE_FINAL,
    };

    const first = await guard.check(input, (n) => notices.push(n));
    const second = await guard.check(input, (n) => notices.push(n));
    expect(first.outcome).toBe("warn_server");
    expect(second.outcome).toBe("warn_server");
    expect(reaped).toBe(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ action: "warn_server", label: "next dev" });
  });

  it("holds off on provisional waiting text or open foreground tools, and emits warn_stalled in warn mode", async () => {
    let clock = 250_000;
    const notices: ExitStallGuardNotice[] = [];
    let reaped = 0;
    const guard = new AntigravityExitStallGuard({
      mode: "warn",
      graceMs: 180_000,
      sampleIntervalMs: 30_000,
      requiredLowCpuSamples: 2,
      now: () => clock,
      inspectBranches: async () => [
        { branchRootPid: 88007, label: "find", maxBranchCpu: 0.0, isServerProcess: false, pids: [88011, 88007] },
      ],
      reapBranch: async () => {
        reaped += 1;
        return { reaped: true, signaledPids: [], escalatedKillPids: [] };
      },
    });

    expect(
      (await guard.check({
        rootPid: 87415,
        toolsInFlight: 0,
        lastStdoutEventAt: 1_000,
        lastTranscriptActivityAt: 1_000,
        finalPlanner: PROVISIONAL_WAIT,
      })).outcome,
    ).toBe("hold_no_final_answer");

    expect(
      (await guard.check({
        rootPid: 87415,
        toolsInFlight: 1,
        lastStdoutEventAt: 1_000,
        lastTranscriptActivityAt: 1_000,
        finalPlanner: SUBSTANTIVE_FINAL,
      })).outcome,
    ).toBe("hold_tools_in_flight");

    const finalInput = {
      rootPid: 87415,
      toolsInFlight: 0,
      lastStdoutEventAt: 1_000,
      lastTranscriptActivityAt: 1_000,
      finalPlanner: SUBSTANTIVE_FINAL,
    };
    expect((await guard.check(finalInput, (n) => notices.push(n))).outcome).toBe("hold_awaiting_confirmation");
    clock = 285_000;
    expect((await guard.check(finalInput, (n) => notices.push(n))).outcome).toBe("warn_stalled");
    expect(reaped).toBe(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ action: "warn_stalled", label: "find" });
  });
});
