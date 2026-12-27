import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendContextInboxEntry,
  readContextInboxEntries,
  readLobbyCharterExcerpt,
  resolveLobbyContextInboxPath,
  resolveLobbySummaryPath,
} from "./contextInbox.js";

describe("contextInbox", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-context-inbox-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("appends, normalizes, deduplicates by messageId, and caps entries atomically", async () => {
    const inboxPath = resolveLobbyContextInboxPath(rootDir, "oc_pod");
    const r1 = await appendContextInboxEntry(inboxPath, {
      messageId: "om_1",
      senderId: "ou_ops",
      text: "line1\nline2   extra",
      timestamp: new Date(2026, 11, 27, 18, 30),
    });
    expect(r1).toEqual({ appended: true, entryCount: 1 });

    // Duplicate messageId is ignored cleanly
    const dup = await appendContextInboxEntry(inboxPath, {
      messageId: "om_1",
      senderId: "ou_ops",
      text: "duplicate text",
    });
    expect(dup).toEqual({ appended: false, entryCount: 1 });

    // Concurrent appends serialize without losing entries and respect 30-entry cap
    await Promise.all(
      Array.from({ length: 35 }, (_, idx) =>
        appendContextInboxEntry(inboxPath, {
          messageId: `om_batch_${idx}`,
          senderId: "ou_ops",
          text: `constraint #${idx}`,
        }),
      ),
    );
    const data = await readContextInboxEntries(inboxPath);
    expect(data.entries).toHaveLength(30);
    expect(data.renderedText).toContain("constraint #34");
    expect(data.renderedText).not.toContain("line1 / line2");
  });

  it("reads non-placeholder lobby summary.md as group charter and ignores default placeholder", async () => {
    const summaryPath = resolveLobbySummaryPath(rootDir, "oc_pod");
    await mkdir(join(rootDir, "lobby-oc_pod"), { recursive: true });
    await writeFile(
      summaryPath,
      "# Session Summary\n\nBridge creates this placeholder only.\nThe Agent owns any task summary.\n",
      "utf8",
    );
    expect(await readLobbyCharterExcerpt(summaryPath)).toBeUndefined();

    await writeFile(
      summaryPath,
      "# Mission Pod Charter\n- Freeze window 18:00-22:00: PR only, no canary deploy.\n",
      "utf8",
    );
    const charter = await readLobbyCharterExcerpt(summaryPath);
    expect(charter).toContain("Freeze window 18:00-22:00");
  });
});
