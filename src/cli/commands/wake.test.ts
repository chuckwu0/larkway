import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CliContext } from "../types.js";
import { run as wakeRun, resolveWhen } from "./wake.js";
import { cancelWakesForThread } from "../../schedule/scheduler.js";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "larkway-wake-cli-test-"));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function makeCtx(opts: {
  botExists?: boolean;
  scheduleChatId?: string;
  json?: boolean;
} = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const json: unknown[] = [];

  const ctx = {
    paths: {
      larkwayDir: tmp,
      botsDir: tmp,
      configJsonPath: path.join(tmp, "config.json"),
      envPath: path.join(tmp, ".env"),
    },
    ui: {
      print: (line = "") => out.push(line),
      printErr: (line = "") => err.push(line),
      success: (msg: string) => out.push(`✓ ${msg}`),
      failure: (msg: string) => err.push(`✗ ${msg}`),
      emitJson: (obj: unknown) => {
        json.push(obj);
        out.push(JSON.stringify(obj));
      },
    },
    botsStore: {
      botExists: async () => opts.botExists ?? true,
      readBot: async () => ({
        id: "demo-bot",
        ...(opts.scheduleChatId ? { schedule_chat_id: opts.scheduleChatId } : {}),
      }),
    },
    hostConfig: {},
    flags: {
      json: opts.json ?? false,
      nonInteractive: true,
      advanced: false,
    },
    cwd: tmp,
  } as unknown as CliContext;

  return { ctx, out, err, json };
}

describe("larkway wake CLI", () => {
  it("resolves relative and ISO timestamps", () => {
    const base = new Date("2026-07-17T08:00:00Z");
    expect(resolveWhen("+30m", base)).toBe("2026-07-17T08:30:00.000Z");
    expect(resolveWhen("+2h", base)).toBe("2026-07-17T10:00:00.000Z");
    expect(resolveWhen("2026-07-18T09:00:00+08:00", base)).toBe("2026-07-18T01:00:00.000Z");
  });

  it("writes thread_id via --thread (and --thread-id), lists it, and supports closed-topic cleanup", async () => {
    const { ctx, json } = makeCtx({ scheduleChatId: "oc_test_chat", json: true });

    const rc1 = await wakeRun(ctx, [
      "demo-bot",
      "--at",
      "2026-07-18T09:00:00Z",
      "--prompt",
      "recheck topic status",
      "--note",
      "话题跟进",
      "--thread",
      "om_topic_root_1",
    ]);
    expect(rc1).toBe(0);
    expect(json[0]).toMatchObject({
      ok: true,
      botId: "demo-bot",
      thread_id: "om_topic_root_1",
    });

    const rc2 = await wakeRun(ctx, [
      "demo-bot",
      "--at",
      "+45m",
      "--prompt",
      "keep open topic",
      "--thread-id",
      "om_topic_root_2",
    ]);
    expect(rc2).toBe(0);

    const wakesDir = path.join(tmp, "demo-bot", "wakes");
    const files = (await readdir(wakesDir)).sort();
    expect(files).toHaveLength(2);
    const firstPayload = JSON.parse(await readFile(path.join(wakesDir, files[0]!), "utf8"));
    expect(firstPayload.thread_id).toBe("om_topic_root_1");

    // --list includes thread_id in JSON mode
    const listRes = makeCtx({ scheduleChatId: "oc_test_chat", json: true });
    expect(await wakeRun(listRes.ctx, ["demo-bot", "--list"])).toBe(0);
    const pending = (listRes.json[0] as { pending: Array<{ thread_id?: string }> }).pending;
    expect(pending.map((p) => p.thread_id).sort()).toEqual(["om_topic_root_1", "om_topic_root_2"]);

    // Closing om_topic_root_1 removes only its wake
    const removed = await cancelWakesForThread(wakesDir, "om_topic_root_1");
    expect(removed).toHaveLength(1);
    expect(await readdir(wakesDir)).toHaveLength(1);
  });

  it("rejects empty, whitespace, or non-om_ (e.g. omt_...) --thread values", async () => {
    for (const badThread of ["bad thread id", "omt_feishu_thread_1", ""]) {
      const { ctx, err } = makeCtx({ scheduleChatId: "oc_test_chat" });
      const rc = await wakeRun(ctx, [
        "demo-bot",
        "--at",
        "+10m",
        "--prompt",
        "check",
        "--thread",
        badThread,
      ]);
      expect(rc).toBe(1);
      expect(err.join("\n")).toContain("--thread");
      expect(err.join("\n")).toContain("om_");
    }
  });
});
