/**
 * src/bridge/ambientFeedback.ts
 *
 * Zero-survey implicit quality feedback sampling for proactive (`group_lobby`)
 * groups. Records structured JSONL calibration samples to
 * `<botDir>/ambient-feedback.jsonl` without interrupting group conversations:
 *
 *   1. False Negative (`FN`) — missed proactive pickup:
 *      An unmentioned human message in a proactive group is dropped by the
 *      ambient prefilter (`action: "drop"`), and the SAME sender explicitly
 *      `@bot`s in that main chat within `60s`.
 *
 *   2. False Positive (`FP`) — unwanted proactive pickup:
 *      An unmentioned ambient message triggers a proactive lobby turn/reply,
 *      and within `15s` a human sends `/stop` (`quick_stop_within_15s`) OR
 *      reacts to the proactive reply card with a negative emoji such as `👎` /
 *      `THUMBSDOWN` (`negative_reaction`).
 */

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export const AMBIENT_FN_WINDOW_MS = 60_000;
export const AMBIENT_FP_QUICK_STOP_WINDOW_MS = 15_000;
const PROACTIVE_REPLY_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_TRACKED_DROPS = 500;
const MAX_TRACKED_REPLIES = 300;

const NEGATIVE_REACTION_EMOJIS = new Set([
  "thumbsdown",
  "thumbdown",
  "-1",
  "👎",
  "frowning",
  "angry",
  "crossmark",
  "no",
]);

export function isNegativeFeedbackReaction(emojiType: string): boolean {
  const norm = emojiType.trim().toLowerCase();
  return NEGATIVE_REACTION_EMOJIS.has(norm);
}

export type AmbientFeedbackSample =
  | {
      type: "FN";
      signal: "explicit_at_after_drop";
      at: string;
      botId: string;
      chatId: string;
      senderId: string;
      latencyMs: number;
      droppedMessageId: string;
      droppedTextPreview: string;
      dropReason?: string;
      followupMessageId: string;
      followupTextPreview: string;
    }
  | {
      type: "FP";
      signal: "quick_stop_within_15s" | "negative_reaction";
      at: string;
      botId: string;
      chatId: string;
      operatorId: string;
      latencyMs?: number;
      emojiType?: string;
      triggerMessageId: string;
      replyMessageId?: string;
      triggerSenderId?: string;
      triggerTextPreview: string;
    };

interface DroppedEntry {
  chatId: string;
  senderId: string;
  messageId: string;
  textPreview: string;
  reason?: string;
  droppedAt: number;
}

interface ProactiveTurnEntry {
  chatId: string;
  triggerMessageId: string;
  replyMessageId?: string;
  triggerSenderId?: string;
  textPreview: string;
  startedAt: number;
  deliveredAt?: number;
  stopLogged?: boolean;
  reactionLoggedByOperator: Set<string>;
}

function previewText(text: string | undefined, max = 160): string {
  if (!text) return "";
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export interface AmbientFeedbackTrackerOpts {
  botId: string;
  botOpenId?: string;
  /** Target JSONL path (`<botDir>/ambient-feedback.jsonl`). */
  filePath: string;
  /** Optional observer hook (used by unit tests). */
  onSample?: (sample: AmbientFeedbackSample) => void;
  now?: () => number;
}

export class AmbientFeedbackTracker {
  readonly #botId: string;
  readonly #botOpenId?: string;
  readonly #filePath: string;
  readonly #onSample?: (sample: AmbientFeedbackSample) => void;
  readonly #nowFn?: () => number;

  /** `${chatId}:${senderId}` -> latest dropped unmentioned message */
  readonly #recentDrops = new Map<string, DroppedEntry>();
  /** `chatId` -> latest proactive unmentioned main-chat turn */
  readonly #latestProactiveByChat = new Map<string, ProactiveTurnEntry>();
  /** `replyMessageId` -> proactive turn entry */
  readonly #proactiveByReplyId = new Map<string, ProactiveTurnEntry>();
  #writeChain: Promise<void> = Promise.resolve();

  constructor(opts: AmbientFeedbackTrackerOpts) {
    this.#botId = opts.botId;
    this.#botOpenId = opts.botOpenId;
    this.#filePath = opts.filePath;
    this.#onSample = opts.onSample;
    this.#nowFn = opts.now;
  }

  #now(): number {
    return this.#nowFn ? this.#nowFn() : Date.now();
  }

  /**
   * Called when `ambientPrefilter` returns `action: "drop"` for a human sender
   * in a proactive group main chat.
   */
  recordDrop(info: {
    chatId: string;
    senderId: string;
    messageId: string;
    text: string;
    reason?: string;
    at?: number;
  }): void {
    if (!info.chatId || !info.senderId) return;
    if (this.#botOpenId && info.senderId === this.#botOpenId) return;
    const now = info.at ?? this.#now();
    this.#pruneDrops(now);
    const key = `${info.chatId}:${info.senderId}`;
    this.#recentDrops.delete(key);
    this.#recentDrops.set(key, {
      chatId: info.chatId,
      senderId: info.senderId,
      messageId: info.messageId,
      textPreview: previewText(info.text),
      ...(info.reason ? { reason: info.reason } : {}),
      droppedAt: now,
    });
    while (this.#recentDrops.size > MAX_TRACKED_DROPS) {
      const oldest = this.#recentDrops.keys().next().value;
      if (oldest === undefined) break;
      this.#recentDrops.delete(oldest);
    }
  }

  /**
   * Called when a human sends an explicit `@bot` message in a proactive group
   * main chat. If the same sender had an unmentioned message dropped within
   * `60s`, emits one `FN` sample.
   */
  recordExplicitMention(info: {
    chatId: string;
    senderId: string;
    messageId: string;
    text: string;
    at?: number;
  }): void {
    if (!info.chatId || !info.senderId) return;
    const now = info.at ?? this.#now();
    const key = `${info.chatId}:${info.senderId}`;
    const dropped = this.#recentDrops.get(key);
    if (!dropped) return;
    this.#recentDrops.delete(key);
    const latencyMs = now - dropped.droppedAt;
    if (latencyMs < 0 || latencyMs > AMBIENT_FN_WINDOW_MS) return;

    this.#emit({
      type: "FN",
      signal: "explicit_at_after_drop",
      at: new Date(now).toISOString(),
      botId: this.#botId,
      chatId: info.chatId,
      senderId: info.senderId,
      latencyMs,
      droppedMessageId: dropped.messageId,
      droppedTextPreview: dropped.textPreview,
      ...(dropped.reason ? { dropReason: dropped.reason } : {}),
      followupMessageId: info.messageId,
      followupTextPreview: previewText(info.text),
    });
  }

  /**
   * Called when an unmentioned proactive turn begins executing in `lobby-<chatId>`.
   */
  noteProactiveTurnStarted(info: {
    chatId: string;
    triggerMessageId: string;
    triggerSenderId?: string;
    text: string;
    at?: number;
  }): void {
    if (!info.chatId || !info.triggerMessageId) return;
    const now = info.at ?? this.#now();
    this.#latestProactiveByChat.set(info.chatId, {
      chatId: info.chatId,
      triggerMessageId: info.triggerMessageId,
      triggerSenderId: info.triggerSenderId,
      textPreview: previewText(info.text),
      startedAt: now,
      reactionLoggedByOperator: new Set(),
    });
  }

  /**
   * Clear tracking for a silent proactive turn that emitted zero visible reply
   * card (`suppress_reply: true` / `[SILENT]`), so a later unrelated `/stop` is
   * never misattributed to a silent turn.
   */
  clearSilentProactiveTurn(chatId: string, triggerMessageId: string): void {
    const cur = this.#latestProactiveByChat.get(chatId);
    if (cur && cur.triggerMessageId === triggerMessageId && !cur.replyMessageId) {
      this.#latestProactiveByChat.delete(chatId);
    }
  }

  /**
   * Called when an unmentioned proactive lobby turn delivers a visible reply card.
   */
  noteProactiveReplyDelivered(info: {
    chatId: string;
    triggerMessageId: string;
    replyMessageId: string;
    triggerSenderId?: string;
    text: string;
    at?: number;
  }): void {
    if (!info.chatId || !info.replyMessageId) return;
    const now = info.at ?? this.#now();
    this.#pruneReplies(now);
    const existing = this.#latestProactiveByChat.get(info.chatId);
    const entry: ProactiveTurnEntry =
      existing && existing.triggerMessageId === info.triggerMessageId
        ? {
            ...existing,
            replyMessageId: info.replyMessageId,
            deliveredAt: now,
          }
        : {
            chatId: info.chatId,
            triggerMessageId: info.triggerMessageId,
            replyMessageId: info.replyMessageId,
            triggerSenderId: info.triggerSenderId,
            textPreview: previewText(info.text),
            startedAt: now,
            deliveredAt: now,
            reactionLoggedByOperator: new Set(),
          };
    this.#latestProactiveByChat.set(info.chatId, entry);
    this.#proactiveByReplyId.delete(info.replyMessageId);
    this.#proactiveByReplyId.set(info.replyMessageId, entry);
    while (this.#proactiveByReplyId.size > MAX_TRACKED_REPLIES) {
      const oldest = this.#proactiveByReplyId.keys().next().value;
      if (oldest === undefined) break;
      this.#proactiveByReplyId.delete(oldest);
    }
  }

  /**
   * Called when `/stop` is issued in a proactive group main chat. If an
   * unmentioned proactive turn started or delivered a card within `15s`, logs
   * an `FP` (`quick_stop_within_15s`) sample.
   */
  recordStop(info: { chatId: string; operatorId: string; at?: number }): void {
    const entry = this.#latestProactiveByChat.get(info.chatId);
    if (!entry || entry.stopLogged) return;
    const now = info.at ?? this.#now();
    const anchorAt = entry.deliveredAt ?? entry.startedAt;
    const latencyMs = now - anchorAt;
    if (latencyMs < 0 || latencyMs > AMBIENT_FP_QUICK_STOP_WINDOW_MS) return;

    entry.stopLogged = true;
    this.#emit({
      type: "FP",
      signal: "quick_stop_within_15s",
      at: new Date(now).toISOString(),
      botId: this.#botId,
      chatId: info.chatId,
      operatorId: info.operatorId || "unknown",
      latencyMs,
      triggerMessageId: entry.triggerMessageId,
      ...(entry.replyMessageId ? { replyMessageId: entry.replyMessageId } : {}),
      ...(entry.triggerSenderId ? { triggerSenderId: entry.triggerSenderId } : {}),
      triggerTextPreview: entry.textPreview,
    });
  }

  /**
   * Called when a message reaction arrives. If a human added a negative reaction
   * (`THUMBSDOWN` / `👎` / `-1`) on a tracked proactive reply card, logs an `FP`
   * (`negative_reaction`) sample (at most once per operator per card).
   */
  recordReaction(info: {
    messageId: string;
    operatorId: string;
    emojiType: string;
    action: "added" | "removed";
    at?: number;
  }): void {
    if (info.action !== "added") return;
    if (!info.messageId || !isNegativeFeedbackReaction(info.emojiType)) return;
    if (this.#botOpenId && info.operatorId === this.#botOpenId) return;
    const entry = this.#proactiveByReplyId.get(info.messageId);
    if (!entry) return;
    const now = info.at ?? this.#now();
    const refAt = entry.deliveredAt ?? entry.startedAt;
    if (now - refAt > PROACTIVE_REPLY_TTL_MS) {
      this.#proactiveByReplyId.delete(info.messageId);
      return;
    }
    const opKey = info.operatorId || "unknown";
    if (entry.reactionLoggedByOperator.has(opKey)) return;
    entry.reactionLoggedByOperator.add(opKey);

    this.#emit({
      type: "FP",
      signal: "negative_reaction",
      at: new Date(now).toISOString(),
      botId: this.#botId,
      chatId: entry.chatId,
      operatorId: opKey,
      emojiType: info.emojiType,
      triggerMessageId: entry.triggerMessageId,
      replyMessageId: info.messageId,
      ...(entry.triggerSenderId ? { triggerSenderId: entry.triggerSenderId } : {}),
      triggerTextPreview: entry.textPreview,
    });
  }

  async flush(): Promise<void> {
    await this.#writeChain;
  }

  #pruneDrops(now: number): void {
    for (const [key, entry] of this.#recentDrops) {
      if (now - entry.droppedAt > AMBIENT_FN_WINDOW_MS) {
        this.#recentDrops.delete(key);
      }
    }
  }

  #pruneReplies(now: number): void {
    for (const [msgId, entry] of this.#proactiveByReplyId) {
      const refAt = entry.deliveredAt ?? entry.startedAt;
      if (now - refAt > PROACTIVE_REPLY_TTL_MS) {
        this.#proactiveByReplyId.delete(msgId);
      }
    }
  }

  #emit(sample: AmbientFeedbackSample): void {
    try {
      this.#onSample?.(sample);
    } catch {
      /* observer must never throw */
    }
    const line = `${JSON.stringify(sample)}\n`;
    this.#writeChain = this.#writeChain
      .then(async () => {
        await mkdir(path.dirname(this.#filePath), { recursive: true });
        await appendFile(this.#filePath, line, "utf8");
      })
      .catch((err: unknown) => {
        console.warn("[ambient.feedback] JSONL append failed (continuing):", err);
      });
  }
}
