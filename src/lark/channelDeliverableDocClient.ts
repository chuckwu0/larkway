/**
 * src/lark/channelDeliverableDocClient.ts
 *
 * Channel-SDK-backed Feishu Cloud Doc (`docx`) deliverable publisher.
 *
 * Solves `BL-58.3` (30KB CardKit truncation & unreadable multi-screen thread
 * cards) strictly under the bot's own `tenant_access_token` (`rawClient`, zero
 * `user_access_token`, zero new SDK dependencies):
 *   1. Creates a native Feishu `docx` document (`POST /open-apis/docx/v1/documents`).
 *   2. Converts Markdown into structured Feishu `docx` blocks (headings `H1..H5`,
 *      fenced code blocks, bullets, numbered lists, blockquotes, dividers, and
 *      rich inline `**bold**` / `` `code` `` / `[label](https://...)` runs)
 *      in safe `<= 40`-block batches.
 *   3. Silently grants `view` permission (`need_notification: false`, 0 Drive
 *      spam) to the current Feishu group (`member_type: "openchat"`, `oc_*`) or
 *      P2P user (`member_type: "openid"`, `ou_*`).
 *   4. Returns `{ documentId, url }` and a compact executive-summary card body
 *      that links directly to the Feishu Cloud Doc.
 *
 * Fail-open by contract: if the bot lacks `docx:document` scope (`99991672`,
 * backed off for 10m to avoid repeat retries) or any API step fails, returns
 * `null` so the caller falls back to standard card + overflow delivery with
 * zero data loss.
 */

export const DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS = 6_000;
const BLOCK_BATCH_SIZE = 40;
const SCOPE_BACKOFF_MS = 10 * 60_000;

interface DocxInlineRun {
  text_run: {
    content: string;
    text_element_style?: {
      bold?: boolean;
      inline_code?: boolean;
      link?: { url: string };
    };
  };
}

export interface DeliverableDocxBlock {
  block_type: number;
  [key: string]: unknown;
}

export interface OutboundDeliverableDocLarkChannel {
  rawClient: {
    request<T = unknown>(opts: {
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      url: string;
      params?: Record<string, unknown>;
      data?: unknown;
    }): Promise<T>;
  };
}

export interface PublishedDeliverableDoc {
  documentId: string;
  title: string;
  url: string;
}

export interface OutboundDeliverableDocClient {
  publishMarkdownDoc(opts: {
    chatId: string;
    chatType?: string;
    senderOpenId?: string;
    title: string;
    markdown: string;
  }): Promise<PublishedDeliverableDoc | null>;
}

const CODE_LANG_MAP: Record<string, number> = {
  plaintext: 1,
  text: 1,
  bash: 7,
  sh: 7,
  shell: 7,
  zsh: 7,
  c: 8,
  cpp: 10,
  css: 12,
  diff: 1,
  dockerfile: 17,
  go: 22,
  golang: 22,
  html: 24,
  java: 29,
  javascript: 30,
  js: 30,
  json: 28,
  kotlin: 32,
  markdown: 39,
  md: 39,
  python: 49,
  py: 49,
  ruby: 52,
  rust: 53,
  sql: 56,
  swift: 61,
  typescript: 63,
  ts: 63,
  tsx: 63,
  jsx: 30,
  xml: 66,
  yaml: 67,
  yml: 67,
};

export function parseInlineMarkdownToDocxRuns(line: string): DocxInlineRun[] {
  if (!line) return [{ text_run: { content: "" } }];
  const runs: DocxInlineRun[] = [];
  const tokenRe =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIndex) {
      runs.push({ text_run: { content: line.slice(lastIndex, match.index) } });
    }
    if (match[1] !== undefined) {
      runs.push({
        text_run: {
          content: match[1],
          text_element_style: { inline_code: true },
        },
      });
    } else if (match[2] !== undefined) {
      runs.push({
        text_run: {
          content: match[2],
          text_element_style: { bold: true },
        },
      });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      runs.push({
        text_run: {
          content: match[3],
          text_element_style: {
            link: { url: encodeURIComponent(match[4]) },
          },
        },
      });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    runs.push({ text_run: { content: line.slice(lastIndex) } });
  }
  return runs.length > 0 ? runs : [{ text_run: { content: line } }];
}

export function convertMarkdownToDeliverableDocxBlocks(
  markdown: string,
  maxBlocks = 400,
): DeliverableDocxBlock[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: DeliverableDocxBlock[] = [];
  let i = 0;

  while (i < lines.length && blocks.length < maxBlocks) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const langKey = (fenceMatch[1] ?? "").toLowerCase();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing ```
      const codeBody = codeLines.join("\n").slice(0, 16_000) || " ";
      blocks.push({
        block_type: 14,
        code: {
          style: {
            language: CODE_LANG_MAP[langKey] ?? 1,
            wrap: true,
          },
          elements: [{ text_run: { content: codeBody } }],
        },
      });
      continue;
    }

    // Horizontal divider
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ block_type: 22, divider: {} });
      i += 1;
      continue;
    }

    // Heading 1..5 (`block_type` 3..7)
    const headingMatch = /^(#{1,5})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length; // 1..5
      const headingKey = `heading${level}`;
      blocks.push({
        block_type: 2 + level,
        [headingKey]: {
          elements: parseInlineMarkdownToDocxRuns(headingMatch[2]!.trim()),
        },
      });
      i += 1;
      continue;
    }

    // Blockquote
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      blocks.push({
        block_type: 15,
        quote: {
          elements: parseInlineMarkdownToDocxRuns(quoteMatch[1]!.trim() || " "),
        },
      });
      i += 1;
      continue;
    }

    // Bullet list
    const bulletMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      blocks.push({
        block_type: 12,
        bullet: {
          elements: parseInlineMarkdownToDocxRuns(bulletMatch[1]!.trim()),
        },
      });
      i += 1;
      continue;
    }

    // Ordered list
    const orderedMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (orderedMatch) {
      blocks.push({
        block_type: 13,
        ordered: {
          elements: parseInlineMarkdownToDocxRuns(orderedMatch[1]!.trim()),
        },
      });
      i += 1;
      continue;
    }

    // Markdown table row cluster -> preserve exact tabular alignment as a clean wrapped code block
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const tableLines: string[] = [];
      while (
        i < lines.length &&
        lines[i]!.trim().startsWith("|")
      ) {
        tableLines.push(lines[i]!.trim());
        i += 1;
      }
      blocks.push({
        block_type: 14,
        code: {
          style: { language: 1, wrap: false },
          elements: [{ text_run: { content: tableLines.join("\n").slice(0, 12_000) } }],
        },
      });
      continue;
    }

    // Standard paragraph
    blocks.push({
      block_type: 2,
      text: {
        elements: parseInlineMarkdownToDocxRuns(rawLine.slice(0, 4_000)),
      },
    });
    i += 1;
  }

  if (i < lines.length) {
    blocks.push({
      block_type: 2,
      text: {
        elements: [
          {
            text_run: {
              content: `…（其余 ${lines.length - i} 行已省略）`,
            },
          },
        ],
      },
    });
  }

  return blocks;
}

export function deriveDeliverableDocTitle(opts: {
  explicitTitle?: string;
  topicTitle?: string;
  markdown: string;
}): string {
  const clean = (s: string) =>
    s
      .replace(/[#*`[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64);

  if (opts.explicitTitle && clean(opts.explicitTitle)) {
    return clean(opts.explicitTitle);
  }
  const h1 = /^#{1,3}\s+(.+)$/m.exec(opts.markdown);
  if (h1?.[1] && clean(h1[1])) {
    return clean(h1[1]);
  }
  if (opts.topicTitle && clean(opts.topicTitle)) {
    return `${clean(opts.topicTitle)} — 详细报告`;
  }
  return "专项交付报告";
}

export function buildDeliverableDocSummaryCardBody(opts: {
  title: string;
  docUrl: string;
  fullMarkdown: string;
  previewMaxChars?: number;
}): string {
  const maxPreview = opts.previewMaxChars ?? 900;
  const normalized = opts.fullMarkdown.trim();
  let preview = normalized;

  if (normalized.length > maxPreview) {
    const cutWindow = normalized.slice(0, maxPreview);
    const paraBreak = cutWindow.lastIndexOf("\n\n");
    const lineBreak = cutWindow.lastIndexOf("\n");
    const cutAt =
      paraBreak >= Math.floor(maxPreview * 0.45)
        ? paraBreak
        : lineBreak >= Math.floor(maxPreview * 0.5)
          ? lineBreak
          : maxPreview;
    preview = `${normalized.slice(0, cutAt).trimEnd()}\n\n…`;
    // Close any dangling triple-backtick code fence so card markdown stays valid.
    const fenceCount = (preview.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      preview += "\n```";
    }
  }

  return (
    `${preview}\n\n---\n` +
    `📄 **完整交付物已生成飞书云文档**（全文 ${normalized.length.toLocaleString("en-US")} 字，支持客户端内沉浸阅读与划词评论）：\n` +
    `👉 [《${opts.title}》](${opts.docUrl})`
  );
}

function extractErrorCodeAndText(err: unknown): { code?: number; text: string } {
  const parts: string[] = [];
  let code: number | undefined;
  if (err instanceof Error) parts.push(err.message);
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec["code"] === "number") code = rec["code"];
    if (typeof rec["msg"] === "string") parts.push(rec["msg"]);
    const resp = rec["response"] as Record<string, unknown> | undefined;
    const data = resp?.["data"] as Record<string, unknown> | undefined;
    if (typeof data?.["code"] === "number") code = data["code"];
    if (typeof data?.["msg"] === "string") parts.push(data["msg"]);
  }
  return { code, text: parts.join(" ") };
}

export class ChannelDeliverableDocClient implements OutboundDeliverableDocClient {
  readonly #resolveChannel: () => OutboundDeliverableDocLarkChannel | null;
  readonly #now: () => number;
  #scopeBackoffUntil = 0;

  constructor(opts: {
    resolveChannel: () => OutboundDeliverableDocLarkChannel | null;
    now?: () => number;
  }) {
    this.#resolveChannel = opts.resolveChannel;
    this.#now = opts.now ?? (() => Date.now());
  }

  async publishMarkdownDoc(opts: {
    chatId: string;
    chatType?: string;
    senderOpenId?: string;
    title: string;
    markdown: string;
  }): Promise<PublishedDeliverableDoc | null> {
    const now = this.#now();
    if (now < this.#scopeBackoffUntil) return null;

    const ch = this.#resolveChannel();
    if (!ch) return null;

    const docTitle = opts.title.trim().slice(0, 80) || "专项交付报告";

    try {
      const createRes = await ch.rawClient.request<{
        code?: number;
        msg?: string;
        data?: { document?: { document_id?: string } };
      }>({
        method: "POST",
        url: "/open-apis/docx/v1/documents",
        data: { title: docTitle },
      });
      if (typeof createRes.code === "number" && createRes.code !== 0) {
        const err = new Error(createRes.msg || `docx create failed (${createRes.code})`);
        (err as unknown as Record<string, unknown>)["code"] = createRes.code;
        throw err;
      }
      const documentId = createRes.data?.document?.document_id;
      if (!documentId) return null;

      const blocks = convertMarkdownToDeliverableDocxBlocks(opts.markdown);
      for (let offset = 0; offset < blocks.length; offset += BLOCK_BATCH_SIZE) {
        const chunk = blocks.slice(offset, offset + BLOCK_BATCH_SIZE);
        const appendRes = await ch.rawClient.request<{ code?: number; msg?: string }>({
          method: "POST",
          url: `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
          params: { document_revision_id: -1 },
          data: { children: chunk },
        });
        if (typeof appendRes.code === "number" && appendRes.code !== 0) {
          const err = new Error(appendRes.msg || `docx blocks append failed (${appendRes.code})`);
          (err as unknown as Record<string, unknown>)["code"] = appendRes.code;
          throw err;
        }
      }

      // Grant silent view permission to the target chat (`openchat`) or P2P user (`openid`).
      if (opts.chatType !== "p2p" && opts.chatId.startsWith("oc_")) {
        await ch.rawClient
          .request({
            method: "POST",
            url: `/open-apis/drive/v1/permissions/${encodeURIComponent(documentId)}/members`,
            params: { type: "docx", need_notification: false },
            data: {
              member_type: "openchat",
              member_id: opts.chatId,
              perm: "view",
            },
          })
          .catch((permErr) => {
            console.warn("[channel.deliverableDoc] openchat permission grant warning:", permErr);
          });
      } else if (opts.senderOpenId && opts.senderOpenId.startsWith("ou_")) {
        await ch.rawClient
          .request({
            method: "POST",
            url: `/open-apis/drive/v1/permissions/${encodeURIComponent(documentId)}/members`,
            params: { type: "docx", need_notification: false },
            data: {
              member_type: "openid",
              member_id: opts.senderOpenId,
              perm: "view",
            },
          })
          .catch((permErr) => {
            console.warn("[channel.deliverableDoc] openid permission grant warning:", permErr);
          });
      }

      return {
        documentId,
        title: docTitle,
        url: `https://feishu.cn/docx/${documentId}`,
      };
    } catch (err) {
      const { code, text } = extractErrorCodeAndText(err);
      if (code === 99991672 || text.includes("99991672")) {
        this.#scopeBackoffUntil = now + SCOPE_BACKOFF_MS;
        console.warn(
          `[channel.deliverableDoc] bot lacks docx:document scope for long-deliverable auto-doc (enable docx:document & drive:drive; falling back to card delivery, backing off 10m): ${text.slice(0, 240)}`,
        );
        return null;
      }
      console.warn(
        `[channel.deliverableDoc] failed to publish deliverable docx (falling back to card delivery): ${text.slice(0, 240)}`,
      );
      return null;
    }
  }
}
