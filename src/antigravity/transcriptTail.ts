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

import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentStreamEvent } from "../agent/runner.js";

const CONVERSATION_ID_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_READ_BYTES_PER_POLL = 2 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface TranscriptTailOptions {
  conversationId: string;
  homeDir?: string;
  resolvePath?: (conversationId: string) => Promise<string | undefined> | string | undefined;
  /** Highest `step_index` already observed on the primary stdout stream. */
  getStdoutWatermark?: () => number;
  /** Called before emitting a new planner step so earlier open stdout tools can settle. */
  onPlannerStep?: (stepIndex: number) => void;
  /** Returns true when stdout has been quiet long enough to engage sideband polling. */
  isStdoutSilent: () => boolean;
  onEvent: (event: AgentStreamEvent) => void;
  pollIntervalMs?: number;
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

  constructor(opts: TranscriptTailOptions) {
    this.opts = opts;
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
    if (this.stopped || this.polling || !this.opts.isStdoutSilent()) return 0;
    this.polling = true;
    try {
      if (!this.seeded) await this.seed();
      if (!this.filePath) {
        const resolved = await this.resolveFilePath();
        if (!resolved) return 0;
        this.filePath = resolved;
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
      if (fileSize === this.byteOffset) return 0;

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
      if (bytesRead <= 0) return 0;
      this.byteOffset += bytesRead;

      const text = this.remainder + buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      this.remainder = lines.pop() ?? "";

      let emitted = 0;
      for (const rawLine of lines) {
        if (this.stopped) break;
        const line = rawLine.trim();
        if (!line) continue;
        emitted += this.processLine(line);
      }
      return emitted;
    } catch {
      /* best-effort sideband — never disrupt a live turn */
      return 0;
    } finally {
      this.polling = false;
    }
  }

  private async resolveFilePath(): Promise<string | undefined> {
    if (this.opts.resolvePath) {
      return await this.opts.resolvePath(this.opts.conversationId);
    }
    return resolveAntigravityTranscriptPath(this.opts.conversationId, this.opts.homeDir);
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

    const stepIndex = typeof entry.step_index === "number" ? entry.step_index : undefined;
    const watermark = this.opts.getStdoutWatermark?.() ?? -1;
    if (stepIndex !== undefined) {
      if (stepIndex <= watermark || this.emittedSteps.has(stepIndex)) return 0;
      this.emittedSteps.add(stepIndex);
    }

    const type = typeof entry.type === "string" ? entry.type : "";
    if (type === "USER_INPUT") return 0;

    let emitted = 0;

    if (type === "PLANNER_RESPONSE") {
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

    if (type === "GENERIC") {
      const status = typeof entry.status === "string" ? entry.status : "";
      const content = typeof entry.content === "string" ? entry.content : "";
      const backgrounded = status === "RUNNING" && content.includes("Tool is running as a background task");
      if ((status === "DONE" || backgrounded) && this.openTailTools > 0) {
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

    if (type === "SYSTEM_MESSAGE" || type === "CHECKPOINT") {
      this.opts.onEvent({
        type: "raw",
        raw: { source: "transcript_tail", step_index: stepIndex, type },
      });
      return 1;
    }

    return 0;
  }
}
