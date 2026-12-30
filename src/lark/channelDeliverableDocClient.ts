/**
 * src/lark/channelDeliverableDocClient.ts
 *
 * Thin-channel Feishu Cloud Doc (`docx`) overflow safeguard (`BL-58.3`).
 *
 * Design boundary (`docs/principles.md`):
 *   - Regular Cloud Doc authoring, rich XML/SVG layout, and executive-summary
 *     composition belong to the Agent's own skills/tools (`lark-cli docs +create`).
 *   - This bridge client stays strictly thin: it triggers ONLY as a physical
 *     overflow safeguard near Feishu CardKit's 30KB hard ceiling (default
 *     `24,000` chars) or when the agent explicitly declares `deliverable_doc` /
 *     `deliverable_doc_title` in `state.json`.
 *   - Zero hand-rolled Markdown layout parsers and zero host-local rendering
 *     tools: delegates Markdown -> native Feishu blocks (native tables, nested
 *     lists, rich inline runs) directly to Feishu's official OpenAPI
 *     `POST /open-apis/docx/v1/documents/blocks/convert` +
 *     `POST /open-apis/docx/v1/documents/:id/blocks/:id/descendant` under the
 *     bot's `tenant_access_token`.
 *   - Grants silent collaborative (`edit` by default, `need_notification: false`)
 *     permission to the originating group (`openchat`) or P2P user (`openid`).
 *   - Fail-open by contract: if the bot lacks `docx:document` /
 *     `docx:document.block:convert` scope (`99991672` / `99991679`) or any step
 *     fails, cleans up any empty draft doc, backs off scope failures for 10m,
 *     and returns `null` so CardKit chunked delivery takes over with zero loss.
 */

export const DEFAULT_DELIVERABLE_DOC_THRESHOLD_CHARS = 24_000;
const CONVERT_CHUNK_MAX_CHARS = 8_000;
const DESCENDANT_MAX_BLOCKS_PER_CALL = 700;
const SCOPE_BACKOFF_MS = 10 * 60_000;

export interface ConvertedDocxBlock {
  block_id: string;
  block_type: number;
  parent_id?: string;
  children?: string[];
  table?: {
    property?: Record<string, unknown>;
    [key: string]: unknown;
  };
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
    permission?: "edit" | "view";
  }): Promise<PublishedDeliverableDoc | null>;
}

/**
 * Split Markdown into convert-API-safe chunks without tearing fenced code
 * blocks or Markdown pipe tables in half (unless a single atomic unit itself
 * exceeds `maxChars`, in which case it splits cleanly on line boundaries).
 */
export function chunkMarkdownForConvert(
  markdown: string,
  maxChars = CONVERT_CHUNK_MAX_CHARS,
): string[] {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const lines = normalized.split("\n");
  const units: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    if (/^```/.test(trimmed)) {
      const fence: string[] = [raw];
      i += 1;
      while (i < lines.length) {
        fence.push(lines[i]!);
        const isClose = /^```\s*$/.test(lines[i]!.trim());
        i += 1;
        if (isClose) break;
      }
      units.push(fence.join("\n"));
      continue;
    }

    if (trimmed.startsWith("|")) {
      const table: string[] = [raw];
      i += 1;
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        table.push(lines[i]!);
        i += 1;
      }
      units.push(table.join("\n"));
      continue;
    }

    units.push(raw);
    i += 1;
  }

  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = "";
  };

  for (const unit of units) {
    if (!current) {
      if (unit.length <= maxChars) {
        current = unit;
      } else {
        // Oversized atomic unit: split on line boundaries to stay under API limits.
        const subLines = unit.split("\n");
        let sub = "";
        for (const sl of subLines) {
          if (sub && sub.length + 1 + sl.length > maxChars) {
            chunks.push(sub.trim());
            sub = sl;
          } else {
            sub = sub ? `${sub}\n${sl}` : sl;
          }
        }
        if (sub.trim()) chunks.push(sub.trim());
      }
      continue;
    }

    if (current.length + 1 + unit.length > maxChars) {
      flush();
      if (unit.length <= maxChars) {
        current = unit;
      } else {
        const subLines = unit.split("\n");
        let sub = "";
        for (const sl of subLines) {
          if (sub && sub.length + 1 + sl.length > maxChars) {
            chunks.push(sub.trim());
            sub = sl;
          } else {
            sub = sub ? `${sub}\n${sl}` : sl;
          }
        }
        if (sub.trim()) chunks.push(sub.trim());
      }
    } else {
      current = `${current}\n${unit}`;
    }
  }
  flush();

  return chunks;
}

/**
 * Remove read-only fields (`table.property.merge_info`) returned by Feishu's
 * `/blocks/convert` API so `/descendant` accepts native tables cleanly.
 */
export function sanitizeConvertedBlocksForDescendant(
  blocks: readonly ConvertedDocxBlock[],
): ConvertedDocxBlock[] {
  return blocks.map((block) => {
    if (
      block.block_type === 31 &&
      block.table &&
      typeof block.table === "object" &&
      block.table.property &&
      typeof block.table.property === "object" &&
      "merge_info" in block.table.property
    ) {
      const { merge_info: _readOnly, ...restProp } = block.table.property;
      return {
        ...block,
        table: {
          ...block.table,
          property: restProp,
        },
      };
    }
    return block;
  });
}

/**
 * Partition converted blocks into `/descendant` batches whose total block count
 * stays under Feishu's 1,000-block single-request cap while keeping every
 * top-level block's descendant subtree intact.
 */
export function batchConvertedBlocksForDescendant(
  firstLevelIds: readonly string[],
  blocks: readonly ConvertedDocxBlock[],
  maxBlocksPerCall = DESCENDANT_MAX_BLOCKS_PER_CALL,
): Array<{ children_id: string[]; descendants: ConvertedDocxBlock[] }> {
  const sanitized = sanitizeConvertedBlocksForDescendant(blocks);
  const byId = new Map<string, ConvertedDocxBlock>();
  for (const b of sanitized) {
    if (typeof b.block_id === "string" && b.block_id) {
      byId.set(b.block_id, b);
    }
  }

  const collectSubtree = (rootId: string): ConvertedDocxBlock[] => {
    const out: ConvertedDocxBlock[] = [];
    const seen = new Set<string>();
    const stack: string[] = [rootId];
    while (stack.length > 0) {
      const id = stack.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      if (!node) continue;
      out.push(node);
      if (Array.isArray(node.children)) {
        for (const childId of node.children) {
          if (typeof childId === "string" && !seen.has(childId)) {
            stack.push(childId);
          }
        }
      }
    }
    return out;
  };

  const batches: Array<{ children_id: string[]; descendants: ConvertedDocxBlock[] }> = [];
  let curIds: string[] = [];
  let curDesc: ConvertedDocxBlock[] = [];

  for (const rootId of firstLevelIds) {
    const subtree = collectSubtree(rootId);
    if (subtree.length === 0) continue;
    if (curIds.length > 0 && curDesc.length + subtree.length > maxBlocksPerCall) {
      batches.push({ children_id: curIds, descendants: curDesc });
      curIds = [];
      curDesc = [];
    }
    curIds.push(rootId);
    curDesc.push(...subtree);
  }
  if (curIds.length > 0) {
    batches.push({ children_id: curIds, descendants: curDesc });
  }
  return batches;
}

const GENERIC_SECTION_HEADING_RE =
  /^(?:(?:[一二三四五六七八九十百]+[、.．\s]+)|(?:[（(][一二三四五六七八九十\d]+[）)]\s*)|(?:\d+(?:\.\d+)*[、.．)\s]+))?(?:核心结论(?:速览|总览|摘要|与建议)?|结论(?:速览|总览|摘要)?|总览|摘要|概述|背景(?:与目标)?|前言|引言|目录|总结|现状总览|TL;?DR|Executive\s+Summary|Summary|Overview|Conclusion)$/i;

function isGenericSectionHeading(title: string): boolean {
  return GENERIC_SECTION_HEADING_RE.test(title.trim());
}

function cleanDocTitle(raw: string): string {
  return raw
    .replace(/^用户[（(][^）)\n]{1,40}[）)]\s*(?:请求|提问|询问|反馈)\s*[:：]\s*/u, "")
    .replace(/^(?:请|帮忙|帮我|麻烦)\s*(?:分析|梳理|整理|总结|排查|调研|评估|写一份|出一份)?(?:一下|下)?\s*/u, "")
    .replace(/[#*`[\]]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[。？！?!.,，；;：:]+$/u, "")
    .trim()
    .slice(0, 64);
}

/**
 * Derive a meaningful document title:
 *   1. Explicit `state.json.deliverable_doc_title`
 *   2. Document-level `# H1` ONLY if it is not a generic section label
 *   3. Semantic `topicTitle` (from `state.json.title`, session record, or Turn-1 prompt)
 *   4. First non-generic `## H2` / `### H3`
 *   5. Fallback `"专项交付报告"`
 */
export function deriveDeliverableDocTitle(opts: {
  explicitTitle?: string;
  topicTitle?: string;
  markdown: string;
}): string {
  const cleanBasic = (s: string) =>
    s
      .replace(/[#*`[\]]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64);

  if (opts.explicitTitle && cleanBasic(opts.explicitTitle)) {
    return cleanBasic(opts.explicitTitle);
  }

  const h1Match = /^#\s+(.+)$/m.exec(opts.markdown);
  if (h1Match?.[1]) {
    const candidate = cleanBasic(h1Match[1]);
    if (candidate && !isGenericSectionHeading(candidate)) {
      return candidate;
    }
  }

  if (opts.topicTitle) {
    const cleanedTopic = cleanDocTitle(opts.topicTitle);
    if (cleanedTopic && !isGenericSectionHeading(cleanedTopic)) {
      return cleanedTopic;
    }
  }

  for (const m of opts.markdown.matchAll(/^#{2,3}\s+(.+)$/gm)) {
    const candidate = cleanBasic(m[1] ?? "");
    if (candidate && !isGenericSectionHeading(candidate)) {
      return candidate;
    }
  }

  return "专项交付报告";
}

function stripTrailingOrphanChrome(text: string): string {
  const lines = text.trimEnd().split("\n");
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!.trim();
    if (
      !last ||
      /^#{1,6}\s+/.test(last) ||
      /^(?:-{3,}|\*{3,}|_{3,})$/.test(last)
    ) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join("\n").trimEnd();
}

export function buildDeliverableDocSummaryCardBody(opts: {
  title: string;
  docUrl: string;
  fullMarkdown: string;
  previewMaxChars?: number;
}): string {
  const maxPreview = opts.previewMaxChars ?? 1_100;
  const normalized = opts.fullMarkdown
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/^(?:(?:-{3,}|\*{3,}|_{3,})\s*\n+)+/, "");
  let preview = normalized;

  if (normalized.length > maxPreview) {
    const cutWindow = normalized.slice(0, maxPreview);
    const paraBreak = cutWindow.lastIndexOf("\n\n");
    const lineBreak = cutWindow.lastIndexOf("\n");
    const cutAt =
      paraBreak >= Math.floor(maxPreview * 0.4)
        ? paraBreak
        : lineBreak >= Math.floor(maxPreview * 0.45)
          ? lineBreak
          : maxPreview;
    let slice = normalized.slice(0, cutAt).trimEnd();
    // Close any dangling triple-backtick code fence before cleaning orphan headings.
    const fenceCount = (slice.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      slice += "\n```";
    }
    const cleaned = stripTrailingOrphanChrome(slice);
    preview = cleaned ? `${cleaned}\n\n…` : `${slice}\n\n…`;
  }

  return (
    `${preview}\n\n---\n` +
    `📄 **完整交付物已生成飞书云文档**（全文 ${normalized.length.toLocaleString("en-US")} 字，支持客户端内协作编辑与划词评论）：\n` +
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

function isMissingScopeCode(code: number | undefined, text: string): boolean {
  return (
    code === 99991672 ||
    code === 99991679 ||
    text.includes("99991672") ||
    text.includes("99991679")
  );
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
    permission?: "edit" | "view";
  }): Promise<PublishedDeliverableDoc | null> {
    const now = this.#now();
    if (now < this.#scopeBackoffUntil) return null;

    const ch = this.#resolveChannel();
    if (!ch) return null;

    const docTitle = opts.title.trim().slice(0, 80) || "专项交付报告";
    const chunks = chunkMarkdownForConvert(opts.markdown);
    if (chunks.length === 0) return null;

    let createdDocId: string | undefined;

    try {
      // 1. Convert Markdown chunks into native Feishu Docx block trees first so
      //    missing `docx:document.block:convert` scope fails fast BEFORE creating
      //    any empty document in Drive.
      const convertedBatches: Array<{
        children_id: string[];
        descendants: ConvertedDocxBlock[];
      }> = [];

      for (const chunk of chunks) {
        const convertRes = await ch.rawClient.request<{
          code?: number;
          msg?: string;
          data?: {
            first_level_block_ids?: string[];
            blocks?: ConvertedDocxBlock[];
          };
        }>({
          method: "POST",
          url: "/open-apis/docx/v1/documents/blocks/convert",
          data: {
            content_type: "markdown",
            content: chunk,
          },
        });
        if (typeof convertRes.code === "number" && convertRes.code !== 0) {
          const err = new Error(
            convertRes.msg || `docx blocks/convert failed (${convertRes.code})`,
          );
          (err as unknown as Record<string, unknown>)["code"] = convertRes.code;
          throw err;
        }
        const firstIds = convertRes.data?.first_level_block_ids ?? [];
        const blocks = convertRes.data?.blocks ?? [];
        if (firstIds.length > 0 && blocks.length > 0) {
          convertedBatches.push(
            ...batchConvertedBlocksForDescendant(firstIds, blocks),
          );
        }
      }

      if (convertedBatches.length === 0) return null;

      // 2. Create target Feishu Cloud Doc (`docx`).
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
        const err = new Error(
          createRes.msg || `docx create failed (${createRes.code})`,
        );
        (err as unknown as Record<string, unknown>)["code"] = createRes.code;
        throw err;
      }
      const documentId = createRes.data?.document?.document_id;
      if (!documentId) return null;
      createdDocId = documentId;

      // 3. Append converted native block subtrees via `/descendant`.
      for (const batch of convertedBatches) {
        const appendRes = await ch.rawClient.request<{
          code?: number;
          msg?: string;
        }>({
          method: "POST",
          url: `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/descendant`,
          params: { document_revision_id: -1 },
          data: {
            index: -1,
            children_id: batch.children_id,
            descendants: batch.descendants,
          },
        });
        if (typeof appendRes.code === "number" && appendRes.code !== 0) {
          const err = new Error(
            appendRes.msg || `docx descendant append failed (${appendRes.code})`,
          );
          (err as unknown as Record<string, unknown>)["code"] = appendRes.code;
          throw err;
        }
      }

      // 4. Grant silent collaborative permission (`edit` by default) to the
      //    originating Feishu chat (`openchat`) or P2P user (`openid`).
      const perm = opts.permission ?? "edit";
      if (opts.chatType !== "p2p" && opts.chatId.startsWith("oc_")) {
        await ch.rawClient
          .request({
            method: "POST",
            url: `/open-apis/drive/v1/permissions/${encodeURIComponent(documentId)}/members`,
            params: { type: "docx", need_notification: false },
            data: {
              member_type: "openchat",
              member_id: opts.chatId,
              perm,
            },
          })
          .catch((permErr) => {
            console.warn(
              "[channel.deliverableDoc] openchat permission grant warning:",
              permErr,
            );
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
              perm,
            },
          })
          .catch((permErr) => {
            console.warn(
              "[channel.deliverableDoc] openid permission grant warning:",
              permErr,
            );
          });
      }

      console.log(
        `[channel.deliverableDoc] published doc=${documentId} title=${JSON.stringify(docTitle)} chars=${opts.markdown.length} chunks=${chunks.length} batches=${convertedBatches.length} perm=${perm}`,
      );

      return {
        documentId,
        title: docTitle,
        url: `https://feishu.cn/docx/${documentId}`,
      };
    } catch (err) {
      // Avoid leaving empty/partial orphan docs in Drive on write failure.
      if (createdDocId) {
        await ch.rawClient
          .request({
            method: "DELETE",
            url: `/open-apis/drive/v1/files/${encodeURIComponent(createdDocId)}`,
            params: { type: "docx" },
          })
          .catch(() => {});
      }

      const { code, text } = extractErrorCodeAndText(err);
      if (isMissingScopeCode(code, text)) {
        this.#scopeBackoffUntil = now + SCOPE_BACKOFF_MS;
        console.warn(
          `[channel.deliverableDoc] bot lacks docx convert/document scope (enable docx:document, docx:document.block:convert & drive:drive; falling back to card delivery, backing off 10m): ${text.slice(0, 240)}`,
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
