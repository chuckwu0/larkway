import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_HOOKS_REL_PATH,
  AGY_STEER_MARKER_PREFIX,
  AntigravitySupplementSession,
  buildManagedHooksFileContent,
  checkAgyHooksInstallable,
  formatHookShellCommand,
  isLarkwayManagedHooksContent,
} from "./supplement.js";

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "larkway-agy-supp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("managed hooks.json helpers & BYO workspace safety", () => {
  it("quotes POSIX and Windows shell commands safely", () => {
    expect(formatHookShellCommand(["/usr/bin/node", "/tmp/a'b/cli.js", "agy-hook-relay"], "darwin")).toBe(
      `'/usr/bin/node' '/tmp/a'\\''b/cli.js' 'agy-hook-relay'`,
    );
    expect(formatHookShellCommand(["C:\\Program Files\\node.exe", "cli.js", "agy-hook-relay"], "win32")).toBe(
      `"C:\\Program Files\\node.exe" cli.js agy-hook-relay`,
    );
  });

  it("recognizes only canonical Larkway-managed hooks.json content", () => {
    const managed = buildManagedHooksFileContent("'larkway' 'agy-hook-relay'");
    expect(isLarkwayManagedHooksContent(managed)).toBe(true);

    // Extra user hook alongside Larkway's -> NOT managed
    const withUserHook = JSON.stringify(
      {
        "larkway-steering": {
          PreInvocation: [{ type: "command", command: "'larkway' 'agy-hook-relay'", timeout: 10 }],
        },
        "user-lint": { PostToolUse: [] },
      },
      null,
      2,
    ) + "\n";
    expect(isLarkwayManagedHooksContent(withUserHook)).toBe(false);

    // Missing agy-hook-relay marker -> NOT managed
    const wrongCommand = buildManagedHooksFileContent("./my-custom-hook.sh");
    expect(isLarkwayManagedHooksContent(wrongCommand)).toBe(false);

    // Non-canonical user edit (extra whitespace / key) -> NOT managed
    expect(isLarkwayManagedHooksContent(`// comment\n${managed}`)).toBe(false);
    expect(isLarkwayManagedHooksContent("{}")).toBe(false);
  });

  it("installs managed .agents/hooks.json when absent and removes it cleanly on close", async () => {
    const cwd = await makeTempWorkspace();
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);

    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(session.isAvailable).toBe(true);
    expect(existsSync(hooksPath)).toBe(true);
    const written = await readFile(hooksPath, "utf8");
    expect(isLarkwayManagedHooksContent(written)).toBe(true);

    session.close();
    expect(existsSync(hooksPath)).toBe(false);
  });

  it("reuses and cleans up a stale Larkway-managed .agents/hooks.json from a prior crash", async () => {
    const cwd = await makeTempWorkspace();
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);
    await mkdir(join(cwd, ".agents"), { recursive: true });
    const stale = buildManagedHooksFileContent("'/old/path/larkway' 'agy-hook-relay'");
    await writeFile(hooksPath, stale, "utf8");

    expect(checkAgyHooksInstallable(cwd).ok).toBe(true);
    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(session.isAvailable).toBe(true);
    session.close();
    expect(existsSync(hooksPath)).toBe(false);
  });

  it("NEVER overwrites or deletes a pre-existing user-authored .agents/hooks.json and rejects steer()", async () => {
    const cwd = await makeTempWorkspace();
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);
    await mkdir(join(cwd, ".agents"), { recursive: true });
    const userContent = JSON.stringify(
      {
        "my-safety-hook": {
          PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./check.sh" }] }],
        },
      },
      null,
      2,
    ) + "\n";
    await writeFile(hooksPath, userContent, "utf8");

    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(session.isAvailable).toBe(false);
    expect(session.getEnv()).toEqual({});

    session.activate("conv-byo");
    const steerRes = await session.steer("follow up");
    expect(steerRes.status).toBe("rejected");
    if (steerRes.status === "rejected") {
      expect(steerRes.reason).toMatch(/user-authored/i);
    }

    session.close();
    expect(await readFile(hooksPath, "utf8")).toBe(userContent);
  });

  it("refuses symlinked .agents/hooks.json and preserves files edited by the user mid-run", async () => {
    const cwd = await makeTempWorkspace();
    const target = join(cwd, "real-hooks.json");
    await writeFile(target, buildManagedHooksFileContent("'larkway' 'agy-hook-relay'"), "utf8");
    await mkdir(join(cwd, ".agents"), { recursive: true });
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);
    await symlink(target, hooksPath);

    const symSession = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(symSession.isAvailable).toBe(false);
    symSession.close();
    expect(existsSync(hooksPath)).toBe(true);

    // Mid-run user edit protection: if user edits .agents/hooks.json while run
    // is active, close() must NOT delete the user's new content.
    const cwd2 = await makeTempWorkspace();
    const hooksPath2 = join(cwd2, AGY_HOOKS_REL_PATH);
    const session2 = new AntigravitySupplementSession({
      cwd: cwd2,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(session2.isAvailable).toBe(true);
    const editedByUser = '{"custom-hook":{"PreInvocation":[]}}\n';
    await writeFile(hooksPath2, editedByUser, "utf8");
    session2.close();
    expect(await readFile(hooksPath2, "utf8")).toBe(editedByUser);
  });

  it("reference-counts concurrent runs sharing a workspace so hooks.json stays until the last run closes", async () => {
    const cwd = await makeTempWorkspace();
    const hooksPath = join(cwd, AGY_HOOKS_REL_PATH);

    const s1 = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    const s2 = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(s1.isAvailable).toBe(true);
    expect(s2.isAvailable).toBe(true);
    expect(existsSync(hooksPath)).toBe(true);

    s1.close();
    // Run 2 is still active -> hooks.json must remain on disk.
    expect(existsSync(hooksPath)).toBe(true);

    s2.close();
    // Last run closed -> hooks.json AND empty Larkway-created .agents/ dir cleanly removed.
    expect(existsSync(hooksPath)).toBe(false);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
  });

  it("canonicalizes symlinked cwd for ref-counting and preserves pre-existing .agents/ dirs", async () => {
    const parentDir = await makeTempWorkspace();
    const realWorkspace = join(parentDir, "real-ws");
    const linkWorkspace = join(parentDir, "link-ws");
    await mkdir(realWorkspace, { recursive: true });
    await symlink(realWorkspace, linkWorkspace);

    const sLink = new AntigravitySupplementSession({
      cwd: linkWorkspace,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    const sReal = new AntigravitySupplementSession({
      cwd: realWorkspace,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(sLink.isAvailable).toBe(true);
    expect(sReal.isAvailable).toBe(true);
    expect(sLink.hooksPath).toBe(sReal.hooksPath);

    // Closing the symlink session must NOT remove hooks.json while the realpath session runs.
    sLink.close();
    expect(existsSync(join(realWorkspace, AGY_HOOKS_REL_PATH))).toBe(true);

    // Closing the second session removes both hooks.json and the empty .agents/ dir Larkway created.
    sReal.close();
    expect(existsSync(join(realWorkspace, AGY_HOOKS_REL_PATH))).toBe(false);
    expect(existsSync(join(realWorkspace, ".agents"))).toBe(false);

    // Pre-existing .agents/ directory must NOT be removed on close.
    const existingAgentsCwd = await makeTempWorkspace();
    const preExistingAgentsDir = join(existingAgentsCwd, ".agents");
    await mkdir(preExistingAgentsDir, { recursive: true });
    const sExisting = new AntigravitySupplementSession({
      cwd: existingAgentsCwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
    });
    expect(sExisting.isAvailable).toBe(true);
    sExisting.close();
    expect(existsSync(join(existingAgentsCwd, AGY_HOOKS_REL_PATH))).toBe(false);
    expect(existsSync(preExistingAgentsDir)).toBe(true);
  });
});

describe("AntigravitySupplementSession strict delivery receipts", () => {
  it("prefixes steers with a unique marker and settles 'accepted' only after USER_INPUT confirmation", async () => {
    const cwd = await makeTempWorkspace();
    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
      receiptTimeoutMs: 5_000,
    });
    try {
      // Before conversation init -> rejected
      expect((await session.steer("too early")).status).toBe("rejected");

      session.activate("conv-parent");
      const steerPromise = session.steer("please include a benchmark");

      // Subagent PreInvocation with different conversationId gets {} and does not claim
      expect(session.handleHookPayload({ conversationId: "conv-subagent", hookEventName: "PreInvocation" })).toEqual({});
      // Non-PreInvocation hook event gets {} and does not claim
      expect(session.handleHookPayload({ conversationId: "conv-parent", hookEventName: "Stop" })).toEqual({});
      // Unauthorized HTTP request gets 401 and does not claim
      expect(
        session.handleAuthorizedHookRequest("Bearer wrong", JSON.stringify({ conversationId: "conv-parent" })),
      ).toEqual({ status: 401, body: "unauthorized" });

      // Authorized PreInvocation for conv-parent claims the steer
      const res = session.handleAuthorizedHookRequest(
        `Bearer ${session.token}`,
        JSON.stringify({ conversationId: "conv-parent", hookEventName: "PreInvocation" }),
      );
      expect(res.status).toBe(200);
      const reply = JSON.parse(res.body) as { injectSteps?: Array<{ userMessage: string }> };
      expect(reply.injectSteps).toHaveLength(1);
      const injected = reply.injectSteps![0]!.userMessage;
      expect(injected.startsWith(AGY_STEER_MARKER_PREFIX)).toBe(true);
      expect(injected).toContain("\nplease include a benchmark");
      expect(session.awaitingReceipt()).toBe(true);

      // Unrelated USER_INPUT without our marker does NOT settle the steer
      expect(session.observeUserInputText("some other hook message", 4)).toBe(false);
      expect(session.awaitingReceipt()).toBe(true);

      // Matching marker settles as accepted with exact conversation & step
      expect(session.observeUserInputText(injected, 5)).toBe(true);
      expect(session.awaitingReceipt()).toBe(false);

      expect(await steerPromise).toEqual({
        status: "accepted",
        threadId: "conv-parent",
        turnId: "agy-step-5",
      });
    } finally {
      session.close();
    }
  });

  it("settles claimed-but-unconfirmed steers as 'unknown' on turn end or receipt timeout, and unclaimed steers as 'rejected'", async () => {
    const cwd = await makeTempWorkspace();
    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
      receiptTimeoutMs: 5_000,
    });
    session.activate("conv-unconfirmed");

    const claimedSteer = session.steer("first steer");
    const unclaimedSteer = session.steer("second steer");

    // Claim only the first steer via hook, leave second in pending
    const hookReply = session.handleHookPayload({
      conversationId: "conv-unconfirmed",
      hookEventName: "PreInvocation",
    });
    expect(hookReply.injectSteps).toHaveLength(1);

    // End the turn without ever observing a USER_INPUT step for the first steer
    session.end();

    const firstResult = await claimedSteer;
    const secondResult = await unclaimedSteer;

    // Claimed without receipt MUST be "unknown" (never "accepted", never "rejected")
    expect(firstResult.status).toBe("unknown");
    // Unclaimed before turn end is safely "rejected" so bridge queues it
    expect(secondResult.status).toBe("rejected");
    session.close();

    // Also verify receipt timeout settles claimed steer as "unknown"
    const session2 = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
      receiptTimeoutMs: 30,
      receiptPollIntervalMs: 10,
    });
    try {
      session2.activate("conv-timeout");
      const p = session2.steer("times out waiting for receipt");
      session2.handleHookPayload({ conversationId: "conv-timeout", hookEventName: "PreInvocation" });
      const res = await p;
      expect(res.status).toBe("unknown");
      if (res.status === "unknown") {
        expect(res.reason).toMatch(/timed out/i);
      }
    } finally {
      session2.close();
    }
  });

  it("confirms receipt from transcript.jsonl USER_INPUT when stdout omits user_input text", async () => {
    const cwd = await makeTempWorkspace();
    const transcriptFile = join(cwd, "transcript.jsonl");
    await writeFile(transcriptFile, "", "utf8");

    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
      receiptTimeoutMs: 2_000,
      receiptPollIntervalMs: 15,
      resolveTranscriptPath: () => transcriptFile,
    });
    try {
      session.activate("conv-tx");
      const steerPromise = session.steer("switch to option B");
      const hookReply = session.handleHookPayload({
        conversationId: "conv-tx",
        hookEventName: "PreInvocation",
      });
      const injected = hookReply.injectSteps![0]!.userMessage;

      // A PLANNER_RESPONSE mentioning the marker must NOT count as USER_INPUT receipt.
      await writeFile(
        transcriptFile,
        JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", content: injected }) + "\n",
        "utf8",
      );
      expect(await session.scanTranscriptForReceipts()).toBe(false);
      expect(session.awaitingReceipt()).toBe(true);

      // Actual USER_INPUT record settles the steer cleanly.
      await writeFile(
        transcriptFile,
        [
          JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", content: injected }),
          JSON.stringify({ step_index: 11, type: "USER_INPUT", content: injected }),
        ].join("\n") + "\n",
        "utf8",
      );
      expect(await steerPromise).toEqual({
        status: "accepted",
        threadId: "conv-tx",
        turnId: "agy-step-11",
      });
    } finally {
      session.close();
    }
  });

  it("never lets a subagent PreInvocation overwrite the parent's hookTranscriptPath", async () => {
    const cwd = await makeTempWorkspace();
    const parentTranscript = join(cwd, "parent-transcript.jsonl");
    const subagentTranscript = join(cwd, "subagent-transcript.jsonl");
    await writeFile(parentTranscript, "", "utf8");
    await writeFile(subagentTranscript, "", "utf8");

    const session = new AntigravitySupplementSession({
      cwd,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: true,
      receiptTimeoutMs: 2_000,
      receiptPollIntervalMs: 15,
      resolveTranscriptPath: () => parentTranscript,
    });
    try {
      session.activate("conv-parent-iso");
      const steerPromise = session.steer("keep focusing on auth");

      // Subagent fires PreInvocation with its own transcriptPath BEFORE parent claims.
      expect(
        session.handleHookPayload({
          conversationId: "conv-sub-worker-1",
          hookEventName: "PreInvocation",
          transcriptPath: subagentTranscript,
        }),
      ).toEqual({});

      // Parent claims the steer with parent's transcriptPath.
      const reply = session.handleHookPayload({
        conversationId: "conv-parent-iso",
        hookEventName: "PreInvocation",
        transcriptPath: parentTranscript,
      });
      expect(reply.injectSteps).toHaveLength(1);
      const injected = reply.injectSteps![0]!.userMessage;

      // Another subagent fires PreInvocation AFTER parent claimed — must NOT hijack hookTranscriptPath!
      expect(
        session.handleHookPayload({
          conversationId: "conv-sub-worker-2",
          hookEventName: "PreInvocation",
          transcriptPath: subagentTranscript,
        }),
      ).toEqual({});

      // Receipt written to parent transcript must be observed and settle as accepted.
      await writeFile(
        parentTranscript,
        JSON.stringify({ step_index: 14, type: "USER_INPUT", content: injected }) + "\n",
        "utf8",
      );
      expect(await session.scanTranscriptForReceipts()).toBe(true);
      expect(await steerPromise).toEqual({
        status: "accepted",
        threadId: "conv-parent-iso",
        turnId: "agy-step-14",
      });
    } finally {
      session.close();
    }
  });

  it("uses a single shared process exit listener across >12 concurrent sessions (no MaxListenersExceededWarning)", async () => {
    const cwd = await makeTempWorkspace();
    const beforeCount = process.listenerCount("exit");
    const sessions: AntigravitySupplementSession[] = [];
    try {
      for (let i = 0; i < 15; i++) {
        sessions.push(
          new AntigravitySupplementSession({
            cwd,
            skipHooksFile: true,
            inProcessOnly: false,
            warn: () => {},
          }),
        );
      }
      expect(process.listenerCount("exit")).toBeLessThanOrEqual(beforeCount + 1);
    } finally {
      for (const s of sessions) s.close();
    }
    expect(process.listenerCount("exit")).toBe(beforeCount);
  });
});
