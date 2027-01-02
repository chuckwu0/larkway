/**
 * src/antigravity/transcriptTail.ts
 *
 * Best-effort sideband activity tailer for Antigravity CLI (`agy`) turns.
 *
 * Why this exists: when an `agy` turn backgrounds a command/daemon and waits
 * for a reactive `<SYSTEM_MESSAGE>` wakeup, `agy --output-format stream-json`
 * can stop emitting `step_update` lines on stdout even while the agent keeps
 * executing dozens of additional steps and writing every step in real time to
 * `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`.
 *
 * Without sideband observation, the bridge treats stdout silence as a stalled
 * tool ("工具已运行 20 分钟") and freezes the card's tool count. This tailer
 * stays completely dormant while stdout is flowing and only polls incrementally
 * once stdout has been silent past `silenceThresholdMs`, synthesizing deduped
 * progress events without ever forging a final answer (`result.response` stays
 * the sole authoritative answer channel).
 */

import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ANSWER_BEGIN_MARKER, ANSWER_END_MARKER } from "../agent/answerChannel.js";
import type { AgentStreamEvent } from "../agent/runner.js";
import { readSwarmLiveSnapshot } from "./swarmProgress.js";

const CONVERSATION_ID_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_READ_BYTES_PER_POLL = 2 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_SWARM_PROGRESS_INTERVAL_MS = 15_000;
const MIN_SUBSTANTIVE_FINAL_CHARS = 40;
const MAX_TRACKED_SUBAGENTS = 12;

/**
 * Warning line emitted by `agy 1.5+` when the model returns invalid/empty
 * output and `agy` retries automatically. Never a valid final answer.
 */
export const AGY_EMPTY_OUTPUT_RETRY_NOTICE = "⚠ Model produced invalid output.";

export function isAntigravityRetryNotice(text: string): boolean {
  return text.trim() === AGY_EMPTY_OUTPUT_RETRY_NOTICE;
}
const SUBAGENT_CREATED_RE =
  /Created the following subagent:\s*\{[^}]*"conversationId"\s*:\s*"([a-zA-Z0-9._-]+)"/s;
const CHILD_CONVERSATION_ID_RE =
  /"conversation(?:Id|_id)"\s*:\s*"([a-zA-Z0-9._-]{8,})"/g;

export function extractCreatedSubagentId(content: string): string | undefined {
  const match = SUBAGENT_CREATED_RE.exec(content);
  const id = match?.[1]?.trim();
  return id && CONVERSATION_ID_RE.test(id) ? id : undefined;
}

/**
 * Extract all valid child conversation IDs referenced in tool output (covering
 * both `invoke_subagent` and `/swarm` worker `add`/`status` JSON responses).
 */
export function extractChildConversationIds(content: string): string[] {
  const found = new Set<string>();
  const single = extractCreatedSubagentId(content);
  if (single) found.add(single);
  if (content.includes("conversationId") || content.includes("conversation_id")) {
    for (const match of content.matchAll(CHILD_CONVERSATION_ID_RE)) {
      const id = match[1]?.trim();
      if (id && CONVERSATION_ID_RE.test(id)) found.add(id);
    }
  }
  return [...found];
}

const LEADING_PROVISIONAL_WAIT_RE =
  /^(?:正在等待|等待.{0,30}(?:返回|完成|结果|结束|汇报|执行)|已(?:启动|发起|触发|派发).{0,30}(?:等待|后台)|waiting\s+for\b|awaiting\b|standing\s+by\b)/i;
const TRAILING_PROVISIONAL_WAIT_RE =
  /(?:正在等待.{0,28}(?:返回|完成|结果|结束)[。！!.…]?|请稍[候等][。！!.…]?|waiting\s+for\s+.{0,40}\s+to\s+(?:finish|complete|return)\.?)$/i;

export interface PlannerResponseSnapshot {
  stepIndex: number | undefined;
  observedAtMs: number;
  createdAtMs: number | undefined;
  textLength: number;
  hasToolCalls: boolean;
  hasExplicitAnswerMarker: boolean;
  looksProvisionalWait: boolean;
  /** True when the planner wrote a completed, substantive, non-waiting answer with no tool calls. */
  isSubstantiveFinal: boolean;
}

export interface ExitStallTranscriptSnapshot {
  finalPlanner: PlannerResponseSnapshot | undefined;
  lastActivityAtMs: number;
  openTailTools: number;
}

export interface FinalPlannerSliceHint {
  earlierHeads: string[];
  finalHead: string;
}

const SLICE_HEAD_MAX_CHARS = 72;
const SLICE_HEAD_MIN_CHARS = 12;

function normalizeSliceHead(raw: string): string {
  const firstNonEmptyLine = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstNonEmptyLine) return "";
  return firstNonEmptyLine.slice(0, SLICE_HEAD_MAX_CHARS);
}

/**
 * Protocol step-boundary slicer for Antigravity multi-wakeup turns:
 * when `agy` joins multiple `PLANNER_RESPONSE` steps into `result.response`
 * (e.g. step 79 interim status -> step 90 wait update -> step 106 final report),
 * locate the exact start of the final step's text inside `fullText` whenever an
 * earlier step's head appears at the start of `fullText`.
 *
 * Strictly conservative: if the prefix doesn't match an earlier step or the
 * final step's head doesn't appear on a later line boundary, returns `fullText`
 * verbatim without modifying anything.
 */
export function sliceConcatenatedAntigravityResponse(
  fullText: string,
  hint: FinalPlannerSliceHint | undefined,
): string {
  if (!fullText || !hint) return fullText;
  const { earlierHeads, finalHead } = hint;
  if (finalHead.length < SLICE_HEAD_MIN_CHARS || earlierHeads.length === 0) {
    return fullText;
  }

  const normalized = fullText.replace(/\r\n/g, "\n");
  const trimmedStart = normalized.trimStart();
  const startsWithEarlier = earlierHeads.some(
    (head) => head.length >= SLICE_HEAD_MIN_CHARS && trimmedStart.startsWith(head),
  );
  if (!startsWithEarlier) return fullText;

  // Search from after the opening line for `finalHead` at a line boundary.
  const firstNewline = normalized.indexOf("\n");
  if (firstNewline < 0) return fullText;

  let searchFrom = firstNewline + 1;
  let matchedAt = -1;
  while (searchFrom < normalized.length) {
    const idx = normalized.indexOf(finalHead, searchFrom);
    if (idx < 0) break;
    const prev = idx > 0 ? normalized[idx - 1] : "\n";
    if (prev === "\n" || prev === " " || prev === "\t") {
      // Confirm only whitespace precedes `idx` on this line.
      const lineStart = normalized.lastIndexOf("\n", idx - 1) + 1;
      if (normalized.slice(lineStart, idx).trim() === "") {
        matchedAt = lineStart;
      }
    }
    searchFrom = idx + 1;
  }

  if (matchedAt <= 0) return fullText;
  const sliced = normalized.slice(matchedAt).trimStart();
  return sliced.length > 0 ? sliced : fullText;
}

export function classifyPlannerResponse(
  entry: Record<string, unknown>,
  observedAtMs = Date.now(),
): PlannerResponseSnapshot {
  const stepIndex = typeof entry.step_index === "number" ? entry.step_index : undefined;
  const status = typeof entry.status === "string" ? entry.status : "";
  const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
  const hasToolCalls = toolCalls.length > 0;
  const rawContent = typeof entry.content === "string" ? entry.content : "";
  const trimmed = rawContent.trim();
  const createdAtRaw = typeof entry.created_at === "string" ? Date.parse(entry.created_at) : Number.NaN;
  const createdAtMs = Number.isFinite(createdAtRaw) ? createdAtRaw : undefined;

  const beginIdx = trimmed.indexOf(ANSWER_BEGIN_MARKER);
  const endIdx = beginIdx >= 0 ? trimmed.indexOf(ANSWER_END_MARKER, beginIdx + ANSWER_BEGIN_MARKER.length) : -1;
  const hasExplicitAnswerMarker = beginIdx >= 0 && endIdx > beginIdx;

  const head = trimmed.slice(0, 160);
  const tail = trimmed.slice(-120);
  const looksProvisionalWait =
    !hasExplicitAnswerMarker &&
    (LEADING_PROVISIONAL_WAIT_RE.test(head) ||
      (trimmed.length < 240 && TRAILING_PROVISIONAL_WAIT_RE.test(tail)));

  const isRetryNotice = isAntigravityRetryNotice(trimmed);
  const isSubstantiveFinal =
    status.toUpperCase() === "DONE" &&
    !hasToolCalls &&
    !isRetryNotice &&
    (hasExplicitAnswerMarker ||
      (trimmed.length >= MIN_SUBSTANTIVE_FINAL_CHARS && !looksProvisionalWait));

  return {
    stepIndex,
    observedAtMs,
    createdAtMs,
    textLength: trimmed.length,
    hasToolCalls,
    hasExplicitAnswerMarker,
    looksProvisionalWait,
    isSubstantiveFinal,
  };
}

export interface TranscriptTailOptions {
  conversationId: string;
  homeDir?: string;
  resolvePath?: (conversationId: string) => Promise<string | undefined> | string | undefined;
  /** Skip seeding byteOffset to current EOF (for brand-new conversations so step 0+ are read). */
  skipSeed?: boolean;
  /** Highest `step_index` already observed on the primary stdout stream. */
  getStdoutWatermark?: () => number;
  /** Called before emitting a new planner step so earlier open stdout tools can settle. */
  onPlannerStep?: (stepIndex: number) => void;
  /** Called whenever a `USER_INPUT` record is observed in `transcript.jsonl` (even <= watermark). */
  onUserInput?: (content: string, stepIndex?: number) => void;
  /** Returns true when stdout has been quiet long enough to engage sideband polling. */
  isStdoutSilent: () => boolean;
  onEvent: (event: AgentStreamEvent) => void;
  /** Invoked at the end of every silent poll tick (even if no new bytes arrived). */
  onPollTick?: () => void;
  pollIntervalMs?: number;
  /**
   * When true (explicit `/swarm` or `/swarm + /goal` turn), poll `.system_generated/swarm/`
   * on every tick even while stdout is active so the Feishu card renders the live
   * Swarm team board within seconds of worker creation.
   */
  enableSwarmProgress?: boolean;
  /**
   * Minimum interval (ms) between pure step/tool-count Swarm card refreshes
   * when no member status or board message changed. Defaults to 15_000.
   */
  swarmProgressIntervalMs?: number;
  now?: () => number;
}

export async function resolveAntigravityTranscriptPath(
  conversationId: string,
  homeDir?: string,
): Promise<string | undefined> {
  if (!conversationId || !CONVERSATION_ID_RE.test(conversationId)) return undefined;
  const baseHome = homeDir || process.env.HOME || homedir();
  if (!baseHome) return undefined;
  const candidates = [
    join(baseHome, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"),
    join(baseHome, ".gemini", "antigravity", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export class AntigravityTranscriptTailer {
  private readonly opts: TranscriptTailOptions;
  private filePath: string | undefined;
  private byteOffset = 0;
  private seeded = false;
  private remainder = "";
  private polling = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly emittedSteps = new Set<number>();
  private openTailTools = 0;
  private maxTrackedStepIndex = -1;
  private lastFinalPlannerResponse: PlannerResponseSnapshot | undefined;
  private readonly completedPlannerHeads = new Map<
    number,
    { head: string; looksProvisionalWait: boolean }
  >();
  private lastActivityAtMs = 0;
  private readonly trackedSubagents = new Map<
    string,
    { filePath?: string; lastSize: number; lastMtimeMs: number; lastObservedAtMs: number }
  >();
  private lastSwarmDirFingerprint = "";
  private swarmExistedAtSeed = false;
  private swarmActiveThisTurn = false;
  private lastSwarmProgressMarkdown = "";
  private lastSwarmStructuralKey = "";
  private lastSwarmProgressEmitAtMs = 0;

  constructor(opts: TranscriptTailOptions) {
    this.opts = opts;
    if (opts.skipSeed) this.seeded = true;
  }

  getExitStallSnapshot(): ExitStallTranscriptSnapshot {
    return {
      finalPlanner: this.lastFinalPlannerResponse,
      lastActivityAtMs: this.lastActivityAtMs,
      openTailTools: this.openTailTools,
    };
  }

  /**
   * Step-boundary slice hint when multiple completed tool-less `PLANNER_RESPONSE`
   * steps occurred in this turn and the latest one is not a provisional wait.
   */
  getFinalPlannerSliceHint(): FinalPlannerSliceHint | undefined {
    if (this.completedPlannerHeads.size < 2) return undefined;
    const ordered = [...this.completedPlannerHeads.entries()].sort((a, b) => a[0] - b[0]);
    const latest = ordered[ordered.length - 1]![1];
    if (latest.looksProvisionalWait || latest.head.length < SLICE_HEAD_MIN_CHARS) {
      return undefined;
    }
    const earlierHeads = ordered
      .slice(0, -1)
      .map(([, entry]) => entry.head)
      .filter((h) => h.length >= SLICE_HEAD_MIN_CHARS && h !== latest.head);
    if (earlierHeads.length === 0) return undefined;
    return { earlierHeads, finalHead: latest.head };
  }

  /**
   * Read any newly appended `transcript.jsonl` bytes immediately (bypassing the
   * stdout-silence gate) so step-boundary metadata is up to date right when
   * `result.response` arrives. Best-effort, never emits events if stopped.
   */
  async flushOnce(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      if (!this.seeded) await this.seed();
      if (!this.filePath) {
        const resolved = await this.resolveFilePath();
        if (!resolved) return;
        this.filePath = resolved;
      }
      const info = await stat(this.filePath);
      if (!info.isFile()) return;
      if (info.size < this.byteOffset) {
        this.byteOffset = 0;
        this.remainder = "";
      }
      if (info.size <= this.byteOffset) return;
      const bytesToRead = Math.min(info.size - this.byteOffset, MAX_READ_BYTES_PER_POLL);
      const buf = Buffer.allocUnsafe(bytesToRead);
      const fh = await open(this.filePath, "r");
      let bytesRead = 0;
      try {
        const res = await fh.read(buf, 0, bytesToRead, this.byteOffset);
        bytesRead = res.bytesRead;
      } finally {
        await fh.close();
      }
      if (bytesRead > 0) {
        this.byteOffset += bytesRead;
        const text = this.remainder + buf.subarray(0, bytesRead).toString("utf8");
        const lines = text.split("\n");
        this.remainder = lines.pop() ?? "";
        for (const rawLine of lines) {
          if (this.stopped) break;
          const line = rawLine.trim();
          if (!line) continue;
          this.processLine(line);
        }
      }
    } catch {
      /* best-effort flush */
    } finally {
      this.polling = false;
    }
  }

  /**
   * Snapshot the current file size so resumed conversations never replay
   * historical steps from previous turns. Safe to call when the file does not
   * yet exist (brand-new conversations start from offset 0 once created).
   */
  async seed(): Promise<void> {
    if (this.stopped || this.seeded) return;
    this.seeded = true;
    try {
      const resolved = await this.resolveFilePath();
      if (!resolved) return;
      const info = await stat(resolved);
      if (info.isFile()) {
        this.filePath = resolved;
        this.byteOffset = info.size;
        const dirInfo = await this.computeSwarmDirFingerprint();
        if (dirInfo) {
          this.lastSwarmDirFingerprint = dirInfo.fp;
          this.swarmExistedAtSeed = true;
        }
      }
    } catch {
      /* best-effort */
    }
  }

  start(): void {
    if (this.stopped || this.timer) return;
    const intervalMs = Math.max(50, this.opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async pollOnce(): Promise<number> {
    if (this.stopped || this.polling) return 0;
    const stdoutSilent = this.opts.isStdoutSilent();
    const shouldPollSwarmEarly = !stdoutSilent && (this.opts.enableSwarmProgress === true || this.swarmActiveThisTurn);
    if (!stdoutSilent && !shouldPollSwarmEarly) return 0;
    this.polling = true;
    try {
      if (!this.seeded) await this.seed();
      if (!this.filePath) {
        const resolved = await this.resolveFilePath();
        if (!resolved) return 0;
        this.filePath = resolved;
      }
      if (shouldPollSwarmEarly) {
        return await this.pollSwarmArtifacts();
      }
      let fileSize: number;
      try {
        const info = await stat(this.filePath);
        if (!info.isFile()) return 0;
        fileSize = info.size;
      } catch {
        return 0;
      }
      if (fileSize < this.byteOffset) {
        // File was truncated or recreated.
        this.byteOffset = 0;
        this.remainder = "";
      }
      let emitted = 0;
      if (fileSize > this.byteOffset) {
        const bytesToRead = Math.min(fileSize - this.byteOffset, MAX_READ_BYTES_PER_POLL);
        const buf = Buffer.allocUnsafe(bytesToRead);
        const fh = await open(this.filePath, "r");
        let bytesRead = 0;
        try {
          const res = await fh.read(buf, 0, bytesToRead, this.byteOffset);
          bytesRead = res.bytesRead;
        } finally {
          await fh.close();
        }
        if (bytesRead > 0) {
          this.byteOffset += bytesRead;

          const text = this.remainder + buf.subarray(0, bytesRead).toString("utf8");
          const lines = text.split("\n");
          this.remainder = lines.pop() ?? "";

          for (const rawLine of lines) {
            if (this.stopped) break;
            const line = rawLine.trim();
            if (!line) continue;
            emitted += this.processLine(line);
          }
        }
      }

      if (!this.stopped && this.trackedSubagents.size > 0) {
        emitted += await this.pollSubagents();
      }
      if (!this.stopped && this.filePath) {
        emitted += await this.pollSwarmArtifacts();
      }
      return emitted;
    } catch {
      /* best-effort sideband — never disrupt a live turn */
      return 0;
    } finally {
      this.polling = false;
      if (!this.stopped && stdoutSilent) {
        try {
          this.opts.onPollTick?.();
        } catch {
          /* best-effort poll hook */
        }
      }
    }
  }

  private async resolveFilePath(conversationId = this.opts.conversationId): Promise<string | undefined> {
    if (this.opts.resolvePath) {
      return await this.opts.resolvePath(conversationId);
    }
    return resolveAntigravityTranscriptPath(conversationId, this.opts.homeDir);
  }

  private trackSubagent(subagentId: string): void {
    if (!subagentId || subagentId === this.opts.conversationId) return;
    if (this.trackedSubagents.has(subagentId)) return;
    if (this.trackedSubagents.size >= MAX_TRACKED_SUBAGENTS) {
      const oldest = this.trackedSubagents.keys().next().value;
      if (oldest !== undefined) this.trackedSubagents.delete(oldest);
    }
    this.trackedSubagents.set(subagentId, { lastSize: 0, lastMtimeMs: 0, lastObservedAtMs: 0 });
  }

  private async pollSubagents(): Promise<number> {
    let emitted = 0;
    const nowMs = this.opts.now?.() ?? Date.now();
    const recentActiveWindowMs = 120_000;
    for (const [subagentId, sub] of this.trackedSubagents) {
      if (this.stopped) break;
      try {
        if (!sub.filePath) {
          const resolved = await this.resolveFilePath(subagentId);
          if (!resolved) continue;
          sub.filePath = resolved;
        }
        const info = await stat(sub.filePath);
        if (!info.isFile()) continue;
        if (info.size > sub.lastSize || info.mtimeMs > sub.lastMtimeMs) {
          sub.lastSize = info.size;
          sub.lastMtimeMs = info.mtimeMs;
          sub.lastObservedAtMs = nowMs;
          this.lastActivityAtMs = nowMs;
          let activeSubagents = 0;
          for (const entry of this.trackedSubagents.values()) {
            if (entry.lastObservedAtMs > 0 && nowMs - entry.lastObservedAtMs <= recentActiveWindowMs) {
              activeSubagents += 1;
            }
          }
          this.opts.onEvent({
            type: "raw",
            raw: {
              source: "transcript_tail_subagent",
              subagentId,
              bytes: info.size,
              activeSubagents: Math.max(1, activeSubagents),
              observedAtMs: nowMs,
            },
          });
          emitted += 1;
        }
      } catch {
        /* best-effort subagent liveness check */
      }
    }
    return emitted;
  }

  private async computeSwarmDirFingerprint(): Promise<{ swarmDir: string; fp: string; files: number } | undefined> {
    if (!this.filePath) return undefined;
    const swarmDir = join(dirname(dirname(this.filePath)), "swarm");
    try {
      const entries = await readdir(swarmDir);
      if (entries.length === 0) return undefined;
      const parts: string[] = [];
      for (const name of entries.sort().slice(0, 32)) {
        try {
          const info = await stat(join(swarmDir, name));
          parts.push(`${name}:${info.size}:${Math.trunc(info.mtimeMs)}`);
        } catch {
          /* skip vanishing temp file */
        }
      }
      if (parts.length === 0) return undefined;
      return { swarmDir, fp: parts.join("|"), files: parts.length };
    } catch {
      return undefined;
    }
  }

  /**
   * Best-effort heartbeat + zero-token live board progress for active `/swarm`
   * sessions: while the coordinator sleeps waiting for workers/verifier,
   * `.system_generated/swarm/` (`members.json`, `board.jsonl`) and worker
   * transcripts keep mutating on disk.
   */
  private async pollSwarmArtifacts(): Promise<number> {
    const dirInfo = await this.computeSwarmDirFingerprint();
    if (!dirInfo) return 0;

    let emitted = 0;
    const nowMs = this.opts.now?.() ?? Date.now();
    const { swarmDir, fp, files } = dirInfo;

    if (this.lastSwarmDirFingerprint === "") {
      this.lastSwarmDirFingerprint = fp;
      if (this.opts.enableSwarmProgress === true && !this.swarmExistedAtSeed) {
        this.swarmActiveThisTurn = true;
      }
    } else if (fp !== this.lastSwarmDirFingerprint) {
      this.lastSwarmDirFingerprint = fp;
      this.swarmActiveThisTurn = true;
      this.lastActivityAtMs = nowMs;
      this.opts.onEvent({
        type: "raw",
        raw: { source: "transcript_tail_swarm", files },
      });
      emitted += 1;
    }

    if (!this.swarmActiveThisTurn || this.stopped) return emitted;

    const snap = await readSwarmLiveSnapshot(swarmDir, (cid) => this.resolveFilePath(cid));
    if (!snap || this.stopped) return emitted;

    for (const cid of snap.memberConversationIds) {
      this.trackSubagent(cid);
    }

    if (snap.markdown === this.lastSwarmProgressMarkdown) return emitted;

    const structuralChanged = snap.structuralKey !== this.lastSwarmStructuralKey;
    const minIntervalMs = this.opts.swarmProgressIntervalMs ?? DEFAULT_SWARM_PROGRESS_INTERVAL_MS;
    const throttleElapsed =
      this.lastSwarmProgressEmitAtMs === 0 || nowMs - this.lastSwarmProgressEmitAtMs >= minIntervalMs;

    if (!structuralChanged && !throttleElapsed) return emitted;

    this.lastSwarmProgressMarkdown = snap.markdown;
    this.lastSwarmStructuralKey = snap.structuralKey;
    this.lastSwarmProgressEmitAtMs = nowMs;
    this.lastActivityAtMs = nowMs;
    this.opts.onEvent({
      type: "raw",
      raw: {
        source: "transcript_tail_swarm_progress",
        markdown: snap.markdown,
        boardMaxSeq: snap.boardMaxSeq,
      },
    });
    emitted += 1;
    return emitted;
  }

  private releaseOpenTailTools(stepIndex: number | undefined): number {
    let emitted = 0;
    while (this.openTailTools > 0) {
      this.openTailTools -= 1;
      this.opts.onEvent({
        type: "tool_result",
        raw: { source: "transcript_tail", step_index: stepIndex, synthesized: "planner_resumed" },
      });
      emitted += 1;
    }
    return emitted;
  }

  private processLine(line: string): number {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return 0;
    }
    const entry = asObject(parsed);
    if (!entry) return 0;

    const nowMs = this.opts.now?.() ?? Date.now();
    const stepIndex = typeof entry.step_index === "number" ? entry.step_index : undefined;
    const type = typeof entry.type === "string" ? entry.type : "";
    const upperType = type.trim().toUpperCase();

    // Always report USER_INPUT text to live-steering receipt observers, even if
    // stdout already reported the step_index (stdout often omits the text body).
    if (upperType === "USER_INPUT" && typeof entry.content === "string") {
      this.opts.onUserInput?.(entry.content, stepIndex);
    }

    // Always track latest transcript state monotonically (even for steps already
    // emitted on stdout) so ExitStallGuard can observe whether the turn's latest
    // step is a completed final PLANNER_RESPONSE without re-emitting duplicate events.
    if (stepIndex === undefined || stepIndex >= this.maxTrackedStepIndex) {
      if (stepIndex !== undefined) this.maxTrackedStepIndex = stepIndex;
      if (upperType === "PLANNER_RESPONSE") {
        const snap = classifyPlannerResponse(entry, nowMs);
        this.lastFinalPlannerResponse = snap.isSubstantiveFinal ? snap : undefined;
        if (
          stepIndex !== undefined &&
          !snap.hasToolCalls &&
          typeof entry.status === "string" &&
          entry.status.trim().toUpperCase() === "DONE" &&
          typeof entry.content === "string" &&
          !isAntigravityRetryNotice(entry.content)
        ) {
          const head = normalizeSliceHead(entry.content);
          if (head.length >= SLICE_HEAD_MIN_CHARS) {
            this.completedPlannerHeads.set(stepIndex, {
              head,
              looksProvisionalWait: snap.looksProvisionalWait,
            });
          }
        }
      } else if (upperType !== "" && upperType !== "CHECKPOINT") {
        this.lastFinalPlannerResponse = undefined;
        if (upperType === "GENERIC" && typeof entry.content === "string") {
          for (const childId of extractChildConversationIds(entry.content)) {
            this.trackSubagent(childId);
          }
        }
      }
    }

    const watermark = this.opts.getStdoutWatermark?.() ?? -1;
    if (stepIndex !== undefined) {
      if (stepIndex <= watermark || this.emittedSteps.has(stepIndex)) return 0;
      this.emittedSteps.add(stepIndex);
    }

    if (upperType === "USER_INPUT") return 0;
    this.lastActivityAtMs = nowMs;

    let emitted = 0;

    if (upperType === "PLANNER_RESPONSE") {
      if (stepIndex !== undefined) this.opts.onPlannerStep?.(stepIndex);
      emitted += this.releaseOpenTailTools(stepIndex);

      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      let emittedTool = false;
      for (const tcRaw of toolCalls) {
        const tc = asObject(tcRaw);
        const toolName = typeof tc?.name === "string" ? tc.name.trim() : "";
        if (!toolName) continue;
        this.openTailTools += 1;
        this.opts.onEvent({
          type: "tool_use",
          toolName,
          toolInput: tc?.args,
          raw: { source: "transcript_tail", step_index: stepIndex, tool_name: toolName },
        });
        emitted += 1;
        emittedTool = true;
      }
      if (!emittedTool) {
        this.opts.onEvent({
          type: "raw",
          raw: { source: "transcript_tail", step_index: stepIndex, type: "PLANNER_RESPONSE" },
        });
        emitted += 1;
      }
      return emitted;
    }

    if (upperType === "GENERIC") {
      const status = typeof entry.status === "string" ? entry.status : "";
      const upperStatus = status.trim().toUpperCase();
      const content = typeof entry.content === "string" ? entry.content : "";
      const terminal = upperStatus === "DONE" || upperStatus === "ERROR";
      const backgrounded = upperStatus === "RUNNING" && content.includes("Tool is running as a background task");
      if ((terminal || backgrounded) && this.openTailTools > 0) {
        this.openTailTools -= 1;
        this.opts.onEvent({
          type: "tool_result",
          raw: { source: "transcript_tail", step_index: stepIndex, status },
        });
        return 1;
      }
      this.opts.onEvent({
        type: "raw",
        raw: { source: "transcript_tail", step_index: stepIndex, type: "GENERIC", status },
      });
      return 1;
    }

    if (upperType === "SYSTEM_MESSAGE" || upperType === "CHECKPOINT") {
      this.opts.onEvent({
        type: "raw",
        raw: { source: "transcript_tail", step_index: stepIndex, type: upperType },
      });
      return 1;
    }

    return 0;
  }
}
