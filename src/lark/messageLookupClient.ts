/**
 * Channel-SDK-backed single-message lookup (docs/task-handle.md §15.4).
 *
 * One job: given a message id, answer "what kind of message is this?" —
 * msg_type + raw content + thread id — via `GET /im/v1/messages/:id`, reusing
 * the vendored Channel SDK's generic `rawClient.request()` (same auth path as
 * every other outbound call; no new SDK/API-key surface, mirroring
 * ChannelCotClient).
 *
 * Sole current consumer: bridge/handler.ts's v4 任务派单 root-type probe — a
 * quote-reply @bot whose root is a task-share (`msg_type: "todo"`) opens the
 * work topic ON the task card instead of replying inline. That probe sits on
 * the dispatch hot path, so this client is strictly best-effort: any failure
 * (timeout, API error, malformed response) returns `undefined` and the caller
 * falls back to the pre-v4 behavior. Never throws.
 *
 * Results are cached per message id (a message's type/content never changes;
 * thread_id can APPEAR later — pass `refresh: true` to bypass the cache when
 * the caller just created the thread and needs the fresh omt_* id).
 */

import type { OutboundCotLarkChannel, RawCotRequestOptions } from "./channelCotClient.js";

export interface SubMessageInfo {
  messageId?: string;
  senderId?: string;
  msgType?: string;
  content?: string;
  createTime?: string;
  upperMessageId?: string;
}

export interface MessageInfo {
  /** Platform-provided deep link; do not invent a message URL from an ID. */
  messageLink?: string;
  msgType?: string;
  /** Raw body.content JSON string, exactly as the API returned it. */
  content?: string;
  /** omt_* thread id when the message roots/belongs to a topic thread. */
  threadId?: string;
  /** Sender open_id / app_id returned by GET /im/v1/messages/:id. */
  senderId?: string;
  /** Message creation timestamp string (ms). */
  createTime?: string;
  /** Populated when `msg_type === "merge_forward"` returns child items (`items[1..]`). */
  subMessages?: SubMessageInfo[];
}

export interface MessageLookupClient {
  /** Best-effort — resolves `undefined` on any failure, never rejects. */
  get(messageId: string, opts?: { refresh?: boolean }): Promise<MessageInfo | undefined>;
}

/**
 * Programmatically-constructible topic deep link (docs/task-handle.md §9.15,
 * user-verified 2026-07-07): needs only chat_id + the omt_* thread id, and a
 * click lands directly inside the topic. Both param spellings are included
 * because that's the exact shape the platform itself emits in
 * message_app_link — do not "clean up" the duplication.
 */
export function buildTopicDeepLink(chatId: string, threadId: string): string {
  const c = encodeURIComponent(chatId);
  const t = encodeURIComponent(threadId);
  return `https://applink.feishu.cn/client/thread/open?open_chat_id=${c}&open_thread_id=${t}&openchatid=${c}&openthreadid=${t}&thread_position=-1`;
}

/**
 * Narrow an event's `thread_id` field to a REAL Feishu topic id (omt_*), or
 * undefined. Real-deployment fact (2026-07-08 dogfood): quote-reply events in
 * regular groups can carry `thread_id` = the root MESSAGE's om_* id
 * (platform/SDK reply-chain normalization; larkway's own gap-fill synthesis
 * sets thread_id=root_id by design too). An om_* value is NOT a topic:
 * treating it as one suppresses the v4 task-card retarget, and feeding it to
 * {@link buildTopicDeepLink} produces a link the client cannot open. Every
 * consumer of raw thread_id that means "the topic this message lives in"
 * must go through this narrowing.
 */
export function realTopicThreadId(threadId: unknown): string | undefined {
  return typeof threadId === "string" && threadId.startsWith("omt_") ? threadId : undefined;
}

const LOOKUP_TIMEOUT_MS = 5_000;
/** FIFO cache cap — enough for every live thread root without unbounded growth. */
const CACHE_MAX = 200;

interface RawLookupResponse {
  code?: number;
  msg?: string;
  data?: Record<string, unknown>;
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`[channel.msglookup] ${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ChannelMessageLookupClient implements MessageLookupClient {
  readonly #resolveChannel: () => OutboundCotLarkChannel | null;
  readonly #cache = new Map<string, MessageInfo>();

  constructor(opts: { resolveChannel: () => OutboundCotLarkChannel | null }) {
    this.#resolveChannel = opts.resolveChannel;
  }

  async get(messageId: string, opts?: { refresh?: boolean }): Promise<MessageInfo | undefined> {
    if (!opts?.refresh) {
      const cached = this.#cache.get(messageId);
      if (cached) return cached;
    }
    // v4.2 round-2 (review finding): a single transient blip on this probe
    // used to silently disable the WHOLE dispatch flow for that turn (no
    // <task-root>, no auto-claim, patrol blind until a human re-@) — one
    // in-line retry recovers the common transient case. Still best-effort:
    // a second failure returns undefined as before (documented residual gap;
    // a later @ on the same thread re-probes and self-heals).
    const first = await this.#getOnce(messageId);
    if (first) return first;
    return this.#getOnce(messageId);
  }

  async #getOnce(messageId: string): Promise<MessageInfo | undefined> {
    try {
      const channel = this.#resolveChannel();
      if (!channel) return undefined;
      const req: RawCotRequestOptions = {
        url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        method: "GET",
      };
      const res = await withTimeout(
        channel.rawClient.request<RawLookupResponse>(req),
        LOOKUP_TIMEOUT_MS,
        `GET message ${messageId}`,
      );
      if (res.code !== undefined && res.code !== 0) return undefined;
      const items = res.data?.["items"];
      if (!Array.isArray(items) || items.length === 0) return undefined;
      const item = items[0] as Record<string, unknown>;
      const body = item["body"];
      const sender = item["sender"] as Record<string, unknown> | undefined;
      const subMessages: SubMessageInfo[] = [];
      for (const rawSub of items.slice(1, 31)) {
        if (!rawSub || typeof rawSub !== "object") continue;
        const subRec = rawSub as Record<string, unknown>;
        const subBody = subRec["body"];
        const subSender = subRec["sender"] as Record<string, unknown> | undefined;
        subMessages.push({
          ...(typeof subRec["message_id"] === "string" ? { messageId: subRec["message_id"] } : {}),
          ...(typeof subSender?.["id"] === "string" ? { senderId: subSender["id"] } : {}),
          ...(typeof subRec["msg_type"] === "string" ? { msgType: subRec["msg_type"] } : {}),
          ...(subBody && typeof subBody === "object" && typeof (subBody as Record<string, unknown>)["content"] === "string"
            ? { content: (subBody as Record<string, unknown>)["content"] as string }
            : {}),
          ...(typeof subRec["create_time"] === "string" ? { createTime: subRec["create_time"] } : {}),
          ...(typeof subRec["upper_message_id"] === "string" ? { upperMessageId: subRec["upper_message_id"] } : {}),
        });
      }
      const info: MessageInfo = {
        ...(typeof item["message_app_link"] === "string" && /^https:\/\/(?:applink\.feishu\.cn|applink\.larksuite\.com)\//.test(item["message_app_link"])
          ? { messageLink: item["message_app_link"] } : {}),
        msgType: typeof item["msg_type"] === "string" ? (item["msg_type"] as string) : undefined,
        content:
          body && typeof body === "object" && typeof (body as Record<string, unknown>)["content"] === "string"
            ? ((body as Record<string, unknown>)["content"] as string)
            : undefined,
        threadId: typeof item["thread_id"] === "string" && item["thread_id"] ? (item["thread_id"] as string) : undefined,
        ...(typeof sender?.["id"] === "string" && sender["id"] ? { senderId: sender["id"] } : {}),
        ...(typeof item["create_time"] === "string" && item["create_time"] ? { createTime: item["create_time"] } : {}),
        ...(subMessages.length > 0 ? { subMessages } : {}),
      };
      if (this.#cache.size >= CACHE_MAX) {
        const oldest = this.#cache.keys().next().value;
        if (oldest !== undefined) this.#cache.delete(oldest);
      }
      this.#cache.set(messageId, info);
      return info;
    } catch {
      return undefined; // best-effort by contract — a probe failure must never affect the turn
    }
  }
}

function extractPostParagraphsText(postObj: Record<string, unknown>): string {
  // Handle both direct `{ title, content }` and locale-keyed `{ zh_cn: { title, content } }`.
  let target: Record<string, unknown> = postObj;
  if (!Array.isArray(target["content"])) {
    for (const k of ["zh_cn", "en_us", "ja_jp", ...Object.keys(target)]) {
      const candidate = target[k];
      if (candidate && typeof candidate === "object" && Array.isArray((candidate as Record<string, unknown>)["content"])) {
        target = candidate as Record<string, unknown>;
        break;
      }
    }
  }
  const lines: string[] = [];
  if (typeof target["title"] === "string" && target["title"].trim()) {
    lines.push(target["title"].trim());
  }
  const rows = target["content"];
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const segs: string[] = [];
      for (const node of row) {
        if (!node || typeof node !== "object") continue;
        const n = node as Record<string, unknown>;
        const tag = n["tag"];
        if ((tag === "text" || tag === "md" || tag === "code_block") && typeof n["text"] === "string") {
          segs.push(n["text"]);
        } else if (tag === "a") {
          const label = typeof n["text"] === "string" ? n["text"] : "";
          const href = typeof n["href"] === "string" ? n["href"] : "";
          segs.push(href && label && label !== href ? `${label} (${href})` : href || label);
        } else if (tag === "at") {
          const name = typeof n["user_name"] === "string" ? n["user_name"] : typeof n["user_id"] === "string" ? n["user_id"] : "";
          if (name) segs.push(`@${name}`);
        } else if (tag === "img" && typeof n["image_key"] === "string") {
          segs.push(`[图片 image_key=${n["image_key"]}]`);
        } else if ((tag === "media" || tag === "file") && typeof n["file_key"] === "string") {
          segs.push(`[附件 file_key=${n["file_key"]}]`);
        }
      }
      const line = segs.join("").trim();
      if (line) lines.push(line);
    }
  }
  return lines.join("\n").trim();
}

function walkCardElementsText(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkCardElementsText(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  const tag = rec["tag"];
  if ((tag === "markdown" || tag === "lark_md" || tag === "plain_text") && typeof rec["content"] === "string") {
    const t = rec["content"].trim();
    if (t) out.push(t);
    return;
  }
  if (rec["text"] && typeof rec["text"] === "object") {
    walkCardElementsText(rec["text"], out);
  }
  for (const k of ["elements", "columns", "fields"]) {
    if (Array.isArray(rec[k])) walkCardElementsText(rec[k], out);
  }
}

export function decodeSingleMessageBody(
  msgType: string | undefined,
  rawContent: string | undefined,
): string {
  if (!rawContent) return "";
  let parsed: Record<string, unknown> | undefined;
  try {
    const obj = JSON.parse(rawContent) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      parsed = obj as Record<string, unknown>;
    }
  } catch {
    return rawContent.trim().slice(0, 1200);
  }
  if (!parsed) return "";

  switch (msgType) {
    case "text": {
      const t = typeof parsed["text"] === "string" ? parsed["text"] : "";
      return t.replace(/@_user_\d+/g, "").replace(/\s+\n/g, "\n").trim();
    }
    case "post":
      return extractPostParagraphsText(parsed);
    case "interactive": {
      const parts: string[] = [];
      if (typeof parsed["title"] === "string" && parsed["title"].trim()) {
        parts.push(`[卡片标题] ${parsed["title"].trim()}`);
      }
      const header = parsed["header"] as Record<string, unknown> | undefined;
      if (header?.["title"] && typeof header["title"] === "object") {
        const ht = (header["title"] as Record<string, unknown>)["content"];
        if (typeof ht === "string" && ht.trim()) parts.push(`[卡片标题] ${ht.trim()}`);
      }
      const body = parsed["body"] as Record<string, unknown> | undefined;
      walkCardElementsText(body?.["elements"] ?? parsed["elements"], parts);
      return parts.join("\n").trim();
    }
    case "image":
      return typeof parsed["image_key"] === "string"
        ? `[图片 image_key=${parsed["image_key"]}]`
        : "[图片]";
    case "file":
    case "media":
    case "audio": {
      const name = typeof parsed["file_name"] === "string" ? ` ${parsed["file_name"]}` : "";
      const key = typeof parsed["file_key"] === "string" ? ` file_key=${parsed["file_key"]}` : "";
      return `[文件${name}${key}]`;
    }
    default: {
      if (typeof parsed["text"] === "string") return parsed["text"].trim();
      return "";
    }
  }
}

/**
 * Format a looked-up message (regular quoted message OR `merge_forward` bundle
 * with child `subMessages`) into a bounded, plain-text factual excerpt suitable
 * for prompt injection. Returns `undefined` when no readable content exists.
 */
export function formatUnpackedMessageContext(
  info: MessageInfo | undefined,
  opts?: { maxChars?: number; maxSubMessages?: number },
): string | undefined {
  if (!info) return undefined;
  const maxChars = opts?.maxChars ?? 3_200;
  const maxSub = opts?.maxSubMessages ?? 20;

  if (info.msgType === "merge_forward" || (info.subMessages && info.subMessages.length > 0)) {
    const subs = (info.subMessages ?? []).slice(0, maxSub);
    if (subs.length === 0) return "[合并转发消息（子消息为空，可按需通过 raw_pointer 拉取）]";
    const lines: string[] = [];
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i]!;
      const body =
        sub.msgType === "merge_forward"
          ? `[嵌套合并转发 message_id=${sub.messageId ?? "unknown"}]`
          : decodeSingleMessageBody(sub.msgType, sub.content) || `[${sub.msgType ?? "message"}]`;
      const compactBody = body.replace(/\n{3,}/g, "\n\n").trim();
      const who = sub.senderId ?? "sender";
      const midTag = sub.messageId ? ` (${sub.messageId})` : "";
      lines.push(`[${i + 1}] ${who}${midTag}: ${compactBody}`);
    }
    if ((info.subMessages?.length ?? 0) > maxSub) {
      lines.push(`…（其余 ${(info.subMessages?.length ?? 0) - maxSub} 条子消息已省略）`);
    }
    const joined = lines.join("\n");
    return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
  }

  const decoded = decodeSingleMessageBody(info.msgType, info.content);
  if (!decoded) return undefined;
  return decoded.length > maxChars ? `${decoded.slice(0, maxChars - 1)}…` : decoded;
}
