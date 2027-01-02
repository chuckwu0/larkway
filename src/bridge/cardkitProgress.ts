import type { AgentStreamEvent } from "../agent/runner.js";
import {
  deriveCardKitUuid,
  type CardKitCreateTimings,
  type OutboundCardKitClient,
} from "../lark/channelCardKitClient.js";
import {
  buildCardKitAnswerElement,
  buildCardKitFinalCard,
  buildCardKitFinalCardWithOverflow,
  buildCardKitFinalMarkdown,
  buildCardKitInitialCard,
  buildCotPanelElement,
  CARDKIT_FOOTER_ELEMENT_ID,
  CARDKIT_FINAL_ELEMENT_ID,
  CARDKIT_COT_PANEL_ELEMENT_ID,
  CARDKIT_COT_INNER_ELEMENT_ID,
  type BuildCardKitFinalCardOpts,
} from "../lark/cardkitSurface.js";

const DEFAULT_PATCH_INTERVAL_MS = 250;
/**
 * Soft budget: below this many progress patches, cadence is patchIntervalMs.
 * At/above it, patches keep flowing (A6 perf plan — a long task's card must
 * not freeze mid-stream) but back off along BACKOFF_LADDER_MS so a very long
 * turn doesn't hammer Feishu at the normal cadence forever.
 */
const DEFAULT_MAX_PROGRESS_UPDATES = 240;
/**
 * How long a failed finalize may spend patching up the card it could not
 * rebuild before it rejects (the caller then posts a fallback card).
 */
const FINAL_FAILURE_SALVAGE_BUDGET_MS = 5_000;
/** Footer left on a card whose final rebuild failed (see salvageAfterFinalFailure). */
export const CARDKIT_FINAL_FAILURE_FOOTER = "⚠️ 本卡未能正常收尾;如下方另有回复卡片,以那张为准。";
/** A6: patch-interval backoff ladder once the soft budget is exceeded, capped at the last entry. */
const BACKOFF_LADDER_MS = [250, 1_000, 2_000, 5_000];

/**
 * COT-in-card (方案 B): hard cap on reasoning-panel text to keep the card small.
 * NOTE (accepted nit): the COT patch channel reuses patchIntervalMs but is NOT
 * on the answer's A6 soft-budget/backoff ladder. That's fine here — this
 * char budget bounds total panel writes far below where backoff would matter.
 */
const COT_PANEL_BUDGET_CHARS = 4_000;
/** Detailed-tier tool arg / result caps inside the panel. */
const COT_TOOL_ARGS_MAX = 200;
const COT_TOOL_RESULT_MAX = 1_200;

export interface CardKitLiveMetrics {
  firstVisibleReplyAt?: string;
  answerDeltaCount: number;
  answerSnapshotCount: number;
  firstAnswerAt: string | null;
  lastAnswerAt: string | null;
  visibleAnswerLength: number;
  toolUseCount: number;
  lastToolUseAt: string | null;
  statusPatchCount: number;
  lastStatusPatchAt: string | null;
  progressUpdateCount: number;
  lastProgressPatchAt: string | null;
  lastPatchError: string | null;
}

export interface CardKitProgressHandle {
  cardId: string;
  messageId: string;
  idempotencyKey: string;
  sequence: number;
  answerText: string;
  liveMetrics: CardKitLiveMetrics;
  /** WP-0: create round trips, when the client reports them (see createCardReply). */
  readonly createTimings?: CardKitCreateTimings;
  /**
   * WP-0: wall time (ms) of every sequenced CardKit call this handle made, in
   * completion order, failed calls included — the per-call API span the perf
   * sample summarises for the post-runner tail.
   */
  readonly callDurationsMs?: readonly number[];
  handle(event: AgentStreamEvent): void;
  drain(): Promise<void>;
  finalize(opts: BuildCardKitFinalCardOpts): Promise<{ overflowText?: string } | void>;
  close(): void;
  /** COT-in-card: mark this turn errored so the panel's settled title reflects it. */
  markCotError(): void;
  /**
   * BL-48 分级处置 stage 1: the runner has been silent past the idle threshold
   * but is NOT being killed yet. Replaces the status line so a suspect turn
   * stops looking byte-identical to a healthy one — without this the user just
   * sees 努力回答中 for the whole grace and cannot tell working from dead.
   */
  markIdleWaiting(
    silentMs: number,
    opts?: {
      hasBubble?: boolean;
      toolInFlight?: boolean;
      toolName?: string;
      processSummary?: string;
      stallReason?: "server" | "stalled";
    },
  ): void;
  /** Silence ended — restore the normal progress status line. */
  clearIdleWaiting(): void;
  /**
   * Optional runtime footer notice (e.g. subagent liveness heartbeat or
   * pending steer waiting indicator). Rendered in the streaming footer only
   * and discarded automatically on finalize.
   */
  setRuntimeNotice?(text: string | undefined): void;
}

export interface CreateCardKitProgressHandleOpts {
  cardKitClient: OutboundCardKitClient;
  replyToMessageId: string;
  replyInThread: boolean;
  facts: {
    botId: string;
    threadId: string;
    triggerMessageId: string;
  };
  initialStatusText?: string;
  /**
   * Optional suffix appended to the normal progress status line (both initial
   * and after tool_use / idle recovery), e.g. ` · ⚡ 思考深度: xhigh（话题锁定）`
   * when a thread overrides the bot's default effort. Absent/empty = unchanged.
   */
  statusSuffix?: string;
  patchIntervalMs?: number;
  /** Soft budget before patch cadence backs off (A6) — no longer a hard stop. */
  maxProgressUpdates?: number;
  /**
   * COT-in-card (方案 B): when present (cotSurface="card" && cot!="off"), the
   * handle lazily inserts a collapsible reasoning panel on the FIRST thinking/
   * tool event and streams reasoning + tool activity into it. Absent = no
   * panel (the bubble path or cot="off"). `detail` mirrors bot config: brief =
   * tool name only, detailed = + truncated args + truncated result.
   */
  cot?: { detail: "brief" | "detailed" };
  /** Fired once when the panel element is first created — persists the id for resume. */
  onCotPanelCreated?: (elementId: string) => void;
  onSequenceCommitted?: (sequence: number) => Promise<void>;
  onLiveMetricsChanged?: (metrics: CardKitLiveMetrics & { sequence: number }) => void;
  /** @default FINAL_FAILURE_SALVAGE_BUDGET_MS (5s). Test seam. */
  finalFailureSalvageBudgetMs?: number;
}

function idempotencyKey(facts: CreateCardKitProgressHandleOpts["facts"]): string {
  return deriveCardKitUuid(
    ["reply", facts.botId, facts.threadId, facts.triggerMessageId].join("\0"),
  );
}

function sequenceUuid(cardId: string, role: string, sequence: number): string {
  return deriveCardKitUuid([cardId, role, String(sequence)].join("\0"));
}

function isMissingCardKitElementError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const message = err.message.toLowerCase();
  return (
    message.includes("element") &&
    (message.includes("not found") ||
      message.includes("not exist") ||
      message.includes("不存在"))
  );
}

function initialLiveMetrics(): CardKitLiveMetrics {
  return {
    answerDeltaCount: 0,
    answerSnapshotCount: 0,
    firstAnswerAt: null,
    lastAnswerAt: null,
    visibleAnswerLength: 0,
    toolUseCount: 0,
    lastToolUseAt: null,
    statusPatchCount: 0,
    lastStatusPatchAt: null,
    progressUpdateCount: 0,
    lastProgressPatchAt: null,
    lastPatchError: null,
  };
}

function summarizeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, " ").trim().slice(0, 240) || "unknown error";
}

function toolStatusText(toolUseCount: number, statusSuffix = ""): string {
  const base = toolUseCount > 0
    ? `努力回答中... · 已用 ${toolUseCount} 个工具`
    : "努力回答中...";
  return statusSuffix ? `${base}${statusSuffix}` : base;
}

/** Human-readable silence, seconds under two minutes so short waits aren't rounded up. */
export function formatSilence(silentMs: number): string {
  const seconds = Math.round(silentMs / 1000);
  return seconds < 120 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

/**
 * BL-48 stage-1 status line. Says what is true — the model has produced nothing
 * for a while and we are still waiting — instead of the unchanged 努力回答中,
 * which during a stall is indistinguishable from healthy progress.
 *
 * BL-48 修订: now that a silent turn is NOT killed by default, this line is the
 * whole interface for a stall, so it also names the way out.
 *
 * `/stop` is always named because it always works. The platform's ⏹ (on the
 * in-progress 思考气泡; clicking it sends `@bot /stop`, which BL-42 intercepts)
 * is named only when this turn actually HAS a LIVE bubble — the caller passes
 * that in (`cotPublisher?.bubbleRef !== undefined`), because only it knows.
 * A `cotSurface: "card"` bot folds reasoning into the card, a `cot: "off"` bot
 * renders nothing, and a bubble create can fail; in all three there is no ⏹ to
 * point at (independent review 2026-07-28).
 */
function idleWaitingStatusText(
  silentMs: number,
  toolUseCount: number,
  hasBubble: boolean,
  toolInFlight: boolean,
  toolName?: string,
  processSummary?: string,
  stallReason?: "server" | "stalled",
): string {
  // A running tool is silent BY CONSTRUCTION — a 20-minute build emits nothing
  // between its tool_use and tool_result. Saying "模型没有输出" there reads as a
  // hang for something entirely healthy (independent review, round 5), so the
  // in-flight case gets its own honest wording — enriched with the current tool
  // name and sanitized active child process (if known) so operators can tell a
  // healthy build from a wedged command at a glance.
  const trimmedProc = processSummary?.trim() ?? "";
  let base: string;
  if (stallReason === "server" && trimmedProc) {
    base = `⚠️ 回答已生成，但被未脱离的预览进程（${trimmedProc}）拖住退出`;
  } else if (stallReason === "stalled" && trimmedProc) {
    base = `⚠️ 回答已生成，但被挂起的后台进程（${trimmedProc}）拖住退出`;
  } else if (toolInFlight) {
    const toolParts = [toolName?.trim(), trimmedProc].filter((s): s is string => Boolean(s));
    const toolDetail = toolParts.length > 0 ? `（${toolParts.join(" · ")}）` : "";
    base = `🔧 工具已运行 ${formatSilence(silentMs)}${toolDetail},仍在等待返回...`;
  } else {
    const modelDetail = trimmedProc ? `（后台进程：${trimmedProc}）` : "";
    base = `⏳ 模型已 ${formatSilence(silentMs)} 没有输出${modelDetail},仍在等待...`;
  }
  const tools = toolUseCount > 0 ? ` · 已用 ${toolUseCount} 个工具` : "";
  const stop = hasBubble ? "想停可点思考气泡的 ⏹ 或发 /stop" : "想停发 /stop";
  return `${base}${tools} · ${stop}`;
}

function clip(value: unknown, max: number): string {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Brief-tier tool title for the panel: the tool NAME only — never the command
 * args. Fixes the bubble version's leak of full command parameters at the
 * brief tier (方案 B spec item 3).
 */
function cotBriefToolTitle(name: string): string {
  return String(name ?? "tool");
}

/**
 * Best-effort text of a tool_result for the detailed tier — larkway's
 * tool_result event carries only `raw` (a claude `user` message). Any miss
 * returns "" and the caller renders no result line.
 */
function cotExtractToolResultText(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) return "";
  const message = (raw as Record<string, unknown>)["message"];
  if (typeof message !== "object" || message === null) return "";
  const content = (message as Record<string, unknown>)["content"];
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) continue;
    const block = item as Record<string, unknown>;
    if (block["type"] !== "tool_result") continue;
    const inner = block["content"];
    if (typeof inner === "string") parts.push(inner);
    else if (Array.isArray(inner)) {
      for (const piece of inner) {
        if (typeof piece === "object" && piece !== null) {
          const text = (piece as Record<string, unknown>)["text"];
          if (typeof text === "string") parts.push(text);
        }
      }
    }
  }
  return parts.join("\n").trim();
}

class LiveCardKitProgressHandle implements CardKitProgressHandle {
  readonly cardId: string;
  readonly messageId: string;
  readonly idempotencyKey: string;

  private readonly cardKitClient: OutboundCardKitClient;
  private readonly patchIntervalMs: number;
  private readonly maxProgressUpdates: number;
  private readonly onSequenceCommitted?: (sequence: number) => Promise<void>;
  private readonly onLiveMetricsChanged?: (
    metrics: CardKitLiveMetrics & { sequence: number },
  ) => void;
  private readonly finalFailureSalvageBudgetMs: number;
  private answerBuffer = "";
  private progressBuffer = "";
  private runtimeNotice: string | undefined;
  private lastIdleWaitingText: string | undefined;
  /**
   * WP-4: the answer text the card is known to show — what the last successful
   * createElements / streamElementContent carried. A patch whose buffer still
   * equals it would re-send identical content, so it is skipped. Reset to ""
   * after a failed call, for the same reason as lastCommittedStatus.
   */
  private lastCommittedAnswer = "";
  private pendingPatch: ReturnType<typeof setTimeout> | null = null;
  /**
   * Tail of the serial CardKit chain. Sequence numbers must reach CardKit in
   * order, so there is never more than one call in flight.
   */
  private inFlight: Promise<void> = Promise.resolve();
  /**
   * WP-4 latest-wins: whether a not-yet-started node sits on the chain for the
   * answer / footer status / COT panel. While one is queued, a new update only
   * changes the state that node reads when it starts (answerBuffer, statusText,
   * cotBuffer) instead of appending another call behind a slow one.
   */
  private answerQueued = false;
  private statusQueued = false;
  private cotQueued = false;
  /** WP-4: footer text the latest status update asked for / the card shows. */
  private statusText: string;
  private readonly statusSuffix: string;
  /**
   * undefined after a failed update: CardKit may or may not have applied it
   * (e.g. the call landed but onSequenceCommitted threw), so the next status
   * is sent even if it matches the text from before the failure.
   */
  private lastCommittedStatus: string | undefined;
  private closed = false;
  private answerElementCreated = false;
  private immediatePatchStarted = false;
  private metrics: CardKitLiveMetrics = initialLiveMetrics();
  sequence = 0;
  readonly createTimings?: CardKitCreateTimings;
  readonly callDurationsMs: number[] = [];

  // COT-in-card (方案 B) state. All no-ops when cotDetail is undefined.
  private readonly cotDetail?: "brief" | "detailed";
  private readonly onCotPanelCreated?: (elementId: string) => void;
  private cotBuffer = "";
  /** WP-4: panel text the card is known to show (same role as lastCommittedAnswer). */
  private lastCommittedCot = "";
  private cotTruncated = false;
  private cotPanelCreated = false;
  private cotPendingPatch: ReturnType<typeof setTimeout> | null = null;
  private cotSawThinkingDelta = false;
  private cotToolIndex = 0;
  private readonly cotPendingTools: string[] = [];
  private cotErrored = false;
  /** BL-48: status line currently shows the stage-1 waiting notice. */
  private idleWaiting = false;
  // Panel formatting state: keep a tool line and following reasoning on
  // separate lines, and collapse consecutive same-name tool calls into a count.
  private cotAfterTool = false;
  private cotLastToolName: string | undefined;
  private cotLastToolCount = 0;
  private cotLastToolLineStart = -1;

  constructor(opts: {
    cardKitClient: OutboundCardKitClient;
    cardId: string;
    messageId: string;
    idempotencyKey: string;
    patchIntervalMs: number;
    maxProgressUpdates: number;
    /** Footer the card was created with. */
    initialStatusText: string;
    statusSuffix?: string;
    cot?: { detail: "brief" | "detailed" };
    onCotPanelCreated?: (elementId: string) => void;
    onSequenceCommitted?: (sequence: number) => Promise<void>;
    onLiveMetricsChanged?: (metrics: CardKitLiveMetrics & { sequence: number }) => void;
    createTimings?: CardKitCreateTimings;
    finalFailureSalvageBudgetMs?: number;
  }) {
    this.cardKitClient = opts.cardKitClient;
    this.createTimings = opts.createTimings;
    this.cardId = opts.cardId;
    this.messageId = opts.messageId;
    this.idempotencyKey = opts.idempotencyKey;
    this.patchIntervalMs = opts.patchIntervalMs;
    this.maxProgressUpdates = opts.maxProgressUpdates;
    this.statusText = opts.initialStatusText;
    this.statusSuffix = opts.statusSuffix ?? "";
    this.lastCommittedStatus = opts.initialStatusText;
    this.cotDetail = opts.cot?.detail;
    this.onCotPanelCreated = opts.onCotPanelCreated;
    this.onSequenceCommitted = opts.onSequenceCommitted;
    this.onLiveMetricsChanged = opts.onLiveMetricsChanged;
    this.finalFailureSalvageBudgetMs = opts.finalFailureSalvageBudgetMs ?? FINAL_FAILURE_SALVAGE_BUDGET_MS;
  }

  get answerText(): string {
    return this.answerBuffer;
  }

  get liveMetrics(): CardKitLiveMetrics {
    return { ...this.metrics };
  }

  handle(event: AgentStreamEvent): void {
    if (this.closed) return;
    if (event.type === "progress_snapshot") {
      if (event.text === this.progressBuffer) return;
      this.progressBuffer = event.text;
      this.schedulePatch({ immediate: !this.immediatePatchStarted });
      return;
    }
    // COT-in-card panel (方案 B): reasoning + tool activity into the collapsible
    // panel, in parallel with the status/answer handling below. No-op unless
    // cotDetail is set. Best-effort — a panel error never touches the answer.
    if (this.cotDetail) this.handleCot(event);
    if (event.type === "tool_use") {
      this.recordToolUse();
      this.patchStatus(this.formatStatusLine(toolStatusText(this.metrics.toolUseCount, this.statusSuffix)));
      return;
    }
    if (event.type === "answer_delta") {
      this.answerBuffer += event.text;
      this.recordAnswerEvent("answer_delta");
      this.schedulePatch({ immediate: !this.immediatePatchStarted });
      return;
    }
    if (event.type === "answer_snapshot") {
      this.answerBuffer = event.text;
      this.recordAnswerEvent("answer_snapshot");
      this.schedulePatch({ immediate: !this.immediatePatchStarted });
    }
  }

  async drain(): Promise<void> {
    if (this.cotPendingPatch) {
      clearTimeout(this.cotPendingPatch);
      this.cotPendingPatch = null;
      await this.cotPatch();
    }
    if (this.pendingPatch) {
      clearTimeout(this.pendingPatch);
      this.pendingPatch = null;
      await this.patchProgress();
    }
    await this.inFlight;
  }

  async finalize(opts: BuildCardKitFinalCardOpts): Promise<{ overflowText?: string } | undefined> {
    // WP-4: stop taking work and wait only for the call already in flight.
    // Pending patch timers and queued nodes that have not started are dropped:
    // the final card below carries the final answer and reasoning panel (and no
    // footer), so they could only re-send what it replaces. They must not run
    // alongside it either — a lower sequence landing after updateCardEntity may
    // be rejected or overwrite the final card.
    this.close();
    await this.inFlight;
    // Embed the collapsed reasoning panel INTO the final card (updateCardEntity
    // rebuilds the whole card, so a separate PATCH would be clobbered).
    const finalOpts: BuildCardKitFinalCardOpts = { ...opts, cotPanel: this.cotPanelForFinalCard() };
    // WP-4: no createElements + streamElementContent of the final markdown
    // first, even when it differs from what streamed — the rebuilt card already
    // holds it in final_md. The cost is the typing animation for that final
    // replacement.
    const finalMarkdown = buildCardKitFinalMarkdown(opts);
    const built = buildCardKitFinalCardWithOverflow(finalOpts);
    try {
      await this.next((sequence) =>
        this.cardKitClient.updateCardEntity(this.cardId, built.card, {
          sequence,
          uuid: sequenceUuid(this.cardId, "final-card", sequence),
        }),
      );
    } catch (err) {
      await this.salvageAfterFinalFailure(finalMarkdown, opts.finalText);
      throw err;
    }
    this.answerBuffer = finalMarkdown;
    await this.next((sequence) =>
      this.cardKitClient.updateCardSettings(
        this.cardId,
        {
          config: {
            streaming_mode: false,
            summary: { content: opts.finalText.replace(/\s+/g, " ").trim().slice(0, 50) },
          },
        },
        {
          sequence,
          uuid: sequenceUuid(this.cardId, "settings", sequence),
        },
      ),
    );
    return built.overflowText ? { overflowText: built.overflowText } : undefined;
  }

  /**
   * The final rebuild failed, and the caller will post a fallback card. The
   * card left behind would otherwise keep 「努力回答中...」 and only the text
   * that last streamed (WP-4 no longer streams the final text ahead of the
   * rebuild; nothing ever reconciles a card whose turn got a visible fallback).
   * Best effort, bounded by FINAL_FAILURE_SALVAGE_BUDGET_MS, each step on its
   * own: stream the final text into it (the pre-WP-4 order, on this path
   * only), point its footer at the fallback, and stop its streaming state.
   * Calls still running when the budget ends finish in the background, so
   * their onSequenceCommitted can fire after the caller has already recorded
   * the fallback (the handler keeps that record terminal).
   */
  private async salvageAfterFinalFailure(finalMarkdown: string, finalText: string): Promise<void> {
    const step = async (label: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run();
      } catch (err) {
        console.warn(`[cardkit_progress] final-failure salvage: ${label} failed (continuing):`, err);
      }
    };
    const salvage = (async (): Promise<void> => {
      if (finalMarkdown && finalMarkdown !== this.lastCommittedAnswer) {
        await step("final text", async () => {
          if (!this.answerElementCreated) {
            await this.withAnswerElement(finalMarkdown);
          } else {
            await this.next((sequence) =>
              this.cardKitClient.streamElementContent(this.cardId, CARDKIT_FINAL_ELEMENT_ID, finalMarkdown, {
                sequence,
                uuid: sequenceUuid(this.cardId, "final-content", sequence),
              }),
            );
          }
          this.lastCommittedAnswer = finalMarkdown;
        });
      }
      await step("footer", () =>
        this.next((sequence) =>
          this.cardKitClient.updateElement(
            this.cardId,
            CARDKIT_FOOTER_ELEMENT_ID,
            { tag: "markdown", content: CARDKIT_FINAL_FAILURE_FOOTER, element_id: CARDKIT_FOOTER_ELEMENT_ID },
            { sequence, uuid: sequenceUuid(this.cardId, "status", sequence) },
          ),
        ),
      );
      await step("settings", () =>
        this.next((sequence) =>
          this.cardKitClient.updateCardSettings(
            this.cardId,
            { config: { streaming_mode: false, summary: { content: finalText.replace(/\s+/g, " ").trim().slice(0, 50) } } },
            { sequence, uuid: sequenceUuid(this.cardId, "settings", sequence) },
          ),
        ),
      );
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      salvage,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.finalFailureSalvageBudgetMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  close(): void {
    this.closed = true;
    if (this.pendingPatch) {
      clearTimeout(this.pendingPatch);
      this.pendingPatch = null;
    }
    if (this.cotPendingPatch) {
      clearTimeout(this.cotPendingPatch);
      this.cotPendingPatch = null;
    }
  }

  /** Mark the reasoning panel's turn as errored so its settled title reflects it. */
  markCotError(): void {
    this.cotErrored = true;
  }

  private formatStatusLine(base: string): string {
    const notice = this.runtimeNotice?.trim();
    return notice ? `${base}\n${notice}` : base;
  }

  markIdleWaiting(
    silentMs: number,
    opts?: {
      hasBubble?: boolean;
      toolInFlight?: boolean;
      toolName?: string;
      processSummary?: string;
      stallReason?: "server" | "stalled";
    },
  ): void {
    if (this.closed) return;
    this.idleWaiting = true;
    // `hasBubble` comes from the CALLER, which is the only place that knows
    // whether a bubble actually exists right now. Inferring it here from
    // `cotDetail === undefined` was wrong for `cot: "off"` (no panel AND no
    // bubble) and for a failed bubble create (independent review 2026-07-28).
    const baseText = idleWaitingStatusText(
      silentMs,
      this.metrics.toolUseCount,
      opts?.hasBubble === true,
      opts?.toolInFlight === true,
      opts?.toolName,
      opts?.processSummary,
      opts?.stallReason,
    );
    this.lastIdleWaitingText = baseText;
    this.patchStatus(this.formatStatusLine(baseText));
  }

  clearIdleWaiting(): void {
    if (this.closed || !this.idleWaiting) return;
    this.idleWaiting = false;
    this.lastIdleWaitingText = undefined;
    // Back to the normal line. Repatched explicitly because the answer path
    // patches the ANSWER element, not the footer — without this a turn that
    // resumes with pure token output would keep showing 仍在等待 to the end.
    this.patchStatus(this.formatStatusLine(toolStatusText(this.metrics.toolUseCount, this.statusSuffix)));
  }

  setRuntimeNotice(text: string | undefined): void {
    if (this.closed) return;
    const normalized = text?.trim() || undefined;
    if (normalized === this.runtimeNotice) return;
    this.runtimeNotice = normalized;
    const base =
      this.idleWaiting && this.lastIdleWaitingText
        ? this.lastIdleWaitingText
        : toolStatusText(this.metrics.toolUseCount, this.statusSuffix);
    this.patchStatus(this.formatStatusLine(base));
  }

  // ── COT-in-card (方案 B) ────────────────────────────────────────────────
  //
  // Reasoning + tool activity stream into a collapsible_panel that is created
  // LAZILY on the first such event (a thinking-free short turn shows no panel),
  // inserted above the answer, then collapsed + retitled inside the final card
  // (buildCardKitFinalCard, not a separate PATCH — the full-card rebuild would
  // clobber a PATCH). Every step is best-effort: a panel failure never touches
  // the answer stream.

  private handleCot(event: AgentStreamEvent): void {
    switch (event.type) {
      case "thinking_delta":
        this.cotSawThinkingDelta = true;
        this.cotAppendReasoning(event.text);
        break;
      case "thinking_snapshot":
        // Catch-up only (same rule as the bubble): deltas are the source of
        // truth when partial streaming is on; snapshot renders only if none.
        if (this.cotSawThinkingDelta) break;
        this.cotAppendReasoning(event.text);
        break;
      case "tool_use":
        this.cotAppendToolUse(event.toolName, event.toolInput);
        break;
      case "tool_result":
        this.cotAppendToolResult(event.raw);
        break;
      default:
        break;
    }
  }

  private cotAppendReasoning(text: string): void {
    // A tool line and the reasoning that follows it must not run together
    // ("🔧 shell" + "Considering…" → "🔧 shellConsidering…"): start reasoning
    // after a tool on its own line.
    if (this.cotAfterTool) {
      this.cotAppend("\n");
      this.cotAfterTool = false;
    }
    // Reasoning breaks a consecutive same-tool run.
    this.cotLastToolName = undefined;
    this.cotAppend(text);
  }

  private cotAppendToolUse(toolName: string, toolInput: unknown): void {
    this.cotPendingTools.push(`tool-${++this.cotToolIndex}`);
    const name = cotBriefToolTitle(toolName);
    // Collapse consecutive same-name calls into "🔧 name ×N" (brief tier only —
    // detailed keeps each call so its args stay visible). Rewrites the last
    // tool line in place rather than stacking "🔧 shell" seven times.
    if (
      this.cotDetail === "brief" &&
      name === this.cotLastToolName &&
      this.cotLastToolLineStart >= 0 &&
      !this.cotTruncated
    ) {
      this.cotLastToolCount += 1;
      this.cotBuffer = this.cotBuffer.slice(0, this.cotLastToolLineStart);
      this.cotAppend(`\n\n🔧 ${name} ×${this.cotLastToolCount}`);
      this.cotAfterTool = true;
      return;
    }
    this.cotLastToolLineStart = this.cotBuffer.length;
    this.cotLastToolName = name;
    this.cotLastToolCount = 1;
    let line = `\n\n🔧 ${name}`;
    if (this.cotDetail === "detailed" && toolInput !== undefined && toolInput !== null) {
      line += `\n\`\`\`\n${clip(JSON.stringify(toolInput), COT_TOOL_ARGS_MAX)}\n\`\`\``;
    }
    this.cotAppend(line);
    this.cotAfterTool = true;
  }

  private cotAppendToolResult(raw: unknown): void {
    this.cotPendingTools.shift();
    // Brief tier renders no result line, so leave the consecutive-tool run
    // intact (the next same-name tool_use still collapses into ×N).
    if (this.cotDetail !== "detailed") return;
    const text = cotExtractToolResultText(raw);
    if (!text) return;
    this.cotAppend(`\n> ${clip(text, COT_TOOL_RESULT_MAX).replace(/\n/g, "\n> ")}`);
    // A rendered result closes the tool block: following reasoning starts fresh
    // and a later same-name tool is a new line (no merge across a result).
    this.cotAfterTool = true;
    this.cotLastToolName = undefined;
  }

  /** Append to the panel buffer under the hard char budget, then schedule a patch. */
  private cotAppend(text: string): void {
    if (this.closed || this.cotTruncated) return;
    const remaining = COT_PANEL_BUDGET_CHARS - this.cotBuffer.length;
    if (text.length >= remaining) {
      // This append reaches the budget: keep what fits, add a truncation
      // marker, and stop accepting further reasoning for the rest of the turn.
      this.cotBuffer += text.slice(0, Math.max(0, remaining)) + "\n\n_…思考内容较长，后续省略_";
      this.cotTruncated = true;
    } else {
      this.cotBuffer += text;
    }
    this.cotSchedulePatch();
  }

  private cotSchedulePatch(): void {
    if (this.cotPendingPatch || this.closed) return;
    this.cotPendingPatch = setTimeout(() => {
      this.cotPendingPatch = null;
      void this.cotPatch();
    }, this.patchIntervalMs);
    this.cotPendingPatch.unref?.();
  }

  private async cotPatch(): Promise<void> {
    if (this.closed || !this.cotBuffer) return;
    // WP-4: same latest-wins / skip-identical rules as the answer channel.
    if (this.cotBuffer !== this.lastCommittedCot && !this.cotQueued) {
      this.cotQueued = true;
      this.enqueue(() => this.commitCot());
    }
    await this.inFlight;
  }

  /** One panel node: reads cotBuffer when it starts, not when it was queued. */
  private async commitCot(): Promise<void> {
    this.cotQueued = false;
    try {
      if (!this.cotPanelCreated) {
        // The panel is created WITH the current reasoning, so that text is
        // already on the card — no identical stream right behind it.
        const initial = this.cotBuffer;
        await this.cotEnsurePanel(initial);
        this.lastCommittedCot = initial;
      }
      const content = this.cotBuffer;
      if (this.closed || content === this.lastCommittedCot) return;
      await this.next((sequence) =>
        this.cardKitClient.streamElementContent(
          this.cardId,
          CARDKIT_COT_INNER_ELEMENT_ID,
          content,
          { sequence, uuid: sequenceUuid(this.cardId, "cot-inner", sequence) },
        ),
      );
      this.lastCommittedCot = content;
    } catch (err) {
      console.warn("[cardkit_progress] COT panel patch failed (continuing):", err);
    }
  }

  /** Lazily insert the expanded reasoning panel, once, above the answer/footer. */
  private async cotEnsurePanel(content: string): Promise<void> {
    if (this.cotPanelCreated) return;
    this.cotPanelCreated = true;
    const target = this.answerElementCreated
      ? CARDKIT_FINAL_ELEMENT_ID
      : CARDKIT_FOOTER_ELEMENT_ID;
    await this.next((sequence) =>
      this.cardKitClient.createElements(
        this.cardId,
        [buildCotPanelElement({ expanded: true, title: "思考中…", content: content || "…" })],
        {
          sequence,
          uuid: sequenceUuid(this.cardId, "cot-panel", sequence),
          type: "insert_before",
          targetElementId: target,
        },
      ),
    );
    this.onCotPanelCreated?.(CARDKIT_COT_PANEL_ELEMENT_ID);
  }

  private cotPanelForFinalCard(): BuildCardKitFinalCardOpts["cotPanel"] {
    // WP-4: finalize drops a panel create that had not started yet; the
    // reasoning it would have shown still belongs in the final card.
    if (!this.cotPanelCreated && !this.cotBuffer) return undefined;
    return {
      title: this.cotErrored ? "思考过程（本轮出错）" : "思考过程",
      content: this.cotBuffer,
    };
  }

  private recordAnswerEvent(type: "answer_delta" | "answer_snapshot"): void {
    const now = new Date().toISOString();
    if (type === "answer_delta") {
      this.metrics.answerDeltaCount += 1;
    } else {
      this.metrics.answerSnapshotCount += 1;
    }
    this.metrics.firstAnswerAt ??= now;
    this.metrics.lastAnswerAt = now;
    this.metrics.visibleAnswerLength = this.answerBuffer.length;
    this.emitLiveMetrics();
    console.info(
      "[cardkit_progress] answer event",
      `type=${type}`,
      `delta_count=${this.metrics.answerDeltaCount}`,
      `snapshot_count=${this.metrics.answerSnapshotCount}`,
      `visible_length=${this.metrics.visibleAnswerLength}`,
      `sequence=${this.sequence}`,
    );
  }

  private recordToolUse(): void {
    this.metrics.toolUseCount += 1;
    this.metrics.lastToolUseAt = new Date().toISOString();
    this.emitLiveMetrics();
    console.info(
      "[cardkit_progress] tool event",
      `tool_use_count=${this.metrics.toolUseCount}`,
      `sequence=${this.sequence}`,
    );
  }

  private patchStatus(content: string): void {
    this.statusText = content;
    // WP-4 latest-wins: a queued status node reads statusText when it starts,
    // so a burst of tool_use events costs one footer update, not one each.
    if (this.statusQueued) return;
    this.statusQueued = true;
    this.enqueue(() => this.commitStatus());
  }

  private async commitStatus(): Promise<void> {
    this.statusQueued = false;
    const content = this.statusText;
    if (content === this.lastCommittedStatus) return;
    try {
      await this.next((sequence) =>
        this.cardKitClient.updateElement(
          this.cardId,
          CARDKIT_FOOTER_ELEMENT_ID,
          {
            tag: "markdown",
            content,
            element_id: CARDKIT_FOOTER_ELEMENT_ID,
          },
          {
            sequence,
            uuid: sequenceUuid(this.cardId, "status", sequence),
          },
        ),
      );
      this.lastCommittedStatus = content;
      this.metrics.statusPatchCount += 1;
      this.metrics.lastStatusPatchAt = new Date().toISOString();
      this.metrics.lastPatchError = null;
      this.emitLiveMetrics();
    } catch (err) {
      this.lastCommittedStatus = undefined;
      this.metrics.lastPatchError = summarizeError(err);
      this.emitLiveMetrics();
      console.warn("[cardkit_progress] status update failed (continuing):", err);
    }
  }

  /**
   * A6: patch cadence for the NEXT scheduled patch. Below the soft budget,
   * this is just patchIntervalMs (unchanged behavior). At/above it, back off
   * along BACKOFF_LADDER_MS instead of freezing the card entirely — a long
   * task keeps making visible (if slower) progress instead of looking stuck.
   */
  private currentPatchIntervalMs(): number {
    const overBudget = this.metrics.progressUpdateCount - this.maxProgressUpdates;
    if (overBudget < 0) return this.patchIntervalMs;
    const tier = Math.min(overBudget, BACKOFF_LADDER_MS.length - 1);
    return Math.max(this.patchIntervalMs, BACKOFF_LADDER_MS[tier]!);
  }

  private schedulePatch(opts: { immediate?: boolean } = {}): void {
    if (this.pendingPatch) return;
    if (opts.immediate) {
      this.immediatePatchStarted = true;
      void this.patchProgress();
      return;
    }
    this.pendingPatch = setTimeout(() => {
      this.pendingPatch = null;
      void this.patchProgress();
    }, this.currentPatchIntervalMs());
    this.pendingPatch.unref?.();
  }

  private async patchProgress(): Promise<void> {
    if (this.closed) return;
    if (!this.visibleText()) return;
    // WP-4: nothing new since the last commit, or an answer node is already
    // queued and will send the latest buffer when it starts.
    if (this.visibleText() !== this.lastCommittedAnswer && !this.answerQueued) {
      this.answerQueued = true;
      this.enqueue(() => this.commitAnswer());
    }
    await this.inFlight;
  }

  /** One answer node: reads answerBuffer when it starts, not when it was queued. */
  private async commitAnswer(): Promise<void> {
    this.answerQueued = false;
    try {
      if (!this.answerElementCreated) {
        // The element is created WITH the current text, so that text is
        // already on the card — no identical stream right behind it.
        const initial = this.visibleText();
        if (!initial) return;
        await this.withAnswerElement(initial);
        this.noteAnswerCommitted(initial);
      }
      const content = this.visibleText();
      // closed: finalize arrived during the create above and waits for it only.
      if (this.closed || !content || content === this.lastCommittedAnswer) return;
      if (this.answerBuffer) {
        await this.next((sequence) =>
          this.cardKitClient.streamElementContent(this.cardId, CARDKIT_FINAL_ELEMENT_ID, content, {
            sequence, uuid: sequenceUuid(this.cardId, "answer", sequence),
          }),
        );
      } else {
        // A completed summary is an atomic replacement, not a new typing
        // animation replayed from the beginning of the same paragraph.
        await this.next((sequence) =>
          this.cardKitClient.updateElement(this.cardId, CARDKIT_FINAL_ELEMENT_ID, {
            tag: "markdown", element_id: CARDKIT_FINAL_ELEMENT_ID, content,
          }, { sequence, uuid: sequenceUuid(this.cardId, "progress", sequence) }),
        );
      }
      this.noteAnswerCommitted(content);
    } catch (err) {
      // A snapshot can move the text back to an earlier value.
      this.lastCommittedAnswer = "";
      this.metrics.lastPatchError = summarizeError(err);
      this.emitLiveMetrics();
      console.warn("[cardkit_progress] progress update failed (continuing):", err);
    }
  }

  private noteAnswerCommitted(content: string): void {
    this.lastCommittedAnswer = content;
    this.metrics.firstVisibleReplyAt ??= new Date().toISOString();
    this.metrics.progressUpdateCount += 1;
    this.metrics.visibleAnswerLength = content.length;
    this.metrics.lastProgressPatchAt = new Date().toISOString();
    this.metrics.lastPatchError = null;
    this.emitLiveMetrics();
    console.info(
      "[cardkit_progress] progress committed",
      `progress_update_count=${this.metrics.progressUpdateCount}`,
      `visible_length=${this.metrics.visibleAnswerLength}`,
      `sequence=${this.sequence}`,
    );
  }

  private visibleText(): string {
    return this.answerBuffer || this.progressBuffer;
  }

  private async withAnswerElement(initialContent: string): Promise<void> {
    if (this.answerElementCreated) return;
    await this.next((sequence) =>
      this.cardKitClient.createElements(
        this.cardId,
        [buildCardKitAnswerElement(initialContent)],
        {
          sequence,
          uuid: sequenceUuid(this.cardId, "answer-element", sequence),
          type: "insert_before",
          targetElementId: CARDKIT_FOOTER_ELEMENT_ID,
        },
      ),
    );
    this.answerElementCreated = true;
  }

  /**
   * Append a node to the serial chain. WP-4: a node that has not started when
   * the handle closes (finalize / close) is skipped, so finalize waits for at
   * most the one call already in flight. `run` must not reject — a rejected
   * link would skip every node queued after it.
   */
  private enqueue(run: () => Promise<void>): void {
    this.inFlight = this.inFlight.then(() => (this.closed ? undefined : run()));
  }

  /**
   * Run one CardKit call with the next sequence number. The number is taken
   * when the call starts (not when its node was queued), so skipped nodes
   * leave no gaps.
   */
  private async next(fn: (sequence: number) => Promise<void>): Promise<void> {
    this.sequence += 1;
    const startedAt = Date.now();
    try {
      await fn(this.sequence);
    } finally {
      this.callDurationsMs.push(Date.now() - startedAt);
    }
    await this.onSequenceCommitted?.(this.sequence);
  }

  private emitLiveMetrics(): void {
    this.onLiveMetricsChanged?.({ ...this.metrics, sequence: this.sequence });
  }
}

export async function createCardKitProgressHandle(
  opts: CreateCardKitProgressHandleOpts,
): Promise<CardKitProgressHandle> {
  const key = idempotencyKey(opts.facts);
  const statusSuffix = opts.statusSuffix ?? "";
  const initialStatusText = `${opts.initialStatusText ?? "努力回答中..."}${statusSuffix}`;
  const initialCard = buildCardKitInitialCard({ footerText: initialStatusText });
  const created = opts.cardKitClient.createCardReply
    ? await opts.cardKitClient.createCardReply(
        opts.replyToMessageId,
        initialCard,
        {
          replyInThread: opts.replyInThread,
          idempotencyKey: key,
          threadId: opts.facts.threadId,
        },
      )
    : await (async () => {
        const entity = await opts.cardKitClient.createCardEntity(initialCard);
        const sent = await opts.cardKitClient.replyCardEntity(
          opts.replyToMessageId,
          entity.cardId,
          {
            replyInThread: opts.replyInThread,
            idempotencyKey: key,
            threadId: opts.facts.threadId,
          },
        );
        return { cardId: entity.cardId, messageId: sent.messageId };
      })();
  return new LiveCardKitProgressHandle({
    cardKitClient: opts.cardKitClient,
    cardId: created.cardId,
    messageId: created.messageId,
    idempotencyKey: key,
    patchIntervalMs: opts.patchIntervalMs ?? DEFAULT_PATCH_INTERVAL_MS,
    maxProgressUpdates: opts.maxProgressUpdates ?? DEFAULT_MAX_PROGRESS_UPDATES,
    initialStatusText,
    statusSuffix,
    cot: opts.cot,
    onCotPanelCreated: opts.onCotPanelCreated,
    onSequenceCommitted: opts.onSequenceCommitted,
    onLiveMetricsChanged: opts.onLiveMetricsChanged,
    finalFailureSalvageBudgetMs: opts.finalFailureSalvageBudgetMs,
    // Only createCardReply reports split timings; the entity+reply path has none.
    createTimings: (created as { timings?: CardKitCreateTimings }).timings,
  });
}

/**
 * Boot-reconcile finalize for a card orphaned by a bridge crash.
 * NOTE (accepted nit): the streamed reasoning-panel content lives only in the
 * in-process handle, so a crash-recovery finalize rebuilds the final card
 * WITHOUT the COT panel (the reasoning is dropped). Acceptable degradation —
 * the panel is cosmetic; the answer itself is reconciled from state.json.
 */
export async function finalizeExistingCardKitCard(opts: {
  cardKitClient: OutboundCardKitClient;
  cardId: string;
  startingSequence: number;
  final: BuildCardKitFinalCardOpts;
  onSequenceCommitted?: (sequence: number) => Promise<void>;
}): Promise<number> {
  let sequence = opts.startingSequence;
  const next = async (
    role: string,
    fn: (sequence: number, uuid: string) => Promise<void>,
  ): Promise<void> => {
    sequence += 1;
    await fn(sequence, sequenceUuid(opts.cardId, role, sequence));
    await opts.onSequenceCommitted?.(sequence);
  };
  const finalMarkdown = buildCardKitFinalMarkdown(opts.final);
  const streamFinalContent = () =>
    next("reconcile-final-content", (seq, uuid) =>
      opts.cardKitClient.streamElementContent(
        opts.cardId,
        CARDKIT_FINAL_ELEMENT_ID,
        finalMarkdown,
        { sequence: seq, uuid },
      ),
    );
  try {
    await streamFinalContent();
  } catch (err) {
    if (!isMissingCardKitElementError(err)) throw err;
    await next("reconcile-final-element", (seq, uuid) =>
      opts.cardKitClient.createElements(
        opts.cardId,
        [buildCardKitAnswerElement(finalMarkdown)],
        {
          sequence: seq,
          uuid,
          type: "insert_before",
          targetElementId: CARDKIT_FOOTER_ELEMENT_ID,
        },
      ),
    );
    await streamFinalContent();
  }
  await next("reconcile-final-card", (seq, uuid) =>
    opts.cardKitClient.updateCardEntity(
      opts.cardId,
      buildCardKitFinalCard(opts.final),
      { sequence: seq, uuid },
    ),
  );
  await next("reconcile-settings", (seq, uuid) =>
    opts.cardKitClient.updateCardSettings(
      opts.cardId,
      {
        config: {
          streaming_mode: false,
          summary: { content: opts.final.finalText.replace(/\s+/g, " ").trim().slice(0, 50) },
        },
      },
      { sequence: seq, uuid },
    ),
  );
  return sequence;
}
