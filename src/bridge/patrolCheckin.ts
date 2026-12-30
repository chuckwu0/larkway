/**
 * src/bridge/patrolCheckin.ts
 *
 * Atomic silent patrol check-in helper for `patrol-health.json`.
 *
 * Matches the `PatrolHealthSnapshot` schema consumed by
 * `src/bridge/announcementBoard.ts` (Zone 4 · 值守与定时巡检) and `/charter`,
 * allowing silent background patrols to update their latest check-in note and
 * `silentFilteredCount` in place without posting noisy group messages.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  PatrolHealthSnapshot,
  PatrolJobSnapshot,
  PatrolSourceHealth,
} from "./announcementBoard.js";

const DEFAULT_SILENT_JOB_NAME = "后台静默巡检";
const DEFAULT_SILENT_SCHEDULE = "静默值守";
const MAX_NOTE_CHARS = 90;
const MAX_DETAIL_CHARS = 110;

export interface PatrolHealthCheckinSnapshot extends PatrolHealthSnapshot {
  silentFilteredCount?: number;
  [extra: string]: unknown;
}

export interface SilentPatrolCheckinEntry {
  /** Job name in `patrol-health.json#jobs[]`. Defaults to `"后台静默巡检"`. */
  jobName?: string;
  /** Concise human-readable status note for this silent check-in. */
  note: string;
  /** Whether the patrol check passed cleanly (defaults to `true`). */
  ok?: boolean;
  /** Optional epoch ms timestamp (defaults to `Date.now()`). */
  timestamp?: number;
  /** Optional cadence label preserved/applied when creating or updating the job row. */
  schedule?: string;
  /**
   * Whether to increment `silentFilteredCount` on this check-in.
   * Defaults to `true` when `ok !== false`, `false` when `ok === false`.
   */
  incrementSilentFiltered?: boolean;
}

export interface SilentPatrolCheckinResult {
  snapshot: PatrolHealthCheckinSnapshot;
  jobName: string;
  silentFilteredCount: number;
}

const writeLocks = new Map<string, Promise<unknown>>();
let tmpSeq = 0;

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

/**
 * Resolve the canonical `patrol-health.json` path matching
 * `AnnouncementBoardManager.#patrolHealthPath`.
 */
export function resolveLobbyPatrolHealthPath(sessionsDir: string, chatId: string): string {
  return path.join(sessionsDir, `lobby-${chatId}`, ".larkway", "patrol-health.json");
}

function cleanSingleLine(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxChars
    ? `${normalized.slice(0, maxChars - 1)}…`
    : normalized;
}

function formatShortTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function normalizeExistingSnapshot(raw: unknown): PatrolHealthCheckinSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: PatrolHealthCheckinSnapshot = { ...obj };

  if (Array.isArray(obj["sources"])) {
    out.sources = obj["sources"].filter(
      (s): s is PatrolSourceHealth => Boolean(s && typeof s === "object" && !Array.isArray(s)),
    );
  }
  if (Array.isArray(obj["jobs"])) {
    out.jobs = obj["jobs"]
      .filter((j): j is PatrolJobSnapshot => Boolean(j && typeof j === "object" && !Array.isArray(j)))
      .map((j) => ({ ...j }));
  }
  return out;
}

/**
 * Atomically merge/overwrite the latest silent patrol check-in into
 * `patrol-health.json` so Area 4 of the Group Announcement board updates in
 * place without sending group chat messages.
 *
 * Concurrency-safe within the bridge process (per-path write lock) and
 * crash-safe on disk (write-temp + rename). Preserves existing `sources`,
 * other `jobs`, and custom fields verbatim.
 */
export async function recordSilentPatrolCheckin(
  patrolHealthPath: string,
  entry: SilentPatrolCheckinEntry,
): Promise<SilentPatrolCheckinResult> {
  const resolvedPath = path.resolve(patrolHealthPath);

  return withWriteLock(resolvedPath, async () => {
    let existing: PatrolHealthCheckinSnapshot = {};
    try {
      const raw = await readFile(resolvedPath, "utf8");
      existing = normalizeExistingSnapshot(JSON.parse(raw) as unknown);
    } catch {
      existing = {};
    }

    const ts =
      typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : Date.now();
    const isoNow = new Date(ts).toISOString();
    const shortTs = formatShortTimestamp(ts);
    const ok = entry.ok !== false;
    const jobName = cleanSingleLine(entry.jobName ?? "", 44) || DEFAULT_SILENT_JOB_NAME;
    const cleanNote =
      cleanSingleLine(entry.note, MAX_NOTE_CHARS) ||
      (ok ? "巡检正常，无异常" : "巡检发现异常");

    const prevCount =
      typeof existing.silentFilteredCount === "number" &&
      Number.isFinite(existing.silentFilteredCount) &&
      existing.silentFilteredCount >= 0
        ? Math.floor(existing.silentFilteredCount)
        : 0;
    const shouldIncrement = entry.incrementSilentFiltered ?? ok;
    const nextCount = shouldIncrement ? prevCount + 1 : prevCount;

    const detail = cleanSingleLine(`${cleanNote} · ${shortTs}`, MAX_DETAIL_CHARS);

    const existingJobs = Array.isArray(existing.jobs) ? [...existing.jobs] : [];
    const idx = existingJobs.findIndex(
      (j) => typeof j.name === "string" && j.name.trim() === jobName,
    );
    const scheduleOverride = cleanSingleLine(entry.schedule ?? "", 32) || undefined;

    if (idx >= 0) {
      const prevJob = existingJobs[idx]!;
      existingJobs[idx] = {
        ...prevJob,
        name: jobName,
        schedule: scheduleOverride ?? prevJob.schedule ?? DEFAULT_SILENT_SCHEDULE,
        ok,
        detail,
        last_run_at: isoNow,
      };
    } else {
      existingJobs.push({
        name: jobName,
        schedule: scheduleOverride ?? DEFAULT_SILENT_SCHEDULE,
        enabled: true,
        ok,
        detail,
        last_run_at: isoNow,
      });
    }

    const nextSnapshot: PatrolHealthCheckinSnapshot = {
      ...existing,
      updated_at: isoNow,
      summary: cleanNote,
      silentFilteredCount: nextCount,
      jobs: existingJobs,
    };

    await mkdir(path.dirname(resolvedPath), { recursive: true });
    const tmpPath = `${resolvedPath}.${process.pid}.${Date.now()}.${tmpSeq++}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(nextSnapshot, null, 2), "utf8");
      await rename(tmpPath, resolvedPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }

    return {
      snapshot: nextSnapshot,
      jobName,
      silentFilteredCount: nextCount,
    };
  });
}
