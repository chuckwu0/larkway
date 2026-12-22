/**
 * src/antigravity/swarmProgress.ts
 *
 * Zero-token deterministic Swarm live board reader & Feishu Markdown renderer.
 *
 * Why this exists: while an Antigravity `/swarm` coordinator sleeps waiting for
 * workers (or `verifier` → `@coordinator`), no model turn runs on the coordinator
 * so `state.json` `card_progress` can sit unchanged for 10+ minutes even while
 * parallel workers complete hundreds of steps and post `[done]` milestones.
 *
 * This module reads Antigravity's local `.system_generated/swarm/{members.json,
 * board.jsonl}` plus the tail 16 KB of each active worker's `transcript.jsonl`
 * and formats a compact, scannable live progress block for Feishu CardKit cards.
 */

import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const MAX_BOARD_READ_BYTES = 512 * 1024;
const WORKER_TAIL_READ_BYTES = 16 * 1024;
const MAX_DISPLAYED_MEMBERS = 10;
const MAX_SUMMARY_CHARS = 68;

export type SwarmMemberStatus =
  | "working"
  | "blocked"
  | "done"
  | "update"
  | "waiting"
  | "monitor"
  | "killed";

export interface SwarmMemberView {
  name: string;
  conversationId?: string;
  status: SwarmMemberStatus;
  isMonitor: boolean;
  stepCount: number;
  activeTool?: string;
  summary?: string;
  lastPostTime?: string;
}

export interface SwarmLiveSnapshot {
  title?: string;
  boardMaxSeq: number;
  memberConversationIds: string[];
  members: SwarmMemberView[];
  /**
   * Captures member roster/status/board changes (excluding pure step/tool ticks)
   * so structural transitions bypass the periodic step-refresh throttle.
   */
  structuralKey: string;
  markdown: string;
}

interface RawMemberRecord {
  conversation_id?: unknown;
  role?: unknown;
  phase?: unknown;
  wake_mode?: unknown;
  killed?: unknown;
}

interface RawBoardMessage {
  seq?: unknown;
  agent?: unknown;
  text?: unknown;
  time?: unknown;
  kind?: unknown;
}

interface WorkerTailStats {
  stepCount: number;
  activeTool?: string;
  mtimeMs: number;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractClockTime(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = /\b(\d{2}:\d{2})(?::\d{2})?\b/.exec(raw);
  return match?.[1];
}

function sanitizeToolName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/^default_api:/, "");
  if (!cleaned || !/^[a-zA-Z0-9_.:-]+$/.test(cleaned)) return undefined;
  return cleaned.slice(0, 32);
}

/**
 * Extract a concise, single-line Feishu-safe summary from a Swarm board post:
 * strips leading `@mentions`, leading `[done]`/`[blocked]` tags (already shown
 * via bullet icon), markdown heading prefixes, and collapses whitespace.
 */
export function summarizeBoardText(rawText: string): string {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";

  let candidate = lines[0]!;
  // Strip leading @mentions (`@verifier`, `@coordinator`, etc.)
  candidate = candidate.replace(/^(?:@[a-zA-Z0-9_.-]+\s+)+/, "").trim();
  // Strip leading status bracket tag (`[done]`, `[blocked]`, `[blocker]`, `[update]`)
  candidate = candidate.replace(/^\[(?:done|blocked|blocker|update|wip|pass|fail)\]\s*:?\s*/i, "").trim();
  // If line 0 only had `@verifier [done]`, advance to the next meaningful line.
  if (!candidate && lines.length > 1) {
    candidate = lines[1]!.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim();
  }
  candidate = candidate.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  // Replace inline backticks so clipped markdown never leaves an unclosed code span.
  candidate = candidate.replace(/`/g, "");
  if (candidate.length <= MAX_SUMMARY_CHARS) return candidate;
  return `${candidate.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function detectPostTag(text: string): "blocked" | "done" | "other" {
  const head = text.slice(0, 160);
  if (/(?:^|\s)\[(?:blocked|blocker)\]/i.test(head)) return "blocked";
  if (/(?:^|\s)\[done\]/i.test(head)) return "done";
  return "other";
}

function isMonitorMember(name: string, briefText?: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "monitor" || lower.startsWith("monitor-") || lower.endsWith("-monitor")) {
    return true;
  }
  if (briefText && /\bswarm_monitor\b/i.test(briefText)) return true;
  return false;
}

/**
 * Read only the last ~16 KB of a worker's `transcript.jsonl` to inspect its
 * latest step number and active tool name in O(1) time regardless of file size.
 */
export async function readWorkerTranscriptTail(filePath: string): Promise<WorkerTailStats | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return undefined;
    const bytesToRead = Math.min(info.size, WORKER_TAIL_READ_BYTES);
    const offset = Math.max(0, info.size - bytesToRead);
    const buf = Buffer.allocUnsafe(bytesToRead);
    const fh = await open(filePath, "r");
    let bytesRead = 0;
    try {
      const res = await fh.read(buf, 0, bytesToRead, offset);
      bytesRead = res.bytesRead;
    } finally {
      await fh.close();
    }
    if (bytesRead <= 0) return undefined;
    const raw = buf.subarray(0, bytesRead).toString("utf8");
    const lines = raw.split("\n");
    // Drop the possibly truncated first line when we sought past byte 0.
    if (offset > 0 && lines.length > 1) lines.shift();

    let maxStep = -1;
    let activeTool: string | undefined;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i]?.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const entry = asObject(parsed);
      if (!entry) continue;
      if (maxStep < 0 && typeof entry.step_index === "number" && Number.isFinite(entry.step_index)) {
        maxStep = entry.step_index;
      }
      if (!activeTool && entry.type === "PLANNER_RESPONSE" && Array.isArray(entry.tool_calls)) {
        for (let t = entry.tool_calls.length - 1; t >= 0; t -= 1) {
          const tc = asObject(entry.tool_calls[t]);
          const name = sanitizeToolName(tc?.name);
          if (name) {
            activeTool = name;
            break;
          }
        }
      }
      if (maxStep >= 0 && activeTool) break;
    }
    const stepCount = maxStep >= 0 ? maxStep + 1 : lines.filter((l) => l.trim().length > 0).length;
    return { stepCount, ...(activeTool ? { activeTool } : {}), mtimeMs: info.mtimeMs };
  } catch {
    return undefined;
  }
}

async function readTailText(filePath: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return "";
    if (info.size <= maxBytes) {
      return await readFile(filePath, "utf8");
    }
    const offset = info.size - maxBytes;
    const buf = Buffer.allocUnsafe(maxBytes);
    const fh = await open(filePath, "r");
    let bytesRead = 0;
    try {
      const res = await fh.read(buf, 0, maxBytes, offset);
      bytesRead = res.bytesRead;
    } finally {
      await fh.close();
    }
    const raw = buf.subarray(0, bytesRead).toString("utf8");
    const nl = raw.indexOf("\n");
    return nl >= 0 ? raw.slice(nl + 1) : raw;
  } catch {
    return undefined;
  }
}

const STATUS_SORT_ORDER: Record<SwarmMemberStatus, number> = {
  working: 0,
  blocked: 1,
  done: 2,
  update: 3,
  waiting: 4,
  killed: 5,
  monitor: 6,
};

export function formatSwarmProgressMarkdown(opts: {
  boardMaxSeq: number;
  members: readonly SwarmMemberView[];
}): string {
  const { boardMaxSeq, members } = opts;
  if (members.length === 0) return "";

  const workMembers = members.filter((m) => !m.isMonitor);
  const counted = workMembers.length > 0 ? workMembers : members;
  const doneCount = counted.filter((m) => m.status === "done" || m.status === "killed").length;
  const workingCount = counted.filter((m) => m.status === "working").length;

  const headerParts: string[] = [`已完成 ${doneCount}/${counted.length}`];
  if (workingCount > 0) headerParts.push(`${workingCount} 个执行中`);
  if (boardMaxSeq > 0) headerParts.push(`看板 #${boardMaxSeq}`);

  const sorted = [...members].sort((a, b) => {
    const diff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });

  const lines: string[] = [`**🐝 Swarm 实时进展**（${headerParts.join(" · ")}）`];
  const visible = sorted.slice(0, MAX_DISPLAYED_MEMBERS);
  for (const m of visible) {
    const timePart = m.lastPostTime ? `（${m.lastPostTime}）` : "";
    switch (m.status) {
      case "working": {
        const details: string[] = [];
        if (m.stepCount > 0) details.push(`第 ${m.stepCount} 步`);
        if (m.activeTool) details.push(m.activeTool);
        const detailText = details.length > 0 ? `（${details.join(" · ")}）` : "";
        lines.push(`- 🔄 \`${m.name}\`：执行中${detailText}`);
        break;
      }
      case "blocked":
        lines.push(`- ⚠️ \`${m.name}\`：${m.summary || "遇到阻塞"}${timePart}`);
        break;
      case "done":
        lines.push(`- ✅ \`${m.name}\`：${m.summary || "已完成"}${timePart}`);
        break;
      case "update":
        lines.push(`- 💬 \`${m.name}\`：${m.summary || "已同步进展"}${timePart}`);
        break;
      case "waiting": {
        const detail = m.stepCount > 0 ? `（已 ${m.stepCount} 步）` : "";
        lines.push(`- ⏳ \`${m.name}\`：待命中${detail}`);
        break;
      }
      case "monitor":
        lines.push(`- 👁️ \`${m.name}\`：巡检待命中`);
        break;
      case "killed":
        lines.push(`- 🧹 \`${m.name}\`：已结束`);
        break;
    }
  }
  const omitted = sorted.length - visible.length;
  if (omitted > 0) {
    lines.push(`- …其余 ${omitted} 个成员`);
  }
  return lines.join("\n");
}

/**
 * Read `.system_generated/swarm/{members.json,board.jsonl}` plus active worker
 * transcript tail stats and produce a live Swarm progress snapshot.
 * Best-effort: returns `undefined` on missing/partial/unparseable files.
 */
export async function readSwarmLiveSnapshot(
  swarmDir: string,
  resolveWorkerTranscript: (conversationId: string) => Promise<string | undefined>,
): Promise<SwarmLiveSnapshot | undefined> {
  let membersRaw: string;
  try {
    membersRaw = await readFile(join(swarmDir, "members.json"), "utf8");
  } catch {
    return undefined;
  }

  let parsedMembers: unknown;
  try {
    parsedMembers = JSON.parse(membersRaw);
  } catch {
    return undefined;
  }
  const root = asObject(parsedMembers);
  const membersMap = asObject(root?.members);
  if (!membersMap) return undefined;

  const title = typeof root?.title === "string" && root.title.trim() ? root.title.trim() : undefined;

  // Parse board.jsonl (briefs identify monitor roles; non-brief posts drive member milestones).
  let boardMaxSeq = 0;
  const briefByMember = new Map<string, string>();
  const latestPostByAgent = new Map<
    string,
    { seq: number; text: string; tag: "blocked" | "done" | "other"; summary: string; time?: string }
  >();

  const boardText = await readTailText(join(swarmDir, "board.jsonl"), MAX_BOARD_READ_BYTES);
  if (boardText) {
    for (const rawLine of boardText.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const msg = asObject(parsed) as RawBoardMessage | undefined;
      if (!msg) continue;
      const seq = typeof msg.seq === "number" && Number.isFinite(msg.seq) ? msg.seq : 0;
      if (seq > boardMaxSeq) boardMaxSeq = seq;
      const agent = typeof msg.agent === "string" ? msg.agent.trim() : "";
      const text = typeof msg.text === "string" ? msg.text : "";
      const kind = typeof msg.kind === "string" ? msg.kind.trim().toLowerCase() : "";
      if (!text.trim()) continue;

      if (kind === "brief") {
        const mention = /^@([a-zA-Z0-9_.-]+)\b/.exec(text.trim());
        if (mention?.[1] && !briefByMember.has(mention[1])) {
          briefByMember.set(mention[1], text);
        }
        continue;
      }
      if (!agent || agent === "coordinator") continue;

      const prev = latestPostByAgent.get(agent);
      if (!prev || seq >= prev.seq) {
        latestPostByAgent.set(agent, {
          seq,
          text,
          tag: detectPostTag(text),
          summary: summarizeBoardText(text),
          time: extractClockTime(msg.time),
        });
      }
    }
  }

  const memberEntries = Object.entries(membersMap)
    .map(([name, raw]) => ({ name: name.trim(), rec: asObject(raw) as RawMemberRecord | undefined }))
    .filter((entry) => entry.name && entry.rec && entry.rec.role !== "coordinator" && entry.name !== "coordinator");

  if (memberEntries.length === 0) return undefined;

  const memberConversationIds: string[] = [];
  const members: SwarmMemberView[] = [];
  const structuralParts: string[] = [`seq:${boardMaxSeq}`];

  for (const { name, rec } of memberEntries) {
    if (!rec) continue;
    const conversationId =
      typeof rec.conversation_id === "string" && rec.conversation_id.trim()
        ? rec.conversation_id.trim()
        : undefined;
    if (conversationId) memberConversationIds.push(conversationId);

    const killed = rec.killed === true || rec.phase === "KILLED";
    const wakeMode = typeof rec.wake_mode === "string" ? rec.wake_mode.toLowerCase() : "";
    const isWorking = !killed && wakeMode === "working";
    const post = latestPostByAgent.get(name);
    const monitor = isMonitorMember(name, briefByMember.get(name));

    let status: SwarmMemberStatus;
    if (killed) {
      status = post?.tag === "done" ? "done" : "killed";
    } else if (isWorking) {
      status = "working";
    } else if (post?.tag === "blocked") {
      status = "blocked";
    } else if (post?.tag === "done") {
      status = "done";
    } else if (post) {
      status = "update";
    } else if (monitor) {
      status = "monitor";
    } else {
      status = "waiting";
    }

    let stepCount = 0;
    let activeTool: string | undefined;
    if (conversationId && (status === "working" || status === "waiting")) {
      const tp = await resolveWorkerTranscript(conversationId);
      if (tp) {
        const stats = await readWorkerTranscriptTail(tp);
        if (stats) {
          stepCount = stats.stepCount;
          if (status === "working") activeTool = stats.activeTool;
        }
      }
    }

    members.push({
      name,
      ...(conversationId ? { conversationId } : {}),
      status,
      isMonitor: monitor,
      stepCount,
      ...(activeTool ? { activeTool } : {}),
      ...(post?.summary ? { summary: post.summary } : {}),
      ...(post?.time ? { lastPostTime: post.time } : {}),
    });
    structuralParts.push(`${name}:${status}:${post?.seq ?? 0}`);
  }

  const markdown = formatSwarmProgressMarkdown({ boardMaxSeq, members });
  if (!markdown) return undefined;

  return {
    ...(title ? { title } : {}),
    boardMaxSeq,
    memberConversationIds,
    members,
    structuralKey: structuralParts.sort().join("|"),
    markdown,
  };
}
