import { describe, expect, it } from "vitest";
import {
  isServerCommand,
  parseProcStatCpuTicks,
  reapDescendantBranch,
  sampleLinuxProcCpu,
  sanitizeCommandSummary,
  summarizeDescendantBranches,
  summarizeDescendantProcess,
} from "./processInspect.js";

describe("sanitizeCommandSummary", () => {
  it("extracts short safe labels for common build/dev/git commands without paths or secrets", () => {
    expect(sanitizeCommandSummary("git log origin/develop --oneline -S secret_keyword -n 60")).toBe("git log");
    expect(sanitizeCommandSummary("node /repo/monorep/node_modules/.bin/../next/dist/bin/next build --webpack")).toBe("next build");
    expect(sanitizeCommandSummary("npm exec react-native start --port 3041 --host 0.0.0.0")).toBe("react-native start");
    expect(sanitizeCommandSummary("pnpm build")).toBe("pnpm build");
    expect(sanitizeCommandSummary("xcodebuild -workspace App.xcworkspace -scheme Release")).toBe("xcodebuild");
    expect(sanitizeCommandSummary("API_TOKEN=supersecret curl -H Authorization:Bearer_xyz https://api.example.com/v1")).toBe("curl");
    expect(sanitizeCommandSummary("env NODE_ENV=production node /opt/app/vitest run")).toBe("vitest run");
    expect(sanitizeCommandSummary("/home/user/.nvm/bin/node /repo/node_modules/mocha/bin/_mocha --require @babel/register ./test/a.js")).toBe("mocha");
  });

  it("drops tokens containing secret hints or file paths", () => {
    expect(sanitizeCommandSummary("python3 /tmp/run.py --token=abc123")).toBe("run");
    expect(sanitizeCommandSummary("my_secret_tool --flag")).toBeUndefined();
    expect(sanitizeCommandSummary("   ")).toBeUndefined();
  });
});

describe("summarizeDescendantProcess", () => {
  it("prefers active non-shell, non-passive descendants by CPU and depth", () => {
    const ps = [
      "44511     1  1.8 /Users/dev/.local/bin/agy --conversation abc",
      "44514 44511  0.0 node /opt/pw/node_modules/@playwright/mcp/cli.js --headless",
      "46572 44511  0.0 zsh -c git log origin/main -S foo",
      "48102 46572 33.4 /usr/bin/git log origin/main --oneline -S foo -n 60",
    ].join("\n");
    expect(summarizeDescendantProcess(ps, 44511)).toBe("git log · CPU 33%");
  });

  it("returns undefined when only passive MCP helpers exist under the runner", () => {
    const ps = [
      "100     1  0.2 /Users/dev/.local/bin/agy --conversation abc",
      "101   100  0.0 node /opt/pw/node_modules/@playwright/mcp/cli.js --headless",
    ].join("\n");
    expect(summarizeDescendantProcess(ps, 100)).toBeUndefined();
  });

  it("omits CPU suffix when an active child daemon is idle (<1% CPU)", () => {
    const ps = [
      "200     1  0.1 /Users/dev/.local/bin/agy --conversation abc",
      "201   200  0.0 npm exec react-native start --port 3041",
    ].join("\n");
    expect(summarizeDescendantProcess(ps, 200)).toBe("react-native start");
  });

  it("uses instantaneous CPU overrides to expose hung processes despite high lifetime ps pcpu", () => {
    const ps = [
      "300     1  0.8 /home/dev/.local/bin/agy --conversation abc",
      "301   300 84.9 /home/dev/.nvm/bin/node /repo/node_modules/mocha/bin/_mocha --require @babel/register ./test/a.js",
    ].join("\n");
    // Without override, Linux ps lifetime average misleads as CPU 85%.
    expect(summarizeDescendantProcess(ps, 300)).toBe("mocha · CPU 85%");
    // With instantaneous override = 0%, CPU suffix disappears and branches report 0%.
    const overrides = new Map([[301, 0]]);
    expect(summarizeDescendantProcess(ps, 300, overrides)).toBe("mocha");
    const branches = summarizeDescendantBranches(ps, 300, overrides);
    expect(branches).toHaveLength(1);
    expect(branches[0]!.maxBranchCpu).toBe(0);
    expect(branches[0]!.label).toBe("mocha");
  });
});

describe("parseProcStatCpuTicks & sampleLinuxProcCpu", () => {
  it("parses utime+stime safely even when comm contains spaces and parentheses", () => {
    const stat =
      "3488008 (npm run (pre)) S 3488001 3487481 3487481 34816 3487481 4194304 1610711 208759 1 15 94093 1796 869 193 20 0 7 0";
    expect(parseProcStatCpuTicks(stat)).toBe(94093 + 1796);
    expect(parseProcStatCpuTicks("malformed line")).toBeUndefined();
  });

  it("computes instantaneous CPU% delta for active vs hung PIDs", async () => {
    let clock = 1_000;
    let pass = 0;
    const makeStat = (pid: number, utime: number, stime: number) =>
      `${pid} (node) S 1 1 1 0 1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0`;

    const sampled = await sampleLinuxProcCpu([1001, 1002, 1003], {
      sampleMs: 250,
      clkTck: 100,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        pass += 1;
      },
      readProcStat: async (pid) => {
        if (pid === 1001) {
          // Hung in ep_poll: zero ticks delta despite large historical ticks.
          return makeStat(pid, 94093, 1796);
        }
        if (pid === 1002) {
          // Actively burning ~80% of 1 core: 20 ticks over 250ms at 100Hz.
          return pass === 0 ? makeStat(pid, 500, 10) : makeStat(pid, 518, 12);
        }
        // Exited before second sample.
        return pass === 0 ? makeStat(pid, 100, 0) : undefined;
      },
    });

    expect(sampled.get(1001)).toBe(0);
    expect(sampled.get(1002)).toBe(80);
    expect(sampled.has(1003)).toBe(false);
  });
});

describe("summarizeDescendantBranches & isServerCommand", () => {
  it("groups descendants by direct child branch, aggregates max CPU, and marks server branches", () => {
    const ps = [
      "87415     1  0.1 /Users/dev/.local/bin/agy --model gemini",
      "87421 87415  0.0 node /opt/pw/node_modules/@playwright/mcp/cli.js --headless",
      "88007 87415  0.0 zsh -c find /opt /Users/dev -maxdepth 4 -name mysql | head -10",
      "88011 88007  0.0 find /opt /Users/dev -maxdepth 4 -name mysql",
      "88012 88007  0.0 head -10",
      "89000 87415  0.0 zsh -c pnpm exec next dev -p 3030",
      "89005 89000  0.0 node /repo/node_modules/.bin/next dev -p 3030",
      "90000 87415  0.0 zsh -c ./gradlew assembleDebug",
      "90005 90000 84.2 /opt/jdk/bin/java org.gradle.launcher.GradleMain assembleDebug",
    ].join("\n");

    const branches = summarizeDescendantBranches(ps, 87415);
    expect(branches).toHaveLength(3);

    const gradle = branches.find((b) => b.branchRootPid === 90000)!;
    expect(gradle.maxBranchCpu).toBe(84.2);
    expect(gradle.isServerProcess).toBe(false);
    expect(gradle.pids).toEqual([90005, 90000]);

    const findBranch = branches.find((b) => b.branchRootPid === 88007)!;
    expect(findBranch.maxBranchCpu).toBe(0);
    expect(findBranch.isServerProcess).toBe(false);
    expect(findBranch.pids[findBranch.pids.length - 1]).toBe(88007);
    expect(findBranch.pids.slice(0, 2).sort()).toEqual([88011, 88012]);

    const nextBranch = branches.find((b) => b.branchRootPid === 89000)!;
    expect(nextBranch.isServerProcess).toBe(true);
    expect(isServerCommand("python3 -m http.server 8080")).toBe(true);
    expect(isServerCommand("find /opt -name mysql")).toBe(false);
  });
});

describe("reapDescendantBranch", () => {
  it("signals leaves first with SIGTERM and escalates surviving PIDs to SIGKILL without touching rootPid", async () => {
    const signals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    let call = 0;
    const result = await reapDescendantBranch(87415, 88007, {
      graceMs: 1,
      sleep: async () => {},
      sendSignal: (pid, sig) => { signals.push({ pid, sig }); },
      inspect: async () => {
        call += 1;
        if (call === 1) {
          return [{ branchRootPid: 88007, label: "find", maxBranchCpu: 0, isServerProcess: false, pids: [88011, 88012, 88007] }];
        }
        // Only 88011 survived SIGTERM.
        return [{ branchRootPid: 88007, label: "find", maxBranchCpu: 0, isServerProcess: false, pids: [88011] }];
      },
    });

    expect(result).toEqual({
      reaped: true,
      signaledPids: [88011, 88012, 88007],
      escalatedKillPids: [88011],
    });
    expect(signals).toEqual([
      { pid: 88011, sig: "SIGTERM" },
      { pid: 88012, sig: "SIGTERM" },
      { pid: 88007, sig: "SIGTERM" },
      { pid: 88011, sig: "SIGKILL" },
    ]);
    expect(signals.some((s) => s.pid === 87415)).toBe(false);
  });

  it("refuses to reap server branches, rootPid itself, or vanished branches (PID-reuse safety)", async () => {
    const signals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    const serverRes = await reapDescendantBranch(87415, 89000, {
      graceMs: 0,
      sleep: async () => {},
      sendSignal: (pid, sig) => { signals.push({ pid, sig }); },
      inspect: async () => [
        { branchRootPid: 89000, label: "next dev", maxBranchCpu: 0, isServerProcess: true, pids: [89005, 89000] },
      ],
    });
    expect(serverRes.reaped).toBe(false);

    const selfRes = await reapDescendantBranch(87415, 87415, {
      graceMs: 0,
      sleep: async () => {},
      sendSignal: (pid, sig) => { signals.push({ pid, sig }); },
      inspect: async () => [],
    });
    expect(selfRes.reaped).toBe(false);
    expect(signals).toHaveLength(0);
  });
});
