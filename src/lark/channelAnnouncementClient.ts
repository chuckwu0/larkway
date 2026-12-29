/**
 * src/lark/channelAnnouncementClient.ts
 *
 * Channel-SDK-backed outbound transport for per-group Feishu Native Group
 * Announcement Agent Info Dashboards (`group_lobby.status_board`).
 *
 * Renders a cross-validated 4-zone Bento + Linear dashboard inside `📢 群公告`:
 *   1. `驻场 Agent 看板` (`Heading 3` anchor) + 2-column `[58, 42]` `Grid`
 *      containing two matched neutral-monochrome rounded Bento `Callout` cards
 *      (`background_color: 15, border_color: 7`):
 *      - Left card (`58%`): Agent identity, mode pill, peers, role & group charter.
 *      - Right card (`42%`): Live KPI counters & patrol heartbeat pulse.
 *   2. Conditional Action Spotlight (`Callout` at root — rendered ONLY when
 *      human decision `待拍板` or patrol data-source failure exists; invisible
 *      in steady state to avoid banner blindness).
 *   3. `任务进展` (`Heading 5` + `750px` 3-column `Table` `[88, 252, 410]`,
 *      `header_row: true`): `状态 | 任务话题 | 当前进展`, using monospaced
 *      `inline_code` chips for step counters (`2/4`) and archive timestamps.
 *   4. `值守与定时巡检` (`Heading 5` + lightweight left-rail `QuoteContainer`,
 *      `block_type: 34`): single-line daemon telemetry rows (zero 2nd spreadsheet).
 *
 * All operations execute strictly under the bot's own `tenant_access_token`
 * (`LarkChannel.rawClient`, zero `user_access_token`, zero `@所有人` chat spam),
 * preserving any human-authored announcement blocks above the anchor heading.
 */

export interface DocxBlock {
  block_type: number;
  [key: string]: unknown;
}

export type DocxInlineElement =
  | {
      text_run: {
        content: string;
        text_element_style?: {
          bold?: boolean;
          inline_code?: boolean;
          text_color?: number;
          background_color?: number;
          link?: { url: string };
        };
      };
    }
  | {
      mention_user: {
        user_id: string;
      };
    };

export interface BentoCalloutCardSpec {
  backgroundColor: number;
  /** Must be a Feishu base FontColor/BorderColor enum (`1..7`, e.g. `7` for gray). */
  borderColor: number;
  emojiId: string;
  /** Rich inline elements (`\n` soft breaks keep multi-line cards in 1 block). */
  elements: DocxInlineElement[];
}

export interface StructuredAnnouncement3ColRow {
  col0: DocxInlineElement[];
  col1: DocxInlineElement[];
  col2: DocxInlineElement[];
}

export interface StructuredAnnouncementBoardPayload {
  /** Root anchor heading text (must include `DEFAULT_MANAGED_SECTION_MARKER`). */
  headingText: string;
  /** Zone 1: 2-column Bento Header (`[58, 42]`). */
  heroBento: {
    widthRatios: [number, number];
    leftCard: BentoCalloutCardSpec;
    rightCard: BentoCalloutCardSpec;
  };
  /** Zone 2: Conditional Spotlight Callouts (empty in normal unblocked state). */
  spotlights: BentoCalloutCardSpec[];
  /** Zone 3: `750px` 3-column task progress table (or subtle empty-state bar). */
  taskSection?: {
    sectionTitle: string;
    headers: [string, string, string];
    columnWidths: [number, number, number];
    rows: StructuredAnnouncement3ColRow[];
    emptyPlaceholder?: DocxInlineElement[];
  };
  /** Zone 4: Lightweight vertical-rail schedule & patrol telemetry container. */
  telemetrySection?: {
    sectionTitle: string;
    elements: DocxInlineElement[];
  };
  /** Zone 5: Compact quick-command & interaction cheat sheet rail. */
  usageSection?: {
    sectionTitle: string;
    elements: DocxInlineElement[];
  };
}

export interface AnnouncementMeta {
  announcementType?: "doc" | "docx";
  revisionId?: number;
}

export interface OutboundAnnouncementBoardClient {
  getAnnouncementMeta(chatId: string): Promise<AnnouncementMeta>;
  replaceManagedAnnouncementBoard(
    chatId: string,
    payload: StructuredAnnouncementBoardPayload,
    opts?: { sectionMarker?: string; announcementType?: "doc" | "docx" },
  ): Promise<void>;
}

/**
 * Feishu Docx `table` creation allows `row_size` in `1..9` per `create` call
 * (1 header row + up to 8 task rows per table chunk).
 */
const MAX_TABLE_DATA_ROWS_PER_CHUNK = 8;
const BATCH_UPDATE_REQUEST_LIMIT = 120;

export const DEFAULT_MANAGED_SECTION_MARKER = "驻场 Agent 看板";
const LEGACY_MANAGED_SECTION_MARKERS = [
  "驻场 Agent 看板",
  "任务看板",
  "群任务看板",
  "群任务与巡检总控台",
] as const;

interface RawDocxBlockItem {
  block_id?: string;
  parent_id?: string;
  children?: string[];
  block_type: number;
  table?: {
    cells?: string[];
  };
  [key: string]: unknown;
}

type BatchUpdateRequestItem =
  | {
      block_id: string;
      update_text_elements: {
        elements: DocxInlineElement[];
      };
    }
  | {
      block_id: string;
      update_grid_column_width_ratio: {
        width_ratios: number[];
      };
    };

export interface OutboundAnnouncementLarkChannel {
  rawClient: {
    im?: {
      v1?: {
        chatAnnouncement?: {
          get(payload: {
            path: { chat_id: string };
            params?: { user_id_type?: "open_id" | "user_id" | "union_id" };
          }): Promise<{
            code?: number;
            msg?: string;
            data?: {
              content?: string;
              revision?: string;
            };
          }>;
          patch(payload: {
            path: { chat_id: string };
            data: {
              revision: string;
              requests?: string[];
            };
          }): Promise<{
            code?: number;
            msg?: string;
          }>;
        };
      };
    };
    docx: {
      v1: {
        chatAnnouncement: {
          get(payload: {
            path: { chat_id: string };
            params?: { user_id_type?: "open_id" };
          }): Promise<{
            code?: number;
            msg?: string;
            data?: {
              revision_id?: number;
              announcement_type?: "doc" | "docx";
            };
          }>;
        };
        chatAnnouncementBlock: {
          list(payload: {
            path: { chat_id: string };
            params?: {
              revision_id?: number;
              page_token?: string;
              page_size?: number;
              user_id_type?: "open_id";
            };
          }): Promise<{
            code?: number;
            msg?: string;
            data?: {
              items?: RawDocxBlockItem[];
              has_more?: boolean;
              page_token?: string;
            };
          }>;
          batchUpdate(payload: {
            path: { chat_id: string };
            params?: { revision_id?: number; user_id_type?: "open_id" };
            data: { requests: BatchUpdateRequestItem[] };
          }): Promise<unknown>;
        };
        chatAnnouncementBlockChildren: {
          get(payload: {
            path: { chat_id: string; block_id: string };
            params?: {
              revision_id?: number;
              page_token?: string;
              page_size?: number;
              user_id_type?: "open_id";
            };
          }): Promise<{
            code?: number;
            msg?: string;
            data?: {
              items?: RawDocxBlockItem[];
              has_more?: boolean;
              page_token?: string;
            };
          }>;
          batchDelete(payload: {
            path: { chat_id: string; block_id: string };
            params?: { revision_id?: number };
            data: { start_index: number; end_index: number };
          }): Promise<unknown>;
          create(payload: {
            path: { chat_id: string; block_id: string };
            params?: { revision_id?: number; user_id_type?: "open_id" };
            data: { children: DocxBlock[]; index?: number };
          }): Promise<{
            code?: number;
            msg?: string;
            data?: {
              children?: RawDocxBlockItem[];
            };
          }>;
        };
      };
    };
  };
}

const TEXT_CONTAINER_KEYS = [
  "page",
  "text",
  "heading1",
  "heading2",
  "heading3",
  "heading4",
  "heading5",
  "heading6",
  "heading7",
  "heading8",
  "heading9",
  "bullet",
  "ordered",
  "code",
  "quote",
  "todo",
] as const;

export function extractDocxBlockPlainText(block: RawDocxBlockItem): string {
  const parts: string[] = [];
  for (const key of TEXT_CONTAINER_KEYS) {
    const container = block[key];
    if (!container || typeof container !== "object") continue;
    const elements = (container as Record<string, unknown>)["elements"];
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (!el || typeof el !== "object") continue;
      const tr = (el as Record<string, unknown>)["text_run"];
      if (tr && typeof tr === "object") {
        const content = (tr as Record<string, unknown>)["content"];
        if (typeof content === "string") parts.push(content);
      }
      const mu = (el as Record<string, unknown>)["mention_user"];
      if (mu && typeof mu === "object") {
        const uid = (mu as Record<string, unknown>)["user_id"];
        if (typeof uid === "string") parts.push(`@${uid}`);
      }
    }
  }
  return parts.join("");
}

export function downgradeMentionUsersInElements(
  elements: readonly DocxInlineElement[],
): DocxInlineElement[] {
  return elements.map((el) => {
    if ("mention_user" in el) {
      const uid = el.mention_user.user_id || "user";
      return {
        text_run: {
          content: `@${uid}`,
          text_element_style: { bold: true },
        },
      };
    }
    return el;
  });
}

function extractErrorDetails(err: unknown): { status?: number; code?: number; text: string } {
  const parts: string[] = [];
  let status: number | undefined;
  let code: number | undefined;
  if (err instanceof Error) parts.push(err.message);
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec["status"] === "number") status = rec["status"];
    if (typeof rec["code"] === "number") code = rec["code"];
    if (typeof rec["code"] === "string") parts.push(rec["code"]);
    if (typeof rec["msg"] === "string") parts.push(rec["msg"]);
    if (rec["response"] && typeof rec["response"] === "object") {
      const resp = rec["response"] as Record<string, unknown>;
      if (typeof resp["status"] === "number") status = resp["status"];
      const data = resp["data"];
      if (data && typeof data === "object") {
        const dRec = data as Record<string, unknown>;
        if (typeof dRec["code"] === "number") code = dRec["code"];
        if (typeof dRec["msg"] === "string") parts.push(dRec["msg"]);
      }
    }
  }
  return { status, code, text: parts.join(" ").toLowerCase() };
}

function isCrossAppOrInvalidMentionError(err: unknown): boolean {
  const { code, text } = extractErrorDetails(err);
  return (
    code === 99992361 ||
    code === 232024 ||
    code === 95020 ||
    text.includes("99992361") ||
    text.includes("232024") ||
    text.includes("open_id cross app") ||
    text.includes("cross app") ||
    text.includes("invalid user_id") ||
    text.includes("visibility of the app")
  );
}

function isLegacyDocNotSupportedInDocxError(err: unknown): boolean {
  const { code, text } = extractErrorDetails(err);
  return (
    code === 1772006 ||
    code === 232097 ||
    text.includes("1772006") ||
    text.includes("announcement type is not supported")
  );
}

function isRetryableOrRateLimited(err: unknown): boolean {
  const { status, code, text } = extractErrorDetails(err);
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  if (code === 99991400 || code === 232019 || code === 95023) return true;
  return (
    text.includes("socket hang up") ||
    text.includes("econnreset") ||
    text.includes("etimedout") ||
    text.includes("econnrefused") ||
    text.includes("connect timeout") ||
    text.includes("99991400") ||
    text.includes("232019") ||
    text.includes("95023") ||
    text.includes("revision too old") ||
    text.includes("too many requests") ||
    text.includes("frequency limit")
  );
}

async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { maxAttempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 450;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts || !isRetryableOrRateLimited(err)) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise<void>((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export function computeManagedAnnouncementSplice(
  existingChildren: readonly RawDocxBlockItem[],
  sectionMarker: string = DEFAULT_MANAGED_SECTION_MARKER,
): { deleteStart: number; deleteEnd: number; insertIndex: number } {
  const markers =
    sectionMarker === DEFAULT_MANAGED_SECTION_MARKER
      ? LEGACY_MANAGED_SECTION_MARKERS
      : [sectionMarker];
  const markerIdx = existingChildren.findIndex((blk) => {
    const plain = extractDocxBlockPlainText(blk);
    return markers.some((m) => plain.includes(m));
  });
  if (markerIdx >= 0) {
    return {
      deleteStart: markerIdx,
      deleteEnd: existingChildren.length,
      insertIndex: markerIdx,
    };
  }

  let lastHumanIdx = -1;
  for (let i = 0; i < existingChildren.length; i++) {
    const blk = existingChildren[i]!;
    const isBlankTextPlaceholder =
      blk.block_type === 2 && extractDocxBlockPlainText(blk).trim().length === 0;
    if (!isBlankTextPlaceholder) {
      lastHumanIdx = i;
    }
  }

  const start = lastHumanIdx + 1;
  return {
    deleteStart: start,
    deleteEnd: existingChildren.length,
    insertIndex: start,
  };
}

function headerCellText(label: string): DocxInlineElement[] {
  return [{ text_run: { content: label, text_element_style: { bold: true } } }];
}

// ── Legacy Feishu `doc` 1.0 (`im.v1.chatAnnouncement`) converter & splice ──

interface LegacyDocRgbColor {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

export interface LegacyDocReadBlock {
  type?: string;
  location?: { zoneId?: string; startIndex?: number; endIndex?: number };
  paragraph?: {
    elements?: Array<{
      type?: string;
      textRun?: { text?: string };
      person?: { openId?: string };
    }>;
    location?: { zoneId?: string; startIndex?: number; endIndex?: number };
  };
  [key: string]: unknown;
}

function rgb(red: number, green: number, blue: number): LegacyDocRgbColor {
  return { red, green, blue, alpha: 1.0 };
}

function mapDocxTextColorToLegacyRgb(color?: number): LegacyDocRgbColor | undefined {
  switch (color) {
    case 1:
      return rgb(216, 57, 49);
    case 2:
      return rgb(222, 120, 2);
    case 3:
      return rgb(220, 155, 4);
    case 4:
      return rgb(46, 161, 33);
    case 5:
      return rgb(36, 91, 219);
    case 6:
      return rgb(100, 37, 208);
    case 7:
      return rgb(143, 149, 158);
    default:
      return undefined;
  }
}

function mapDocxInlineBgToLegacyRgb(bg?: number): LegacyDocRgbColor | undefined {
  switch (bg) {
    case 1:
      return rgb(251, 191, 188);
    case 2:
      return rgb(254, 212, 164);
    case 3:
      return rgb(255, 246, 122);
    case 4:
      return rgb(183, 237, 177);
    case 5:
      return rgb(186, 206, 253);
    case 6:
      return rgb(205, 178, 250);
    case 7:
    case 15:
      return rgb(222, 224, 227);
    default:
      return undefined;
  }
}

function mapCalloutColorsToLegacyRgb(
  backgroundColor: number,
): { bg: LegacyDocRgbColor; border: LegacyDocRgbColor } {
  switch (backgroundColor) {
    case 1:
      return { bg: rgb(254, 241, 241), border: rgb(251, 191, 188) };
    case 2:
      return { bg: rgb(255, 245, 235), border: rgb(254, 212, 164) };
    case 3:
      return { bg: rgb(254, 255, 240), border: rgb(255, 246, 122) };
    case 4:
      return { bg: rgb(240, 251, 239), border: rgb(183, 237, 177) };
    case 5:
      return { bg: rgb(240, 244, 255), border: rgb(186, 206, 253) };
    case 6:
      return { bg: rgb(246, 241, 254), border: rgb(205, 178, 250) };
    default:
      return { bg: rgb(248, 249, 250), border: rgb(222, 224, 227) };
  }
}

function splitInlineElementsByNewline(
  elements: readonly DocxInlineElement[],
): DocxInlineElement[][] {
  const lines: DocxInlineElement[][] = [[]];
  for (const el of elements) {
    if ("mention_user" in el) {
      lines[lines.length - 1]!.push(el);
      continue;
    }
    const parts = el.text_run.content.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push([]);
      const seg = parts[i]!;
      if (seg.length > 0) {
        lines[lines.length - 1]!.push({
          text_run: {
            content: seg,
            ...(el.text_run.text_element_style
              ? { text_element_style: el.text_run.text_element_style }
              : {}),
          },
        });
      }
    }
  }
  return lines.filter((line) => line.length > 0);
}

function toLegacyParagraphElements(
  elements: readonly DocxInlineElement[],
  downgradeMentions: boolean,
): Record<string, unknown>[] {
  const effective = downgradeMentions
    ? downgradeMentionUsersInElements(elements)
    : elements;
  return effective.map((el) => {
    if ("mention_user" in el) {
      return {
        type: "person",
        person: { openId: el.mention_user.user_id },
      };
    }
    const st = el.text_run.text_element_style;
    const legacyStyle: Record<string, unknown> = {};
    if (st?.bold) legacyStyle["bold"] = true;
    if (st?.inline_code) legacyStyle["codeInline"] = true;
    const tc = mapDocxTextColorToLegacyRgb(st?.text_color);
    if (tc) legacyStyle["textColor"] = tc;
    const bc = mapDocxInlineBgToLegacyRgb(st?.background_color);
    if (bc) legacyStyle["backColor"] = bc;
    if (st?.link?.url) legacyStyle["link"] = { url: st.link.url };
    return {
      type: "textRun",
      textRun: {
        text: el.text_run.content,
        style: legacyStyle,
      },
    };
  });
}

function legacyParagraphBlock(
  elements: readonly DocxInlineElement[],
  opts?: { headingLevel?: number; quote?: boolean; downgradeMentions?: boolean },
): Record<string, unknown> {
  const style: Record<string, unknown> = {};
  if (opts?.headingLevel !== undefined) style["headingLevel"] = opts.headingLevel;
  if (opts?.quote) style["quote"] = true;
  return {
    type: "paragraph",
    paragraph: {
      elements: toLegacyParagraphElements(elements, Boolean(opts?.downgradeMentions)),
      style,
    },
  };
}

export function convertPayloadToLegacyDocBlocks(
  payload: StructuredAnnouncementBoardPayload,
  opts?: { downgradeMentions?: boolean },
): { blocks: Record<string, unknown>[]; hasMentions: boolean } {
  const downgrade = Boolean(opts?.downgradeMentions);
  let hasMentions = false;
  const checkMentions = (els: readonly DocxInlineElement[]) => {
    if (els.some((e) => "mention_user" in e)) hasMentions = true;
  };

  const blocks: Record<string, unknown>[] = [
    legacyParagraphBlock([{ text_run: { content: payload.headingText } }], {
      headingLevel: 3,
      downgradeMentions: downgrade,
    }),
  ];

  // Zone 1: Unified rounded neutral Bento Callout card (since legacy `doc` has no `grid` block)
  checkMentions(payload.heroBento.leftCard.elements);
  checkMentions(payload.heroBento.rightCard.elements);
  const leftLines = splitInlineElementsByNewline(payload.heroBento.leftCard.elements);
  const rightLines = splitInlineElementsByNewline(payload.heroBento.rightCard.elements);

  const topHeaderLine: DocxInlineElement[] = [...(leftLines[0] ?? [])];
  if (rightLines[0] && rightLines[0].length > 0) {
    topHeaderLine.push({
      text_run: { content: "    │    ", text_element_style: { text_color: 7 } },
    });
    topHeaderLine.push(...rightLines[0]);
  }
  for (const extraRight of rightLines.slice(1)) {
    topHeaderLine.push({
      text_run: { content: "   ·   ", text_element_style: { text_color: 7 } },
    });
    topHeaderLine.push(...extraRight);
  }

  const heroBodyBlocks: Record<string, unknown>[] = [
    legacyParagraphBlock(topHeaderLine, { downgradeMentions: downgrade }),
  ];
  if (leftLines.length > 1) {
    heroBodyBlocks.push({ type: "horizontalLine", horizontalLine: {} });
    for (const detailLine of leftLines.slice(1)) {
      heroBodyBlocks.push(
        legacyParagraphBlock(detailLine, { downgradeMentions: downgrade }),
      );
    }
  }
  const heroColors = mapCalloutColorsToLegacyRgb(payload.heroBento.leftCard.backgroundColor);
  blocks.push({
    type: "callout",
    callout: {
      calloutEmojiId: payload.heroBento.leftCard.emojiId || "robot_face",
      calloutBackgroundColor: heroColors.bg,
      calloutBorderColor: heroColors.border,
      body: { blocks: heroBodyBlocks },
    },
  });

  // Zone 2: Conditional Spotlight Callouts (0 in calm healthy state)
  for (const spot of payload.spotlights) {
    checkMentions(spot.elements);
    const spotLines = splitInlineElementsByNewline(spot.elements);
    const spotColors = mapCalloutColorsToLegacyRgb(spot.backgroundColor);
    blocks.push({
      type: "callout",
      callout: {
        calloutEmojiId: spot.emojiId || "bell",
        calloutBackgroundColor: spotColors.bg,
        calloutBorderColor: spotColors.border,
        body: {
          blocks: spotLines.map((line) =>
            legacyParagraphBlock(line, { downgradeMentions: downgrade }),
          ),
        },
      },
    });
  }

  // Zone 3: `750px` 3-Column Linear Task Table
  if (payload.taskSection) {
    blocks.push(
      legacyParagraphBlock(
        [{ text_run: { content: payload.taskSection.sectionTitle } }],
        { headingLevel: 5, downgradeMentions: downgrade },
      ),
    );
    if (payload.taskSection.rows.length === 0) {
      if (
        payload.taskSection.emptyPlaceholder &&
        payload.taskSection.emptyPlaceholder.length > 0
      ) {
        checkMentions(payload.taskSection.emptyPlaceholder);
        blocks.push(
          legacyParagraphBlock(payload.taskSection.emptyPlaceholder, {
            quote: true,
            downgradeMentions: downgrade,
          }),
        );
      }
    } else {
      for (
        let offset = 0;
        offset < payload.taskSection.rows.length;
        offset += MAX_TABLE_DATA_ROWS_PER_CHUNK
      ) {
        const chunk = payload.taskSection.rows.slice(
          offset,
          offset + MAX_TABLE_DATA_ROWS_PER_CHUNK,
        );
        const tableRows: Record<string, unknown>[] = [
          {
            rowIndex: 0,
            tableCells: [0, 1, 2].map((colIdx) => ({
              columnIndex: colIdx,
              body: {
                blocks: [
                  legacyParagraphBlock(
                    headerCellText(payload.taskSection!.headers[colIdx as 0 | 1 | 2]),
                    { downgradeMentions: downgrade },
                  ),
                ],
              },
            })),
          },
        ];
        for (let r = 0; r < chunk.length; r++) {
          const row = chunk[r]!;
          checkMentions(row.col0);
          checkMentions(row.col1);
          checkMentions(row.col2);
          tableRows.push({
            rowIndex: r + 1,
            tableCells: [row.col0, row.col1, row.col2].map((cellEls, colIdx) => ({
              columnIndex: colIdx,
              body: {
                blocks: splitInlineElementsByNewline(cellEls).map((line) =>
                  legacyParagraphBlock(line, { downgradeMentions: downgrade }),
                ),
              },
            })),
          });
        }
        blocks.push({
          type: "table",
          table: {
            rowSize: tableRows.length,
            columnSize: 3,
            tableStyle: {
              tableColumnProperties: payload.taskSection.columnWidths.map((width) => ({
                width,
              })),
            },
            tableRows,
          },
        });
      }
    }
  }

  // Zone 4: Vertical-Rail Telemetry (`quote: true` paragraphs)
  if (payload.telemetrySection) {
    checkMentions(payload.telemetrySection.elements);
    blocks.push(
      legacyParagraphBlock(
        [{ text_run: { content: payload.telemetrySection.sectionTitle } }],
        { headingLevel: 5, downgradeMentions: downgrade },
      ),
    );
    for (const line of splitInlineElementsByNewline(payload.telemetrySection.elements)) {
      blocks.push(
        legacyParagraphBlock(line, { quote: true, downgradeMentions: downgrade }),
      );
    }
  }

  // Zone 5: Quick-Command & Interaction Cheat Sheet (`quote: true` paragraphs)
  if (payload.usageSection) {
    checkMentions(payload.usageSection.elements);
    blocks.push(
      legacyParagraphBlock(
        [{ text_run: { content: payload.usageSection.sectionTitle } }],
        { headingLevel: 5, downgradeMentions: downgrade },
      ),
    );
    for (const line of splitInlineElementsByNewline(payload.usageSection.elements)) {
      blocks.push(
        legacyParagraphBlock(line, { quote: true, downgradeMentions: downgrade }),
      );
    }
  }

  return { blocks, hasMentions };
}

export function computeLegacyDocAnnouncementSplice(
  existingBlocks: readonly LegacyDocReadBlock[],
  sectionMarker: string = DEFAULT_MANAGED_SECTION_MARKER,
): { anchorStartIndex?: number; docEndIndex?: number } {
  const markers =
    sectionMarker === DEFAULT_MANAGED_SECTION_MARKER
      ? LEGACY_MANAGED_SECTION_MARKERS
      : [sectionMarker];
  let anchorStartIndex: number | undefined;
  let docEndIndex: number | undefined;

  for (const blk of existingBlocks) {
    const t = typeof blk.type === "string" ? blk.type : "";
    const inner = (t && typeof blk[t] === "object" ? blk[t] : undefined) as
      | { location?: { startIndex?: number; endIndex?: number } }
      | undefined;
    const loc = inner?.location ?? blk.location;
    if (typeof loc?.endIndex === "number") {
      docEndIndex = loc.endIndex;
    }
    if (anchorStartIndex === undefined && t === "paragraph") {
      const els = blk.paragraph?.elements ?? [];
      const plain = els
        .map((e) => e.textRun?.text ?? (e.person?.openId ? `@${e.person.openId}` : ""))
        .join("");
      if (markers.some((m) => plain.includes(m)) && typeof loc?.startIndex === "number") {
        anchorStartIndex = loc.startIndex;
      }
    }
  }

  return { anchorStartIndex, docEndIndex };
}

export class ChannelAnnouncementBoardClient implements OutboundAnnouncementBoardClient {
  private readonly resolveChannel: () => OutboundAnnouncementLarkChannel | null;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly interWriteDelayMs: number;

  constructor(opts: {
    resolveChannel: () => OutboundAnnouncementLarkChannel | null;
    maxAttempts?: number;
    baseDelayMs?: number;
    interWriteDelayMs?: number;
  }) {
    this.resolveChannel = opts.resolveChannel;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 450;
    this.interWriteDelayMs = opts.interWriteDelayMs ?? 250;
  }

  private channel(): OutboundAnnouncementLarkChannel {
    const ch = this.resolveChannel();
    if (!ch) {
      throw new Error(
        "[channel.announcement] outbound called before the Channel SDK connected",
      );
    }
    return ch;
  }

  private async pauseBetweenWrites(): Promise<void> {
    if (this.interWriteDelayMs > 0) {
      await new Promise<void>((r) => setTimeout(r, this.interWriteDelayMs));
    }
  }

  async getAnnouncementMeta(chatId: string): Promise<AnnouncementMeta> {
    const res = await withRetry(
      () =>
        this.channel().rawClient.docx.v1.chatAnnouncement.get({
          path: { chat_id: chatId },
          params: { user_id_type: "open_id" },
        }),
      { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
    );
    return {
      announcementType: res.data?.announcement_type,
      revisionId: res.data?.revision_id,
    };
  }

  private async listAllRootChildren(chatId: string): Promise<RawDocxBlockItem[]> {
    const all: RawDocxBlockItem[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await withRetry(
        () =>
          this.channel().rawClient.docx.v1.chatAnnouncementBlockChildren.get({
            path: { chat_id: chatId, block_id: chatId },
            params: {
              revision_id: -1,
              page_size: 200,
              user_id_type: "open_id",
              ...(pageToken ? { page_token: pageToken } : {}),
            },
          }),
        { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
      );
      const items = res.data?.items ?? [];
      all.push(...items);
      if (!res.data?.has_more || !res.data?.page_token) break;
      pageToken = res.data.page_token;
    }
    return all;
  }

  private async listAllAnnouncementBlocksMap(
    chatId: string,
  ): Promise<Map<string, RawDocxBlockItem>> {
    const map = new Map<string, RawDocxBlockItem>();
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await withRetry(
        () =>
          this.channel().rawClient.docx.v1.chatAnnouncementBlock.list({
            path: { chat_id: chatId },
            params: {
              revision_id: -1,
              page_size: 500,
              user_id_type: "open_id",
              ...(pageToken ? { page_token: pageToken } : {}),
            },
          }),
        { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
      );
      for (const blk of res.data?.items ?? []) {
        if (blk.block_id) map.set(blk.block_id, blk);
      }
      if (!res.data?.has_more || !res.data?.page_token) break;
      pageToken = res.data.page_token;
    }
    return map;
  }

  async replaceManagedAnnouncementBoard(
    chatId: string,
    payload: StructuredAnnouncementBoardPayload,
    opts?: { sectionMarker?: string; announcementType?: "doc" | "docx" },
  ): Promise<void> {
    if (opts?.announcementType === "doc") {
      await this.replaceManagedLegacyDocAnnouncement(chatId, payload, opts);
      return;
    }
    try {
      await this.replaceManagedDocxAnnouncement(chatId, payload, opts);
    } catch (err) {
      if (
        isLegacyDocNotSupportedInDocxError(err) &&
        this.channel().rawClient.im?.v1?.chatAnnouncement
      ) {
        await this.replaceManagedLegacyDocAnnouncement(chatId, payload, opts);
        return;
      }
      throw err;
    }
  }

  private async replaceManagedLegacyDocAnnouncement(
    chatId: string,
    payload: StructuredAnnouncementBoardPayload,
    opts?: { sectionMarker?: string },
  ): Promise<void> {
    const imAnn = this.channel().rawClient.im?.v1?.chatAnnouncement;
    if (!imAnn) {
      const err = new Error("announcement type is not supported (1772006)");
      (err as unknown as Record<string, unknown>)["code"] = 1772006;
      throw err;
    }

    const attemptPatch = async (downgradeMentions: boolean): Promise<void> => {
      const currentRes = await imAnn.get({
        path: { chat_id: chatId },
        params: { user_id_type: "open_id" },
      });
      if (typeof currentRes.code === "number" && currentRes.code !== 0) {
        const err = new Error(currentRes.msg || `im.chatAnnouncement.get failed (${currentRes.code})`);
        (err as unknown as Record<string, unknown>)["code"] = currentRes.code;
        throw err;
      }
      const revision = String(currentRes.data?.revision ?? "0");
      let existingBlocks: LegacyDocReadBlock[] = [];
      if (currentRes.data?.content) {
        try {
          const parsed = JSON.parse(currentRes.data.content) as {
            body?: { blocks?: LegacyDocReadBlock[] };
          };
          if (Array.isArray(parsed?.body?.blocks)) {
            existingBlocks = parsed.body.blocks;
          }
        } catch {
          existingBlocks = [];
        }
      }

      const { anchorStartIndex, docEndIndex } = computeLegacyDocAnnouncementSplice(
        existingBlocks,
        opts?.sectionMarker ?? DEFAULT_MANAGED_SECTION_MARKER,
      );
      const { blocks } = convertPayloadToLegacyDocBlocks(payload, {
        downgradeMentions,
      });

      const requests: string[] = [];
      if (
        anchorStartIndex !== undefined &&
        docEndIndex !== undefined &&
        docEndIndex > anchorStartIndex
      ) {
        requests.push(
          JSON.stringify({
            requestType: "DeleteContentRangeRequestType",
            deleteContentRangeRequest: {
              deleteRange: {
                zoneId: "0",
                startIndex: anchorStartIndex,
                endIndex: docEndIndex,
              },
            },
          }),
        );
        requests.push(
          JSON.stringify({
            requestType: "InsertBlocksRequestType",
            insertBlocksRequest: {
              payload: JSON.stringify({ blocks }),
              location: { zoneId: "0", index: anchorStartIndex },
            },
          }),
        );
      } else {
        requests.push(
          JSON.stringify({
            requestType: "InsertBlocksRequestType",
            insertBlocksRequest: {
              payload: JSON.stringify({ blocks }),
              location: { zoneId: "0", index: 0, endOfZone: true },
            },
          }),
        );
      }

      const patchRes = await imAnn.patch({
        path: { chat_id: chatId },
        data: { revision, requests },
      });
      if (typeof patchRes.code === "number" && patchRes.code !== 0) {
        const err = new Error(patchRes.msg || `im.chatAnnouncement.patch failed (${patchRes.code})`);
        (err as unknown as Record<string, unknown>)["code"] = patchRes.code;
        throw err;
      }
    };

    const probe = convertPayloadToLegacyDocBlocks(payload, { downgradeMentions: false });
    try {
      await withRetry(() => attemptPatch(false), {
        maxAttempts: this.maxAttempts,
        baseDelayMs: this.baseDelayMs,
      });
    } catch (err) {
      if (!probe.hasMentions || !isCrossAppOrInvalidMentionError(err)) {
        throw err;
      }
      await withRetry(() => attemptPatch(true), {
        maxAttempts: this.maxAttempts,
        baseDelayMs: this.baseDelayMs,
      });
    }
  }

  private async replaceManagedDocxAnnouncement(
    chatId: string,
    payload: StructuredAnnouncementBoardPayload,
    opts?: { sectionMarker?: string },
  ): Promise<void> {
    const existing = await this.listAllRootChildren(chatId);
    const { deleteStart, deleteEnd, insertIndex } = computeManagedAnnouncementSplice(
      existing,
      opts?.sectionMarker ?? DEFAULT_MANAGED_SECTION_MARKER,
    );

    if (deleteEnd > deleteStart) {
      await withRetry(
        () =>
          this.channel().rawClient.docx.v1.chatAnnouncementBlockChildren.batchDelete({
            path: { chat_id: chatId, block_id: chatId },
            params: { revision_id: -1 },
            data: { start_index: deleteStart, end_index: deleteEnd },
          }),
        { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
      );
      await this.pauseBetweenWrites();
    }

    interface PlannedTableChunk {
      headers: [string, string, string];
      rows: StructuredAnnouncement3ColRow[];
      skeletonIndex: number;
    }

    const skeletonBlocks: DocxBlock[] = [
      // B0: Heading 3 anchor (`18px` visual scale above `14px` H5 section labels)
      {
        block_type: 5,
        heading3: {
          elements: [{ text_run: { content: payload.headingText } }],
        },
      },
      // B1: 2-Column Bento Header Grid
      {
        block_type: 24,
        grid: { column_size: 2 },
      },
    ];

    // B2: Conditional Spotlight Callouts (0 in steady state; 1-2 when blocked/degraded)
    const spotlightSkeletonIndices: number[] = [];
    for (const spot of payload.spotlights) {
      spotlightSkeletonIndices.push(skeletonBlocks.length);
      skeletonBlocks.push({
        block_type: 19,
        callout: {
          background_color: spot.backgroundColor,
          border_color: spot.borderColor,
          emoji_id: spot.emojiId,
        },
      });
    }

    // B3: 3-Column Linear Task Table (or subtle PaleGray empty-state bar)
    const plannedTableChunks: PlannedTableChunk[] = [];
    if (payload.taskSection) {
      skeletonBlocks.push({
        block_type: 7,
        heading5: {
          elements: [{ text_run: { content: payload.taskSection.sectionTitle } }],
        },
      });
      if (payload.taskSection.rows.length === 0) {
        if (
          payload.taskSection.emptyPlaceholder &&
          payload.taskSection.emptyPlaceholder.length > 0
        ) {
          skeletonBlocks.push({
            block_type: 2,
            text: {
              style: { background_color: "PaleGrayBackground" },
              elements: payload.taskSection.emptyPlaceholder,
            },
          });
        }
      } else {
        for (
          let offset = 0;
          offset < payload.taskSection.rows.length;
          offset += MAX_TABLE_DATA_ROWS_PER_CHUNK
        ) {
          const chunk = payload.taskSection.rows.slice(
            offset,
            offset + MAX_TABLE_DATA_ROWS_PER_CHUNK,
          );
          const skeletonIndex = skeletonBlocks.length;
          skeletonBlocks.push({
            block_type: 31,
            table: {
              property: {
                row_size: 1 + chunk.length,
                column_size: 3,
                column_width: [...payload.taskSection.columnWidths],
                header_row: true,
              },
            },
          });
          plannedTableChunks.push({
            headers: payload.taskSection.headers,
            rows: chunk,
            skeletonIndex,
          });
        }
      }
    }

    // B4: Lightweight Vertical-Rail Telemetry Section (`QuoteContainer`, block_type: 34)
    let telemetrySkeletonIndex: number | undefined;
    if (payload.telemetrySection) {
      skeletonBlocks.push({
        block_type: 7,
        heading5: {
          elements: [
            { text_run: { content: payload.telemetrySection.sectionTitle } },
          ],
        },
      });
      telemetrySkeletonIndex = skeletonBlocks.length;
      skeletonBlocks.push({
        block_type: 34,
        quote_container: {},
      });
    }

    // B5: Compact Quick-Command & Usage Cheat Sheet (`QuoteContainer`, block_type: 34)
    let usageSkeletonIndex: number | undefined;
    if (payload.usageSection) {
      skeletonBlocks.push({
        block_type: 7,
        heading5: {
          elements: [
            { text_run: { content: payload.usageSection.sectionTitle } },
          ],
        },
      });
      usageSkeletonIndex = skeletonBlocks.length;
      skeletonBlocks.push({
        block_type: 34,
        quote_container: {},
      });
    }

    const createdRes = await withRetry(
      () =>
        this.channel().rawClient.docx.v1.chatAnnouncementBlockChildren.create({
          path: { chat_id: chatId, block_id: chatId },
          params: { revision_id: -1, user_id_type: "open_id" },
          data: { children: skeletonBlocks, index: insertIndex },
        }),
      { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
    );

    const createdChildren = createdRes.data?.children ?? [];
    const createdGrid = createdChildren[1];
    const col0Id = createdGrid?.children?.[0];
    const col1Id = createdGrid?.children?.[1];

    let leftBentoCalloutId: string | undefined;
    let rightBentoCalloutId: string | undefined;

    if (col0Id) {
      await this.pauseBetweenWrites();
      const leftRes = await withRetry(
        () =>
          this.channel().rawClient.docx.v1.chatAnnouncementBlockChildren.create({
            path: { chat_id: chatId, block_id: col0Id },
            params: { revision_id: -1, user_id_type: "open_id" },
            data: {
              index: 0,
              children: [
                {
                  block_type: 19,
                  callout: {
                    background_color: payload.heroBento.leftCard.backgroundColor,
                    border_color: payload.heroBento.leftCard.borderColor,
                    emoji_id: payload.heroBento.leftCard.emojiId,
                  },
                },
              ],
            },
          }),
        { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
      );
      leftBentoCalloutId = leftRes.data?.children?.[0]?.block_id;
    }

    if (col1Id) {
      await this.pauseBetweenWrites();
      const rightRes = await withRetry(
        () =>
          this.channel().rawClient.docx.v1.chatAnnouncementBlockChildren.create({
            path: { chat_id: chatId, block_id: col1Id },
            params: { revision_id: -1, user_id_type: "open_id" },
            data: {
              index: 0,
              children: [
                {
                  block_type: 19,
                  callout: {
                    background_color: payload.heroBento.rightCard.backgroundColor,
                    border_color: payload.heroBento.rightCard.borderColor,
                    emoji_id: payload.heroBento.rightCard.emojiId,
                  },
                },
              ],
            },
          }),
        { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
      );
      rightBentoCalloutId = rightRes.data?.children?.[0]?.block_id;
    }

    const allBlocksMap = await this.listAllAnnouncementBlocksMap(chatId);
    const updateRequests: BatchUpdateRequestItem[] = [];

    // 1. Set Bento Grid column width ratios (`[58, 42]`)
    if (createdGrid?.block_id) {
      updateRequests.push({
        block_id: createdGrid.block_id,
        update_grid_column_width_ratio: {
          width_ratios: [...payload.heroBento.widthRatios],
        },
      });
    }

    // 2. Populate Left & Right Bento Callouts' default inner text blocks
    const resolveFirstChildTextId = (containerId: string | undefined): string | undefined =>
      containerId ? allBlocksMap.get(containerId)?.children?.[0] : undefined;

    const leftTxtId = resolveFirstChildTextId(leftBentoCalloutId);
    if (leftTxtId) {
      updateRequests.push({
        block_id: leftTxtId,
        update_text_elements: { elements: payload.heroBento.leftCard.elements },
      });
    }
    const rightTxtId = resolveFirstChildTextId(rightBentoCalloutId);
    if (rightTxtId) {
      updateRequests.push({
        block_id: rightTxtId,
        update_text_elements: { elements: payload.heroBento.rightCard.elements },
      });
    }

    // 3. Populate Conditional Spotlight Callouts
    for (let s = 0; s < spotlightSkeletonIndices.length; s++) {
      const createdSpot = createdChildren[spotlightSkeletonIndices[s]!];
      const spotTxtId =
        createdSpot?.children?.[0] ?? resolveFirstChildTextId(createdSpot?.block_id);
      if (spotTxtId) {
        updateRequests.push({
          block_id: spotTxtId,
          update_text_elements: { elements: payload.spotlights[s]!.elements },
        });
      }
    }

    // 4. Populate 3-Column Linear Task Table cells
    for (const planned of plannedTableChunks) {
      const createdTable = createdChildren[planned.skeletonIndex];
      const cellIds =
        createdTable?.table?.cells ??
        createdTable?.children ??
        (createdTable?.block_id
          ? allBlocksMap.get(createdTable.block_id)?.children
          : undefined) ??
        [];

      const cellElementsList: DocxInlineElement[][] = [
        headerCellText(planned.headers[0]),
        headerCellText(planned.headers[1]),
        headerCellText(planned.headers[2]),
      ];
      for (const row of planned.rows) {
        cellElementsList.push(row.col0, row.col1, row.col2);
      }

      const count = Math.min(cellIds.length, cellElementsList.length);
      for (let c = 0; c < count; c++) {
        const cellBlock = allBlocksMap.get(cellIds[c]!);
        const textBlockId = cellBlock?.children?.[0];
        if (textBlockId) {
          updateRequests.push({
            block_id: textBlockId,
            update_text_elements: { elements: cellElementsList[c]! },
          });
        }
      }
    }

    // 5. Populate Telemetry & Usage QuoteContainers' default inner text blocks
    if (telemetrySkeletonIndex !== undefined && payload.telemetrySection) {
      const createdQuote = createdChildren[telemetrySkeletonIndex];
      const quoteTxtId =
        createdQuote?.children?.[0] ?? resolveFirstChildTextId(createdQuote?.block_id);
      if (quoteTxtId) {
        updateRequests.push({
          block_id: quoteTxtId,
          update_text_elements: { elements: payload.telemetrySection.elements },
        });
      }
    }
    if (usageSkeletonIndex !== undefined && payload.usageSection) {
      const createdUsageQuote = createdChildren[usageSkeletonIndex];
      const usageTxtId =
        createdUsageQuote?.children?.[0] ??
        resolveFirstChildTextId(createdUsageQuote?.block_id);
      if (usageTxtId) {
        updateRequests.push({
          block_id: usageTxtId,
          update_text_elements: { elements: payload.usageSection.elements },
        });
      }
    }

    if (updateRequests.length === 0) return;

    await this.pauseBetweenWrites();

    for (
      let offset = 0;
      offset < updateRequests.length;
      offset += BATCH_UPDATE_REQUEST_LIMIT
    ) {
      const batch = updateRequests.slice(
        offset,
        offset + BATCH_UPDATE_REQUEST_LIMIT,
      );
      try {
        await withRetry(
          () =>
            this.channel().rawClient.docx.v1.chatAnnouncementBlock.batchUpdate({
              path: { chat_id: chatId },
              params: { revision_id: -1, user_id_type: "open_id" },
              data: { requests: batch },
            }),
          { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
        );
      } catch (err) {
        if (!isCrossAppOrInvalidMentionError(err)) {
          throw err;
        }
        const downgradedBatch: BatchUpdateRequestItem[] = batch.map((reqItem) => {
          if (!("update_text_elements" in reqItem)) return reqItem;
          return {
            block_id: reqItem.block_id,
            update_text_elements: {
              elements: downgradeMentionUsersInElements(
                reqItem.update_text_elements.elements,
              ),
            },
          };
        });
        await withRetry(
          () =>
            this.channel().rawClient.docx.v1.chatAnnouncementBlock.batchUpdate({
              path: { chat_id: chatId },
              params: { revision_id: -1, user_id_type: "open_id" },
              data: { requests: downgradedBatch },
            }),
          { maxAttempts: this.maxAttempts, baseDelayMs: this.baseDelayMs },
        );
      }
    }
  }
}
