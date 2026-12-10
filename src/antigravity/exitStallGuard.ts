/**
 * src/antigravity/exitStallGuard.ts
 *
 * Fail-closed guard for Antigravity CLI (`agy`) post-answer exit stalls.
 *
 * Background: when an `agy` turn backgrounds a slow command (`IsDaemon=false`,
 * e.g. a hung `find` or unbounded `git log -S`) and later completes its work
 * via other tools — writing a full final `PLANNER_RESPONSE DONE` — `agy` will
 * wait indefinitely for the forgotten non-daemon child process to exit before
 * emitting its terminal `result` event. Stopping ONLY that stalled child branch
 * lets `agy` exit cleanly within ~2 seconds and emit the already-written final
 * answer without another LLM call.
 *
 * Four strict fail-closed gates prevent false kills:
 *   1. Final answer ready (`toolsInFlight === 0` AND substantive non-waiting
 *      `PLANNER_RESPONSE DONE` or explicit fresh `state.json` `ready`).
 *   2. Post-answer silence >= `graceMs` (default 180 s) with zero new steps or
 *      stdout activity.
 *   3. Non-passive owned child branch under `agy`'s PID exists; dev/preview
 *      servers (`next dev`, `vite`, `metro`, `http.server`, etc.) are NEVER
 *      auto-reaped (downgraded to a clear `warn_server` notice).
 *   4. Consecutive low-CPU confirmation (`< 1%` across the entire branch on
 *      2+ samples spaced >= 30 s apart) so active compilers/tests are untouched.
 */

import {
  inspectDescendantBranches,
  reapDescendantBranch,
  type DescendantBranchSummary,
  type ReapBranchResult,
} from "../agent/processInspect.js";
import type { PlannerResponseSnapshot } from "./transcriptTail.js";

export type ExitStallGuardMode = "auto" | "warn" | "off";

export type ExitStallGuardNoticeAction = "reaped" | "warn_server" | "warn_stalled";

export interface ExitStallGuardNotice {
  action: ExitStallGuardNoticeAction;
  branchRootPid: number;
  label: string;
  maxBranchCpu: number;
  silentSec: number;
}

export interface ExitStallGuardConfig {
  mode?: ExitStallGuardMode;
  /** Minimum observed silence after final answer before evaluating child reap (ms). Default 180_000. */
  graceMs?: number;
  /** Minimum interval between consecutive low-CPU confirmations (ms). Default 30_000. */
  sampleIntervalMs?: number;
  /** Required consecutive low-CPU samples before reaping. Default 2. */
  requiredLowCpuSamples?: number;
  /** CPU% threshold below which a branch is considered stalled. Default 1.0. */
  lowCpuThresholdPercent?: number;
  /** Injectable inspectors / clock for pure unit tests. */
  inspectBranches?: (rootPid: number) => Promise<DescendantBranchSummary[]>;
  reapBranch?: (rootPid: number, branchRootPid: number) => Promise<ReapBranchResult>;
  now?: () => number;
}

export interface ExitStallGuardInput {
  rootPid: number | undefined;
  toolsInFlight: number;
  lastStdoutEventAt: number;
  lastTranscriptActivityAt: number;
  finalPlanner: PlannerResponseSnapshot | undefined;
  /** Optional explicit turn-completion signal (e.g. fresh state.json status="ready"). */
  stateFileReady?: boolean;
}

export interface ExitStallGuardEvaluation {
  outcome:
    | "off"
    | "hold_no_final_answer"
    | "hold_tools_in_flight"
    | "hold_within_grace"
    | "hold_no_pid"
    | "hold_no_orphan_child"
    | "hold_active_cpu"
    | "hold_awaiting_confirmation"
    | "warn_server"
    | "warn_stalled"
    | "reaped";
  notice?: ExitStallGuardNotice;
}

const DEFAULT_GRACE_MS = 180_000;
const DEFAULT_SAMPLE_INTERVAL_MS = 30_000;
const DEFAULT_REQUIRED_LOW_CPU_SAMPLES = 2;
const DEFAULT_LOW_CPU_THRESHOLD = 1.0;

export function resolveExitStallGuardMode(
  explicit?: ExitStallGuardMode,
  envValue = process.env.LARKWAY_AGY_EXIT_STALL_MODE,
): ExitStallGuardMode {
  if (explicit === "auto" || explicit === "warn" || explicit === "off") return explicit;
  const normalized = (envValue ?? "").trim().toLowerCase();
  if (normalized === "off" || normalized === "false" || normalized === "0") return "off";
  if (normalized === "warn" || normalized === "dry-run" || normalized === "dry_run") return "warn";
  return "auto";
}

interface LowCpuSampleState {
  samples: number;
  lastSampleAt: number;
}

export class AntigravityExitStallGuard {
  readonly mode: ExitStallGuardMode;
  private readonly graceMs: number;
  private readonly sampleIntervalMs: number;
  private readonly requiredLowCpuSamples: number;
  private readonly lowCpuThresholdPercent: number;
  private readonly inspectBranches: (rootPid: number) => Promise<DescendantBranchSummary[]>;
  private readonly reapBranch: (rootPid: number, branchRootPid: number) => Promise<ReapBranchResult>;
  private readonly now: () => number;

  private readonly lowCpuByBranch = new Map<number, LowCpuSampleState>();
  private readonly warnedBranches = new Set<number>();
  private readonly reapedBranches = new Set<number>();
  private checking = false;
  private stopped = false;

  constructor(config: ExitStallGuardConfig = {}) {
    this.mode = resolveExitStallGuardMode(config.mode);
    this.graceMs = Math.max(0, config.graceMs ?? DEFAULT_GRACE_MS);
    this.sampleIntervalMs = Math.max(0, config.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS);
    this.requiredLowCpuSamples = Math.max(1, config.requiredLowCpuSamples ?? DEFAULT_REQUIRED_LOW_CPU_SAMPLES);
    this.lowCpuThresholdPercent = Math.max(0.1, config.lowCpuThresholdPercent ?? DEFAULT_LOW_CPU_THRESHOLD);
    this.inspectBranches = config.inspectBranches ?? inspectDescendantBranches;
    this.reapBranch = config.reapBranch ?? ((root, branch) => reapDescendantBranch(root, branch));
    this.now = config.now ?? (() => Date.now());
  }

  stop(): void {
    this.stopped = true;
    this.lowCpuByBranch.clear();
  }

  async check(
    input: ExitStallGuardInput,
    onNotice?: (notice: ExitStallGuardNotice) => void,
  ): Promise<ExitStallGuardEvaluation> {
    if (this.stopped || this.mode === "off") return { outcome: "off" };
    if (this.checking) return { outcome: "hold_within_grace" };

    // Gate 1: explicit/substantive final answer ready & no foreground tools running.
    if (input.toolsInFlight > 0) {
      this.lowCpuByBranch.clear();
      return { outcome: "hold_tools_in_flight" };
    }
    const finalReady =
      Boolean(input.stateFileReady) || Boolean(input.finalPlanner?.isSubstantiveFinal);
    if (!finalReady) {
      this.lowCpuByBranch.clear();
      return { outcome: "hold_no_final_answer" };
    }

    // Gate 2: sustained silence after the final answer was observed.
    const nowMs = this.now();
    const lastActivityAt = Math.max(
      input.lastStdoutEventAt,
      input.lastTranscriptActivityAt,
    );
    const silentMs = Math.max(0, nowMs - lastActivityAt);
    if (silentMs < this.graceMs) {
      return { outcome: "hold_within_grace" };
    }

    const rootPid = input.rootPid;
    if (!rootPid || !Number.isInteger(rootPid) || rootPid <= 0) {
      return { outcome: "hold_no_pid" };
    }

    this.checking = true;
    try {
      // Gate 3: inspect owned non-passive descendant branches under `rootPid`.
      const branches = await this.inspectBranches(rootPid);
      if (this.stopped) return { outcome: "off" };
      if (branches.length === 0) {
        this.lowCpuByBranch.clear();
        return { outcome: "hold_no_orphan_child" };
      }

      // Drop stale sample trackers for branches that exited naturally.
      const aliveRoots = new Set(branches.map((b) => b.branchRootPid));
      for (const tracked of this.lowCpuByBranch.keys()) {
        if (!aliveRoots.has(tracked)) this.lowCpuByBranch.delete(tracked);
      }

      const silentSec = Math.round(silentMs / 1000);

      // Protect dev/preview server branches: never auto-reap, emit clear warning once.
      const serverBranch = branches.find((b) => b.isServerProcess);
      const nonServerBranches = branches.filter(
        (b) => !b.isServerProcess && !this.reapedBranches.has(b.branchRootPid),
      );

      if (nonServerBranches.length === 0 && serverBranch) {
        const notice: ExitStallGuardNotice = {
          action: "warn_server",
          branchRootPid: serverBranch.branchRootPid,
          label: serverBranch.label,
          maxBranchCpu: serverBranch.maxBranchCpu,
          silentSec,
        };
        if (!this.warnedBranches.has(serverBranch.branchRootPid)) {
          this.warnedBranches.add(serverBranch.branchRootPid);
          console.warn(
            `[antigravity.exitStallGuard] final answer blocked by undetached server process ` +
              `pid=${serverBranch.branchRootPid} label=${JSON.stringify(serverBranch.label)} ` +
              `cpu=${serverBranch.maxBranchCpu.toFixed(1)}% silent=${silentSec}s (not auto-reaping)`,
          );
          onNotice?.(notice);
        }
        return { outcome: "warn_server", notice };
      }

      // Gate 4: consecutive low-CPU confirmation across each non-server branch.
      let sawActiveCpu = false;
      for (const branch of nonServerBranches) {
        if (branch.maxBranchCpu >= this.lowCpuThresholdPercent) {
          this.lowCpuByBranch.delete(branch.branchRootPid);
          sawActiveCpu = true;
          continue;
        }

        const prev = this.lowCpuByBranch.get(branch.branchRootPid);
        let samples: number;
        if (!prev) {
          samples = 1;
          this.lowCpuByBranch.set(branch.branchRootPid, { samples: 1, lastSampleAt: nowMs });
        } else if (nowMs - prev.lastSampleAt >= this.sampleIntervalMs) {
          samples = prev.samples + 1;
          this.lowCpuByBranch.set(branch.branchRootPid, { samples, lastSampleAt: nowMs });
        } else {
          samples = prev.samples;
        }

        if (samples < this.requiredLowCpuSamples) continue;

        if (this.mode === "warn") {
          const notice: ExitStallGuardNotice = {
            action: "warn_stalled",
            branchRootPid: branch.branchRootPid,
            label: branch.label,
            maxBranchCpu: branch.maxBranchCpu,
            silentSec,
          };
          if (!this.warnedBranches.has(branch.branchRootPid)) {
            this.warnedBranches.add(branch.branchRootPid);
            console.warn(
              `[antigravity.exitStallGuard] would_reap stalled orphan child ` +
                `pid=${branch.branchRootPid} label=${JSON.stringify(branch.label)} ` +
                `cpu=${branch.maxBranchCpu.toFixed(1)}% silent=${silentSec}s mode=warn`,
            );
            onNotice?.(notice);
          }
          return { outcome: "warn_stalled", notice };
        }

        // Mode === "auto": surgically reap ONLY this stalled child branch.
        this.reapedBranches.add(branch.branchRootPid);
        const res = await this.reapBranch(rootPid, branch.branchRootPid);
        if (res.reaped) {
          const notice: ExitStallGuardNotice = {
            action: "reaped",
            branchRootPid: branch.branchRootPid,
            label: branch.label,
            maxBranchCpu: branch.maxBranchCpu,
            silentSec,
          };
          console.warn(
            `[antigravity.exitStallGuard] reaped stalled orphan child ` +
              `branchPid=${branch.branchRootPid} label=${JSON.stringify(branch.label)} ` +
              `cpu=${branch.maxBranchCpu.toFixed(1)}% silent=${silentSec}s ` +
              `signaled=${JSON.stringify(res.signaledPids)} killed=${JSON.stringify(res.escalatedKillPids)}`,
          );
          onNotice?.(notice);
          return { outcome: "reaped", notice };
        }
      }

      if (sawActiveCpu) return { outcome: "hold_active_cpu" };
      return { outcome: "hold_awaiting_confirmation" };
    } finally {
      this.checking = false;
    }
  }
}
