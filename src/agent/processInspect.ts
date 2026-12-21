/**
 * src/agent/processInspect.ts
 *
 * Small cross-pool OS process inspection helpers used by boot-time orphan
 * warm-process sweeps (src/claude/pool.ts and src/codex/pool.ts) to avoid
 * signalling an unrelated process after PID reuse.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

/**
 * Runs `ps -p <pid> -o command=` and resolves its stdout (empty string on any
 * error — never throws/rejects).
 */
export function readProcessCommandLine(pid: number): Promise<string> {
  return new Promise((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
}

/**
 * Runs `ps -p <pid> -o lstart=` and resolves the process's start time as epoch
 * ms, or undefined if it can't be determined (never throws/rejects).
 */
export function readProcessStartTimeMs(pid: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "lstart="], (err, stdout) => {
      if (err) {
        resolve(undefined);
        return;
      }
      const parsed = Date.parse(stdout.trim());
      resolve(Number.isNaN(parsed) ? undefined : parsed);
    });
  });
}

const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "fish", "dash", "env", "nohup", "timeout", "gtimeout"]);
const RUNTIMES = new Set(["node", "python", "python3", "ruby", "java", "deno", "bun", "npm", "pnpm", "yarn", "npx"]);
const SAFE_SUBCMD_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,28}$/;
const SECRET_HINT_RE = /token|secret|pass|key|auth|bearer|cookie|cred/i;

function isSafeToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (token.includes("/") || token.includes("\\") || token.includes("=")) return false;
  if (token.includes("://") || SECRET_HINT_RE.test(token)) return false;
  return SAFE_SUBCMD_RE.test(token);
}

/**
 * Distills a raw OS command line into a short, secret-free human label for the
 * Feishu progress card (e.g. `git log`, `next build`, `react-native start`,
 * `xcodebuild`). Never returns file paths, flag values, URLs, or credentials.
 */
export function sanitizeCommandSummary(commandLine: string): string | undefined {
  const trimmed = commandLine.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 0) return undefined;

  let idx = 0;
  // Skip leading env assignments (FOO=bar) and trivial wrappers like `env`.
  while (idx < parts.length) {
    const tok = parts[idx]!;
    if (tok.includes("=") && !tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    const base = basename(tok).replace(/\.exe$/i, "");
    if (base === "env" || base === "nohup") {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= parts.length) return undefined;

  const rawExe = parts[idx]!;
  let exe = basename(rawExe).replace(/\.exe$/i, "");
  if (!exe || SECRET_HINT_RE.test(exe)) return undefined;

  // For runtime launchers (`node /path/to/.bin/next build`, `npm exec react-native start`,
  // `pnpm build`), promote the inner tool/script basename when recognizable.
  if (RUNTIMES.has(exe) && idx + 1 < parts.length) {
    let nextIdx = idx + 1;
    // Skip runtime flags like `-m`, `--max-old-space-size=...`
    while (nextIdx < parts.length && parts[nextIdx]!.startsWith("-")) {
      nextIdx += 1;
    }
    const nextTok = parts[nextIdx];
    if (nextTok) {
      if ((exe === "npm" || exe === "pnpm" || exe === "yarn") && (nextTok === "exec" || nextTok === "run" || nextTok === "dlx")) {
        const inner = parts[nextIdx + 1];
        if (inner && !inner.startsWith("-")) {
          exe = basename(inner).replace(/\.(m?js|cjs|ts)$/i, "");
          idx = nextIdx + 1;
        }
      } else if (nextTok.includes("/") && !SECRET_HINT_RE.test(nextTok)) {
        const scriptName = basename(nextTok)
          .replace(/\.(m?js|cjs|ts|py)$/i, "")
          .replace(/^_+/, "");
        if (scriptName && scriptName !== "cli" && scriptName !== "index" && scriptName !== "main" && SAFE_SUBCMD_RE.test(scriptName)) {
          exe = scriptName;
          idx = nextIdx;
        }
      }
    }
  }

  // Pick at most one safe positional subcommand immediately after the executable
  // (stop on the first flag so we never mistake a flag's value like `-H ...` or
  // `-workspace ...` for a subcommand).
  const nextPositional = parts[idx + 1];
  const sub = nextPositional && isSafeToken(nextPositional) ? nextPositional : undefined;

  const label = sub ? `${exe} ${sub}` : exe;
  return label.length > 32 ? `${label.slice(0, 31)}…` : label;
}

interface PsRow {
  pid: number;
  ppid: number;
  pcpu: number;
  command: string;
}

const PASSIVE_HELPER_RE = /@playwright\/mcp|playwright-mcp|mcp-server|language_server|esbuild\s+--service/i;
const SERVER_PROCESS_RE =
  /(?:^|[\s/])(?:next(?:\.js)?\s+dev|next-server|vite\b|metro\b|react-native\s+start|webpack-dev-server|http\.server|uvicorn\b|gunicorn\b|flask\s+run|rails\s+server|live-server|storybook\b)/i;

export interface DescendantProcessInfo {
  pid: number;
  ppid: number;
  pcpu: number;
  depth: number;
  command: string;
  summary: string;
  isShell: boolean;
  isPassiveHelper: boolean;
  isServerProcess: boolean;
  /** Direct child PID of `rootPid` owning this descendant branch. */
  branchRootPid: number;
}

export interface DescendantBranchSummary {
  branchRootPid: number;
  /** Most informative non-shell leaf summary in this branch. */
  label: string;
  /** Maximum CPU% across all processes in this branch. */
  maxBranchCpu: number;
  /** True if ANY process in this branch is a dev/preview server. */
  isServerProcess: boolean;
  /** PIDs belonging to this branch ordered leaves-first (deepest first). */
  pids: number[];
}

export function isServerCommand(command: string, summary?: string): boolean {
  if (SERVER_PROCESS_RE.test(command)) return true;
  if (summary && SERVER_PROCESS_RE.test(summary)) return true;
  return false;
}

function parsePsRows(psOutput: string): { rows: PsRow[]; childrenByParent: Map<number, PsRow[]> } {
  const rows: PsRow[] = [];
  const childrenByParent = new Map<number, PsRow[]>();
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+([0-9]+(?:\.[0-9]+)?)\s+(.+)$/.exec(line);
    if (!match) continue;
    const row: PsRow = {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pcpu: Number(match[3]),
      command: match[4]!,
    };
    rows.push(row);
    const siblings = childrenByParent.get(row.ppid);
    if (siblings) siblings.push(row);
    else childrenByParent.set(row.ppid, [row]);
  }
  return { rows, childrenByParent };
}

/**
 * Pure BFS parser for `ps -ax -o pid=,ppid=,pcpu=,command=`. Returns all
 * descendants of `rootPid` annotated with branch ownership, helper flags, and
 * dev-server classification. When `cpuOverrides` is provided (e.g. from Linux
 * `/proc/<pid>/stat` instantaneous delta sampling), it replaces the lifetime-
 * average `pcpu` reported by Linux `ps`.
 */
export function listDescendantProcesses(
  psOutput: string,
  rootPid: number,
  cpuOverrides?: ReadonlyMap<number, number>,
): DescendantProcessInfo[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const { rows, childrenByParent } = parsePsRows(psOutput);
  if (rows.length === 0) return [];

  const descendants: DescendantProcessInfo[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: Array<{ pid: number; depth: number; branchRootPid: number }> = [
    { pid: rootPid, depth: 0, branchRootPid: 0 },
  ];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = childrenByParent.get(cur.pid);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.pid)) continue;
      visited.add(kid.pid);
      const depth = cur.depth + 1;
      const branchRootPid = depth === 1 ? kid.pid : cur.branchRootPid;
      const summary = sanitizeCommandSummary(kid.command) ?? "";
      const firstWord = summary.split(" ")[0] ?? "";
      const isShell = SHELL_BINARIES.has(firstWord);
      const isPassiveHelper = PASSIVE_HELPER_RE.test(kid.command);
      const isServerProcess = isServerCommand(kid.command, summary);
      const overrideCpu = cpuOverrides?.get(kid.pid);
      const pcpu = overrideCpu !== undefined && Number.isFinite(overrideCpu) ? overrideCpu : kid.pcpu;
      descendants.push({
        pid: kid.pid,
        ppid: kid.ppid,
        pcpu,
        depth,
        command: kid.command,
        summary,
        isShell,
        isPassiveHelper,
        isServerProcess,
        branchRootPid,
      });
      queue.push({ pid: kid.pid, depth, branchRootPid });
    }
  }
  return descendants;
}

/**
 * Groups non-passive descendant processes by their direct child (`branchRootPid`)
 * under `rootPid`, aggregating max branch CPU% and server classification so a
 * 0%-CPU wrapper shell can never mask an active compiler or preview server.
 */
export function summarizeDescendantBranches(
  psOutput: string,
  rootPid: number,
  cpuOverrides?: ReadonlyMap<number, number>,
): DescendantBranchSummary[] {
  const all = listDescendantProcesses(psOutput, rootPid, cpuOverrides);
  if (all.length === 0) return [];

  const byBranch = new Map<number, DescendantProcessInfo[]>();
  for (const proc of all) {
    const list = byBranch.get(proc.branchRootPid);
    if (list) list.push(proc);
    else byBranch.set(proc.branchRootPid, [proc]);
  }

  const branches: DescendantBranchSummary[] = [];
  for (const [branchRootPid, procs] of byBranch) {
    // Skip branches consisting exclusively of passive infrastructure helpers.
    const nonPassive = procs.filter((p) => !p.isPassiveHelper && p.summary.length > 0);
    if (nonPassive.length === 0) continue;

    let maxBranchCpu = 0;
    let isServerProcess = false;
    for (const p of procs) {
      if (p.pcpu > maxBranchCpu) maxBranchCpu = p.pcpu;
      if (p.isServerProcess) isServerProcess = true;
    }

    const ranked = [...nonPassive].sort((a, b) => {
      const scoreA = (a.isShell ? -100 : 0) + Math.round(a.pcpu * 10) + a.depth * 2;
      const scoreB = (b.isShell ? -100 : 0) + Math.round(b.pcpu * 10) + b.depth * 2;
      return scoreB - scoreA;
    });
    const label = ranked[0]!.summary;

    const pids = [...procs]
      .sort((a, b) => b.depth - a.depth || b.pid - a.pid)
      .map((p) => p.pid);

    branches.push({
      branchRootPid,
      label,
      maxBranchCpu,
      isServerProcess,
      pids,
    });
  }

  // Deterministic ordering: highest CPU first, then lowest branchRootPid.
  branches.sort((a, b) => b.maxBranchCpu - a.maxBranchCpu || a.branchRootPid - b.branchRootPid);
  return branches;
}

/**
 * Pure parser for `ps -ax -o pid=,ppid=,pcpu=,command=`. Finds the most
 * informative active descendant of `rootPid` (preferring non-shell,
 * non-passive-helper workers with highest CPU, breaking ties by tree depth).
 */
export function summarizeDescendantProcess(
  psOutput: string,
  rootPid: number,
  cpuOverrides?: ReadonlyMap<number, number>,
): string | undefined {
  const all = listDescendantProcesses(psOutput, rootPid, cpuOverrides);
  const nonPassive = all.filter((p) => !p.isPassiveHelper && p.summary.length > 0);
  if (nonPassive.length === 0) return undefined;

  nonPassive.sort((a, b) => {
    const scoreA = (a.isShell ? -100 : 0) + Math.round(a.pcpu * 10) + a.depth * 2;
    const scoreB = (b.isShell ? -100 : 0) + Math.round(b.pcpu * 10) + b.depth * 2;
    return scoreB - scoreA;
  });
  const best = nonPassive[0]!;
  if (best.pcpu >= 1) {
    return `${best.summary} · CPU ${Math.round(best.pcpu)}%`;
  }
  return best.summary;
}

function runPsSnapshot(): Promise<string | undefined> {
  if (process.platform === "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-ax", "-o", "pid=,ppid=,pcpu=,command="],
      { timeout: 1_500, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        resolve(err || !stdout ? undefined : stdout);
      },
    );
  });
}

const DEFAULT_LINUX_CLK_TCK = 100;
const LINUX_CPU_SAMPLE_MS = 250;
let cachedLinuxClkTckPromise: Promise<number> | undefined;

/**
 * Parses `utime + stime` (in clock ticks) from a Linux `/proc/<pid>/stat` line.
 * Anchors on the last `)` so process names containing spaces or parentheses are
 * handled safely.
 */
export function parseProcStatCpuTicks(statContent: string): number | undefined {
  const rparen = statContent.lastIndexOf(")");
  if (rparen === -1) return undefined;
  const rest = statContent.slice(rparen + 1).trim();
  if (!rest) return undefined;
  const fields = rest.split(/\s+/);
  // After `(comm)`, field[0] is state (field 3), so utime (field 14) is index 11
  // and stime (field 15) is index 12.
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || utime < 0 || stime < 0) {
    return undefined;
  }
  return utime + stime;
}

function getLinuxClkTck(): Promise<number> {
  if (!cachedLinuxClkTckPromise) {
    cachedLinuxClkTckPromise = new Promise((resolve) => {
      execFile("getconf", ["CLK_TCK"], { timeout: 1_000 }, (err, stdout) => {
        const parsed = err ? NaN : Number.parseInt(stdout.trim(), 10);
        resolve(Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LINUX_CLK_TCK);
      });
    });
  }
  return cachedLinuxClkTckPromise;
}

async function defaultReadProcStat(pid: number): Promise<string | undefined> {
  try {
    return await readFile(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
}

export interface SampleLinuxProcCpuOptions {
  sampleMs?: number;
  clkTck?: number;
  readProcStat?: (pid: number) => Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Samples instantaneous CPU% for a set of PIDs on Linux by taking two short
 * `/proc/<pid>/stat` snapshots separated by `sampleMs` (default 250ms).
 *
 * Unlike `ps -o pcpu=` on Linux (which computes lifetime average `cputime/etime`
 * and keeps reporting 80%+ long after a process hangs in `ep_poll`), a delta
 * sample reports 0% immediately when a process stops consuming CPU.
 */
export async function sampleLinuxProcCpu(
  pids: readonly number[],
  options: SampleLinuxProcCpuOptions = {},
): Promise<Map<number, number>> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  const result = new Map<number, number>();
  if (uniquePids.length === 0) return result;

  const readProcStat = options.readProcStat ?? defaultReadProcStat;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const sampleMs = options.sampleMs ?? LINUX_CPU_SAMPLE_MS;
  const clkTck = options.clkTck ?? (await getLinuxClkTck());
  if (!Number.isFinite(clkTck) || clkTck <= 0) return result;

  const t1 = now();
  const firstReads = await Promise.all(
    uniquePids.map(async (pid) => {
      const content = await readProcStat(pid);
      return [pid, content ? parseProcStatCpuTicks(content) : undefined] as const;
    }),
  );
  const before = new Map<number, number>();
  for (const [pid, ticks] of firstReads) {
    if (ticks !== undefined) before.set(pid, ticks);
  }
  if (before.size === 0) return result;

  if (sampleMs > 0) await sleep(sampleMs);

  const t2 = now();
  const elapsedSec = (t2 - t1) / 1_000;
  if (elapsedSec <= 0) return result;

  const activePids = [...before.keys()];
  const secondReads = await Promise.all(
    activePids.map(async (pid) => {
      const content = await readProcStat(pid);
      return [pid, content ? parseProcStatCpuTicks(content) : undefined] as const;
    }),
  );
  for (const [pid, ticks2] of secondReads) {
    const ticks1 = before.get(pid);
    if (ticks1 === undefined || ticks2 === undefined || ticks2 < ticks1) continue;
    const pct = ((ticks2 - ticks1) / clkTck / elapsedSec) * 100;
    result.set(pid, Math.round(pct * 10) / 10);
  }
  return result;
}

async function maybeSampleLinuxDescendantCpu(
  psOutput: string,
  rootPid: number,
): Promise<Map<number, number> | undefined> {
  if (process.platform !== "linux") return undefined;
  const descendants = listDescendantProcesses(psOutput, rootPid);
  const pids = descendants.filter((p) => !p.isPassiveHelper).map((p) => p.pid);
  if (pids.length === 0) return undefined;
  const sampled = await sampleLinuxProcCpu(pids);
  return sampled.size > 0 ? sampled : undefined;
}

/**
 * Best-effort POSIX child-process inspector invoked only when a turn has been
 * silent past the idle threshold. Bounded by a short timeout and never throws.
 */
export async function inspectActiveChildProcess(rootPid: number): Promise<string | undefined> {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return undefined;
  }
  const stdout = await runPsSnapshot();
  if (!stdout) return undefined;
  const cpuOverrides = await maybeSampleLinuxDescendantCpu(stdout, rootPid);
  return summarizeDescendantProcess(stdout, rootPid, cpuOverrides);
}

/**
 * Best-effort POSIX branch inspector used by Antigravity's ExitStallGuard to
 * evaluate orphan child branches under `rootPid`. Never throws.
 */
export async function inspectDescendantBranches(
  rootPid: number,
): Promise<DescendantBranchSummary[]> {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return [];
  }
  const stdout = await runPsSnapshot();
  if (!stdout) return [];
  const cpuOverrides = await maybeSampleLinuxDescendantCpu(stdout, rootPid);
  return summarizeDescendantBranches(stdout, rootPid, cpuOverrides);
}

export interface ReapBranchDeps {
  inspect?: (rootPid: number) => Promise<DescendantBranchSummary[]>;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  graceMs?: number;
}

export interface ReapBranchResult {
  reaped: boolean;
  signaledPids: number[];
  escalatedKillPids: number[];
}

function defaultSendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* ESRCH / EPERM — process already gone or unkillable */
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Surgically terminates a single stalled child branch owned by `rootPid`
 * without ever signalling `rootPid` itself. Re-verifies parent-child ownership
 * right before SIGTERM and again before SIGKILL to prevent PID-reuse mistakes.
 */
export async function reapDescendantBranch(
  rootPid: number,
  targetBranchRootPid: number,
  deps: ReapBranchDeps = {},
): Promise<ReapBranchResult> {
  if (
    !Number.isInteger(rootPid) ||
    rootPid <= 0 ||
    !Number.isInteger(targetBranchRootPid) ||
    targetBranchRootPid <= 0 ||
    targetBranchRootPid === rootPid
  ) {
    return { reaped: false, signaledPids: [], escalatedKillPids: [] };
  }

  const inspect = deps.inspect ?? inspectDescendantBranches;
  const sendSignal = deps.sendSignal ?? defaultSendSignal;
  const sleep = deps.sleep ?? defaultSleep;
  const graceMs = deps.graceMs ?? 2_000;

  const before = await inspect(rootPid);
  const target = before.find((b) => b.branchRootPid === targetBranchRootPid);
  if (!target || target.isServerProcess || target.pids.length === 0) {
    return { reaped: false, signaledPids: [], escalatedKillPids: [] };
  }

  const signaledPids = target.pids.filter((pid) => pid > 0 && pid !== rootPid);
  for (const pid of signaledPids) {
    sendSignal(pid, "SIGTERM");
  }

  if (graceMs > 0) await sleep(graceMs);

  // Re-verify ownership before escalating to SIGKILL (guards against PID reuse).
  const after = await inspect(rootPid);
  const survivor = after.find((b) => b.branchRootPid === targetBranchRootPid);
  const escalatedKillPids: number[] = [];
  if (survivor && !survivor.isServerProcess) {
    for (const pid of survivor.pids) {
      if (pid > 0 && pid !== rootPid) {
        sendSignal(pid, "SIGKILL");
        escalatedKillPids.push(pid);
      }
    }
  }

  return {
    reaped: signaledPids.length > 0,
    signaledPids,
    escalatedKillPids,
  };
}
