import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  recordSilentPatrolCheckin,
  resolveLobbyPatrolHealthPath,
} from "./patrolCheckin.js";
import { buildStatusBoardPayload } from "./announcementBoard.js";

let rootDir: string;

beforeEach(async () => {
  rootDir = await mkdtemp(path.join(tmpdir(), "larkway-patrol-checkin-test-"));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("recordSilentPatrolCheckin", () => {
  it("creates patrol-health.json atomically and updates matching job row in place without duplicates", async () => {
    const healthPath = resolveLobbyPatrolHealthPath(rootDir, "oc_test_lobby");
    const t1 = new Date(2026, 6, 17, 10, 15, 0).getTime();
    const t2 = new Date(2026, 6, 17, 10, 25, 0).getTime();

    const r1 = await recordSilentPatrolCheckin(healthPath, {
      jobName: "网关与日志巡检",
      note: "近 10 分钟无 5xx 异常",
      schedule: "每 10 分钟",
      timestamp: t1,
    });
    expect(r1.jobName).toBe("网关与日志巡检");
    expect(r1.silentFilteredCount).toBe(1);
    expect(r1.snapshot.jobs).toHaveLength(1);
    expect(r1.snapshot.jobs?.[0]).toMatchObject({
      name: "网关与日志巡检",
      schedule: "每 10 分钟",
      ok: true,
      last_run_at: new Date(t1).toISOString(),
    });
    expect(r1.snapshot.jobs?.[0]?.detail).toContain("近 10 分钟无 5xx 异常");
    expect(r1.snapshot.jobs?.[0]?.detail).toContain("07-17 10:15");

    // Second check-in overwrites the same job in place, preserving its schedule and incrementing count
    const r2 = await recordSilentPatrolCheckin(healthPath, {
      jobName: "网关与日志巡检",
      note: "一切平稳，误报已静默过滤",
      timestamp: t2,
    });
    expect(r2.silentFilteredCount).toBe(2);
    expect(r2.snapshot.jobs).toHaveLength(1);
    expect(r2.snapshot.jobs?.[0]).toMatchObject({
      name: "网关与日志巡检",
      schedule: "每 10 分钟",
      ok: true,
      last_run_at: new Date(t2).toISOString(),
    });
    expect(r2.snapshot.jobs?.[0]?.detail).toContain("一切平稳，误报已静默过滤");
    expect(r2.snapshot.jobs?.[0]?.detail).toContain("07-17 10:25");

    const disk = JSON.parse(await readFile(healthPath, "utf8"));
    expect(disk.silentFilteredCount).toBe(2);
    expect(disk.summary).toBe("一切平稳，误报已静默过滤");
    expect(disk.jobs).toHaveLength(1);
  });

  it("preserves existing sources, sibling jobs, and custom fields, and integrates with announcementBoard Area 4", async () => {
    const healthPath = resolveLobbyPatrolHealthPath(rootDir, "oc_pod");
    await mkdir(path.dirname(healthPath), { recursive: true });
    await writeFile(
      healthPath,
      JSON.stringify({
        updated_at: "2026-07-17T00:00:00.000Z",
        silentFilteredCount: 4,
        sources: [
          { name: "Gateway", ok: true },
          { name: "Metrics", ok: false, error: "502 Bad Gateway" },
        ],
        jobs: [
          {
            name: "夜间备份核查",
            schedule: "每日 03:00",
            enabled: true,
            ok: true,
            detail: "备份校验通过",
          },
        ],
        customMeta: "keep-me",
      }),
      "utf8",
    );

    const ts = new Date(2026, 6, 17, 14, 5, 0).getTime();
    const res = await recordSilentPatrolCheckin(healthPath, {
      note: "静默复核完成，无新增告警",
      timestamp: ts,
    });

    expect(res.silentFilteredCount).toBe(5);
    expect(res.snapshot.sources).toHaveLength(2);
    expect(res.snapshot.jobs).toHaveLength(2);
    expect(res.snapshot.jobs?.[0]?.name).toBe("夜间备份核查");
    expect(res.snapshot.jobs?.[1]?.name).toBe("后台静默巡检");
    expect(res.snapshot["customMeta"]).toBe("keep-me");

    // Feed directly into announcementBoard's pure payload builder to verify 100% schema match
    const { payload } = buildStatusBoardPayload({
      botName: "OpsBot",
      suspended: [],
      processing: [],
      closed: [],
      patrol: {
        lastPatrolAtMs: ts,
        silentFilteredCount: res.silentFilteredCount,
        health: res.snapshot,
      },
    });
    expect(payload.telemetrySection?.sectionTitle).toBe("值守与定时巡检");
    const serialized = JSON.stringify(payload);
    expect(serialized).toContain("后台静默巡检");
    expect(serialized).toContain("静默复核完成，无新增告警");
    expect(serialized).toContain("夜间备份核查");
    // Degraded source still surfaces in Zone 2 Spotlight
    expect(payload.spotlights).toHaveLength(1);
    expect(serialized).toContain("Metrics (502 Bad Gateway)");
  });

  it("handles ok=false without incrementing silentFilteredCount by default and recovers from corrupt JSON", async () => {
    const healthPath = resolveLobbyPatrolHealthPath(rootDir, "oc_corrupt");
    await mkdir(path.dirname(healthPath), { recursive: true });
    await writeFile(healthPath, "{broken json", "utf8");

    const r1 = await recordSilentPatrolCheckin(healthPath, {
      jobName: "告警拉取",
      note: "数据源鉴权失败",
      ok: false,
      timestamp: new Date(2026, 6, 17, 15, 0, 0).getTime(),
    });
    expect(r1.silentFilteredCount).toBe(0);
    expect(r1.snapshot.jobs?.[0]?.ok).toBe(false);
    expect(r1.snapshot.jobs?.[0]?.detail).toContain("数据源鉴权失败");
  });

  it("serializes concurrent check-ins to the same file so increments are never lost", async () => {
    const healthPath = resolveLobbyPatrolHealthPath(rootDir, "oc_concurrent");
    const baseTs = new Date(2026, 6, 17, 16, 0, 0).getTime();

    await Promise.all([
      recordSilentPatrolCheckin(healthPath, { jobName: "JobA", note: "run 1", timestamp: baseTs + 1_000 }),
      recordSilentPatrolCheckin(healthPath, { jobName: "JobB", note: "run 2", timestamp: baseTs + 2_000 }),
      recordSilentPatrolCheckin(healthPath, { jobName: "JobA", note: "run 3", timestamp: baseTs + 3_000 }),
      recordSilentPatrolCheckin(healthPath, { jobName: "JobC", note: "run 4", timestamp: baseTs + 4_000 }),
    ]);

    const disk = JSON.parse(await readFile(healthPath, "utf8"));
    expect(disk.silentFilteredCount).toBe(4);
    expect(disk.jobs).toHaveLength(3);
  });
});
