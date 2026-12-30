import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import {
  BotScheduler,
  cancelWakesForThread,
  cronEntryKey,
  decideCronDue,
  decideOneShotDue,
  guardrailTargetKey,
  type CircuitBreakerPauseEvent,
  type FireRequest,
} from "./scheduler.js";

let botDir: string;

beforeEach(async () => {
  botDir = await mkdtemp(path.join(tmpdir(), "larkway-scheduler-test-"));
});

afterEach(async () => {
  await rm(botDir, { recursive: true, force: true });
});

function makeScheduler(opts: {
  schedules?: ConstructorParameters<typeof BotScheduler>[0]["schedules"];
  defaultChatId?: string;
  now: () => Date;
  fireResult?: boolean;
}) {
  const fired: FireRequest[] = [];
  const scheduler = new BotScheduler({
    botId: "test-bot",
    botDir,
    schedules: opts.schedules ?? [],
    defaultChatId: opts.defaultChatId,
    now: opts.now,
    log: () => undefined,
    fire: async (req) => {
      fired.push(req);
      return opts.fireResult ?? true;
    },
  });
  return { scheduler, fired };
}

/** Drive one tick without timers — start() arms real intervals; tests use the
 *  public tickOnce() seam instead. */
async function tickOnce(scheduler: BotScheduler): Promise<void> {
  await scheduler.tickOnce();
}

describe("decideCronDue", () => {
  const now = new Date("2026-07-17T08:35:00Z");

  it("not due when next fire is in the future", () => {
    expect(decideCronDue(new Date("2026-07-17T08:36:00Z"), now, 10)).toEqual({ kind: "not_due" });
  });

  it("fires when due within grace", () => {
    expect(decideCronDue(new Date("2026-07-17T08:30:00Z"), now, 10)).toEqual({ kind: "fire" });
  });

  it("skips when overdue beyond grace", () => {
    const d = decideCronDue(new Date("2026-07-17T07:30:00Z"), now, 10);
    expect(d.kind).toBe("misfire_skip");
  });
});

describe("decideOneShotDue", () => {
  const now = new Date("2026-07-17T08:35:00Z");

  it("not due before `at`", () => {
    expect(decideOneShotDue({ at: "2026-07-17T09:00:00Z", prompt: "p" }, now)).toEqual({
      kind: "not_due",
    });
  });

  it("fires after `at` regardless of age by default (fire-on-recovery)", () => {
    expect(decideOneShotDue({ at: "2026-07-16T08:00:00Z", prompt: "p" }, now)).toEqual({
      kind: "fire",
    });
  });

  it("expires when overdue beyond expire_after", () => {
    expect(
      decideOneShotDue({ at: "2026-07-17T08:00:00Z", prompt: "p", expire_after: 10 }, now),
    ).toEqual({ kind: "expired" });
  });

  it("treats unparseable `at` as expired (never loops)", () => {
    expect(decideOneShotDue({ at: "not-a-date", prompt: "p" }, now)).toEqual({ kind: "expired" });
  });
});

describe("BotScheduler cron state", () => {
  it("first boot seeds next_fire_at forward without firing", async () => {
    const { scheduler, fired } = makeScheduler({
      schedules: [{ cron: "30 8 * * *", prompt: "morning", chat_id: "oc_x" }],
      now: () => new Date(2026, 6, 17, 9, 0, 0), // 09:00 local, past today's 08:30
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(0);
    const state = JSON.parse(await readFile(path.join(botDir, "schedule-state.json"), "utf8"));
    const key = cronEntryKey(0, { cron: "30 8 * * *", prompt: "morning" });
    // Seeded to TOMORROW 08:30 local — never backfires on boot.
    expect(new Date(state.cron[key].next_fire_at)).toEqual(new Date(2026, 6, 18, 8, 30, 0));
  });

  it("fires a due entry and advances", async () => {
    // Seed state as if the bridge had scheduled 08:30 today, then tick at 08:31.
    const key = cronEntryKey(0, { cron: "30 8 * * *", prompt: "morning" });
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { [key]: { next_fire_at: new Date(2026, 6, 17, 8, 30, 0).toISOString() } },
      }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      schedules: [{ cron: "30 8 * * *", prompt: "morning", note: "早报", chat_id: "oc_x" }],
      now: () => new Date(2026, 6, 17, 8, 31, 0),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ source: "cron", prompt: "morning", chatId: "oc_x", note: "早报" });
    expect(fired[0]!.occurrence).toBe(new Date(2026, 6, 17, 8, 30, 0).toISOString());
    const state = JSON.parse(await readFile(path.join(botDir, "schedule-state.json"), "utf8"));
    expect(new Date(state.cron[key].next_fire_at)).toEqual(new Date(2026, 6, 18, 8, 30, 0));
  });

  it("skips (does not fire) past-grace misses but still advances", async () => {
    const key = cronEntryKey(0, { cron: "30 8 * * *", prompt: "morning" });
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { [key]: { next_fire_at: new Date(2026, 6, 17, 8, 30, 0).toISOString() } },
      }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      schedules: [{ cron: "30 8 * * *", prompt: "morning", chat_id: "oc_x" }],
      now: () => new Date(2026, 6, 17, 15, 0, 0), // Mac slept through the morning
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(0);
    const state = JSON.parse(await readFile(path.join(botDir, "schedule-state.json"), "utf8"));
    expect(new Date(state.cron[key].next_fire_at)).toEqual(new Date(2026, 6, 18, 8, 30, 0));
  });

  it("drops persisted state for entries removed from config", async () => {
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { "0:0 0 * * *": { next_fire_at: new Date(2027, 0, 1).toISOString() } },
      }),
      "utf8",
    );
    const { scheduler } = makeScheduler({
      schedules: [{ cron: "30 8 * * *", prompt: "morning", chat_id: "oc_x" }],
      now: () => new Date(2026, 6, 17, 9, 0, 0),
    });
    await tickOnce(scheduler);
    const state = JSON.parse(await readFile(path.join(botDir, "schedule-state.json"), "utf8"));
    expect(state.cron["0:0 0 * * *"]).toBeUndefined();
  });

  it("skips disabled and unparseable entries at construction", () => {
    const { scheduler } = makeScheduler({
      schedules: [
        { cron: "30 8 * * *", prompt: "on", chat_id: "oc_x" },
        { cron: "30 8 * * *", prompt: "off", chat_id: "oc_x", enabled: false },
        { cron: "not a cron", prompt: "bad", chat_id: "oc_x" },
      ],
      now: () => new Date(),
    });
    expect(scheduler.cronCount).toBe(1);
  });
});

describe("BotScheduler one-shot wakes", () => {
  it("fires a due wake and consumes the file", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-1.json"),
      JSON.stringify({ at: "2026-07-17T00:00:00Z", prompt: "task due", note: "任务到期" }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      defaultChatId: "oc_default",
      now: () => new Date("2026-07-17T00:01:00Z"),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      source: "oneshot",
      prompt: "task due",
      chatId: "oc_default",
      occurrence: "2026-07-17T00:00:00Z",
    });
    expect(await readdir(wakesDir)).toEqual([]);
  });

  it("keeps the file for retry when fire fails", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-1.json"),
      JSON.stringify({ at: "2026-07-17T00:00:00Z", prompt: "task due" }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      defaultChatId: "oc_default",
      now: () => new Date("2026-07-17T00:01:00Z"),
      fireResult: false,
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(1);
    expect(await readdir(wakesDir)).toEqual(["wake-1.json"]);
  });

  it("leaves future wakes queued", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-1.json"),
      JSON.stringify({ at: "2026-07-18T00:00:00Z", prompt: "later" }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      defaultChatId: "oc_default",
      now: () => new Date("2026-07-17T00:00:00Z"),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(0);
    expect(await readdir(wakesDir)).toEqual(["wake-1.json"]);
  });

  it("drops expired and malformed wakes without firing", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-expired.json"),
      JSON.stringify({ at: "2026-07-17T00:00:00Z", prompt: "stale", expire_after: 5 }),
      "utf8",
    );
    await writeFile(path.join(wakesDir, "wake-bad.json"), "{not json", "utf8");
    const { scheduler, fired } = makeScheduler({
      defaultChatId: "oc_default",
      now: () => new Date("2026-07-17T01:00:00Z"),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(0);
    expect(await readdir(wakesDir)).toEqual([]);
  });

  it("drops a due wake with no resolvable chat", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-1.json"),
      JSON.stringify({ at: "2026-07-17T00:00:00Z", prompt: "task due" }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      now: () => new Date("2026-07-17T00:01:00Z"),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(0);
    expect(await readdir(wakesDir)).toEqual([]);
  });

  it("forwards optional anchor_message_id and display_text from one-shot wakes into FireRequest", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-anchored.json"),
      JSON.stringify({
        at: "2026-07-17T00:00:00Z",
        chat_id: "oc_sec",
        prompt: "Long internal agent instructions that must stay hidden from humans",
        anchor_message_id: "om_alert_msg_1",
        display_text: "巡检异常自动复核",
        note: "巡检唤醒",
      }),
      "utf8",
    );
    const { scheduler, fired } = makeScheduler({
      defaultChatId: "oc_default",
      now: () => new Date("2026-07-17T00:01:00Z"),
    });
    await tickOnce(scheduler);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      source: "oneshot",
      chatId: "oc_sec",
      prompt: "Long internal agent instructions that must stay hidden from humans",
      anchorMessageId: "om_alert_msg_1",
      displayText: "巡检异常自动复核",
      note: "巡检唤醒",
    });
    expect(await readdir(wakesDir)).toEqual([]);
  });
});

describe("BotScheduler config hot-reload", () => {
  it("applies a changed schedules slice on the next tick without recreation", async () => {
    let slice: { schedules: { cron: string; prompt: string; chat_id?: string }[]; schedule_chat_id?: string } | null = null;
    const fired: FireRequest[] = [];
    const scheduler = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [],
      now: () => new Date(2026, 6, 17, 9, 0, 30),
      log: () => undefined,
      reloadConfig: async () => slice,
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });

    expect(scheduler.cronCount).toBe(0);
    await scheduler.tickOnce(); // reload returns null → still empty
    expect(scheduler.cronCount).toBe(0);

    // Yaml edited: new entry appears live on the next tick, seeds forward.
    slice = {
      schedules: [{ cron: "0 9 * * *", prompt: "added live" }],
      schedule_chat_id: "oc_hot",
    };
    await scheduler.tickOnce();
    expect(scheduler.cronCount).toBe(1);
    expect(fired).toHaveLength(0); // seeded forward (09:00 already past 09:00:30) — no backfire

    // Simulate the seeded entry coming due: rewrite state to a due instant.
    const key = cronEntryKey(0, { cron: "0 9 * * *", prompt: "added live" });
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { [key]: { next_fire_at: new Date(2026, 6, 18, 9, 0, 0).toISOString() } },
      }),
      "utf8",
    );
    slice = null; // unchanged from here on
    const scheduler2 = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [{ cron: "0 9 * * *", prompt: "added live" }],
      defaultChatId: "oc_hot",
      now: () => new Date(2026, 6, 18, 9, 0, 30),
      log: () => undefined,
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });
    await scheduler2.tickOnce();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ prompt: "added live", chatId: "oc_hot" });
  });

  it("hot-reload updates the default chat used by later fires", async () => {
    const fired: FireRequest[] = [];
    let slice: { schedules: []; schedule_chat_id?: string } | null = {
      schedules: [],
      schedule_chat_id: "oc_new_default",
    };
    const scheduler = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [],
      defaultChatId: "oc_old_default",
      now: () => new Date("2026-07-17T00:01:00Z"),
      log: () => undefined,
      reloadConfig: async () => slice,
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-1.json"),
      JSON.stringify({ at: "2026-07-17T00:00:00Z", prompt: "p" }),
      "utf8",
    );
    await scheduler.tickOnce();
    expect(fired).toHaveLength(1);
    expect(fired[0]!.chatId).toBe("oc_new_default");
  });

  it("forwards silent_triage flag from one-shot wake JSON to fire()", async () => {
    const fired: FireRequest[] = [];
    const scheduler = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [],
      defaultChatId: "oc_ops",
      now: () => new Date("2026-07-17T00:01:00Z"),
      log: () => undefined,
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-silent.json"),
      JSON.stringify({
        at: "2026-07-17T00:00:00Z",
        prompt: "triage anomaly quietly",
        silent_triage: true,
      }),
      "utf8",
    );
    await scheduler.tickOnce();
    expect(fired).toHaveLength(1);
    expect(fired[0]!.silentTriage).toBe(true);
  });
});

describe("BotScheduler circuit-breaker guardrails", () => {
  it("pauses a self-exciting one-shot wake loop after 5 consecutive unattended wakes, emits a single notice, and resumes on human activity", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    let nowMs = Date.parse("2026-07-17T08:00:00Z");
    const fired: FireRequest[] = [];
    const pauses: CircuitBreakerPauseEvent[] = [];

    const scheduler = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [],
      defaultChatId: "oc_loop",
      now: () => new Date(nowMs),
      log: () => undefined,
      onCircuitBreakerPause: (ev) => {
        pauses.push(ev);
      },
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });

    // Fire 5 consecutive one-shot wakes bound to thread A with zero human replies
    for (let i = 1; i <= 5; i++) {
      nowMs += 60_000;
      await writeFile(
        path.join(wakesDir, `wake-${i}.json`),
        JSON.stringify({
          at: new Date(nowMs - 1_000).toISOString(),
          prompt: `loop turn ${i}`,
          thread_id: "om_thread_a",
        }),
        "utf8",
      );
      await scheduler.tickOnce();
    }
    expect(fired).toHaveLength(5);
    expect(fired[0]?.threadId).toBe("om_thread_a");
    expect(pauses).toHaveLength(0);

    // 6th wake on thread A trips the circuit breaker (paused, kept queued, single pause notice)
    nowMs += 60_000;
    await writeFile(
      path.join(wakesDir, "wake-6.json"),
      JSON.stringify({
        at: new Date(nowMs - 1_000).toISOString(),
        prompt: "loop turn 6",
        thread_id: "om_thread_a",
      }),
      "utf8",
    );
    await scheduler.tickOnce();
    expect(fired).toHaveLength(5);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      chatId: "oc_loop",
      threadId: "om_thread_a",
      source: "oneshot",
      reason: "unattended_loop",
      consecutiveUnattended: 5,
    });
    expect(await readdir(wakesDir)).toEqual(["wake-6.json"]);

    // Subsequent ticks while paused do NOT emit duplicate pause notices
    nowMs += 30_000;
    await scheduler.tickOnce();
    expect(fired).toHaveLength(5);
    expect(pauses).toHaveLength(1);

    // Unrelated thread B in the same chat is NOT blocked
    await writeFile(
      path.join(wakesDir, "wake-other-thread.json"),
      JSON.stringify({
        at: new Date(nowMs - 1_000).toISOString(),
        prompt: "healthy thread B",
        thread_id: "om_thread_b",
      }),
      "utf8",
    );
    await scheduler.tickOnce();
    expect(fired).toHaveLength(6);
    expect(fired[5]?.threadId).toBe("om_thread_b");

    // Human replies in thread A -> counter resets, pause lifts, wake-6 fires cleanly
    scheduler.recordHumanActivity("oc_loop", "om_thread_a");
    nowMs += 30_000;
    await scheduler.tickOnce();
    expect(fired).toHaveLength(7);
    expect(fired[6]?.prompt).toBe("loop turn 6");
    expect(await readdir(wakesDir)).toEqual([]);
  });

  it("does NOT break normal standing daily or every-10-min cron schedules when no humans reply", async () => {
    const key = cronEntryKey(0, { cron: "*/10 * * * *", prompt: "patrol" });
    let now = new Date(2026, 6, 17, 8, 0, 30);
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { [key]: { next_fire_at: new Date(2026, 6, 17, 8, 0, 0).toISOString() } },
      }),
      "utf8",
    );
    const fired: FireRequest[] = [];
    const pauses: CircuitBreakerPauseEvent[] = [];

    const scheduler = new BotScheduler({
      botId: "test-bot",
      botDir,
      schedules: [{ cron: "*/10 * * * *", prompt: "patrol", chat_id: "oc_cron" }],
      now: () => now,
      log: () => undefined,
      onCircuitBreakerPause: (ev) => {
        pauses.push(ev);
      },
      fire: async (req) => {
        fired.push(req);
        return true;
      },
    });

    // Simulate 10 consecutive 10-minute patrols (6/hr <= 12/hr) with zero human activity
    for (let i = 0; i < 10; i++) {
      await scheduler.tickOnce();
      now = new Date(now.getTime() + 10 * 60_000);
    }
    expect(fired).toHaveLength(10);
    expect(pauses).toHaveLength(0);
  });

  it("pauses runaway high-frequency cron when rolling 1-hour fires exceed maxFiresPerHour and resumes after cooldown", async () => {
    const key = cronEntryKey(0, { cron: "* * * * *", prompt: "runaway" });
    let now = new Date(2026, 6, 17, 8, 0, 10);
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        version: 1,
        cron: { [key]: { next_fire_at: new Date(2026, 6, 17, 8, 0, 0).toISOString() } },
      }),
      "utf8",
    );
    const fired: FireRequest[] = [];
    const pauses: CircuitBreakerPauseEvent[] = [];

    const scheduler = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [{ cron: "* * * * *", prompt: "runaway", chat_id: "oc_storm" }],
        now: () => now,
        log: () => undefined,
        onCircuitBreakerPause: (ev) => {
          pauses.push(ev);
        },
        fire: async (req) => {
          fired.push(req);
          return true;
        },
      },
      { guardrails: { maxFiresPerHour: 12 } },
    );

    // 15 minute ticks in a row: first 12 fire, 13th..15th are paused with a SINGLE notice
    for (let i = 0; i < 15; i++) {
      await scheduler.tickOnce();
      now = new Date(now.getTime() + 60_000);
    }
    expect(fired).toHaveLength(12);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      chatId: "oc_storm",
      source: "cron",
      reason: "rate_limit",
      firesInWindow: 12,
      maxFiresPerHour: 12,
    });

    // Advance past the rolling 1-hour window -> rate_limit auto-lifts and resumes
    now = new Date(2026, 6, 17, 9, 5, 10);
    await writeFile(
      path.join(botDir, "schedule-state.json"),
      JSON.stringify({
        ...(JSON.parse(await readFile(path.join(botDir, "schedule-state.json"), "utf8")) as object),
        cron: { [key]: { next_fire_at: new Date(2026, 6, 17, 9, 5, 0).toISOString() } },
      }),
      "utf8",
    );
    await scheduler.tickOnce();
    expect(fired).toHaveLength(13);
  });

  it("persists guardrail counters across scheduler restarts and honors recordHumanActivity before first tick", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    let nowMs = Date.parse("2026-07-17T10:00:00Z");

    const s1 = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_persist",
        now: () => new Date(nowMs),
        log: () => undefined,
        fire: async () => true,
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 2 } },
    );

    for (let i = 1; i <= 2; i++) {
      nowMs += 60_000;
      await writeFile(
        path.join(wakesDir, `w-${i}.json`),
        JSON.stringify({ at: new Date(nowMs - 1_000).toISOString(), prompt: `p${i}`, thread_id: "om_t1" }),
        "utf8",
      );
      await s1.tickOnce();
    }

    // Restart with a fresh BotScheduler reading persisted schedule-state.json
    const fired2: FireRequest[] = [];
    const s2 = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_persist",
        now: () => new Date(nowMs + 60_000),
        log: () => undefined,
        fire: async (req) => {
          fired2.push(req);
          return true;
        },
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 2 } },
    );

    await writeFile(
      path.join(wakesDir, "w-3.json"),
      JSON.stringify({ at: new Date(nowMs + 59_000).toISOString(), prompt: "p3", thread_id: "om_t1" }),
      "utf8",
    );
    await s2.tickOnce();
    expect(fired2).toHaveLength(0); // remembered consecutive=2 across restart!
    expect(s2.getGuardrailState("oc_persist", "om_t1")?.paused_reason).toBe("unattended_loop");

    // Restart again, call recordHumanActivity BEFORE the first tick -> unblocks cleanly
    const fired3: FireRequest[] = [];
    const s3 = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_persist",
        now: () => new Date(nowMs + 120_000),
        log: () => undefined,
        fire: async (req) => {
          fired3.push(req);
          return true;
        },
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 2 } },
    );
    s3.recordHumanActivity("oc_persist", "om_t1");
    await s3.tickOnce();
    expect(fired3).toHaveLength(1);
    expect(fired3[0]?.prompt).toBe("p3");
    expect(guardrailTargetKey("oc_persist", "om_t1")).toBe("oc_persist::om_t1");
  });

  it("does not spam logs or rewrite schedule-state.json on repeated ticks while paused or on no-op recordHumanActivity", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    let nowMs = Date.parse("2026-07-17T12:00:00Z");
    const logs: string[] = [];

    const scheduler = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_quiet",
        now: () => new Date(nowMs),
        log: (line) => logs.push(line),
        fire: async () => true,
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 1 } },
    );

    // No-op human activity on a clean scheduler must NOT create schedule-state.json
    scheduler.recordHumanActivity("oc_unrelated", "om_clean");
    await scheduler.tickOnce();
    await expect(stat(path.join(botDir, "schedule-state.json"))).rejects.toThrow();

    // Fire 1 wake, then queue wake 2 to trip the breaker
    await writeFile(
      path.join(wakesDir, "w1.json"),
      JSON.stringify({ at: new Date(nowMs - 1_000).toISOString(), prompt: "p1", thread_id: "om_t" }),
      "utf8",
    );
    await scheduler.tickOnce();

    nowMs += 30_000;
    await writeFile(
      path.join(wakesDir, "w2.json"),
      JSON.stringify({ at: new Date(nowMs - 1_000).toISOString(), prompt: "p2", thread_id: "om_t" }),
      "utf8",
    );
    await scheduler.tickOnce();
    const pausedLogsAfterTrip = logs.filter((l) => l.includes("circuit breaker PAUSED"));
    expect(pausedLogsAfterTrip).toHaveLength(1);

    // Stamp schedule-state.json mtime in the past, then run 3 more ticks while still paused
    // plus an unrelated recordHumanActivity — neither should rewrite the file or emit logs.
    const stateFile = path.join(botDir, "schedule-state.json");
    const sentinelTime = new Date("2020-01-01T00:00:00Z");
    await utimes(stateFile, sentinelTime, sentinelTime);

    scheduler.recordHumanActivity("oc_other_chat", "om_other");
    for (let i = 0; i < 3; i++) {
      nowMs += 30_000;
      await scheduler.tickOnce();
    }

    const st = await stat(stateFile);
    expect(st.mtimeMs).toBe(sentinelTime.getTime());
    expect(logs.filter((l) => l.includes("circuit breaker PAUSED"))).toHaveLength(1);
  });

  it("exempts silent_triage one-shot patrols from unattended_loop while still enforcing maxFiresPerHour", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    let nowMs = Date.parse("2026-07-17T14:00:00Z");
    const fired: FireRequest[] = [];
    const pauses: CircuitBreakerPauseEvent[] = [];

    const scheduler = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_patrol",
        now: () => new Date(nowMs),
        log: () => undefined,
        onCircuitBreakerPause: (ev) => {
          pauses.push(ev);
        },
        fire: async (req) => {
          fired.push(req);
          return true;
        },
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 5, maxFiresPerHour: 12 } },
    );

    // 8 consecutive 10-minute silent_triage patrols with zero human activity:
    // all 8 must fire, never tripping unattended_loop and never incrementing consecutiveUnattended.
    for (let i = 1; i <= 8; i++) {
      await writeFile(
        path.join(wakesDir, `patrol-${i}.json`),
        JSON.stringify({
          at: new Date(nowMs - 1_000).toISOString(),
          prompt: `silent patrol ${i}`,
          silent_triage: true,
        }),
        "utf8",
      );
      await scheduler.tickOnce();
      nowMs += 10 * 60_000;
    }
    expect(fired).toHaveLength(8);
    expect(pauses).toHaveLength(0);
    expect(scheduler.getGuardrailState("oc_patrol")?.consecutive_unattended_oneshots).toBe(0);

    // Runaway silent_triage storm (exceeding 12/hr) MUST still trip rate_limit.
    nowMs = Date.parse("2026-07-17T18:00:00Z");
    for (let i = 1; i <= 13; i++) {
      await writeFile(
        path.join(wakesDir, `storm-${String(i).padStart(2, "0")}.json`),
        JSON.stringify({
          at: new Date(nowMs - 1_000).toISOString(),
          prompt: `storm ${i}`,
          silent_triage: true,
        }),
        "utf8",
      );
      await scheduler.tickOnce();
      nowMs += 60_000;
    }
    expect(fired).toHaveLength(8 + 12);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({
      chatId: "oc_patrol",
      source: "oneshot",
      reason: "rate_limit",
      firesInWindow: 12,
      maxFiresPerHour: 12,
    });
  });

  it("uses chat-scoped pause notice wording when a chat-level non-silent one-shot trips unattended_loop", async () => {
    const wakesDir = path.join(botDir, "wakes");
    await mkdir(wakesDir, { recursive: true });
    let nowMs = Date.parse("2026-07-17T16:00:00Z");
    const pauses: CircuitBreakerPauseEvent[] = [];

    const scheduler = new BotScheduler(
      {
        botId: "test-bot",
        botDir,
        schedules: [],
        defaultChatId: "oc_chat_only",
        now: () => new Date(nowMs),
        log: () => undefined,
        onCircuitBreakerPause: (ev) => {
          pauses.push(ev);
        },
        fire: async () => true,
      },
      { guardrails: { maxConsecutiveUnattendedWakes: 1 } },
    );

    await writeFile(
      path.join(wakesDir, "c1.json"),
      JSON.stringify({ at: new Date(nowMs - 1_000).toISOString(), prompt: "p1" }),
      "utf8",
    );
    await scheduler.tickOnce();

    nowMs += 60_000;
    await writeFile(
      path.join(wakesDir, "c2.json"),
      JSON.stringify({ at: new Date(nowMs - 1_000).toISOString(), prompt: "p2" }),
      "utf8",
    );
    await scheduler.tickOnce();

    expect(pauses).toHaveLength(1);
    expect(pauses[0]?.noticeText).toContain("本群的连续定时唤醒");
    expect(pauses[0]?.noticeText).not.toContain("该话题");
  });
});

describe("cancelWakesForThread", () => {
  it("removes pending wakes matching thread_id or anchor_message_id while keeping unrelated wakes and ignoring malformed/missing files", async () => {
    const wakesDir = path.join(botDir, "wakes");
    // Missing dir returns [] safely
    expect(await cancelWakesForThread(wakesDir, "om_closed")).toEqual([]);

    await mkdir(wakesDir, { recursive: true });
    await writeFile(
      path.join(wakesDir, "wake-by-thread.json"),
      JSON.stringify({ at: "2026-07-18T00:00:00Z", prompt: "follow up", thread_id: "om_closed" }),
      "utf8",
    );
    await writeFile(
      path.join(wakesDir, "wake-by-anchor.json"),
      JSON.stringify({ at: "2026-07-18T00:00:00Z", prompt: "anchored", anchor_message_id: "om_closed" }),
      "utf8",
    );
    await writeFile(
      path.join(wakesDir, "wake-other.json"),
      JSON.stringify({ at: "2026-07-18T00:00:00Z", prompt: "other", thread_id: "om_open" }),
      "utf8",
    );
    await writeFile(
      path.join(wakesDir, "wake-chat-only.json"),
      JSON.stringify({ at: "2026-07-18T00:00:00Z", prompt: "chat level", chat_id: "oc_1" }),
      "utf8",
    );
    await writeFile(path.join(wakesDir, "wake-corrupt.json"), "{bad json", "utf8");

    // Empty threadId never deletes anything
    expect(await cancelWakesForThread(wakesDir, "   ")).toEqual([]);

    const removed = await cancelWakesForThread(wakesDir, "om_closed");
    expect(removed).toEqual(["wake-by-anchor.json", "wake-by-thread.json"]);

    const remaining = (await readdir(wakesDir)).sort();
    expect(remaining).toEqual(["wake-chat-only.json", "wake-corrupt.json", "wake-other.json"]);
  });
});
