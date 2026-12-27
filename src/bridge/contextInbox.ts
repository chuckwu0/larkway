import * as fs from "node:fs/promises";
import * as path from "node:path";

export const CONTEXT_INBOX_FILENAME = "context-inbox.md";
const MAX_INBOX_ENTRIES = 30;
const MAX_ENTRY_CHARS = 500;
const MAX_PROMPT_INBOX_CHARS = 4000;
const HEADER_LINES = [
  "# Absorbed Group Context Inbox",
  "",
  "<!-- Zero-LLM silent context notes captured from group chat; digest durable items into summary.md and clear processed lines. -->",
  "",
];

const writeLocks = new Map<string, Promise<unknown>>();

function withWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (writeLocks.get(key) === cleanup) writeLocks.delete(key);
    },
    () => {
      if (writeLocks.get(key) === cleanup) writeLocks.delete(key);
    },
  );
  writeLocks.set(key, cleanup);
  return next;
}

export function resolveLobbyContextInboxPath(sessionsDir: string, chatId: string): string {
  return path.join(sessionsDir, `lobby-${chatId}`, CONTEXT_INBOX_FILENAME);
}

export function resolveLobbySummaryPath(sessionsDir: string, chatId: string): string {
  return path.join(sessionsDir, `lobby-${chatId}`, "summary.md");
}

function formatLocalTimestamp(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function normalizeInboxText(raw: string): string {
  const normalized = raw
    .replace(/\r?\n+/g, " / ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length <= MAX_ENTRY_CHARS) return normalized;
  return `${normalized.slice(0, MAX_ENTRY_CHARS - 1)}…`;
}

function parseEntryLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "));
}

export interface AppendContextInboxInput {
  messageId: string;
  senderId: string;
  text: string;
  timestamp?: Date;
}

export async function appendContextInboxEntry(
  inboxPath: string,
  input: AppendContextInboxInput,
): Promise<{ appended: boolean; entryCount: number }> {
  const cleanText = normalizeInboxText(input.text);
  if (!cleanText) return { appended: false, entryCount: 0 };

  return withWriteLock(inboxPath, async () => {
    await fs.mkdir(path.dirname(inboxPath), { recursive: true });
    let existingLines: string[] = [];
    try {
      const raw = await fs.readFile(inboxPath, "utf8");
      existingLines = parseEntryLines(raw);
    } catch {
      existingLines = [];
    }

    const msgTag = `(msg:${input.messageId})`;
    if (input.messageId && existingLines.some((line) => line.includes(msgTag))) {
      return { appended: false, entryCount: existingLines.length };
    }

    const ts = formatLocalTimestamp(input.timestamp ?? new Date());
    const senderLabel = input.senderId.trim() || "unknown";
    const line = `- [${ts}] ${senderLabel} ${msgTag}: ${cleanText}`;
    const merged = [...existingLines, line].slice(-MAX_INBOX_ENTRIES);

    const content = [...HEADER_LINES, ...merged, ""].join("\n");
    const tmpPath = `${inboxPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, content, "utf8");
    await fs.rename(tmpPath, inboxPath);
    return { appended: true, entryCount: merged.length };
  });
}

export interface ReadContextInboxResult {
  entries: string[];
  fingerprint: string;
  renderedText: string;
}

export async function readContextInboxEntries(inboxPath: string): Promise<ReadContextInboxResult> {
  let raw = "";
  try {
    raw = await fs.readFile(inboxPath, "utf8");
  } catch {
    return { entries: [], fingerprint: "", renderedText: "" };
  }
  const entries = parseEntryLines(raw);
  if (entries.length === 0) {
    return { entries: [], fingerprint: "", renderedText: "" };
  }
  // Keep newest entries within MAX_PROMPT_INBOX_CHARS budget.
  const kept: string[] = [];
  let chars = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = entries[i]!;
    if (kept.length > 0 && chars + line.length + 1 > MAX_PROMPT_INBOX_CHARS) break;
    kept.unshift(line);
    chars += line.length + 1;
  }
  const renderedText = kept.join("\n");
  return {
    entries: kept,
    fingerprint: entries.join("\n"),
    renderedText,
  };
}

export async function readLobbyCharterExcerpt(
  summaryPath: string,
  maxChars = 1500,
): Promise<string | undefined> {
  let raw = "";
  try {
    raw = (await fs.readFile(summaryPath, "utf8")).trim();
  } catch {
    return undefined;
  }
  if (!raw || (raw.length <= 260 && raw.includes("Bridge creates this placeholder only"))) {
    return undefined;
  }
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars - 1)}…`;
}
