import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_HOOK_EMPTY_REPLY,
  AGY_HOOK_ENDPOINT_FILE_ENV,
  AGY_HOOK_TOKEN_ENV,
  AGY_HOOK_URL_ENV,
  isLoopbackHttpUrl,
  relayAgyHook,
} from "./agyHookRelay.js";
import { AntigravitySupplementSession } from "../../antigravity/supplement.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("isLoopbackHttpUrl", () => {
  it("accepts literal loopback HTTP URLs and rejects remote, HTTPS, credentialed, or hostname URLs", () => {
    expect(isLoopbackHttpUrl("http://127.0.0.1:43210/hook")).toBe(true);
    expect(isLoopbackHttpUrl("http://127.0.1.1:8080/hook")).toBe(true);
    expect(isLoopbackHttpUrl("http://[::1]:43210/hook")).toBe(true);

    expect(isLoopbackHttpUrl("")).toBe(false);
    expect(isLoopbackHttpUrl("not a url")).toBe(false);
    expect(isLoopbackHttpUrl("https://127.0.0.1:43210/hook")).toBe(false);
    expect(isLoopbackHttpUrl("http://localhost:43210/hook")).toBe(false);
    expect(isLoopbackHttpUrl("http://192.0.2.1:43210/hook")).toBe(false);
    expect(isLoopbackHttpUrl("http://example.com/hook")).toBe(false);
    expect(isLoopbackHttpUrl("http://user:pass@127.0.0.1:43210/hook")).toBe(false);
  });
});

describe("relayAgyHook", () => {
  it("forwards minimal routing fields with bearer auth and returns a valid JSON object reply", async () => {
    const calls: Array<{ endpoint: string; token: string; body: string; timeoutMs: number }> = [];
    const reply = await relayAgyHook({
      stdin: JSON.stringify({
        conversationId: "conv-123",
        hookEventName: "PreInvocation",
        transcriptPath: "/tmp/transcript.jsonl",
        invocationNum: 2,
        lastUserInput: "huge user prompt that should not be forwarded",
        workspacePaths: ["/repo"],
      }),
      env: {
        [AGY_HOOK_URL_ENV]: "http://127.0.0.1:54321/hook",
        [AGY_HOOK_TOKEN_ENV]: "secret-token-abc",
      },
      timeoutMs: 1_234,
      post: async (endpoint, token, body, timeoutMs) => {
        calls.push({ endpoint, token, body, timeoutMs });
        return {
          status: 200,
          body: JSON.stringify({ injectSteps: [{ userMessage: "[larkway-steer:deadbeef]\ncheck tests" }] }),
        };
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      endpoint: "http://127.0.0.1:54321/hook",
      token: "secret-token-abc",
      timeoutMs: 1_234,
    });
    expect(JSON.parse(calls[0]!.body)).toEqual({
      conversationId: "conv-123",
      hookEventName: "PreInvocation",
      transcriptPath: "/tmp/transcript.jsonl",
      invocationNum: 2,
    });
    expect(JSON.parse(reply)).toEqual({
      injectSteps: [{ userMessage: "[larkway-steer:deadbeef]\ncheck tests" }],
    });
  });

  it("reads the loopback endpoint from LARKWAY_AGY_HOOK_ENDPOINT_FILE when direct URL env is absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "larkway-hook-relay-"));
    tempDirs.push(dir);
    const endpointFile = join(dir, "hook.url");

    let reads = 0;
    const reply = await relayAgyHook({
      stdin: JSON.stringify({ conversationId: "conv-file", hookEventName: "PreInvocation" }),
      env: {
        [AGY_HOOK_ENDPOINT_FILE_ENV]: endpointFile,
        [AGY_HOOK_TOKEN_ENV]: "tok-1",
      },
      endpointFileWaitMs: 200,
      readEndpointFile: async () => {
        reads += 1;
        if (reads === 1) return undefined;
        return "http://127.0.0.1:41234/hook";
      },
      post: async (endpoint) => {
        expect(endpoint).toBe("http://127.0.0.1:41234/hook");
        return { status: 200, body: '{"injectSteps":[]}' };
      },
    });

    expect(reads).toBe(2);
    expect(reply).toBe('{"injectSteps":[]}');
  });

  it("fails open to '{}' on missing env, non-loopback URL, invalid stdin, HTTP errors, or non-object replies", async () => {
    const validStdin = JSON.stringify({ conversationId: "conv-1", hookEventName: "PreInvocation" });
    let postCalled = 0;
    const noopPost = async () => {
      postCalled += 1;
      return { status: 200, body: "{}" };
    };

    // Missing token
    expect(await relayAgyHook({
      stdin: validStdin,
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook" },
      post: noopPost,
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    // Non-loopback URL
    expect(await relayAgyHook({
      stdin: validStdin,
      env: { [AGY_HOOK_URL_ENV]: "http://192.0.2.10:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: noopPost,
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    // Invalid JSON stdin
    expect(await relayAgyHook({
      stdin: "{broken",
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: noopPost,
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    // Missing conversationId
    expect(await relayAgyHook({
      stdin: JSON.stringify({ hookEventName: "PreInvocation" }),
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: noopPost,
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    expect(postCalled).toBe(0);

    // Non-200 HTTP response
    expect(await relayAgyHook({
      stdin: validStdin,
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: async () => ({ status: 401, body: "unauthorized" }),
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    // Non-object JSON response (array)
    expect(await relayAgyHook({
      stdin: validStdin,
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: async () => ({ status: 200, body: "[]" }),
    })).toBe(AGY_HOOK_EMPTY_REPLY);

    // Transport failure / timeout
    expect(await relayAgyHook({
      stdin: validStdin,
      env: { [AGY_HOOK_URL_ENV]: "http://127.0.0.1:9999/hook", [AGY_HOOK_TOKEN_ENV]: "tok" },
      post: async () => { throw new Error("ECONNREFUSED"); },
    })).toBe(AGY_HOOK_EMPTY_REPLY);
  });

  it("relays end-to-end over loopback HTTP to AntigravitySupplementSession and enforces bearer token auth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "larkway-hook-loopback-"));
    tempDirs.push(dir);
    const transcriptFile = join(dir, "transcript.jsonl");
    await writeFile(transcriptFile, "", "utf8");

    const session = new AntigravitySupplementSession({
      cwd: dir,
      hookCommand: ["larkway", "agy-hook-relay"],
      inProcessOnly: false,
      receiptTimeoutMs: 2_000,
      resolveTranscriptPath: () => transcriptFile,
    });
    try {
      const url = await session.waitUntilListening();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hook$/);

      session.activate("conv-loopback");
      const steerPromise = session.steer("please also check edge cases");

      // Wrong token fails open to {} and does NOT claim the steer.
      const unauthReply = await relayAgyHook({
        stdin: JSON.stringify({ conversationId: "conv-loopback", hookEventName: "PreInvocation" }),
        env: { ...session.getEnv(), [AGY_HOOK_TOKEN_ENV]: "wrong-token" },
      });
      expect(unauthReply).toBe("{}");

      // Valid env (via endpoint file + real token) claims the steer and returns injectSteps.
      const authReply = await relayAgyHook({
        stdin: JSON.stringify({
          conversationId: "conv-loopback",
          hookEventName: "PreInvocation",
          transcriptPath: transcriptFile,
        }),
        env: session.getEnv(),
      });
      const parsed = JSON.parse(authReply) as { injectSteps?: Array<{ userMessage: string }> };
      expect(parsed.injectSteps).toHaveLength(1);
      const injectedText = parsed.injectSteps![0]!.userMessage;
      expect(injectedText).toContain("please also check edge cases");

      // Confirm via transcript USER_INPUT carrying the injected marker.
      await writeFile(
        transcriptFile,
        JSON.stringify({ step_index: 9, type: "USER_INPUT", content: injectedText }) + "\n",
        "utf8",
      );
      await session.scanTranscriptForReceipts();

      const result = await steerPromise;
      expect(result).toEqual({
        status: "accepted",
        threadId: "conv-loopback",
        turnId: "agy-step-9",
      });
    } finally {
      session.close();
    }
  });
});
