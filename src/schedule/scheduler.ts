/**
 * src/schedule/scheduler.ts
 *
 * Bot scheduler — a dumb alarm clock (docs/schedule.md).
 *
 * Thin-channel contract: the scheduler NEVER interprets prompts, never reads
 * business state (task boards, repos, chat history), and fires unconditionally
 * at the configured instant. "Is there actually anything to do?" is the woken
 * agent's first question, never the bridge's. Two alarm sources:
 *
 *   1. CRON schedules — declared in the bot's yaml (`schedules:`), evaluated
 *      in host-local time. Fire state (next_fire_at) is persisted to
 *      `<LARKWAY_HOME>/<botId>/schedule-state.json` so restarts don't refire.
 *   2. ONE-SHOT wakes — dropped as single JSON files into
 *      `<LARKWAY_HOME>/<botId>/wakes/` by `larkway wake` (typically invoked by
 *      the agent itself: "wake me when this task hits its due time"). A
 *      directory-of-files queue makes CLI-writes and bridge-consumes race-free
 *      without locking: the CLI creates files, the scheduler unlinks them
 *      after a successful fire.
 *
 * Firing is delegated to a callback wired by main.ts ("mirror + local
 * dispatch": one real Feishu note = the durable human-visible record and the
 * new topic anchor, then a synthesized turn pushed onto the bot's own inbound
 * queue — no Feishu inbound dependency). Mirror-first: fire() returning false
 * means the mirror post failed → cron advances anyway (logged; a missed patrol
 * is stale the moment it's late), one-shots stay queued for the next tick.
 *
 * Misfire policy (Mac sleeps; servers don't — same code path either way):
 *   - cron: overdue beyond `misfire_grace_minutes` (default 10) → skip + log,
 *     advance to the next occurrence. A 8:30 morning-report wake fired at 15:00
 *     is worse than none.
 *   - one-shot: fire on recovery regardless of age (default) — the woken agent
 *     re-verifies against its own source of truth (e.g. the task board) before
 *     acting, so a stale alarm degrades to a cheap no-op turn. `expire_after`
 *     minutes in the wake file opts out.
 *
 * Class shape (start/stop + unref'd timer + awaitable in-flight cycle)
 * follows tasklist/commentPoller.ts.
 */

import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseCron, nextFireAfter, type CronSpec } from "./cron.js";

const DEFAULT_TICK_MS = 30_000;
const DEFAULT_MISFIRE_GRACE_MINUTES = 10;
const DEFAULT_MAX_CONSECUTIVE_UNATTENDED_WAKES = 5;
const DEFAULT_MAX_FIRES_PER_HOUR = 12;
const DEFAULT_RATE_WINDOW_MS = 3_600_000;

// ---------------------------------------------------------------------------
// Config + persisted shapes
// ---------------------------------------------------------------------------

/** One `schedules:` entry from the bot yaml (already zod-validated). */
export interface BotScheduleConfig {
  cron: string;
  prompt: string;
  /** Short human label shown in the mirror note and logs. */
  note?: string;
  /** Target chat for the wake topic; falls back to the bot's schedule_chat_id. */
  chat_id?: string;
  enabled?: boolean;
  misfire_grace_minutes?: number;
}

export type CircuitBreakerReason = "unattended_loop" | "rate_limit";

/** Persisted per-target `(chatId, threadId?)` circuit-breaker telemetry. */
export interface TargetGuardrailState {
  /** Epoch ms timestamps of recent successful automatic wake fires within the rolling window. */
  recent_fires_ms: number[];
  /** Consecutive one-shot wakes fired without human activity on this target. */
  consecutive_unattended_oneshots: number;
  /** Active pause reason while the circuit breaker is open. */
  paused_reason?: CircuitBreakerReason;
  /** ISO instant when the breaker opened. */
  paused_at?: string;
  /** Ensures the single-shot pause notice fires at most once per pause episode. */
  pause_notified?: boolean;
}

/** Persisted cron fire-state + guardrail counters — bridge-owned, never touched by the CLI. */
interface ScheduleStateFile {
  version: 1;
  /** key = stable id of the schedule entry → ISO next fire time. */
  cron: Record<string, { next_fire_at: string; last_fired_at?: string }>;
  /** key = guardrailTargetKey(chatId, threadId) → rolling fire & unattended counters. */
  guardrails?: Record<string, TargetGuardrailState>;
}

/** One-shot wake file dropped into wakes/ by `larkway wake`. */
export interface OneShotWake {
  /** ISO instant to fire at. */
  at: string;
  prompt: string;
  note?: string;
  chat_id?: string;
  /**
   * Optional Larkway thread/session id this wake belongs to. Enables
   * per-thread self-excitation circuit-breaker isolation and automatic
   * pending-wake cleanup when that topic closes.
   */
  thread_id?: string;
  /**
   * Optional real Feishu message id (`om_...`) already posted in `chat_id` to
   * reuse as the wake anchor. When set, the scheduler skips posting a separate
   * `⏰ ...` mirror message into the chat and dispatches the prompt locally
   * anchored on `anchor_message_id` (zero duplicate alarm spam).
   */
  anchor_message_id?: string;
  /**
   * Optional concise human-readable text shown in the `⏰ ...` mirror post
   * instead of dumping the full internal `prompt` into the group chat. The
   * woken agent still receives the full `prompt`.
   */
  display_text?: string;
  /**
   * Silent-first triage mode: skip posting any upfront `⏰ ...` mirror message
   * into the group chat and run the woken turn silently. If the agent concludes
   * no action is needed (`suppress_reply: true` / `[SILENT]`), zero messages
   * are posted; if real action/risk is found, the bridge posts one concise
   * top-level message (and optional specialist topic) to the chat.
   */
  silent_triage?: boolean;
  /** Minutes after `at` beyond which a missed wake is dropped instead of fired. */
  expire_after?: number;
  created_at?: string;
}

export interface FireRequest {
  prompt: string;
  note?: string;
  chatId: string;
  /** Optional Larkway thread/session id bound to this wake (`wake.thread_id`). */
  threadId?: string;
  source: "cron" | "oneshot";
  /** Stable id — cron entry key or wake filename — for logs/idempotency. */
  id: string;
  /**
   * ISO instant of the SCHEDULED occurrence (not the actual fire wall-time):
   * the due next_fire_at for cron, the wake's `at` for one-shots. Stable
   * across retries of the same occurrence, unique across occurrences — the
   * mirror post's idempotency key derives from it so a retried fire whose
   * first mirror actually landed doesn't double-post.
   */
  occurrence: string;
  /** Existing Feishu message id (`om_...`) to reuse as wake anchor without posting a duplicate mirror. */
  anchorMessageId?: string;
  /** Concise human-facing text to show in the mirror post instead of the raw prompt. */
  displayText?: string;
  /** Skip posting an upfront mirror message; only publish if the woken turn yields a non-silent verdict. */
  silentTriage?: boolean;
}

export interface CircuitBreakerPauseEvent {
  botId: string;
  chatId: string;
  threadId?: string;
  source: "cron" | "oneshot";
  reason: CircuitBreakerReason;
  firesInWindow: number;
  consecutiveUnattended: number;
  maxFiresPerHour: number;
  maxConsecutiveUnattendedWakes: number;
  pausedAt: string;
  /** Concise human-readable Chinese notice for a single pause alert. */
  noticeText: string;
}

export interface SchedulerGuardrailOptions {
  /**
   * Max consecutive non-silent one-shot wakes (`wakes/*.json`) on the same
   * target without human activity before pausing further non-silent one-shot
   * wakes. Standing cron jobs and `silent_triage: true` background patrol wakes
   * are intentionally exempt (they are still bounded by `maxFiresPerHour`).
   * Set to `0` or `Infinity` to disable.
   * @default 5
   */
  maxConsecutiveUnattendedWakes?: number;
  /**
   * Max automatic wake fires (cron + one-shot) for the same target within the
   * rolling window (default 1 hour) before pausing runaway schedules/wakes.
   * Set to `0` or `Infinity` to disable.
   * @default 12
   */
  maxFiresPerHour?: number;
  /**
   * Rolling window duration (ms) for `maxFiresPerHour`.
   * @default 3_600_000
   */
  rateWindowMs?: number;
}

export interface BotSchedulerDeps {
  botId: string;
  /** `<LARKWAY_HOME>/<botId>` — state file + wakes/ live under here. */
  botDir: string;
  schedules: BotScheduleConfig[];
  /** Default target chat when a schedule/wake doesn't name one. */
  defaultChatId?: string;
  /** Mirror + local dispatch. Resolves true when the wake turn was dispatched. */
  fire: (req: FireRequest) => Promise<boolean>;
  /**
   * Optional single-shot callback fired ONCE when a target transitions into a
   * circuit-breaker paused state. Exceptions are caught and logged.
   */
  onCircuitBreakerPause?: (event: CircuitBreakerPauseEvent) => Promise<void> | void;
  /**
   * Hot-reload poll (docs/schedule.md): called at the top of every tick.
   * Resolve to a fresh config slice when the bot yaml's schedules changed,
   * null when unchanged or unreadable (null NEVER clears armed schedules).
   * Editing yaml `schedules:` therefore goes live within one tick — no
   * bridge restart. Unchanged entries (same index + cron expr) keep their
   * persisted next_fire_at; edited/added entries seed forward from now.
   */
  reloadConfig?: () => Promise<{
    schedules: BotScheduleConfig[];
    schedule_chat_id?: string;
  } | null>;
  log?: (line: string) => void;
  /** Test seam. */
  now?: () => Date;
}

export interface BotSchedulerOptions {
  /** @default 30_000 */
  tickMs?: number;
  /** Self-excitation and runaway fire-rate circuit breaker settings. */
  guardrails?: SchedulerGuardrailOptions;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without I/O)
// ---------------------------------------------------------------------------

/**
 * Stable identity for a cron entry: index + expression. Editing an entry's
 * cron/prompt in the yaml intentionally resets its persisted fire-state.
 */
export function cronEntryKey(index: number, entry: BotScheduleConfig): string {
  return `${index}:${entry.cron}`;
}

export type CronDueDecision =
  | { kind: "not_due" }
  | { kind: "fire" }
  | { kind: "misfire_skip"; overdueMinutes: number };

export function decideCronDue(
  nextFireAt: Date,
  now: Date,
  graceMinutes: number,
): CronDueDecision {
  if (nextFireAt.getTime() > now.getTime()) return { kind: "not_due" };
  const overdueMinutes = (now.getTime() - nextFireAt.getTime()) / 60_000;
  if (overdueMinutes > graceMinutes) return { kind: "misfire_skip", overdueMinutes };
  return { kind: "fire" };
}

export type OneShotDecision = { kind: "not_due" } | { kind: "fire" } | { kind: "expired" };

/** Stable identity of an applied schedule config, for silent-when-unchanged reloads. */
export function fingerprintConfig(
  schedules: BotScheduleConfig[],
  defaultChatId: string | undefined,
): string {
  return JSON.stringify([schedules, defaultChatId ?? null]);
}

export function decideOneShotDue(wake: OneShotWake, now: Date): OneShotDecision {
  const at = Date.parse(wake.at);
  if (Number.isNaN(at)) return { kind: "expired" }; // unparseable → drop, never loop
  if (at > now.getTime()) return { kind: "not_due" };
  if (wake.expire_after !== undefined) {
    const overdueMinutes = (now.getTime() - at) / 60_000;
    if (overdueMinutes > wake.expire_after) return { kind: "expired" };
  }
  return { kind: "fire" };
}

/** Stable map key for per-target `(chatId, threadId?)` guardrail tracking. */
export function guardrailTargetKey(chatId: string, threadId?: string): string {
  const trimmedThread = threadId?.trim();
  return trimmedThread ? `${chatId}::${trimmedThread}` : chatId;
}

/**
 * Remove pending one-shot wake files under `wakesDir` bound to a closed topic
 * (`thread_id` or `anchor_message_id` equals `threadId`). Ignores missing dirs,
 * malformed files, and concurrent-unlink races safely.
 *
 * Returns the sorted list of removed filenames.
 */
export async function cancelWakesForThread(
  wakesDir: string,
  threadId: string,
): Promise<string[]> {
  const target = threadId.trim();
  if (!target) return [];

  let files: string[];
  try {
    files = (await readdir(wakesDir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const file of files) {
    const full = path.join(wakesDir, file);
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(await readFile(full, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      parsed = raw as Record<string, unknown>;
    } catch {
      continue;
    }

    const wakeThreadId =
      typeof parsed["thread_id"] === "string" ? parsed["thread_id"].trim() : "";
    const anchorMessageId =
      typeof parsed["anchor_message_id"] === "string"
        ? parsed["anchor_message_id"].trim()
        : "";
    if (wakeThreadId !== target && anchorMessageId !== target) continue;

    try {
      await unlink(full);
      removed.push(file);
    } catch {
      /* concurrent consumption or already gone — ignore safely */
    }
  }
  return removed;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return 0; // disabled
  return Math.floor(value);
}

function cloneGuardrailState(s: TargetGuardrailState): TargetGuardrailState {
  return {
    recent_fires_ms: [...s.recent_fires_ms],
    consecutive_unattended_oneshots: s.consecutive_unattended_oneshots,
    ...(s.paused_reason ? { paused_reason: s.paused_reason } : {}),
    ...(s.paused_at ? { paused_at: s.paused_at } : {}),
    ...(s.pause_notified ? { pause_notified: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export class BotScheduler {
  readonly #deps: BotSchedulerDeps;
  readonly #tickMs: number;
  readonly #maxConsecutiveUnattendedWakes: number;
  readonly #maxFiresPerHour: number;
  readonly #rateWindowMs: number;
  readonly #statePath: string;
  readonly #wakesDir: string;
  #cron: Array<{ key: string; entry: BotScheduleConfig; spec: CronSpec }> = [];
  #defaultChatId: string | undefined;
  /** Fingerprint of the applied config — reload no-ops (and stays silent) when unchanged. */
  #configFingerprint: string;
  #guardrails = new Map<string, TargetGuardrailState>();
  #guardrailsLoaded = false;
  #guardrailsDirty = false;
  /** Targets reset by `recordHumanActivity` before the initial state-file hydration. */
  #pendingHumanResets = new Set<string>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = false;
  /** Awaitable current cycle — same M1 shutdown-drain shape as CommentPoller. */
  #inFlight: Promise<void> = Promise.resolve();

  constructor(deps: BotSchedulerDeps, opts?: BotSchedulerOptions) {
    this.#deps = deps;
    this.#tickMs = opts?.tickMs ?? DEFAULT_TICK_MS;
    this.#maxConsecutiveUnattendedWakes = normalizeLimit(
      opts?.guardrails?.maxConsecutiveUnattendedWakes,
      DEFAULT_MAX_CONSECUTIVE_UNATTENDED_WAKES,
    );
    this.#maxFiresPerHour = normalizeLimit(
      opts?.guardrails?.maxFiresPerHour,
      DEFAULT_MAX_FIRES_PER_HOUR,
    );
    this.#rateWindowMs =
      opts?.guardrails?.rateWindowMs && opts.guardrails.rateWindowMs > 0
        ? opts.guardrails.rateWindowMs
        : DEFAULT_RATE_WINDOW_MS;
    this.#statePath = path.join(deps.botDir, "schedule-state.json");
    this.#wakesDir = path.join(deps.botDir, "wakes");
    this.#defaultChatId = deps.defaultChatId;
    this.#configFingerprint = fingerprintConfig(deps.schedules, deps.defaultChatId);
    this.#applyCronConfig(deps.schedules);
  }

  /** (Re)build the parsed cron entry list from a config slice. */
  #applyCronConfig(schedules: BotScheduleConfig[]): void {
    const next: Array<{ key: string; entry: BotScheduleConfig; spec: CronSpec }> = [];
    for (const [i, entry] of schedules.entries()) {
      if (entry.enabled === false) continue;
      try {
        next.push({ key: cronEntryKey(i, entry), entry, spec: parseCron(entry.cron) });
      } catch (err) {
        this.#log(`schedule entry ${i} skipped (bad cron "${entry.cron}"): ${String(err)}`);
      }
    }
    this.#cron = next;
  }

  #log(line: string): void {
    (this.#deps.log ?? ((s: string) => console.log(`[schedule] ${s}`)))(
      `bot "${this.#deps.botId}": ${line}`,
    );
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  /** Number of active cron entries (post-parse). Exposed for startup logging. */
  get cronCount(): number {
    return this.#cron.length;
  }

  /**
   * Notify the scheduler that a human sent a message in `(chatId, threadId?)`.
   * Resets the consecutive-unattended one-shot counter and lifts any
   * `unattended_loop` circuit-breaker pause for that target (and chat-level
   * target when `threadId` is provided). Synchronous so inbound message
   * handlers can invoke it without awaiting I/O.
   */
  recordHumanActivity(chatId: string, threadId?: string): void {
    const trimmedChat = chatId.trim();
    if (!trimmedChat) return;
    const keys = [guardrailTargetKey(trimmedChat, threadId)];
    if (threadId?.trim()) {
      keys.push(guardrailTargetKey(trimmedChat));
    }
    let changed = false;
    for (const key of keys) {
      if (this.#resetUnattendedForKey(key)) {
        changed = true;
      }
      if (!this.#guardrailsLoaded) {
        this.#pendingHumanResets.add(key);
      }
    }
    if (changed) {
      this.#guardrailsDirty = true;
    }
  }

  /**
   * Cancel pending one-shot wakes bound to a closed topic under this bot's
   * `wakes/` directory. Convenience wrapper around {@link cancelWakesForThread}.
   */
  async cancelWakesForThread(threadId: string): Promise<string[]> {
    return cancelWakesForThread(this.#wakesDir, threadId);
  }

  /** Snapshot current in-memory guardrail state for `(chatId, threadId?)`. */
  getGuardrailState(chatId: string, threadId?: string): TargetGuardrailState | undefined {
    const entry = this.#guardrails.get(guardrailTargetKey(chatId, threadId));
    return entry ? cloneGuardrailState(entry) : undefined;
  }

  #resetUnattendedForKey(key: string): boolean {
    const existing = this.#guardrails.get(key);
    if (!existing) return false;
    let changed = false;
    if (existing.consecutive_unattended_oneshots !== 0) {
      existing.consecutive_unattended_oneshots = 0;
      changed = true;
    }
    if (existing.paused_reason === "unattended_loop") {
      delete existing.paused_reason;
      delete existing.paused_at;
      delete existing.pause_notified;
      changed = true;
    }
    return changed;
  }

  #hydrateGuardrails(state: ScheduleStateFile): void {
    if (this.#guardrailsLoaded) return;
    if (state.guardrails && typeof state.guardrails === "object") {
      for (const [key, raw] of Object.entries(state.guardrails)) {
        if (!raw || typeof raw !== "object") continue;
        const fires = Array.isArray(raw.recent_fires_ms)
          ? raw.recent_fires_ms.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
          : [];
        const consecutive =
          typeof raw.consecutive_unattended_oneshots === "number" &&
          Number.isFinite(raw.consecutive_unattended_oneshots) &&
          raw.consecutive_unattended_oneshots >= 0
            ? Math.floor(raw.consecutive_unattended_oneshots)
            : 0;
        this.#guardrails.set(key, {
          recent_fires_ms: fires,
          consecutive_unattended_oneshots: consecutive,
          ...(raw.paused_reason === "unattended_loop" || raw.paused_reason === "rate_limit"
            ? { paused_reason: raw.paused_reason }
            : {}),
          ...(typeof raw.paused_at === "string" ? { paused_at: raw.paused_at } : {}),
          ...(raw.pause_notified === true ? { pause_notified: true } : {}),
        });
      }
    }
    this.#guardrailsLoaded = true;
    for (const key of this.#pendingHumanResets) {
      if (this.#resetUnattendedForKey(key)) {
        this.#guardrailsDirty = true;
      }
    }
    this.#pendingHumanResets.clear();
  }

  #getOrCreateGuardrail(key: string): TargetGuardrailState {
    let entry = this.#guardrails.get(key);
    if (!entry) {
      entry = { recent_fires_ms: [], consecutive_unattended_oneshots: 0 };
      this.#guardrails.set(key, entry);
    }
    return entry;
  }

  #pruneGuardrailWindow(entry: TargetGuardrailState, nowMs: number): void {
    const cutoff = nowMs - this.#rateWindowMs;
    const kept = entry.recent_fires_ms.filter((ts) => ts > cutoff && ts <= nowMs + 60_000);
    if (kept.length !== entry.recent_fires_ms.length) {
      entry.recent_fires_ms = kept;
      this.#guardrailsDirty = true;
    }
    // Auto-lift rate_limit pause once the rolling window drops below the cap.
    if (
      entry.paused_reason === "rate_limit" &&
      (this.#maxFiresPerHour === 0 || entry.recent_fires_ms.length < this.#maxFiresPerHour)
    ) {
      delete entry.paused_reason;
      delete entry.paused_at;
      delete entry.pause_notified;
      this.#guardrailsDirty = true;
    }
  }

  #serializeGuardrails(nowMs: number): Record<string, TargetGuardrailState> | undefined {
    const out: Record<string, TargetGuardrailState> = {};
    for (const [key, entry] of this.#guardrails.entries()) {
      this.#pruneGuardrailWindow(entry, nowMs);
      if (
        entry.recent_fires_ms.length === 0 &&
        entry.consecutive_unattended_oneshots === 0 &&
        !entry.paused_reason
      ) {
        this.#guardrails.delete(key);
        continue;
      }
      out[key] = cloneGuardrailState(entry);
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  async #checkCircuitBreaker(opts: {
    chatId: string;
    threadId?: string;
    source: "cron" | "oneshot";
    silentTriage?: boolean;
    now: Date;
    label: string;
  }): Promise<boolean> {
    const key = guardrailTargetKey(opts.chatId, opts.threadId);
    const entry = this.#getOrCreateGuardrail(key);
    this.#pruneGuardrailWindow(entry, opts.now.getTime());

    let tripReason: CircuitBreakerReason | undefined;
    if (
      opts.source === "oneshot" &&
      !opts.silentTriage &&
      this.#maxConsecutiveUnattendedWakes > 0 &&
      entry.consecutive_unattended_oneshots >= this.#maxConsecutiveUnattendedWakes
    ) {
      tripReason = "unattended_loop";
    } else if (
      this.#maxFiresPerHour > 0 &&
      entry.recent_fires_ms.length >= this.#maxFiresPerHour
    ) {
      tripReason = "rate_limit";
    }

    if (!tripReason) return true;

    const alreadyPausedSameReason = entry.paused_reason === tripReason;
    const alreadyNotified = alreadyPausedSameReason && entry.pause_notified === true;
    if (alreadyPausedSameReason && alreadyNotified) {
      // Already paused and logged/notified for this reason — avoid 30s disk/log spam.
      return false;
    }

    entry.paused_reason = tripReason;
    if (!alreadyPausedSameReason || !entry.paused_at) {
      entry.paused_at = opts.now.toISOString();
    }
    entry.pause_notified = true;
    this.#guardrailsDirty = true;

    const scopeLabel = opts.threadId ? `chat=${opts.chatId} thread=${opts.threadId}` : `chat=${opts.chatId}`;
    this.#log(
      `circuit breaker PAUSED ${opts.source} "${opts.label}" for ${scopeLabel} ` +
        `(reason=${tripReason}, consecutiveUnattended=${entry.consecutive_unattended_oneshots}/${this.#maxConsecutiveUnattendedWakes}, ` +
        `firesInWindow=${entry.recent_fires_ms.length}/${this.#maxFiresPerHour})`,
    );

    if (this.#deps.onCircuitBreakerPause) {
      const noticeText =
        tripReason === "unattended_loop"
          ? opts.threadId
            ? `⚠️ 已自动暂停该话题的连续定时唤醒（已连续无人响应触发 ${entry.consecutive_unattended_oneshots} 次，超过上限 ${this.#maxConsecutiveUnattendedWakes} 次）。回复任意消息后将自动恢复。`
            : `⚠️ 已自动暂停本群的连续定时唤醒（已连续无人响应触发 ${entry.consecutive_unattended_oneshots} 次，超过上限 ${this.#maxConsecutiveUnattendedWakes} 次）。在群内发送任意消息后将自动恢复。`
          : `⚠️ 已自动暂停高频自动唤醒（近 1 小时内已触发 ${entry.recent_fires_ms.length} 次，达到上限 ${this.#maxFiresPerHour} 次）。待窗口冷却后自动恢复，请核查定时配置是否存在自激循环。`;
      const event: CircuitBreakerPauseEvent = {
        botId: this.#deps.botId,
        chatId: opts.chatId,
        ...(opts.threadId ? { threadId: opts.threadId } : {}),
        source: opts.source,
        reason: tripReason,
        firesInWindow: entry.recent_fires_ms.length,
        consecutiveUnattended: entry.consecutive_unattended_oneshots,
        maxFiresPerHour: this.#maxFiresPerHour,
        maxConsecutiveUnattendedWakes: this.#maxConsecutiveUnattendedWakes,
        pausedAt: entry.paused_at,
        noticeText,
      };
      try {
        await this.#deps.onCircuitBreakerPause(event);
      } catch (err) {
        this.#log(`onCircuitBreakerPause callback failed: ${String(err)}`);
      }
    }

    return false;
  }

  #recordSuccessfulFire(opts: {
    chatId: string;
    threadId?: string;
    source: "cron" | "oneshot";
    silentTriage?: boolean;
    now: Date;
  }): void {
    const key = guardrailTargetKey(opts.chatId, opts.threadId);
    const entry = this.#getOrCreateGuardrail(key);
    this.#pruneGuardrailWindow(entry, opts.now.getTime());
    entry.recent_fires_ms.push(opts.now.getTime());
    if (opts.source === "oneshot" && !opts.silentTriage) {
      entry.consecutive_unattended_oneshots += 1;
    }
    this.#guardrailsDirty = true;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#timer = setInterval(() => {
      this.#inFlight = this.#inFlight.then(() => this.#tick()).catch(() => undefined);
    }, this.#tickMs);
    this.#timer.unref?.();
    // First tick soon after boot (not immediately: give the WS a moment to
    // connect so the mirror post has a live channel).
    setTimeout(() => {
      this.#inFlight = this.#inFlight.then(() => this.#tick()).catch(() => undefined);
    }, 5_000).unref?.();
  }

  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#inFlight;
  }

  /**
   * Run exactly one tick, regardless of running state. Test seam + manual
   * ops poke — production cadence always goes through start()'s interval.
   */
  async tickOnce(): Promise<void> {
    const wasRunning = this.#running;
    this.#running = true;
    try {
      await this.#tick();
    } finally {
      this.#running = wasRunning;
    }
  }

  // -- state file ------------------------------------------------------------

  async #readState(): Promise<ScheduleStateFile> {
    try {
      const raw = await readFile(this.#statePath, "utf8");
      const parsed = JSON.parse(raw) as ScheduleStateFile;
      if (parsed && parsed.version === 1 && parsed.cron && typeof parsed.cron === "object") {
        return parsed;
      }
    } catch {
      /* first run / unreadable → fresh state */
    }
    return { version: 1, cron: {} };
  }

  async #writeState(state: ScheduleStateFile): Promise<void> {
    await mkdir(path.dirname(this.#statePath), { recursive: true });
    const tmp = `${this.#statePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
    await rename(tmp, this.#statePath);
  }

  // -- tick ------------------------------------------------------------------

  async #tick(): Promise<void> {
    if (!this.#running) return;
    try {
      await this.#maybeReloadConfig();
    } catch (err) {
      this.#log(`config reload failed (keeping current schedules): ${String(err)}`);
    }
    const now = this.#now();
    const state = await this.#readState();
    this.#hydrateGuardrails(state);
    let stateDirty = false;
    try {
      stateDirty = (await this.#tickCron(state, now)) || stateDirty;
    } catch (err) {
      this.#log(`cron tick failed (next tick retries): ${String(err)}`);
    }
    try {
      await this.#tickOneShots(now);
    } catch (err) {
      this.#log(`one-shot tick failed (next tick retries): ${String(err)}`);
    }
    if (stateDirty || this.#guardrailsDirty) {
      const serialized = this.#serializeGuardrails(now.getTime());
      if (serialized) state.guardrails = serialized;
      else delete state.guardrails;
      try {
        await this.#writeState(state);
        this.#guardrailsDirty = false;
      } catch (err) {
        this.#log(`schedule state write failed (next tick retries): ${String(err)}`);
      }
    }
  }

  /** Hot-reload: apply a changed yaml schedules slice mid-flight (docs/schedule.md). */
  async #maybeReloadConfig(): Promise<void> {
    if (!this.#deps.reloadConfig) return;
    const next = await this.#deps.reloadConfig();
    if (!next) return; // unchanged or unreadable — keep current
    const fingerprint = fingerprintConfig(next.schedules, next.schedule_chat_id);
    if (fingerprint === this.#configFingerprint) return;
    this.#configFingerprint = fingerprint;
    this.#defaultChatId = next.schedule_chat_id;
    this.#applyCronConfig(next.schedules);
    this.#log(
      `schedules hot-reloaded from yaml: ${this.#cron.length} active cron entr${this.#cron.length === 1 ? "y" : "ies"} (no restart needed)`,
    );
  }

  async #tickCron(state: ScheduleStateFile, now: Date): Promise<boolean> {
    if (this.#cron.length === 0) return false;
    let dirty = false;

    for (const { key, entry, spec } of this.#cron) {
      const persisted = state.cron[key]?.next_fire_at;
      let nextFireAt = persisted ? new Date(persisted) : undefined;
      if (!nextFireAt || Number.isNaN(nextFireAt.getTime())) {
        // First boot for this entry: schedule forward from now, never backfire.
        const next = nextFireAfter(spec, now);
        if (!next) {
          this.#log(`cron "${entry.cron}" has no future occurrence — entry idle`);
          continue;
        }
        state.cron[key] = { next_fire_at: next.toISOString() };
        dirty = true;
        continue;
      }

      const grace = entry.misfire_grace_minutes ?? DEFAULT_MISFIRE_GRACE_MINUTES;
      const decision = decideCronDue(nextFireAt, now, grace);
      if (decision.kind === "not_due") continue;

      const advance = nextFireAfter(spec, now);
      if (decision.kind === "misfire_skip") {
        this.#log(
          `cron "${entry.cron}" missed by ${decision.overdueMinutes.toFixed(1)}min ` +
            `(> grace ${grace}min) — skipped, next at ${advance?.toISOString() ?? "never"}`,
        );
      } else {
        const chatId = entry.chat_id ?? this.#defaultChatId;
        if (!chatId) {
          this.#log(`cron "${entry.cron}" due but no chat_id/schedule_chat_id — skipped`);
        } else {
          const allowed = await this.#checkCircuitBreaker({
            chatId,
            source: "cron",
            now,
            label: entry.note ?? entry.cron,
          });
          if (allowed) {
            const ok = await this.#deps.fire({
              prompt: entry.prompt,
              note: entry.note,
              chatId,
              source: "cron",
              id: key,
              occurrence: nextFireAt.toISOString(),
            });
            if (ok) {
              this.#recordSuccessfulFire({ chatId, source: "cron", now });
            }
            this.#log(
              `cron "${entry.cron}" fired (${entry.note ?? "no note"}): ` +
                (ok ? "dispatched" : "mirror/dispatch failed — advancing anyway"),
            );
            const cur = state.cron[key];
            if (cur) cur.last_fired_at = now.toISOString();
          }
        }
      }
      state.cron[key] = {
        ...(state.cron[key] ?? {}),
        next_fire_at: advance ? advance.toISOString() : new Date(8640000000000000).toISOString(),
      };
      dirty = true;
    }

    // Drop persisted state for entries no longer in the config.
    for (const key of Object.keys(state.cron)) {
      if (!this.#cron.some((c) => c.key === key)) {
        delete state.cron[key];
        dirty = true;
      }
    }

    return dirty;
  }

  async #tickOneShots(now: Date): Promise<void> {
    let files: string[];
    try {
      files = (await readdir(this.#wakesDir)).filter((f) => f.endsWith(".json"));
    } catch {
      return; // wakes/ doesn't exist yet — nothing queued
    }
    if (files.length === 0) return;

    for (const file of files.sort()) {
      const full = path.join(this.#wakesDir, file);
      let wake: OneShotWake;
      try {
        wake = JSON.parse(await readFile(full, "utf8")) as OneShotWake;
      } catch (err) {
        this.#log(`wake file ${file} unreadable — removing: ${String(err)}`);
        await unlink(full).catch(() => undefined);
        continue;
      }
      if (!wake || typeof wake.at !== "string" || typeof wake.prompt !== "string") {
        this.#log(`wake file ${file} malformed (need {at, prompt}) — removing`);
        await unlink(full).catch(() => undefined);
        continue;
      }

      const decision = decideOneShotDue(wake, now);
      if (decision.kind === "not_due") continue;
      if (decision.kind === "expired") {
        this.#log(`wake ${file} expired (at=${wake.at}) — dropped without firing`);
        await unlink(full).catch(() => undefined);
        continue;
      }

      const chatId = wake.chat_id ?? this.#defaultChatId;
      if (!chatId) {
        this.#log(`wake ${file} due but no chat_id/schedule_chat_id — dropped`);
        await unlink(full).catch(() => undefined);
        continue;
      }
      const wakeThreadId =
        typeof wake.thread_id === "string" && wake.thread_id.trim()
          ? wake.thread_id.trim()
          : undefined;
      const anchorMessageId =
        typeof wake.anchor_message_id === "string" && wake.anchor_message_id.trim()
          ? wake.anchor_message_id.trim()
          : undefined;
      const displayText =
        typeof wake.display_text === "string" && wake.display_text.trim()
          ? wake.display_text.trim()
          : undefined;
      const silentTriage = wake.silent_triage === true;
      const breakerThreadId = wakeThreadId ?? anchorMessageId;

      const allowed = await this.#checkCircuitBreaker({
        chatId,
        threadId: breakerThreadId,
        source: "oneshot",
        silentTriage,
        now,
        label: wake.note ?? file,
      });
      if (!allowed) {
        // Keep queued while paused so human activity or window cooldown can
        // resume it (or `expire_after` can naturally drop stale wakes).
        continue;
      }

      const ok = await this.#deps.fire({
        prompt: wake.prompt,
        note: wake.note,
        chatId,
        ...(wakeThreadId ? { threadId: wakeThreadId } : {}),
        source: "oneshot",
        id: file,
        occurrence: wake.at,
        ...(anchorMessageId ? { anchorMessageId } : {}),
        ...(displayText ? { displayText } : {}),
        ...(silentTriage ? { silentTriage: true } : {}),
      });
      if (ok) {
        this.#recordSuccessfulFire({
          chatId,
          threadId: breakerThreadId,
          source: "oneshot",
          silentTriage,
          now,
        });
        await unlink(full).catch(() => undefined);
        this.#log(`wake ${file} fired (${wake.note ?? "no note"})`);
      } else {
        // Keep the file — the next tick retries (mirror send may have hit a
        // transient Feishu failure). expire_after still bounds total retries.
        this.#log(`wake ${file} fire failed — kept for retry`);
      }
    }
  }
}
