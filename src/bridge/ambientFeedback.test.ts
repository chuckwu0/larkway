import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AmbientFeedbackTracker,
  type AmbientFeedbackSample,
} from "./ambientFeedback.js";

describe("AmbientFeedbackTracker — zero-survey FN/FP calibration sampling", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "larkway-ambient-fb-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("records FN when an unmentioned message is dropped and the same sender @mentions within 60s", async () => {
    let nowMs = 1_000_000;
    const samples: AmbientFeedbackSample[] = [];
    const logPath = join(rootDir, "ambient-feedback.jsonl");
    const tracker = new AmbientFeedbackTracker({
      botId: "agent-1",
      botOpenId: "ou_bot_self",
      filePath: logPath,
      onSample: (s) => samples.push(s),
      now: () => nowMs,
    });

    tracker.recordDrop({
      chatId: "oc_pod",
      senderId: "ou_alice",
      messageId: "om_drop_1",
      text: "刚看了一眼线上支付网关延迟有点抖",
      reason: "confidence=0.41 < 0.65",
    });

    // Different sender @bot -> NOT an FN for Alice's drop
    nowMs += 5_000;
    tracker.recordExplicitMention({
      chatId: "oc_pod",
      senderId: "ou_bob",
      messageId: "om_bob_at",
      text: "帮我查下构建状态",
    });
    expect(samples).toHaveLength(0);

    // Same sender Alice @bot at +22s (<= 60s) -> 1 FN sample
    nowMs += 17_000;
    tracker.recordExplicitMention({
      chatId: "oc_pod",
      senderId: "ou_alice",
      messageId: "om_alice_at",
      text: "帮我查一下上面说的支付网关延迟抖动",
    });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      type: "FN",
      signal: "explicit_at_after_drop",
      chatId: "oc_pod",
      senderId: "ou_alice",
      latencyMs: 22_000,
      droppedMessageId: "om_drop_1",
      followupMessageId: "om_alice_at",
    });

    // Second @ from Alice without a new drop does not double-count
    nowMs += 3_000;
    tracker.recordExplicitMention({
      chatId: "oc_pod",
      senderId: "ou_alice",
      messageId: "om_alice_at_2",
      text: "再看一眼",
    });
    expect(samples).toHaveLength(1);

    // Drop followed by @ after 61s (> 60s window) -> ignored
    tracker.recordDrop({
      chatId: "oc_pod",
      senderId: "ou_alice",
      messageId: "om_drop_late",
      text: "中午吃什么",
    });
    nowMs += 61_000;
    tracker.recordExplicitMention({
      chatId: "oc_pod",
      senderId: "ou_alice",
      messageId: "om_alice_late",
      text: "下午好",
    });
    expect(samples).toHaveLength(1);

    await tracker.flush();
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("records FP on quick /stop within 15s or negative reaction on a proactive reply card", async () => {
    let nowMs = 2_000_000;
    const samples: AmbientFeedbackSample[] = [];
    const logPath = join(rootDir, "ambient-feedback-fp.jsonl");
    const tracker = new AmbientFeedbackTracker({
      botId: "agent-1",
      botOpenId: "ou_bot_self",
      filePath: logPath,
      onSample: (s) => samples.push(s),
      now: () => nowMs,
    });

    // Silent proactive turn cleared -> /stop must NOT record FP
    tracker.noteProactiveTurnStarted({
      chatId: "oc_pod",
      triggerMessageId: "om_silent_1",
      triggerSenderId: "ou_alice",
      text: "纯闲聊被主模型静默",
    });
    tracker.clearSilentProactiveTurn("oc_pod", "om_silent_1");
    nowMs += 2_000;
    tracker.recordStop({ chatId: "oc_pod", operatorId: "ou_alice" });
    expect(samples).toHaveLength(0);

    // Visible proactive reply stopped within 8s -> FP (quick_stop_within_15s)
    tracker.noteProactiveTurnStarted({
      chatId: "oc_pod",
      triggerMessageId: "om_proactive_1",
      triggerSenderId: "ou_alice",
      text: "我们待会对齐一下接口字段",
    });
    nowMs += 3_000;
    tracker.noteProactiveReplyDelivered({
      chatId: "oc_pod",
      triggerMessageId: "om_proactive_1",
      replyMessageId: "om_bot_card_1",
      triggerSenderId: "ou_alice",
      text: "我们待会对齐一下接口字段",
    });
    nowMs += 5_000;
    tracker.recordStop({ chatId: "oc_pod", operatorId: "ou_bob" });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      type: "FP",
      signal: "quick_stop_within_15s",
      chatId: "oc_pod",
      operatorId: "ou_bob",
      latencyMs: 5_000,
      triggerMessageId: "om_proactive_1",
      replyMessageId: "om_bot_card_1",
    });

    // Positive reaction ignored; negative THUMBSDOWN reaction logs FP once per operator
    tracker.recordReaction({
      messageId: "om_bot_card_1",
      operatorId: "ou_alice",
      emojiType: "THUMBSUP",
      action: "added",
    });
    expect(samples).toHaveLength(1);

    tracker.recordReaction({
      messageId: "om_bot_card_1",
      operatorId: "ou_alice",
      emojiType: "THUMBSDOWN",
      action: "added",
    });
    expect(samples).toHaveLength(2);
    expect(samples[1]).toMatchObject({
      type: "FP",
      signal: "negative_reaction",
      emojiType: "THUMBSDOWN",
      replyMessageId: "om_bot_card_1",
      operatorId: "ou_alice",
    });

    await tracker.flush();
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
  });
});
