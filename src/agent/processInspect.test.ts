import { describe, expect, it } from "vitest";
import { sanitizeCommandSummary, summarizeDescendantProcess } from "./processInspect.js";

describe("sanitizeCommandSummary", () => {
  it("extracts short safe labels for common build/dev/git commands without paths or secrets", () => {
    expect(sanitizeCommandSummary("git log origin/develop --oneline -S secret_keyword -n 60")).toBe("git log");
    expect(sanitizeCommandSummary("node /repo/monorep/node_modules/.bin/../next/dist/bin/next build --webpack")).toBe("next build");
    expect(sanitizeCommandSummary("npm exec react-native start --port 3041 --host 0.0.0.0")).toBe("react-native start");
    expect(sanitizeCommandSummary("pnpm build")).toBe("pnpm build");
    expect(sanitizeCommandSummary("xcodebuild -workspace App.xcworkspace -scheme Release")).toBe("xcodebuild");
    expect(sanitizeCommandSummary("API_TOKEN=supersecret curl -H Authorization:Bearer_xyz https://api.example.com/v1")).toBe("curl");
    expect(sanitizeCommandSummary("env NODE_ENV=production node /opt/app/vitest run")).toBe("vitest run");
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
});
