/**
 * lark/transport.ts
 *
 * Transport-neutral types + the AsyncQueue value shared by the inbound
 * clients. Moved out of lark/client.ts (which wrapped the now-removed lark-cli
 * `event +subscribe` subprocess) so the Channel-SDK transport and the rest of
 * the bridge can depend on these without pulling in the lark-cli client.
 *
 * Contents (all relocated AS-IS):
 *   - LarkMessageEvent   (interface) — the inbound message shape
 *   - InboundClient      (interface) — minimal inbound-transport surface
 *   - AsyncQueue<T>      (class)     — VALUE import; bridges events into a generator
 *   - LarkClientOptions  (interface) — inbound client construction options
 *   - ActiveThreadInfo   (interface) — per-thread catch-up high-water mark
 *   - larkEpochMs        (function)  — s/ms epoch normalisation for `create_time`
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface LarkMessageEvent {
  message_id: string;
  chat_id: string;
  /** 'p2p' | 'group' | 'topic_group' etc. */
  chat_type: string;
  thread_id?: string;
  /**
   * Thread ROOT message id (om_…) when this message is an in-thread reply;
   * absent on a top-level message (which IS its own root). `root_id ??
   * message_id` is the session key — both parseLarkMessage's threadId and
   * BridgeHandler.run()'s serial-queue key derive from it and MUST agree.
   */
  root_id?: string;
  /**
   * The directly-quoted message id (om_…) for a QUOTE reply (引用回复).
   * Real-deployment fact (2026-07-08): Feishu's LIVE push for a quote reply
   * carries NO root_id at all (the message GET API does — the push just
   * omits it), so parent_id is the only live signal that "this @ was aimed
   * at that message". Used by the v4 任务派单 root probe (a quote reply on a
   * task-share card opens the work topic ON the card) and by run()'s
   * serial-queue key. Deliberately NOT part of the session key derivation in
   * message.ts — an ordinary quote reply still keys its own session.
   */
  parent_id?: string;
  /** open_id of the sender; some SDK paths may pass the raw sender_id object. */
  sender_id: string | Record<string, unknown>;
  /** Feishu sender_type when available ('user' | 'bot' | 'app'). */
  sender_type?: string;
  mentions?: Array<{
    key?: string;
    id: { open_id?: string; union_id?: string; user_id?: string | null };
    mentioned_type?: string;
    name?: string;
  }>;
  /** Raw JSON string — downstream lark/message.ts is responsible for parsing */
  content: string;
  create_time: string;
  /**
   * Bug fix (real-deployment incident): a REAL Feishu message id for purely-
   * synthetic events (StallDetector's task_stall, CommentPoller's
   * task_comment) to anchor their reply/card/reaction calls on, since
   * `message_id` for these is a fake string needed only for dedup — see
   * `lark/message.ts`'s `ParsedMessage.messageId` doc for the full story.
   * Only ever set by main.ts's synthetic-event construction; absent on every
   * real inbound event.
   */
  reply_anchor_message_id?: string;
  /**
   * When true on a locally synthesized schedule wake, the bridge runs the turn
   * silently with zero upfront Feishu post/card and only emits a top-level
   * message if the agent produces a non-silent actionable verdict.
   */
  larkway_silent_triage?: boolean;
  /**
   * WP-0 perf: epoch ms at which the live WS channel handed this message to
   * larkway (after the node-sdk's own inbound debounce). Set only by
   * ChannelClient's live `message` callback — absent on gap-fill replays and
   * synthetic events. Diagnostics only (perf.jsonl `wsAt`).
   */
  ws_at?: number;
  [key: string]: unknown;
}

/** Cached Feishu group member counts returned by `im.v1.chat.get`. */
export interface ChatMemberCounts {
  userCount: number;
  botCount: number;
}

/**
 * Minimal inbound-transport interface used by BridgeHandler/main. Both the
 * lark-cli-backed `LarkClient` and the Channel-SDK-backed `ChannelClient`
 * implement it, so the transport is swappable behind a flag (main.ts).
 */
export interface InboundClient {
  events(): AsyncIterable<LarkMessageEvent>;
  /**
   * Best-effort visual ack for an inbound message. Implementations may add a
   * temporary Feishu reaction so the operator immediately sees "the bridge got
   * it" before a card is created. The handler awaits this on the pre-runner
   * path, so implementations should return without waiting for the network
   * round trip.
   */
  addProcessingReaction?(messageId: string): Promise<void>;
  /**
   * Best-effort cleanup for the temporary visual ack. Called once the bridge has
   * moved from "received" to the real processing surface (or after hard failure).
   * Same non-blocking contract as the add; it may be called while that add is
   * still in flight, and must then still remove the reaction once it lands.
   */
  removeProcessingReaction?(messageId: string): Promise<void>;
  /** Best-effort durable Feishu reaction (e.g. "OK") declared via state.json. */
  addMessageReaction?(messageId: string, emojiType: string): Promise<void>;
  /**
   * Best-effort recall/delete of a bot-sent Feishu message (e.g. withdrawing an
   * early deferred lobby placeholder card if an unmentioned ambient turn still
   * settles silently). Never throws; returns true only when recall succeeded.
   */
  deleteMessage?(messageId: string): Promise<boolean>;
  /**
   * Best-effort cached lookup of a group chat's human/bot member counts via
   * Feishu `im.v1.chat.get`. Returns `null` when unavailable or unsupported.
   */
  getChatMemberCounts?(chatId: string): Promise<ChatMemberCounts | null>;
  /** Push a locally synthesized turn (e.g. topic_dispatches, task_comment, task_stall). */
  enqueueSyntheticEvent?(ev: LarkMessageEvent): void;
  acknowledgeMessage(messageId: string): void;
  /**
   * Promote a message from "in-flight" (dispatched, being handled) to
   * "handled/seen": its turn reached a terminal SUCCESS. After this, gap-fill
   * (and post-restart recovery) never re-dispatches it.
   *
   * Distinct from {@link markUnhandled}: a message that FAILED to produce a
   * completed turn must NOT be marked handled, so the next gap-fill window can
   * re-dispatch it (the core self-heal — one transient blip no longer swallows
   * the @ forever). Optional so non-ChannelClient transports can no-op.
   */
  markHandled?(messageId: string): void;
  /**
   * Release a message from the "in-flight" set WITHOUT marking it handled: its
   * turn failed/aborted. The message becomes re-dispatchable by the next
   * gap-fill window. Optional so non-ChannelClient transports can no-op.
   *
   * `opts.replay` (default true): when true, the transport may PROACTIVELY
   * queue the message's chat for a steady-state replay pull so the failed @
   * is re-dispatched without waiting for a WS reconnect. The bridge passes
   * false when the agent subprocess already COMPLETED its run and only the
   * post-run surface work failed — re-running a completed turn multiplies
   * its side effects (commits/MRs/messages), so those messages stay
   * re-dispatchable only via reconnect gap-fill windows.
   */
  markUnhandled?(messageId: string, opts?: { replay?: boolean }): void;
  close(): Promise<void>;
}

/** Per-thread state used by catch-up to decide which messages to recover. */
export interface ActiveThreadInfo {
  /**
   * ms epoch — high-water mark. Messages with create_time STRICTLY GREATER
   * than this are considered "sent while we were down" and get dispatched
   * via maybePush (recover mode). Messages ≤ this are mark-seen-only.
   */
  lastActiveTs: number;
}

export interface AmbientPrefilterResult {
  action: "deliver" | "absorb" | "drop";
  mergedText?: string;
  reason?: string;
}

export interface LarkClientOptions {
  allowedChatIds: ReadonlySet<string>;
  /**
   * Optional allowlist of group `chat_id`s where unmentioned human messages
   * may be delivered (all other groups still strictly require `@bot`).
   */
  ambientChatIds?: ReadonlySet<string>;
  /**
   * Controls unmentioned human replies inside `omt_*` topic threads of
   * `ambientChatIds`: `true` enables them, `false` disables them, `undefined`
   * auto-enables them ONLY for solo 1-human + 1-bot groups.
   */
  ambientThreads?: boolean;
  /**
   * Optional allowlist of external bot/app sender IDs (`ou_...` open_id in this
   * bot's app scope or `cli_...` app_id) whose unmentioned messages in
   * `ambientChatIds` may pass into `ambientPrefilter`. This bot's own
   * `botOpenId` and `appId` are ALWAYS rejected even if listed.
   */
  ambientAllowedBotSenders?: ReadonlySet<string>;
  /**
   * Optional prefilter gate for unmentioned ambient messages. Must fail-closed
   * (`drop`) on timeout/error so an outage never causes unprompted group spam.
   */
  ambientPrefilter?: (ev: LarkMessageEvent) => Promise<AmbientPrefilterResult>;
  /**
   * Optional best-effort hook invoked when an explicit `@bot` message arrives
   * from a sender who has an unmentioned ambient message still waiting in
   * `ambientPrefilter` (lets the sidecar cancel its debounce burst immediately).
   */
  onAmbientSuperseded?: (info: { chatId: string; senderId: string; messageId: string }) => void;
  /**
   * Optional zero-LLM hook invoked when `ambientPrefilter` returns
   * `action: "absorb"`: persists durable group context into the lobby's
   * `context-inbox.md` and optionally adds a subtle reaction without waking
   * the main model or posting a reply card.
   */
  onAmbientAbsorbed?: (info: {
    event: LarkMessageEvent;
    text: string;
    reason?: string;
  }) => Promise<void> | void;
  /**
   * Optional implicit-feedback hook invoked when `ambientPrefilter` returns
   * `action: "drop"` for an unmentioned message in a proactive group.
   */
  onAmbientDropped?: (info: {
    event: LarkMessageEvent;
    text: string;
    reason?: string;
  }) => void;
  /**
   * Optional implicit-feedback hook invoked when an explicit `@bot` message
   * arrives in an ambient-enabled proactive group main chat (for 60s FN matching).
   */
  onExplicitBotMention?: (info: {
    event: LarkMessageEvent;
    text: string;
  }) => void;
  /**
   * Optional hook invoked when a bare `@bot` or near-duplicate `@bot` follow-up
   * is deduped against an ALREADY dispatched ambient message (`originalMessageId`)
   * from the same sender, allowing the running deferred lobby turn to immediately
   * lift visual suppression and upgrade to explicit-response mode.
   */
  onAmbientDedupedByExplicitMention?: (info: {
    event: LarkMessageEvent;
    originalMessageId: string;
  }) => void;
  /**
   * Optional reaction event hook (`im.message.reaction.created_v1` / `deleted_v1`),
   * used for implicit negative-reaction FP calibration on proactive replies.
   */
  onMessageReaction?: (info: {
    messageId: string;
    operatorOpenId: string;
    emojiType: string;
    action: "added" | "removed";
  }) => void;
  botOpenId: string;
  /** Defaults to 'lark-cli' */
  larkCliPath?: string;
  /**
   * Optional callback returning currently active threads with their
   * lastActiveTs high-water mark. Used by thread-level catch-up to
   * dispatch (recover) messages newer than the high-water mark — so
   * messages sent while bridge was down get processed automatically,
   * not silently mark-seen-only (which would force the operator to
   * re-send manually — see lessons-learned §B.14.3).
   */
  getActiveThreads?: () => ReadonlyMap<string, ActiveThreadInfo>;
  /**
   * V2 multi-bot: Feishu app_id for this bot.
   * If set, appSecret MUST also be provided (throws otherwise).
   * When both are provided, FEISHU_APPID/FEISHU_APPSECRET are injected
   * into the lark-cli spawn environment so each bot uses its own credentials.
   * When omitted (V1), lark-cli inherits process.env (V1 behaviour unchanged).
   */
  appId?: string;
  /**
   * V2 multi-bot: actual app secret value (read from process.env by caller).
   * Must be provided together with appId; providing only one throws.
   */
  appSecret?: string;
  /**
   * lark-cli named profile (from ~/.lark-cli/config.json) — passed as
   * `--profile <name>` to lark-cli subscribe. **Required for V2 multi-bot**
   * because lark-cli 1.0.38 silently ignores FEISHU_APPID/FEISHU_APPSECRET
   * env injection and falls back to the default profile, causing every bot
   * to subscribe to the same app's events. When undefined, no --profile is
   * passed (V1 single-bot uses default profile naturally).
   */
  larkCliProfile?: string;
  /** BL-50: private lark-cli config dir for this bot (identity isolation). */
  larkCliConfigDir?: string;
  /**
   * V2 multi-bot: per-bot state directory.
   * When set, all 4 state files (recover-attempts, chat-watermarks, seen-messages,
   * pending-messages) are written under this directory instead of the default
   * `~/.larkway/`. Prevents multi-instance concurrent write races.
   * When omitted (V1), defaults to `~/.larkway/` (backward-compatible).
   */
  larkwayDir?: string;
  /**
   * Channel SDK: one-shot pre-connect delay (ms) so a stale Feishu long-conn
   * slot from a just-killed bridge releases before this process opens its own.
   * Precedence: this ctor option > env LARKWAY_CONNECT_GRACE_MS > default 3000.
   * A value of 0 disables the delay (tests / dry-run).
   */
  connectGraceMs?: number;
  /**
   * @deprecated Ignored. The silent-deaf guard (rebuildChannel / staleTimer) has
   * been removed (BL-11): the SDK's autoReconnect fully re-registers on every
   * reconnect, so the guard was only firing false positives on idle bots and
   * tearing down healthy connections (2026-06-01: 25 min / 14 rebuilds / 0 msgs).
   * This field is kept here only so existing callers don't get a TS error;
   * ChannelClient no longer reads it.
   */
  channelStaleMs?: number;
  /**
   * Open-bot fallback discovery interval (ms). When `allowedChatIds` is empty,
   * ChannelClient periodically lists bot-joined chats and gap-fills recent
   * @-messages so newly invited groups still work if WS delivery is flaky.
   * Defaults to env LARKWAY_OPEN_CHAT_DISCOVERY_MS or 60000. A value of 0
   * disables it (tests / dry-run).
   */
  openChatDiscoveryMs?: number;
}

/**
 * A Feishu epoch field (e.g. `create_time`) as epoch ms — lark surfaces both
 * second and millisecond epochs. Undefined when absent or unparseable.
 */
export function larkEpochMs(raw: unknown): number | undefined {
  const t = Number(raw);
  if (!Number.isFinite(t) || t <= 0) return undefined;
  return t < 1e12 ? t * 1000 : t;
}

// ---------------------------------------------------------------------------
// AsyncQueue (VALUE export)
// ---------------------------------------------------------------------------

/**
 * Minimal async queue used to bridge readline events into the generator.
 * Items accumulate if the consumer is slower than the producer; the queue
 * is intentionally unbounded because lark-cli event volume is very low.
 */
export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(value: IteratorResult<T>) => void> = [];
  private done = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  /** Signal that no more items will arrive */
  close(): void {
    this.done = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ value: item, done: false });
    if (this.done) return Promise.resolve({ value: undefined as unknown as T, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}
