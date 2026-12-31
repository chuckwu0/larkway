/**
 * src/bridge/announcementBoard.ts
 *
 * Per-group Feishu Native Group Announcement Agent Info Dashboard (`📢 群公告` /
 * `group_lobby.status_board`) for proactive Mission Pod groups configured in
 * `group_lobby.chats`.
 *
 * Cross-validated 4-zone Bento + Linear dashboard design:
 *   1. **Zone 1 · 2-Column `[58, 42]` Monochrome Bento Header**:
 *      - Left rounded neutral card (`bg=15, border=7`): Agent name, `主动接活`
 *        pill, monospaced peer chips, primary duties, and `<group-charter>`
 *        excerpts from `sessions/lobby-<chat_id>/summary.md`.
 *      - Right rounded neutral card (`bg=15, border=7`): KPI counters (`待拍板` /
 *        `进行中` / `已完成`) + live patrol pulse & silent-filter counter.
 *   2. **Zone 2 · Conditional Action Spotlight ("Color-by-Exception")**:
 *      - `0` colored banners in steady state (90% neutral monochrome surface).
 *      - Soft Red Spotlight `Callout` when a patrol data source fails (e.g. `401`).
 *      - Soft Amber Spotlight `Callout` when human decision (`待拍板`) is needed,
 *        with native `@mention_user` avatar pill + 1-click `去拍板 ↗` deep link.
 *   3. **Zone 3 · `750px` 3-Column Linear Issue Table (`[88, 252, 410]`)**:
 *      - `状态 | 任务话题 | 当前进展` (zero 4th-column overflow, monospaced `2/4`
 *        step chips, real archive timestamps `MM-DD HH:mm 归档 · 回看 ↗`).
 *   4. **Zone 4 · Lightweight Daemon Telemetry Rail (`QuoteContainer`)**:
 *      - Compact single-line cron & patrol health rows (`● 名称` + `` `每 10 分钟` ``),
 *        eliminating the second full-width spreadsheet table.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionRecord, SessionStore } from "../claude/sessionStore.js";
import {
  DEFAULT_MANAGED_SECTION_MARKER,
  type BentoCalloutCardSpec,
  type DocxInlineElement,
  type OutboundAnnouncementBoardClient,
  type StructuredAnnouncement3ColRow,
  type StructuredAnnouncementBoardPayload,
} from "../lark/channelAnnouncementClient.js";
import { isSyntheticSessionKey } from "../lark/message.js";
import type { BotScheduleConfig } from "../schedule/scheduler.js";

const DEFAULT_MAX_CLOSED = 3;
/** Coalesce rapid updates so group announcements stay under Feishu's 3-edits/sec ceiling. */
const DEFAULT_THROTTLE_MS = 2_000;
const PERMISSION_BACKOFF_MS = 10 * 60_000;
const LEGACY_DOC_BACKOFF_MS = 30 * 60_000;
const MAX_ACTIVE_ITEMS_SHOWN = 15;

/** Feishu Docx FontColor / BorderColor base enum values (`1..7`). */
const COLOR_RED = 1;
const COLOR_ORANGE = 2;
const COLOR_GREEN = 4;
const COLOR_BLUE = 5;
const COLOR_GRAY = 7;

/** Feishu Docx inline & Callout background color enum values (`1..15`). */
const BG_LIGHT_RED = 1;
const BG_LIGHT_ORANGE = 2;
const BG_LIGHT_GREEN = 4;
const BG_LIGHT_BLUE = 5;
const BG_LIGHT_GRAY = 15;

/** `88 + 252 + 410 = 750px` fits desktop ~780px announcement panes with zero horizontal scroll. */
const TASK_TABLE_3COL_WIDTHS: [number, number, number] = [88, 252, 410];
const HERO_BENTO_RATIOS: [number, number] = [58, 42];

export interface StatusBoardChatPolicy {
  enabled: boolean;
  maxClosed: number;
  roleSummary?: string;
}

export function resolveStatusBoardPolicy(
  rawConfig:
    | boolean
    | { enabled?: boolean; max_closed?: number; role_summary?: string }
    | undefined,
  isLobbyChat: boolean,
): StatusBoardChatPolicy {
  if (!isLobbyChat || rawConfig === false) {
    return {
      enabled: false,
      maxClosed: DEFAULT_MAX_CLOSED,
    };
  }
  if (typeof rawConfig === "object" && rawConfig !== null) {
    return {
      enabled: rawConfig.enabled !== false,
      maxClosed: rawConfig.max_closed ?? DEFAULT_MAX_CLOSED,
      roleSummary: rawConfig.role_summary?.trim() || undefined,
    };
  }
  return {
    enabled: true,
    maxClosed: DEFAULT_MAX_CLOSED,
  };
}

export interface PersistedAnnouncementBoardState {
  version: 1;
  chatId: string;
  announcementDocxVerified?: boolean;
  announcementType?: "doc" | "docx";
  lastSyncedAtMs?: number;
  lastPatrolAtMs?: number;
  silentFilteredCount?: number;
  lastPatrolSummary?: string;
  lastContentSignature?: string;
}

export interface PatrolSourceHealth {
  name: string;
  ok: boolean;
  detail?: string;
  error?: string;
}

export interface PatrolJobSnapshot {
  name: string;
  schedule?: string;
  enabled?: boolean;
  ok?: boolean;
  detail?: string;
  last_run_at?: string;
}

export interface PatrolHealthSnapshot {
  updated_at?: string;
  summary?: string;
  silentFilteredCount?: number;
  sources?: PatrolSourceHealth[];
  jobs?: PatrolJobSnapshot[];
}

export interface BoardScheduleView {
  name: string;
  cadence: string;
  status: "active" | "paused" | "error";
  detail: string;
}

export interface BoardAgentProfileInput {
  botName?: string;
  roleDescription?: string;
  ambientEnabled?: boolean;
  peerNames?: readonly string[];
  groupCharterExcerpt?: string;
  supportsAgyCommands?: boolean;
}

interface InFlightTopicOverlay {
  chatId: string;
  threadId: string;
  title: string;
  progressSummary?: string;
  topicLink?: string;
  startedAtMs: number;
}

export interface StatusBoardTopicView {
  threadId: string;
  title: string;
  lifecycle: "processing" | "suspended" | "active" | "closed";
  waitingOn?: string;
  blockingReason?: string;
  progressSummary?: string;
  topicLink?: string;
  updatedAtMs: number;
}

export interface BuildStatusBoardInput {
  agent?: BoardAgentProfileInput;
  botName?: string;
  suspended: readonly StatusBoardTopicView[];
  processing: readonly StatusBoardTopicView[];
  closed: readonly StatusBoardTopicView[];
  schedules?: readonly BoardScheduleView[];
  patrol?: {
    lastPatrolAtMs?: number;
    silentFilteredCount?: number;
    lastPatrolSummary?: string;
    health?: PatrolHealthSnapshot | null;
  };
}

function cleanSingleLine(raw: string | undefined, maxChars: number): string {
  if (!raw) return "";
  const stripped = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<at\b[^>]*>.*?<\/at>/gi, "")
    .replace(/<at\b[^>]*\/>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars - 1)}…` : stripped;
}

function sanitizeTopicPromptNoise(raw: string | undefined): string {
  if (!raw) return "";
  let s = raw
    .replace(/[（(]\s*ou_[0-9a-zA-Z]+\s*[）)]/g, "")
    .replace(/\bou_[0-9a-f]{16,}\b/gi, "")
    .replace(/^(?:背景摘要|任务背景|上下文摘要)\s*[:：]\s*/u, "");
  s = s.replace(
    /^([^\s，,：:]{1,16})在群主区(?:\s*@[^\s，,：:]+)?\s*(?:请求|提出|反馈|询问|回复|发出|并引用合并转发)?\s*[:：]?\s*/u,
    "$1：",
  );
  s = s.replace(/^[「“"]([^」”"]+)[」”"]$/u, "$1").replace(/[「」]/g, "");
  return s;
}

export function deriveTopicDisplayTitle(opts: {
  declaredTitle?: string;
  rootText?: string;
  fallbackText?: string;
  threadId: string;
}): string {
  const candidate =
    cleanSingleLine(sanitizeTopicPromptNoise(opts.declaredTitle), 56) ||
    cleanSingleLine(sanitizeTopicPromptNoise(opts.rootText), 48) ||
    cleanSingleLine(sanitizeTopicPromptNoise(opts.fallbackText), 48);
  if (candidate) return candidate;
  return `专项话题 ${opts.threadId.slice(-6)}`;
}

export function formatCronCadence(cron: string): string {
  const trimmed = cron.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return trimmed;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  const pad2 = (s: string) => s.padStart(2, "0");

  if (/^\*\/\d+$/.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${min.slice(2)} 分钟`;
  }
  if (min === "0" && /^\*\/\d+$/.test(hour) && dom === "*" && mon === "*" && dow === "*") {
    return `每 ${hour.slice(2)} 小时`;
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const timeStr = `${pad2(hour)}:${pad2(min)}`;
    if (dow === "*") return `每日 ${timeStr}`;
    if (dow === "1-5") return `工作日 ${timeStr}`;
  }
  return trimmed;
}

export function extractGroupCharterExcerpt(rawMarkdown: string | undefined): string | undefined {
  if (!rawMarkdown) return undefined;
  if (rawMarkdown.includes("Bridge creates this placeholder only.")) return undefined;

  const bullets: string[] = [];
  for (const rawLine of rawMarkdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(">")) continue;
    const bulletMatch = /^[-*]\s+(.+)$/.exec(line);
    if (!bulletMatch) continue;
    const body = bulletMatch[1]!
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(body)) continue;
    // Preserve ASCII clock times like `09:02` / `19:00` while splitting prose clauses.
    const headClause = body.split(/(?<!\d):(?!\d)|[：。；;]/)[0]?.trim() || body;
    const cleaned = cleanSingleLine(headClause, 38);
    if (cleaned && !cleaned.startsWith("历史记录")) {
      bullets.push(cleaned);
    }
    if (bullets.length >= 3) break;
  }
  if (bullets.length === 0) return undefined;
  return bullets.join(" · ");
}

/**
 * Split a progress summary like `"步骤 2/4 · 校验 launchd 配置"` into a
 * monospaced step token (`"2/4"`) + descriptive remainder (`"校验 launchd 配置"`).
 */
export function splitStepProgressChip(raw: string): { chip?: string; rest: string } {
  const m = /^(?:步骤\s*)?(\d+\/\d+)(?:\s*[·:：\-]\s*|\s+)(.+)$/.exec(raw.trim());
  if (m) {
    return { chip: m[1]!, rest: m[2]!.trim() };
  }
  return { rest: raw.trim() };
}

function formatShortTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function textRun(
  content: string,
  style?: {
    bold?: boolean;
    inlineCode?: boolean;
    textColor?: number;
    backgroundColor?: number;
    linkUrl?: string;
  },
): DocxInlineElement {
  const textElementStyle: {
    bold?: boolean;
    inline_code?: boolean;
    text_color?: number;
    background_color?: number;
    link?: { url: string };
  } = {};
  if (style?.bold) textElementStyle.bold = true;
  if (style?.inlineCode) textElementStyle.inline_code = true;
  if (style?.textColor !== undefined) textElementStyle.text_color = style.textColor;
  if (style?.backgroundColor !== undefined) {
    textElementStyle.background_color = style.backgroundColor;
  }
  if (style?.linkUrl) {
    textElementStyle.link = { url: encodeURIComponent(style.linkUrl) };
  }
  return {
    text_run: {
      content,
      ...(Object.keys(textElementStyle).length > 0
        ? { text_element_style: textElementStyle }
        : {}),
    },
  };
}

function flattenErrorText(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    for (const k of ["code", "msg", "message"]) {
      if (rec[k] !== undefined && rec[k] !== null) parts.push(String(rec[k]));
    }
    if (rec["response"] && typeof rec["response"] === "object") {
      const data = (rec["response"] as Record<string, unknown>)["data"];
      if (data && typeof data === "object") {
        const dRec = data as Record<string, unknown>;
        if (dRec["code"] !== undefined) parts.push(String(dRec["code"]));
        if (typeof dRec["msg"] === "string") parts.push(dRec["msg"]);
      }
    }
  }
  return parts.join(" ");
}

export function isMissingFeishuScopeError(err: unknown): { missing: boolean; hint: string } {
  const combined = flattenErrorText(err);
  const missing =
    combined.includes("99991672") ||
    combined.toLowerCase().includes("following scopes is required");
  return { missing, hint: combined.slice(0, 320) };
}

export function isLegacyDocAnnouncementError(err: unknown): boolean {
  const lower = flattenErrorText(err).toLowerCase();
  return (
    lower.includes("1772006") ||
    lower.includes("232097") ||
    lower.includes("legacy doc")
  );
}

export function isAnnouncementEditPermissionError(err: unknown): boolean {
  const lower = flattenErrorText(err).toLowerCase();
  return (
    lower.includes("232002") ||
    lower.includes("232014") ||
    lower.includes("1770031") ||
    lower.includes("1772002") ||
    lower.includes("91403") ||
    lower.includes("95008") ||
    lower.includes("only chat owner or admin") ||
    lower.includes("permission denied") ||
    lower.includes("no permission") ||
    lower.includes("not have the permissions")
  );
}

function buildEffectiveScheduleViews(input: BuildStatusBoardInput): BoardScheduleView[] {
  const rows: BoardScheduleView[] = [...(input.schedules ?? [])];
  const degradedSources =
    input.patrol?.health?.sources?.filter((s) => s && s.ok === false) ?? [];
  const healthySources =
    input.patrol?.health?.sources?.filter((s) => s && s.ok === true) ?? [];

  for (const job of input.patrol?.health?.jobs ?? []) {
    const name = cleanSingleLine(job.name, 44);
    if (!name) continue;
    const status: BoardScheduleView["status"] =
      job.enabled === false
        ? "paused"
        : job.ok === false
          ? "error"
          : "active";
    rows.push({
      name,
      cadence: cleanSingleLine(job.schedule, 32) || "定时巡检",
      status,
      detail:
        cleanSingleLine(job.detail, 110) ||
        (status === "paused" ? "已暂停" : status === "error" ? "运行异常" : "运行正常"),
    });
  }

  const hasPatrolSignal =
    input.patrol?.lastPatrolAtMs !== undefined ||
    (input.patrol?.silentFilteredCount ?? 0) > 0 ||
    degradedSources.length > 0 ||
    healthySources.length > 0 ||
    Boolean(input.patrol?.health?.summary);

  if (hasPatrolSignal && (input.patrol?.health?.jobs?.length ?? 0) === 0) {
    const detailBits: string[] = [];
    if (degradedSources.length > 0) {
      const errs = degradedSources.slice(0, 3).map((s) => {
        const n = cleanSingleLine(s.name, 20) || "未知源";
        const e = cleanSingleLine(s.error ?? s.detail, 56) || "连接异常";
        return `${n} (${e})`;
      });
      detailBits.push(`数据源异常：${errs.join("；")}`);
    } else if (healthySources.length > 0) {
      const okNames = healthySources
        .slice(0, 4)
        .map((s) => cleanSingleLine(s.name, 20))
        .filter(Boolean);
      if (okNames.length > 0) detailBits.push(`数据源正常 (${okNames.join("/")})`);
    }
    if (input.patrol?.lastPatrolAtMs !== undefined) {
      detailBits.push(`最近 ${formatShortTimestamp(input.patrol.lastPatrolAtMs)}`);
    }
    if ((input.patrol?.silentFilteredCount ?? 0) > 0) {
      detailBits.push(`静默过滤 ${input.patrol!.silentFilteredCount} 次`);
    }
    const fallbackSummary = cleanSingleLine(
      input.patrol?.health?.summary ?? input.patrol?.lastPatrolSummary,
      90,
    );
    if (detailBits.length === 0 && fallbackSummary) {
      detailBits.push(fallbackSummary);
    }
    rows.push({
      name: "后台静默巡检与数据源心跳",
      cadence: "自动值守",
      status: degradedSources.length > 0 ? "error" : "active",
      detail: detailBits.join(" · ") || "值守正常",
    });
  }

  return rows;
}

/**
 * Pure builder producing the cross-validated 4-zone Bento + Spotlight +
 * 3-Column Linear Table + Telemetry Rail payload and its content signature.
 */
export function buildStatusBoardPayload(input: BuildStatusBoardInput): {
  payload: StructuredAnnouncementBoardPayload;
  contentSignature: string;
} {
  const degradedSources =
    input.patrol?.health?.sources?.filter((s) => s && s.ok === false) ?? [];
  const scheduleRows = buildEffectiveScheduleViews(input);
  const errorSchedules = scheduleRows.filter((s) => s.status === "error");
  const hasScheduleError = degradedSources.length > 0 || errorSchedules.length > 0;

  const botDisplayName =
    cleanSingleLine(input.agent?.botName ?? input.botName, 28) || "驻场 Agent";
  const ambientEnabled = input.agent?.ambientEnabled !== false;

  const sigParts: string[] = [
    DEFAULT_MANAGED_SECTION_MARKER,
    `bot:${botDisplayName}:${ambientEnabled ? "ambient" : "mention"}`,
  ];

  // ── Zone 1A · Left Bento Card (`58%`, strictly neutral monochrome surface) ──
  const leftElems: DocxInlineElement[] = [
    textRun(botDisplayName, { bold: true }),
    textRun("  "),
    ambientEnabled
      ? textRun(" 主动接活 ", {
          bold: true,
          textColor: COLOR_BLUE,
          backgroundColor: BG_LIGHT_BLUE,
        })
      : textRun(" @唤醒协作 ", {
          textColor: COLOR_GRAY,
          backgroundColor: BG_LIGHT_GRAY,
        }),
  ];

  const peers = (input.agent?.peerNames ?? [])
    .map((p) => cleanSingleLine(p, 18))
    .filter(Boolean);
  if (peers.length > 0) {
    leftElems.push(textRun("  协同 ", { textColor: COLOR_GRAY }));
    for (let i = 0; i < peers.length; i++) {
      if (i > 0) leftElems.push(textRun(" ", { textColor: COLOR_GRAY }));
      leftElems.push(textRun(peers[i]!, { inlineCode: true }));
    }
    sigParts.push(`PEERS:${peers.join(",")}`);
  }

  const roleDesc = cleanSingleLine(input.agent?.roleDescription, 120);
  if (roleDesc) {
    leftElems.push(textRun("\n职责  ", { bold: true, textColor: COLOR_GRAY }));
    leftElems.push(textRun(roleDesc, { textColor: COLOR_GRAY }));
    sigParts.push(`ROLE:${roleDesc}`);
  }

  const charter = cleanSingleLine(input.agent?.groupCharterExcerpt, 110);
  if (charter) {
    leftElems.push(textRun("\n群约  ", { bold: true, textColor: COLOR_GRAY }));
    leftElems.push(textRun(charter, { textColor: COLOR_GRAY }));
    sigParts.push(`CHARTER:${charter}`);
  }

  const leftCard: BentoCalloutCardSpec = {
    backgroundColor: BG_LIGHT_GRAY,
    borderColor: COLOR_GRAY,
    emojiId: "robot_face",
    elements: leftElems,
  };

  // ── Zone 1B · Right Bento Card (`42%`, KPI counters + patrol pulse) ─────────
  const rightElems: DocxInlineElement[] = [
    textRun("待拍板 ", { textColor: COLOR_GRAY }),
    input.suspended.length > 0
      ? textRun(String(input.suspended.length), {
          bold: true,
          textColor: COLOR_ORANGE,
        })
      : textRun("0", { inlineCode: true, textColor: COLOR_GRAY }),
    textRun("   进行中 ", { textColor: COLOR_GRAY }),
    input.processing.length > 0
      ? textRun(String(input.processing.length), {
          bold: true,
          textColor: COLOR_GREEN,
        })
      : textRun("0", { inlineCode: true, textColor: COLOR_GRAY }),
    textRun("   已完成 ", { textColor: COLOR_GRAY }),
    textRun(String(input.closed.length), {
      inlineCode: true,
      textColor: COLOR_GRAY,
    }),
  ];

  if (hasScheduleError) {
    rightElems.push(textRun("\n▲ ", { bold: true, textColor: COLOR_RED }));
    rightElems.push(
      textRun("巡检数据源异常", { bold: true, textColor: COLOR_RED }),
    );
  } else if (scheduleRows.length > 0) {
    const activeCount = scheduleRows.filter((s) => s.status !== "paused").length;
    rightElems.push(textRun("\n● ", { bold: true, textColor: COLOR_GREEN }));
    rightElems.push(textRun("值守正常", { bold: true }));
    rightElems.push(textRun("  "));
    rightElems.push(
      textRun(`${activeCount}/${scheduleRows.length} 定时开启`, {
        inlineCode: true,
      }),
    );
  } else {
    rightElems.push(
      textRun("\n✦ 常驻待命  ·  支持群内直接派活", { textColor: COLOR_GRAY }),
    );
  }

  if (
    input.patrol?.lastPatrolAtMs !== undefined ||
    (input.patrol?.silentFilteredCount ?? 0) > 0
  ) {
    rightElems.push(textRun("\n心跳 ", { textColor: COLOR_GRAY }));
    if (input.patrol?.lastPatrolAtMs !== undefined) {
      const ts = formatShortTimestamp(input.patrol.lastPatrolAtMs);
      rightElems.push(textRun(ts, { inlineCode: true }));
      sigParts.push(`HB:${ts}`);
    }
    if ((input.patrol?.silentFilteredCount ?? 0) > 0) {
      if (input.patrol?.lastPatrolAtMs !== undefined) {
        rightElems.push(textRun(" · ", { textColor: COLOR_GRAY }));
      }
      rightElems.push(textRun("静默过滤 ", { textColor: COLOR_GRAY }));
      rightElems.push(
        textRun(String(input.patrol!.silentFilteredCount), {
          inlineCode: true,
        }),
      );
      rightElems.push(textRun(" 次误报", { textColor: COLOR_GRAY }));
      sigParts.push(`SF:${input.patrol!.silentFilteredCount}`);
    }
  }

  const rightCard: BentoCalloutCardSpec = {
    backgroundColor: BG_LIGHT_GRAY,
    borderColor: COLOR_GRAY,
    emojiId: "bulb",
    elements: rightElems,
  };

  // ── Zone 2 · Conditional Action Spotlights (Color-by-Exception) ────────────
  const spotlights: BentoCalloutCardSpec[] = [];

  if (hasScheduleError) {
    const alertElems: DocxInlineElement[] = [
      textRun(" 巡检异常 ", {
        bold: true,
        textColor: COLOR_RED,
        backgroundColor: BG_LIGHT_RED,
      }),
      textRun("  "),
    ];
    if (degradedSources.length > 0) {
      const summaries = degradedSources.slice(0, 4).map((src) => {
        const name = cleanSingleLine(src.name, 24) || "未知源";
        const errText = cleanSingleLine(src.error ?? src.detail, 72) || "连接异常";
        return `${name} (${errText})`;
      });
      const joined = summaries.join("；");
      alertElems.push(textRun(`数据源异常：${joined}`, { bold: true }));
      sigParts.push(`HERR:${joined}`);
    } else {
      const joined = errorSchedules
        .slice(0, 3)
        .map((s) => `${s.name} (${s.detail})`)
        .join("；");
      alertElems.push(textRun(joined, { bold: true }));
      sigParts.push(`JERR:${joined}`);
    }
    spotlights.push({
      backgroundColor: BG_LIGHT_RED,
      borderColor: COLOR_RED,
      emojiId: "warning",
      elements: alertElems,
    });
  }

  if (input.suspended.length > 0) {
    const suspElems: DocxInlineElement[] = [];
    const shown = input.suspended.slice(0, MAX_ACTIVE_ITEMS_SHOWN);
    for (let i = 0; i < shown.length; i++) {
      const item = shown[i]!;
      if (i > 0) suspElems.push(textRun("\n\n"));
      const title = cleanSingleLine(item.title, 48);
      const reason = cleanSingleLine(item.blockingReason, 120);
      const waitingTrimmed = item.waitingOn?.trim() ?? "";

      suspElems.push(
        textRun(" 待拍板 ", {
          bold: true,
          textColor: COLOR_ORANGE,
          backgroundColor: BG_LIGHT_ORANGE,
        }),
      );
      suspElems.push(textRun(`  ${title}`, { bold: true }));
      if (waitingTrimmed) {
        suspElems.push(textRun("  ·  待 ", { textColor: COLOR_GRAY }));
        if (/^ou_[A-Za-z0-9_-]{8,}$/.test(waitingTrimmed)) {
          suspElems.push({ mention_user: { user_id: waitingTrimmed } });
        } else {
          suspElems.push(
            textRun(`@${cleanSingleLine(waitingTrimmed, 24)}`, { bold: true }),
          );
        }
      }
      suspElems.push(
        textRun(`\n↳ ${reason || "等待人工确认"}`, { textColor: COLOR_GRAY }),
      );
      if (item.topicLink) {
        suspElems.push(textRun("   "));
        suspElems.push(
          textRun("去拍板 ↗", {
            bold: true,
            textColor: COLOR_ORANGE,
            linkUrl: item.topicLink,
          }),
        );
      }
      sigParts.push(
        `S:${item.threadId}:${title}:${waitingTrimmed}:${reason}:${item.topicLink ?? ""}`,
      );
    }
    spotlights.push({
      backgroundColor: BG_LIGHT_ORANGE,
      borderColor: COLOR_ORANGE,
      emojiId: "bell",
      elements: suspElems,
    });
  }

  // ── Zone 3 · `750px` 3-Column Linear Issue Table (`进行中` + `已完成`) ──────
  const taskRows: StructuredAnnouncement3ColRow[] = [];

  for (const item of input.processing.slice(0, MAX_ACTIVE_ITEMS_SHOWN)) {
    const title = cleanSingleLine(item.title, 48);
    const rawStep = cleanSingleLine(item.progressSummary, 100) || "执行中…";
    const { chip, rest } = splitStepProgressChip(rawStep);

    const col2: DocxInlineElement[] = [];
    if (chip) {
      col2.push(textRun(chip, { inlineCode: true }));
      col2.push(textRun(`  ${rest}`, { textColor: COLOR_GRAY }));
    } else {
      col2.push(textRun(rest, { textColor: COLOR_GRAY }));
    }
    if (item.topicLink) {
      col2.push(textRun("   "));
      col2.push(textRun("查看进展 ↗", { linkUrl: item.topicLink }));
    }

    taskRows.push({
      col0: [
        textRun(" 进行中 ", {
          bold: true,
          textColor: COLOR_GREEN,
          backgroundColor: BG_LIGHT_GREEN,
        }),
      ],
      col1: [textRun(title, { bold: true })],
      col2,
    });
    sigParts.push(`P:${item.threadId}:${title}:${rawStep}:${item.topicLink ?? ""}`);
  }

  for (const item of input.closed) {
    const title = cleanSingleLine(item.title, 52);
    const archivedTs =
      item.updatedAtMs > 0 ? formatShortTimestamp(item.updatedAtMs) : "近期";
    const col2: DocxInlineElement[] = [
      textRun(archivedTs, { inlineCode: true, textColor: COLOR_GRAY }),
      textRun(" 归档", { textColor: COLOR_GRAY }),
    ];
    if (item.topicLink) {
      col2.push(textRun("  ·  ", { textColor: COLOR_GRAY }));
      col2.push(
        textRun("回看 ↗", { textColor: COLOR_GRAY, linkUrl: item.topicLink }),
      );
    }

    taskRows.push({
      col0: [
        textRun(" 已完成 ", {
          textColor: COLOR_GRAY,
          backgroundColor: BG_LIGHT_GRAY,
        }),
      ],
      col1: [textRun(title, { textColor: COLOR_GRAY })],
      col2,
    });
    sigParts.push(`C:${item.threadId}:${title}:${archivedTs}:${item.topicLink ?? ""}`);
  }

  // When tasks are suspended in the Spotlight above and 0 running/closed tasks
  // exist, omit the empty table so the Spotlight stands clean without dead rows.
  const showTaskSection = taskRows.length > 0 || input.suspended.length === 0;
  if (taskRows.length === 0) {
    sigParts.push("TASKS_EMPTY");
  }

  const taskSection: StructuredAnnouncementBoardPayload["taskSection"] =
    showTaskSection
      ? {
          sectionTitle: "任务进展",
          headers: ["状态", "任务话题", "当前进展"],
          columnWidths: TASK_TABLE_3COL_WIDTHS,
          rows: taskRows,
          emptyPlaceholder: [
            textRun(
              `暂无进行中话题  ·  在群内直接描述目标或 @${botDisplayName} 即可派活`,
              { textColor: COLOR_GRAY },
            ),
          ],
        }
      : undefined;

  // ── Zone 4 · Lightweight Vertical-Rail Telemetry (`QuoteContainer`) ─────────
  let telemetrySection: StructuredAnnouncementBoardPayload["telemetrySection"];
  if (scheduleRows.length > 0) {
    const teleElems: DocxInlineElement[] = [];
    for (let i = 0; i < scheduleRows.length; i++) {
      const s = scheduleRows[i]!;
      if (i > 0) teleElems.push(textRun("\n"));
      const isErr = s.status === "error";
      const isPaused = s.status === "paused";

      if (isErr) {
        teleElems.push(textRun("▲ ", { bold: true, textColor: COLOR_RED }));
      } else if (isPaused) {
        teleElems.push(textRun("○ ", { textColor: COLOR_GRAY }));
      } else {
        teleElems.push(textRun("● ", { bold: true, textColor: COLOR_GREEN }));
      }

      teleElems.push(
        textRun(s.name, {
          bold: !isPaused,
          ...(isPaused ? { textColor: COLOR_GRAY } : {}),
        }),
      );
      teleElems.push(textRun("  "));
      teleElems.push(
        textRun(s.cadence, {
          inlineCode: true,
          ...(isPaused ? { textColor: COLOR_GRAY } : {}),
        }),
      );
      teleElems.push(textRun("  ·  ", { textColor: COLOR_GRAY }));
      teleElems.push(
        textRun(s.detail, {
          textColor: isErr ? COLOR_RED : COLOR_GRAY,
          ...(isErr ? { bold: true } : {}),
        }),
      );
      sigParts.push(`SCH:${s.name}:${s.cadence}:${s.status}:${s.detail}`);
    }

    telemetrySection = {
      sectionTitle: "值守与定时巡检",
      elements: teleElems,
    };
  }

  // ── Zone 5 · Compact Quick-Command & Interaction Cheat Sheet ────────────────
  const mentionPrefix = `@${botDisplayName}`;
  const supportsAgy = input.agent?.supportsAgyCommands === true;
  const usageElems: DocxInlineElement[] = [
    textRun(`${mentionPrefix} /charter`, { inlineCode: true }),
    textRun(" 查群约与吸收记忆  ·  ", { textColor: COLOR_GRAY }),
    textRun(`${mentionPrefix} /ambient off|on`, { inlineCode: true }),
    textRun(" 个人免打扰  ·  ", { textColor: COLOR_GRAY }),
    textRun(`${mentionPrefix} /effort low|medium|high`, { inlineCode: true }),
    textRun(" 切推理档位", { textColor: COLOR_GRAY }),
  ];
  if (supportsAgy) {
    usageElems.push(textRun("  ·  ", { textColor: COLOR_GRAY }));
    usageElems.push(textRun("/swarm", { inlineCode: true }));
    usageElems.push(textRun(" ", { textColor: COLOR_GRAY }));
    usageElems.push(textRun("/goal", { inlineCode: true }));
    usageElems.push(textRun(" 多智能体/长目标", { textColor: COLOR_GRAY }));
  }
  usageElems.push(textRun("\n"));
  usageElems.push(textRun("话题内发 ", { textColor: COLOR_GRAY }));
  usageElems.push(textRun("/stop", { inlineCode: true }));
  usageElems.push(
    textRun(
      " 免 @ 终止当前回合  ·  待确认卡可直接点按钮拍板  ·  引用或合并转发消息 @ 我自动读原文",
      { textColor: COLOR_GRAY },
    ),
  );
  sigParts.push(`USAGE:v1:${supportsAgy ? "agy" : "std"}`);

  const usageSection: StructuredAnnouncementBoardPayload["usageSection"] = {
    sectionTitle: "快捷指令与用法",
    elements: usageElems,
  };

  return {
    payload: {
      headingText: DEFAULT_MANAGED_SECTION_MARKER,
      heroBento: {
        widthRatios: HERO_BENTO_RATIOS,
        leftCard,
        rightCard,
      },
      spotlights,
      ...(taskSection ? { taskSection } : {}),
      ...(telemetrySection ? { telemetrySection } : {}),
      usageSection,
    },
    contentSignature: sigParts.join("|"),
  };
}

export interface AnnouncementBoardManagerDeps {
  botId: string;
  botName?: string;
  botDescription?: string;
  peerNames?: readonly string[];
  supportsAgyCommands?: boolean;
  sessionStore: SessionStore;
  client: OutboundAnnouncementBoardClient;
  resolveLobbyDir: (chatId: string) => string;
  getChatPolicy: (chatId: string) => StatusBoardChatPolicy;
  isAmbientEnabled?: (chatId: string) => boolean;
  getChatSchedules?: (chatId: string) => readonly BotScheduleConfig[];
  throttleMs?: number;
  now?: () => number;
}

export class AnnouncementBoardManager {
  readonly #deps: AnnouncementBoardManagerDeps;
  readonly #throttleMs: number;
  readonly #inFlightTopics = new Map<string, InFlightTopicOverlay>();
  readonly #pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #serialChains = new Map<string, Promise<void>>();
  readonly #backoffUntil = new Map<string, number>();
  #tmpSeq = 0;

  constructor(deps: AnnouncementBoardManagerDeps) {
    this.#deps = deps;
    this.#throttleMs = deps.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  #statePath(chatId: string): string {
    return path.join(this.#deps.resolveLobbyDir(chatId), ".larkway", "announcement-board.json");
  }

  #patrolHealthPath(chatId: string): string {
    return path.join(this.#deps.resolveLobbyDir(chatId), ".larkway", "patrol-health.json");
  }

  #groupSummaryPath(chatId: string): string {
    return path.join(this.#deps.resolveLobbyDir(chatId), "summary.md");
  }

  isEnabledForChat(chatId: string): boolean {
    return this.#deps.getChatPolicy(chatId).enabled;
  }

  noteTopicProcessing(info: {
    chatId: string;
    threadId: string;
    title: string;
    progressSummary?: string;
    topicLink?: string;
  }): void {
    if (!this.isEnabledForChat(info.chatId) || isSyntheticSessionKey(info.threadId)) return;
    const prev = this.#inFlightTopics.get(info.threadId);
    this.#inFlightTopics.set(info.threadId, {
      chatId: info.chatId,
      threadId: info.threadId,
      title: info.title || prev?.title || `专项话题 ${info.threadId.slice(-6)}`,
      progressSummary: info.progressSummary ?? prev?.progressSummary,
      topicLink: info.topicLink ?? prev?.topicLink,
      startedAtMs: prev?.startedAtMs ?? this.#now(),
    });
    this.scheduleRefresh(info.chatId);
  }

  updateTopicProgress(
    threadId: string,
    patch: { progressSummary?: string; topicLink?: string; title?: string },
  ): void {
    const existing = this.#inFlightTopics.get(threadId);
    if (!existing) return;
    let changed = false;
    if (patch.progressSummary !== undefined && patch.progressSummary !== existing.progressSummary) {
      existing.progressSummary = patch.progressSummary;
      changed = true;
    }
    if (patch.topicLink !== undefined && patch.topicLink !== existing.topicLink) {
      existing.topicLink = patch.topicLink;
      changed = true;
    }
    if (patch.title !== undefined && patch.title !== existing.title) {
      existing.title = patch.title;
      changed = true;
    }
    if (changed) this.scheduleRefresh(existing.chatId);
  }

  settleTopicTurn(chatId: string, threadId: string): void {
    const hadOverlay = this.#inFlightTopics.delete(threadId);
    if (!this.isEnabledForChat(chatId)) return;
    if (hadOverlay || !isSyntheticSessionKey(threadId)) {
      this.scheduleRefresh(chatId);
    }
  }

  async notePatrolHeartbeat(info: {
    chatId: string;
    silentSuppressed: boolean;
    summary?: string;
  }): Promise<void> {
    if (!this.isEnabledForChat(info.chatId)) return;
    await this.#enqueueChatOp(info.chatId, async () => {
      const state = await this.#readState(info.chatId);
      state.lastPatrolAtMs = this.#now();
      if (info.silentSuppressed) {
        state.silentFilteredCount = (state.silentFilteredCount ?? 0) + 1;
      }
      if (info.summary !== undefined) {
        state.lastPatrolSummary = cleanSingleLine(info.summary, 120) || undefined;
      }
      await this.#writeState(info.chatId, state);
      await this.#syncAnnouncementNow(info.chatId, state);
    });
  }

  scheduleRefresh(chatId: string): void {
    if (!this.isEnabledForChat(chatId)) return;
    if (this.#throttleMs <= 0) {
      void this.refreshNow(chatId);
      return;
    }
    if (this.#pendingTimers.has(chatId)) return;
    const timer = setTimeout(() => {
      this.#pendingTimers.delete(chatId);
      void this.refreshNow(chatId);
    }, this.#throttleMs);
    timer.unref?.();
    this.#pendingTimers.set(chatId, timer);
  }

  async refreshNow(chatId: string): Promise<void> {
    const pending = this.#pendingTimers.get(chatId);
    if (pending) {
      clearTimeout(pending);
      this.#pendingTimers.delete(chatId);
    }
    if (!this.isEnabledForChat(chatId)) return;
    await this.#enqueueChatOp(chatId, async () => {
      const state = await this.#readState(chatId);
      await this.#syncAnnouncementNow(chatId, state);
    });
  }

  async drainAll(): Promise<void> {
    const chatIds = [...this.#pendingTimers.keys()];
    for (const chatId of chatIds) {
      await this.refreshNow(chatId);
    }
    await Promise.allSettled([...this.#serialChains.values()]);
  }

  #enqueueChatOp(chatId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.#serialChains.get(chatId) ?? Promise.resolve();
    const next = prev
      .then(() => fn())
      .catch((err: unknown) => {
        console.warn(`[chat.statusBoard] chat ${chatId} sync failed (continuing):`, err);
      });
    this.#serialChains.set(chatId, next);
    return next;
  }

  async #readState(chatId: string): Promise<PersistedAnnouncementBoardState> {
    try {
      const raw = await readFile(this.#statePath(chatId), "utf8");
      const parsed = JSON.parse(raw) as PersistedAnnouncementBoardState;
      if (parsed && parsed.version === 1 && typeof parsed.chatId === "string") {
        return parsed;
      }
    } catch {
      /* missing or unreadable -> fresh state */
    }
    return { version: 1, chatId };
  }

  async #writeState(chatId: string, state: PersistedAnnouncementBoardState): Promise<void> {
    const target = this.#statePath(chatId);
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}.${this.#tmpSeq++}`;
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async #readPatrolHealth(chatId: string): Promise<PatrolHealthSnapshot | null> {
    try {
      const raw = await readFile(this.#patrolHealthPath(chatId), "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as PatrolHealthSnapshot;
    } catch {
      return null;
    }
  }

  async #readGroupCharterExcerpt(chatId: string): Promise<string | undefined> {
    try {
      const raw = await readFile(this.#groupSummaryPath(chatId), "utf8");
      return extractGroupCharterExcerpt(raw);
    } catch {
      return undefined;
    }
  }

  #collectYamlScheduleViews(chatId: string): BoardScheduleView[] {
    const entries = this.#deps.getChatSchedules?.(chatId) ?? [];
    return entries.map((entry) => {
      const enabled = entry.enabled !== false;
      const name =
        cleanSingleLine(entry.note, 44) ||
        cleanSingleLine(entry.prompt, 40) ||
        "定时唤醒任务";
      return {
        name,
        cadence: formatCronCadence(entry.cron),
        status: enabled ? "active" : "paused",
        detail: enabled ? "按周期自动唤醒执行" : "已暂停",
      };
    });
  }

  #collectTopicsForChat(chatId: string, maxClosed: number): {
    suspended: StatusBoardTopicView[];
    processing: StatusBoardTopicView[];
    closed: StatusBoardTopicView[];
  } {
    const recordsByThread = new Map<string, SessionRecord>();
    for (const rec of this.#deps.sessionStore.list()) {
      if (rec.botId !== undefined && rec.botId !== this.#deps.botId) continue;
      if (rec.chatId !== chatId) continue;
      if (isSyntheticSessionKey(rec.threadId)) continue;
      recordsByThread.set(rec.threadId, rec);
    }

    const suspended: StatusBoardTopicView[] = [];
    const processing: StatusBoardTopicView[] = [];
    const closed: StatusBoardTopicView[] = [];

    for (const overlay of this.#inFlightTopics.values()) {
      if (overlay.chatId !== chatId) continue;
      const persisted = recordsByThread.get(overlay.threadId);
      processing.push({
        threadId: overlay.threadId,
        title: deriveTopicDisplayTitle({
          declaredTitle: persisted?.title,
          rootText: persisted?.rootText,
          fallbackText: overlay.title,
          threadId: overlay.threadId,
        }),
        lifecycle: "processing",
        progressSummary: overlay.progressSummary ?? persisted?.progressSummary,
        topicLink: overlay.topicLink ?? persisted?.topicLink,
        updatedAtMs: Math.max(overlay.startedAtMs, persisted?.lastActiveTs ?? 0),
      });
    }

    for (const rec of recordsByThread.values()) {
      if (this.#inFlightTopics.has(rec.threadId)) continue;
      const title = deriveTopicDisplayTitle({
        declaredTitle: rec.title,
        rootText: rec.rootText,
        threadId: rec.threadId,
      });
      const lifecycle = rec.lifecycle ?? "closed";
      if (lifecycle === "suspended") {
        suspended.push({
          threadId: rec.threadId,
          title,
          lifecycle: "suspended",
          waitingOn: rec.waitingOn,
          blockingReason: rec.blockingReason,
          topicLink: rec.topicLink,
          updatedAtMs: rec.lastActiveTs,
        });
      } else if (lifecycle === "processing") {
        processing.push({
          threadId: rec.threadId,
          title,
          lifecycle: "processing",
          progressSummary: rec.progressSummary,
          topicLink: rec.topicLink,
          updatedAtMs: rec.lastActiveTs,
        });
      } else {
        closed.push({
          threadId: rec.threadId,
          title,
          lifecycle,
          topicLink: rec.topicLink,
          updatedAtMs: rec.lastActiveTs,
        });
      }
    }

    suspended.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    processing.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    closed.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    return {
      suspended,
      processing,
      closed: closed.slice(0, Math.max(0, maxClosed)),
    };
  }

  #handleEnvironmentBackoff(chatId: string, err: unknown, now: number): boolean {
    const scopeCheck = isMissingFeishuScopeError(err);
    if (scopeCheck.missing) {
      this.#backoffUntil.set(chatId, now + PERMISSION_BACKOFF_MS);
      console.warn(
        `[chat.statusBoard] bot "${this.#deps.botId}" lacks Feishu Group Announcement app scopes for chat ${chatId} ` +
          `(enable im:chat.announcement:read and im:chat.announcement:write_only; backing off 10m): ${scopeCheck.hint}`,
      );
      return true;
    }
    if (isLegacyDocAnnouncementError(err)) {
      this.#backoffUntil.set(chatId, now + LEGACY_DOC_BACKOFF_MS);
      console.warn(
        `[chat.statusBoard] chat ${chatId} still uses legacy "doc" group announcement; ` +
          `open/upgrade the group announcement to docx in Feishu client to activate the live status board (backing off 30m)`,
      );
      return true;
    }
    if (isAnnouncementEditPermissionError(err)) {
      this.#backoffUntil.set(chatId, now + PERMISSION_BACKOFF_MS);
      console.warn(
        `[chat.statusBoard] bot "${this.#deps.botId}" cannot edit group announcement in chat ${chatId} ` +
          `(grant group admin to the bot if "仅群主和群管理员可编辑群信息" is enabled; backing off 10m)`,
      );
      return true;
    }
    return false;
  }

  async #syncAnnouncementNow(
    chatId: string,
    state: PersistedAnnouncementBoardState,
  ): Promise<void> {
    const policy = this.#deps.getChatPolicy(chatId);
    if (!policy.enabled) return;

    const now = this.#now();
    const backoffUntil = this.#backoffUntil.get(chatId) ?? 0;
    if (now < backoffUntil) return;

    const { suspended, processing, closed } = this.#collectTopicsForChat(
      chatId,
      policy.maxClosed,
    );
    const yamlSchedules = this.#collectYamlScheduleViews(chatId);
    const [patrolHealth, groupCharterExcerpt] = await Promise.all([
      this.#readPatrolHealth(chatId),
      this.#readGroupCharterExcerpt(chatId),
    ]);
    const roleDescription = policy.roleSummary ?? this.#deps.botDescription;

    if (
      !state.lastSyncedAtMs &&
      suspended.length === 0 &&
      processing.length === 0 &&
      closed.length === 0 &&
      yamlSchedules.length === 0 &&
      !roleDescription &&
      !groupCharterExcerpt &&
      state.lastPatrolAtMs === undefined &&
      !patrolHealth
    ) {
      return;
    }

    let resolvedType: "doc" | "docx" | undefined =
      state.announcementType ?? (state.announcementDocxVerified ? "docx" : undefined);

    if (!resolvedType) {
      try {
        const meta = await this.#deps.client.getAnnouncementMeta(chatId);
        resolvedType = meta.announcementType === "doc" ? "doc" : "docx";
        state.announcementType = resolvedType;
        state.announcementDocxVerified = resolvedType === "docx";
        await this.#writeState(chatId, state);
      } catch (err) {
        if (this.#handleEnvironmentBackoff(chatId, err, now)) return;
        throw err;
      }
    }

    const patrolHealthTs =
      typeof patrolHealth?.updated_at === "string"
        ? Date.parse(patrolHealth.updated_at)
        : Number.NaN;
    const mergedLastPatrolAtMs =
      Number.isFinite(patrolHealthTs) && state.lastPatrolAtMs !== undefined
        ? Math.max(state.lastPatrolAtMs, patrolHealthTs)
        : state.lastPatrolAtMs ?? (Number.isFinite(patrolHealthTs) ? patrolHealthTs : undefined);
    const healthSilentCount =
      typeof patrolHealth?.silentFilteredCount === "number" &&
      Number.isFinite(patrolHealth.silentFilteredCount) &&
      patrolHealth.silentFilteredCount >= 0
        ? Math.floor(patrolHealth.silentFilteredCount)
        : undefined;
    const mergedSilentFilteredCount =
      healthSilentCount !== undefined || state.silentFilteredCount !== undefined
        ? Math.max(state.silentFilteredCount ?? 0, healthSilentCount ?? 0)
        : undefined;
    const mergedPatrolSummary =
      state.lastPatrolSummary ?? patrolHealth?.summary;

    const { payload, contentSignature } = buildStatusBoardPayload({
      agent: {
        botName: this.#deps.botName,
        roleDescription,
        ambientEnabled: this.#deps.isAmbientEnabled
          ? this.#deps.isAmbientEnabled(chatId)
          : true,
        peerNames: this.#deps.peerNames,
        groupCharterExcerpt,
        supportsAgyCommands: this.#deps.supportsAgyCommands,
      },
      suspended,
      processing,
      closed,
      schedules: yamlSchedules,
      patrol: {
        lastPatrolAtMs: mergedLastPatrolAtMs,
        silentFilteredCount: mergedSilentFilteredCount,
        lastPatrolSummary: mergedPatrolSummary,
        health: patrolHealth,
      },
    });

    if (state.lastContentSignature === contentSignature) {
      return;
    }

    try {
      await this.#deps.client.replaceManagedAnnouncementBoard(chatId, payload, {
        announcementType: resolvedType,
      });
      state.lastSyncedAtMs = now;
      state.lastContentSignature = contentSignature;
      await this.#writeState(chatId, state);
    } catch (err) {
      if (isLegacyDocAnnouncementError(err)) {
        state.announcementDocxVerified = false;
        state.announcementType = undefined;
        await this.#writeState(chatId, state);
      }
      if (this.#handleEnvironmentBackoff(chatId, err, now)) return;
      throw err;
    }
  }
}
