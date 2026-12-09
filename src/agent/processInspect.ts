/**
 * src/agent/processInspect.ts
 *
 * Small cross-pool OS process inspection helpers used by boot-time orphan
 * warm-process sweeps (src/claude/pool.ts and src/codex/pool.ts) to avoid
 * signalling an unrelated process after PID reuse.
 */

import { execFile } from "node:child_process";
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
        const scriptName = basename(nextTok).replace(/\.(m?js|cjs|ts|py)$/i, "");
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

const PASSIVE_HELPER_RE = /@playwright\/mcp|playwright-mcp|mcp-server|language_server/i;

/**
 * Pure parser for `ps -ax -o pid=,ppid=,pcpu=,command=`. Finds the most
 * informative active descendant of `rootPid` (preferring non-shell,
 * non-passive-helper workers with highest CPU, breaking ties by tree depth).
 */
export function summarizeDescendantProcess(psOutput: string, rootPid: number): string | undefined {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;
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
  if (rows.length === 0) return undefined;

  // BFS all descendants of rootPid with depth.
  const descendants: Array<{ row: PsRow; depth: number }> = [];
  const visited = new Set<number>([rootPid]);
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const kids = childrenByParent.get(cur.pid);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid.pid)) continue;
      visited.add(kid.pid);
      descendants.push({ row: kid, depth: cur.depth + 1 });
      queue.push({ pid: kid.pid, depth: cur.depth + 1 });
    }
  }
  if (descendants.length === 0) return undefined;

  // Score candidates: prefer non-passive, non-shell workers; higher CPU; deeper leaf.
  const scored = descendants
    .map(({ row, depth }) => {
      const summary = sanitizeCommandSummary(row.command);
      if (!summary) return undefined;
      const firstWord = summary.split(" ")[0] ?? "";
      const isShell = SHELL_BINARIES.has(firstWord);
      const isPassive = PASSIVE_HELPER_RE.test(row.command);
      const score =
        (isPassive ? -1000 : 0) +
        (isShell ? -100 : 0) +
        Math.round(row.pcpu * 10) +
        depth * 2;
      return { row, summary, score, isPassive };
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined);

  if (scored.length === 0) return undefined;
  // Ignore passive idle MCP helpers if they are the ONLY descendant.
  const nonPassive = scored.filter((s) => !s.isPassive);
  if (nonPassive.length === 0) return undefined;

  nonPassive.sort((a, b) => b.score - a.score);
  const best = nonPassive[0]!;
  if (best.row.pcpu >= 1) {
    return `${best.summary} · CPU ${Math.round(best.row.pcpu)}%`;
  }
  return best.summary;
}

/**
 * Best-effort POSIX child-process inspector invoked only when a turn has been
 * silent past the idle threshold. Bounded by a short timeout and never throws.
 */
export function inspectActiveChildProcess(rootPid: number): Promise<string | undefined> {
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-ax", "-o", "pid=,ppid=,pcpu=,command="],
      { timeout: 1_500, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(undefined);
          return;
        }
        resolve(summarizeDescendantProcess(stdout, rootPid));
      },
    );
  });
}
