/**
 * Tests for src/codex/runner.ts
 *
 * Structure mirrors src/claude/runner.test.ts:
 *  - Pure helper unit tests (parseCodexLine, buildCodexCommand, buildCodexEnv)
 *  - spawn-level integration tests (mock spawn, feed JSONL fixture, assert events)
 *
 * No real `codex` CLI is required.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter, PassThrough } from "node:stream";
import {
  _parseCodexLine as parseCodexLine,
  _buildCodexCommand as buildCodexCommand,
  _buildCodexEnv as buildCodexEnv,
  _CodexAppServerLineParser as CodexAppServerLineParser,
  _CodexLineParser as CodexLineParser,
  codexEffortFromLarkway,
  productizeCodexFailure,
} from "./runner.js";

// ---------------------------------------------------------------------------
// Fixtures — real JSONL lines from codex-cli 0.136.0
// ---------------------------------------------------------------------------

const FIXTURE_THREAD_STARTED = JSON.stringify({
  type: "thread.started",
  thread_id: "019eabc123def456",
});

const FIXTURE_TURN_STARTED = JSON.stringify({ type: "turn.started" });

const FIXTURE_ITEM_STARTED_CMD = JSON.stringify({
  type: "item.started",
  item: {
    type: "command_execution",
    command: "ls -la",
    status: "in_progress",
  },
});

const FIXTURE_ITEM_COMPLETED_CMD = JSON.stringify({
  type: "item.completed",
  item: {
    type: "command_execution",
    command: "ls -la",
    aggregated_output: "total 8\ndrwxr-xr-x  2 user group  64 Jun  3 12:00 .\n",
    exit_code: 0,
    status: "completed",
  },
});

const FIXTURE_ITEM_COMPLETED_AGENT_MESSAGE = JSON.stringify({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: "I found the following files in the directory.",
  },
});

const FIXTURE_ITEM_COMPLETED_AGENT_ANSWER = JSON.stringify({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: "LARKWAY_ANSWER_BEGIN\nI found the following files in the directory.\nLARKWAY_ANSWER_END",
  },
});

const FIXTURE_TURN_COMPLETED = JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: 100, output_tokens: 50 },
});

const FIXTURE_UNKNOWN_TOP_TYPE = JSON.stringify({
  type: "some_future_event",
  data: { foo: "bar" },
});

const FIXTURE_ITEM_STARTED_REASONING = JSON.stringify({
  type: "item.started",
  item: {
    type: "reasoning",
    content: "Let me think about this...",
  },
});

const FIXTURE_ITEM_COMPLETED_FILE_CHANGE = JSON.stringify({
  type: "item.completed",
  item: {
    type: "file_change",
    path: "src/foo.ts",
    diff: "@@ -1 +1 @@ ...",
  },
});

const APP_THREAD_ID = "019f0d76-a0c4-7771-b0aa-933b653ce99e";

const APP_INIT_RESPONSE = JSON.stringify({
  id: 1,
  result: {
    userAgent: "larkway/0.142.0",
    codexHome: "/tmp/codex",
    platformFamily: "unix",
    platformOs: "macos",
  },
});

const APP_THREAD_RESPONSE = JSON.stringify({
  id: 2,
  result: {
    thread: {
      id: APP_THREAD_ID,
      sessionId: APP_THREAD_ID,
      cwd: "/wt",
      turns: [],
    },
  },
});

const APP_TURN_RESPONSE = JSON.stringify({
  id: 3,
  result: {
    turn: {
      id: "turn-1",
      items: [],
      itemsView: "notLoaded",
      status: "inProgress",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
  },
});

function appAgentStarted(phase: string | null = "final_answer", itemId = "msg-1"): string {
  return JSON.stringify({
    method: "item/started",
    params: {
      threadId: APP_THREAD_ID, turnId: "turn-1",
      item: { type: "agentMessage", id: itemId, text: "", ...(phase ? { phase } : {}) },
    },
  });
}

function appAgentDelta(delta: string, itemId = "msg-1"): string {
  return JSON.stringify({
    method: "item/agentMessage/delta",
    params: {
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      itemId,
      delta,
    },
  });
}

function appAgentCompleted(text: string, phase: string | null = "final_answer", itemId = "msg-1"): string {
  return JSON.stringify({
    method: "item/completed",
    params: {
      item: {
        type: "agentMessage",
        id: itemId,
        text,
        ...(phase ? { phase } : {}),
        memoryCitation: null,
      },
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      completedAtMs: 1,
    },
  });
}

// Reasoning fixtures — shapes taken verbatim from a real codex-cli 0.140.0
// app-server capture (ids replaced with obvious fakes).
const APP_REASONING_ITEM_ID = "rs_fakereasoning01";

function appReasoningDelta(delta: string, summaryIndex = 0): string {
  return JSON.stringify({
    method: "item/reasoning/summaryTextDelta",
    params: {
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      itemId: APP_REASONING_ITEM_ID,
      delta,
      summaryIndex,
    },
  });
}

function appReasoningPartAdded(summaryIndex: number): string {
  return JSON.stringify({
    method: "item/reasoning/summaryPartAdded",
    params: {
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      itemId: APP_REASONING_ITEM_ID,
      summaryIndex,
    },
  });
}

function appReasoningStarted(): string {
  return JSON.stringify({
    method: "item/started",
    params: {
      item: { type: "reasoning", id: APP_REASONING_ITEM_ID, summary: [], content: [] },
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      startedAtMs: 1,
    },
  });
}

function appReasoningCompleted(summary: string[]): string {
  return JSON.stringify({
    method: "item/completed",
    params: {
      item: { type: "reasoning", id: APP_REASONING_ITEM_ID, summary, content: [] },
      threadId: APP_THREAD_ID,
      turnId: "turn-1",
      completedAtMs: 2,
    },
  });
}

const APP_TURN_COMPLETED = JSON.stringify({
  method: "turn/completed",
  params: {
    threadId: APP_THREAD_ID,
    turn: {
      id: "turn-1",
      items: [],
      itemsView: "notLoaded",
      status: "completed",
      error: null,
      startedAt: 1,
      completedAt: 2,
      durationMs: 1,
    },
  },
});

// ---------------------------------------------------------------------------
// parseCodexLine — unit tests (pure function, no spawn)
// ---------------------------------------------------------------------------

describe("parseCodexLine", () => {
  it("thread.started → system_init with correct sessionId", () => {
    const events = [...parseCodexLine(FIXTURE_THREAD_STARTED)];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "system_init",
      sessionId: "019eabc123def456",
    });
  });

  it("turn.started → raw (not useful downstream)", () => {
    const events = [...parseCodexLine(FIXTURE_TURN_STARTED)];
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("raw");
  });

  it("item.started command_execution → tool_use shell", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_STARTED_CMD)];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "tool_use",
      toolName: "shell",
      toolInput: { command: "ls -la" },
    });
  });

  it("item.completed command_execution → tool_result", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_COMPLETED_CMD)];
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("tool_result");
  });

  it("item.completed agent_message without answer marker → internal_text", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_COMPLETED_AGENT_MESSAGE)];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "internal_text",
      text: "I found the following files in the directory.",
    });
  });

  it("item.completed agent_message with answer marker → answer_snapshot", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_COMPLETED_AGENT_ANSWER)];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "answer_snapshot",
      text: "I found the following files in the directory.",
    });
  });

  it("turns monotonic agent_message snapshots into marker-gated answer deltas", () => {
    const parser = new CodexLineParser();
    const line = (text: string) => JSON.stringify({
      type: "item.updated",
      item: { type: "agent_message", text },
    });

    const events = [
      ...parser.parseLine(line("LARKWAY_ANSWER_BEGIN\nHel")),
      ...parser.parseLine(line("LARKWAY_ANSWER_BEGIN\nHello wor")),
      ...parser.parseLine(line("LARKWAY_ANSWER_BEGIN\nHello world\nLARKWAY_ANSWER_END")),
    ];

    const deltas = events.filter((event) => event.type === "answer_delta");
    expect(deltas.map((event) => event.text).join("")).toBe("Hello world");
    expect(events.some((event) => event.type === "answer_snapshot")).toBe(false);
    expect(deltas.map((event) => event.text).join("")).not.toContain("LARKWAY_ANSWER_BEGIN");
    expect(deltas.map((event) => event.text).join("")).not.toContain("LARKWAY_ANSWER_END");
  });

  it("turn.completed → result with stopReason end_turn", () => {
    const events = [...parseCodexLine(FIXTURE_TURN_COMPLETED)];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "result",
      stopReason: "end_turn",
    });
  });

  it("unknown top-level type → raw (no throw)", () => {
    const events = [...parseCodexLine(FIXTURE_UNKNOWN_TOP_TYPE)];
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("raw");
  });

  it("item.started with unknown item type → raw", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_STARTED_REASONING)];
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("raw");
  });

  it("item.completed with unknown item type (file_change) → raw", () => {
    const events = [...parseCodexLine(FIXTURE_ITEM_COMPLETED_FILE_CHANGE)];
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("raw");
  });

  it("empty line → yields nothing", () => {
    const events = [...parseCodexLine("")];
    expect(events).toHaveLength(0);
  });

  it("whitespace-only line → yields nothing", () => {
    const events = [...parseCodexLine("   \t  ")];
    expect(events).toHaveLength(0);
  });

  it("invalid JSON → raw with original string", () => {
    const events = [...parseCodexLine("not-json-at-all")];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "raw", raw: "not-json-at-all" });
  });

  it("raw field in all normalised events contains the original parsed object", () => {
    const events = [...parseCodexLine(FIXTURE_THREAD_STARTED)];
    expect(events[0]!.raw).toMatchObject({ type: "thread.started" });
  });
});

describe("CodexAppServerLineParser", () => {
  it("streams an explicitly final native item without prompt markers", () => {
    const parser = new CodexAppServerLineParser();
    const events = [
      ...parser.parseMessage(JSON.parse(appAgentStarted())),
      ...parser.parseMessage(JSON.parse(appAgentDelta("Hello "))),
      ...parser.parseMessage(JSON.parse(appAgentDelta("world"))),
      ...parser.parseMessage(JSON.parse(appAgentCompleted("Hello world"))),
    ];
    expect(events.filter((event) => event.type === "answer_delta").map((event) => event.text).join("")).toBe("Hello world");
    expect(events.filter((event) => event.type === "answer_snapshot")).toHaveLength(0);
  });

  it("uses native completion when the start or deltas were not received", () => {
    const parser = new CodexAppServerLineParser();
    expect([...parser.parseMessage(JSON.parse(appAgentCompleted("Final result")))]).toEqual([
      { type: "answer_snapshot", text: "Final result", raw: expect.anything() },
    ]);
  });

  it("reconciles native deltas against the authoritative completed item", () => {
    const parser = new CodexAppServerLineParser();
    [...parser.parseMessage(JSON.parse(appAgentStarted()))];
    [...parser.parseMessage(JSON.parse(appAgentDelta("Part of the result")))];
    const completed = [...parser.parseMessage(JSON.parse(appAgentCompleted("Part of the result plus the rest")))];
    expect(completed).toContainEqual({ type: "answer_snapshot", text: "Part of the result plus the rest", raw: expect.anything() });
  });

  it.each([true, false])("keeps commentary separate from final answers, even with start missing=%s", (missingStart) => {
    const parser = new CodexAppServerLineParser();
    const commentary = "LARKWAY_ANSWER_BEGIN\nINTERNAL_SENTINEL\nLARKWAY_ANSWER_END";
    const events = [
      ...(!missingStart ? [...parser.parseMessage(JSON.parse(appAgentStarted("commentary")))] : []),
      ...parser.parseMessage(JSON.parse(appAgentDelta(commentary))),
      ...parser.parseMessage(JSON.parse(appAgentCompleted(commentary, "commentary"))),
    ];
    expect(events.filter((event) => event.type === "progress_message")).toEqual([
      { type: "progress_message", itemId: expect.any(String), text: commentary, raw: expect.anything() },
    ]);
    expect(events.some((event) => ["answer_delta", "answer_snapshot", "internal_text"].includes(event.type))).toBe(false);
  });

  it("does not let commentary contaminate a following native final item", () => {
    const parser = new CodexAppServerLineParser();
    const events = [
      ...parser.parseMessage(JSON.parse(appAgentStarted("commentary", "progress"))),
      ...parser.parseMessage(JSON.parse(appAgentDelta("Working", "progress"))),
      ...parser.parseMessage(JSON.parse(appAgentCompleted("Working", "commentary", "progress"))),
      ...parser.parseMessage(JSON.parse(appAgentStarted("final_answer", "answer"))),
      ...parser.parseMessage(JSON.parse(appAgentDelta("Done", "answer"))),
      ...parser.parseMessage(JSON.parse(appAgentCompleted("Done", "final_answer", "answer"))),
    ];
    expect(events.filter((event) => event.type === "answer_delta").map((event) => event.text).join("")).toBe("Done");
    expect(events.some((event) => event.type === "internal_text")).toBe(false);
  });

  it("retains marker compatibility only after a phase-less item completes", () => {
    const parser = new CodexAppServerLineParser();
    const answer = "LARKWAY_ANSWER_BEGIN\nLegacy result\nLARKWAY_ANSWER_END";
    const pending = [...parser.parseMessage(JSON.parse(appAgentDelta(answer)))];
    expect(pending.every((event) => event.type === "raw")).toBe(true);
    const completed = [...parser.parseMessage(JSON.parse(appAgentCompleted(answer, null)))];
    expect(completed).toContainEqual({ type: "answer_snapshot", text: "Legacy result", raw: expect.anything() });
  });

  it("keeps markerless legacy text available for the existing end-of-turn fallback", () => {
    const parser = new CodexAppServerLineParser();
    expect([...parser.parseMessage(JSON.parse(appAgentCompleted("Legacy reply", null)))]).toContainEqual({
      type: "internal_text", text: "Legacy reply", raw: expect.anything(),
    });
  });

  it("retains an explicit non-final phase from started when completion omits it", () => {
    const parser = new CodexAppServerLineParser();
    [...parser.parseMessage(JSON.parse(appAgentStarted("commentary")))];
    const events = [...parser.parseMessage(JSON.parse(appAgentCompleted("LARKWAY_ANSWER_BEGIN\nHidden\nLARKWAY_ANSWER_END", null)))];
    expect(events).toContainEqual({ type: "progress_message", itemId: expect.any(String), text: expect.stringContaining("Hidden"), raw: expect.anything() });
  });

  it("maps reasoning summaryTextDelta to thinking_delta (not the answer channel)", () => {
    const parser = new CodexAppServerLineParser();
    const events = [
      ...parser.parseMessage(JSON.parse(appReasoningDelta("**Analyzing the riddle**\n\nI"))),
      ...parser.parseMessage(JSON.parse(appReasoningDelta(" need to think"))),
    ];

    const thinking = events.filter((e) => e.type === "thinking_delta");
    expect(thinking.map((e) => (e as { text: string }).text).join("")).toBe(
      "**Analyzing the riddle**\n\nI need to think",
    );
    expect(events.some((e) => e.type === "answer_delta" || e.type === "answer_snapshot")).toBe(false);
  });

  it("ignores an empty reasoning delta", () => {
    const parser = new CodexAppServerLineParser();
    const events = [...parser.parseMessage(JSON.parse(appReasoningDelta("")))];
    expect(events).toHaveLength(0);
  });

  it("inserts a blank-line separator only between reasoning summary parts", () => {
    const parser = new CodexAppServerLineParser();
    const first = [...parser.parseMessage(JSON.parse(appReasoningPartAdded(0)))];
    const second = [...parser.parseMessage(JSON.parse(appReasoningPartAdded(1)))];

    // Part 0 opens the first summary — no leading separator.
    expect(first).toHaveLength(0);
    // Part 1+ gets a "\n\n" separator delta so parts don't run together.
    expect(second).toEqual([{ type: "thinking_delta", text: "\n\n", raw: expect.anything() }]);
  });

  // A started reasoning item carries no text worth showing, but it MUST still
  // produce an event: the bridge's idle watchdog only learns the runner is
  // alive from yielded events, and "model started thinking" is precisely the
  // boundary that used to be invisible (see CODEX_TOOL_ITEM_TYPES' doc).
  it("degrades a started (empty-shell) reasoning item to raw instead of dropping it", () => {
    const parser = new CodexAppServerLineParser();
    const events = [...parser.parseMessage(JSON.parse(appReasoningStarted()))];
    expect(events).toEqual([{ type: "raw", raw: expect.anything() }]);
  });

  it("emits completed reasoning summary as a thinking_snapshot fallback", () => {
    const parser = new CodexAppServerLineParser();
    const events = [
      ...parser.parseMessage(
        JSON.parse(appReasoningCompleted(["**Analyzing**\n\nfull trace here", "second part"])),
      ),
    ];
    expect(events).toEqual([
      { type: "thinking_snapshot", text: "**Analyzing**\n\nfull trace here\n\nsecond part", raw: expect.anything() },
    ]);
  });

  // An empty summary carries no COT text, but "a thinking step just finished"
  // is still a liveness signal the idle watchdog needs.
  it("tolerates a completed reasoning item with an empty summary (raw, not silence)", () => {
    const parser = new CodexAppServerLineParser();
    const events = [...parser.parseMessage(JSON.parse(appReasoningCompleted([])))];
    expect(events).toEqual([{ type: "raw", raw: expect.anything() }]);
  });
});

// ---------------------------------------------------------------------------
// Non-shell tool items — idle-watchdog visibility
//
// Regression suite for the 2026-07-27 field failure: every ThreadItem type
// other than commandExecution / agentMessage / reasoning used to be swallowed
// whole (both item/started and item/completed returned without yielding), so an
// MCP tool call that ran for minutes looked exactly like a hung process to the
// bridge's idle watchdog and got the turn interrupted. Measured against a real
// app-server: a 25 s MCP call = 26.6 s of total silence, no in-flight exemption.
// ---------------------------------------------------------------------------

const APP_MCP_ITEM_ID = "exec-fakemcp01";

function appToolItem(
  phase: "item/started" | "item/completed",
  item: Record<string, unknown>,
): string {
  return JSON.stringify({
    method: phase,
    params: { item, threadId: APP_THREAD_ID, turnId: "turn-1" },
  });
}

const mcpItem = (status: string, overrides: Record<string, unknown> = {}) => ({
  type: "mcpToolCall",
  id: APP_MCP_ITEM_ID,
  server: "nbi",
  tool: "execute_sql",
  arguments: { sql: "select 1" },
  status,
  ...overrides,
});

describe("CodexAppServerLineParser — non-shell tool items", () => {
  it("maps an MCP tool call to a tool_use / tool_result pair (the in-flight exemption)", () => {
    const parser = new CodexAppServerLineParser();

    const started = [...parser.parseMessage(JSON.parse(appToolItem("item/started", mcpItem("inProgress"))))];
    expect(started).toEqual([
      {
        type: "tool_use",
        toolName: "nbi.execute_sql",
        toolInput: { server: "nbi", tool: "execute_sql", arguments: { sql: "select 1" } },
        raw: expect.anything(),
      },
    ]);

    const completed = [...parser.parseMessage(JSON.parse(appToolItem("item/completed", mcpItem("completed"))))];
    expect(completed).toEqual([{ type: "tool_result", raw: expect.anything() }]);
  });

  it("maps webSearch the same way (started → tool_use, completed → tool_result)", () => {
    const parser = new CodexAppServerLineParser();
    const item = { type: "webSearch", id: "ws-1", query: "larkway" };

    expect([...parser.parseMessage(JSON.parse(appToolItem("item/started", item)))]).toEqual([
      { type: "tool_use", toolName: "web_search", toolInput: { query: "larkway" }, raw: expect.anything() },
    ]);
    expect([...parser.parseMessage(JSON.parse(appToolItem("item/completed", item)))]).toEqual([
      { type: "tool_result", raw: expect.anything() },
    ]);
  });

  // handler.ts's 批H H2 accounting sums JSON.stringify(tool_result.raw) and
  // forces a fresh session past a fixed char budget calibrated on shell-only
  // output. A measured 55 KB MCP result per call would blow it in one or two
  // turns, restarting the session of exactly the MCP-heavy bots this fix serves.
  it("strips the result payload from a tool_result raw (session-volume budget + COT detailed tier)", () => {
    const parser = new CodexAppServerLineParser();
    const bigResult = { content: [{ type: "text", text: "x".repeat(50_000) }] };
    [...parser.parseMessage(JSON.parse(appToolItem("item/started", mcpItem("inProgress"))))];

    const [event] = [
      ...parser.parseMessage(
        JSON.parse(appToolItem("item/completed", mcpItem("completed", { result: bigResult }))),
      ),
    ];
    expect(event?.type).toBe("tool_result");
    const raw = JSON.stringify(event?.raw);
    expect(raw).not.toContain("xxxx");
    expect(raw.length).toBeLessThan(2_000);
    // The identity of the call survives — only the payload is dropped.
    expect(raw).toContain("execute_sql");
  });

  // Drift-up guard, the dangerous direction: handler.ts increments per tool_use
  // event, but this parser can only ever close an id once, so a re-announced
  // start would pin toolsInFlight above zero and disable idle-kill for the whole
  // remaining turn.
  it("does not re-open an item id that is already in flight", () => {
    const parser = new CodexAppServerLineParser();
    const first = [...parser.parseMessage(JSON.parse(appToolItem("item/started", mcpItem("inProgress"))))];
    const second = [...parser.parseMessage(JSON.parse(appToolItem("item/started", mcpItem("inProgress"))))];

    expect(first[0]?.type).toBe("tool_use");
    expect(second).toEqual([{ type: "raw", raw: expect.anything() }]);

    // One completion closes it, and the count is back to balanced.
    const completed = [...parser.parseMessage(JSON.parse(appToolItem("item/completed", mcpItem("completed"))))];
    expect(completed[0]?.type).toBe("tool_result");
  });

  // Types kept OUT of CODEX_TOOL_ITEM_TYPES on purpose (no evidence codex closes
  // them): fileChange starts and completes in the same millisecond, sleep and
  // imageGeneration have no enumerated terminal status. They must not pretend to
  // be tool calls — but must still poke the watchdog.
  it.each(["fileChange", "sleep", "imageGeneration", "contextCompaction"])(
    "leaves %s unmapped (raw on both phases), never opening an exemption it cannot close",
    (type) => {
      const parser = new CodexAppServerLineParser();
      const item = { type, id: `${type}-1`, status: "inProgress" };
      expect([...parser.parseMessage(JSON.parse(appToolItem("item/started", item)))]).toEqual([
        { type: "raw", raw: expect.anything() },
      ]);
      expect([...parser.parseMessage(JSON.parse(appToolItem("item/completed", item)))]).toEqual([
        { type: "raw", raw: expect.anything() },
      ]);
    },
  );

  // Balance guard: a tool_result for a call we never counted would decrement
  // handler.ts's toolsInFlight below the number of open calls and drop the
  // exemption for a DIFFERENT in-flight tool.
  it("does not fake a tool_result for a completion whose start was never seen", () => {
    const parser = new CodexAppServerLineParser();
    const events = [...parser.parseMessage(JSON.parse(appToolItem("item/completed", mcpItem("completed"))))];
    expect(events).toEqual([{ type: "raw", raw: expect.anything() }]);
  });

  // Opposite drift, and the more dangerous one: an unclosable tool_use pins
  // toolsInFlight above zero and disables idle-kill for the rest of the turn.
  it("degrades an id-less tool item to raw rather than opening an uncloseable tool_use", () => {
    const parser = new CodexAppServerLineParser();
    const { id: _id, ...noId } = mcpItem("inProgress");
    const events = [...parser.parseMessage(JSON.parse(appToolItem("item/started", noId)))];
    expect(events).toEqual([{ type: "raw", raw: expect.anything() }]);
  });

  // Defensive only: both production callers already build a parser per turn, so
  // this documents the reset rather than a live path.
  it("clears open tool items at the turn boundary (defense if an instance is ever reused)", () => {
    const parser = new CodexAppServerLineParser();
    [...parser.parseMessage(JSON.parse(appToolItem("item/started", mcpItem("inProgress"))))];
    [...parser.parseMessage(JSON.parse(APP_TURN_COMPLETED))];

    const late = [...parser.parseMessage(JSON.parse(appToolItem("item/completed", mcpItem("completed"))))];
    expect(late).toEqual([{ type: "raw", raw: expect.anything() }]);
  });

  // subAgentActivity is deliberately NOT in CODEX_TOOL_ITEM_TYPES — its
  // started/completed lifecycle is unconfirmed, so mapping it risks the
  // unclosable-tool_use failure above. It must still poke the watchdog.
  it("degrades a deliberately unmapped item type (subAgentActivity) to raw, both phases", () => {
    const parser = new CodexAppServerLineParser();
    const item = { type: "subAgentActivity", id: "sa-1", kind: "started" };
    expect([...parser.parseMessage(JSON.parse(appToolItem("item/started", item)))]).toEqual([
      { type: "raw", raw: expect.anything() },
    ]);
    expect([...parser.parseMessage(JSON.parse(appToolItem("item/completed", item)))]).toEqual([
      { type: "raw", raw: expect.anything() },
    ]);
  });

  it("degrades a future/unknown item type to raw instead of dropping it", () => {
    const parser = new CodexAppServerLineParser();
    const item = { type: "somethingCodexAddsNextRelease", id: "x-1" };
    expect([...parser.parseMessage(JSON.parse(appToolItem("item/started", item)))]).toEqual([
      { type: "raw", raw: expect.anything() },
    ]);
    expect([...parser.parseMessage(JSON.parse(appToolItem("item/completed", item)))]).toEqual([
      { type: "raw", raw: expect.anything() },
    ]);
  });
});

// ---------------------------------------------------------------------------
// buildCodexCommand — unit tests
// ---------------------------------------------------------------------------

describe("CodexAppServerLineParser — WP-0 turn usage", () => {
  // Wire shapes from codex app-server 0.156 (thread/tokenUsage/updated +
  // turn/started/completed); numbers from captured runs.
  const THREAD = "thread-usage-test";
  function turnStarted(turnId: string): unknown {
    return { method: "turn/started", params: { threadId: THREAD, turn: { id: turnId, items: [], status: "inProgress" } } };
  }
  function turnCompleted(turnId: string): unknown {
    return { method: "turn/completed", params: { threadId: THREAD, turn: { id: turnId, items: [], status: "completed" } } };
  }
  function breakdown(totalTokens: number, inputTokens: number, cachedInputTokens: number, outputTokens: number) {
    return { totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 };
  }
  function tokenUsage(turnId: string, total: ReturnType<typeof breakdown>, last: ReturnType<typeof breakdown>): unknown {
    return {
      method: "thread/tokenUsage/updated",
      params: { threadId: THREAD, turnId, tokenUsage: { total, last, modelContextWindow: 258400 } },
    };
  }
  function run(parser: InstanceType<typeof CodexAppServerLineParser>, messages: unknown[]) {
    return messages.flatMap((m) => [...parser.parseMessage(m)]);
  }

  it("first turn of a new thread: total = last → the turn's own usage", () => {
    const events = run(new CodexAppServerLineParser(), [
      turnStarted("t1"),
      tokenUsage("t1", breakdown(19776, 19771, 12544, 5), breakdown(19776, 19771, 12544, 5)),
      turnCompleted("t1"),
    ]);
    expect(events.find((e) => e.type === "result")).toMatchObject({
      usage: { inputTokens: 19771 - 12544, cacheReadTokens: 12544, cacheCreationTokens: 0, outputTokens: 5, reasoningTokens: 0, requests: 1 },
      lastRequestInputTokens: 19771,
    });
    // bookkeeping notifications still surface as raw (watchdog activity)
    expect(events.filter((e) => e.type === "raw")).toHaveLength(2);
  });

  it("cold resume: a replayed pre-turn total (previous turn id) is the baseline, not usage", () => {
    const events = run(new CodexAppServerLineParser(), [
      tokenUsage("t-prev", breakdown(39570, 39559, 32128, 11), breakdown(19794, 19788, 19584, 6)),
      turnStarted("t2"),
      tokenUsage("t2", breakdown(65109, 65092, 51712, 17), breakdown(25539, 25533, 19584, 6)),
      turnCompleted("t2"),
    ]);
    expect(events.find((e) => e.type === "result")).toMatchObject({
      usage: { inputTokens: (65092 - 39559) - (51712 - 32128), cacheReadTokens: 51712 - 32128, outputTokens: 6, requests: 1 },
      lastRequestInputTokens: 25533,
    });
  });

  it("several requests in one turn, with a replayed update: difference of totals, replay not double-counted", () => {
    const events = run(new CodexAppServerLineParser(), [
      turnStarted("t1"),
      tokenUsage("t1", breakdown(1100, 1090, 0, 10), breakdown(1100, 1090, 0, 10)),
      tokenUsage("t1", breakdown(2300, 2270, 1000, 30), breakdown(1200, 1180, 1000, 20)),
      tokenUsage("t1", breakdown(2300, 2270, 1000, 30), breakdown(1200, 1180, 1000, 20)), // replay
      turnCompleted("t1"),
    ]);
    expect(events.find((e) => e.type === "result")).toMatchObject({
      usage: { inputTokens: 2270 - 1000, cacheReadTokens: 1000, outputTokens: 30, requests: 2 },
      lastRequestInputTokens: 1180,
    });
  });

  it("no tokenUsage notification → the result event keeps its old shape", () => {
    const events = run(new CodexAppServerLineParser(), [turnStarted("t1"), turnCompleted("t1")]);
    const result = events.find((e) => e.type === "result");
    expect(result).not.toHaveProperty("usage");
    expect(result).not.toHaveProperty("lastRequestInputTokens");
  });
});

describe("buildCodexCommand", () => {
  it("fresh session: runs codex app-server over stdio", () => {
    const [bin, args] = buildCodexCommand({ prompt: "hello" });
    expect(bin).toBe("codex");
    expect(args).toEqual(["app-server", "--stdio"]);
  });

  it("resume session: still uses app-server; resume is a JSON-RPC request", () => {
    const [bin, args] = buildCodexCommand({
      prompt: "continue",
      resumeSessionId: "019eabc123def456",
    });
    expect(bin).toBe("codex");
    expect(args).toEqual(["app-server", "--stdio"]);
  });

  it("cwd is not encoded in argv; it is sent through app-server params", () => {
    const [, args] = buildCodexCommand({ prompt: "hello", cwd: "/wt" });
    expect(args).toEqual(["app-server", "--stdio"]);
  });

  it("permission mode is not encoded in argv; it is sent through app-server params", () => {
    const [, args] = buildCodexCommand({
      prompt: "hello",
      permissionMode: "acceptEdits",
    });
    expect(args).toEqual(["app-server", "--stdio"]);
  });

  it("custom codexBinPath overrides default 'codex'", () => {
    const [bin] = buildCodexCommand({ prompt: "hello" }, "/usr/local/bin/codex");
    expect(bin).toBe("/usr/local/bin/codex");
  });
});

// ---------------------------------------------------------------------------
// buildCodexEnv — unit tests
// ---------------------------------------------------------------------------

describe("buildCodexEnv", () => {
  const SCRATCH_VARS = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "LARKWAY_TEST_VAR",
  ] as const;

  afterEach(() => {
    for (const key of SCRATCH_VARS) {
      delete process.env[key];
    }
  });

  it("strips OPENAI_API_KEY (subscription mode, not API key billing)", () => {
    process.env["OPENAI_API_KEY"] = "sk-should-be-stripped";
    const env = buildCodexEnv();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
  });

  it("also strips ANTHROPIC_API_KEY (belt-and-suspenders)", () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-should-be-stripped";
    const env = buildCodexEnv();
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
  });

  it("does not override host git identity when no botGitIdentity is configured", () => {
    const env = buildCodexEnv();
    expect(env["GIT_AUTHOR_NAME"]).toBeUndefined();
    expect(env["GIT_AUTHOR_EMAIL"]).toBeUndefined();
    expect(env["GIT_COMMITTER_NAME"]).toBeUndefined();
    expect(env["GIT_COMMITTER_EMAIL"]).toBeUndefined();
  });

  it("uses provided botGitIdentity", () => {
    const env = buildCodexEnv({ name: "QA Bot", email: "qa@example.com" });
    expect(env["GIT_AUTHOR_NAME"]).toBe("QA Bot");
    expect(env["GIT_COMMITTER_EMAIL"]).toBe("qa@example.com");
  });

  it("injects gitlabToken when provided", () => {
    const env = buildCodexEnv(undefined, "glpat-test-token");
    expect(env["GITLAB_TOKEN"]).toBe("glpat-test-token");
  });

  it("preserves unrelated process.env vars", () => {
    process.env["LARKWAY_TEST_VAR"] = "preserved";
    const env = buildCodexEnv();
    expect(env["LARKWAY_TEST_VAR"]).toBe("preserved");
  });
});

describe("codexEffortFromLarkway", () => {
  it("maps low/medium/high straight through (identical vocab)", () => {
    expect(codexEffortFromLarkway("low")).toBe("low");
    expect(codexEffortFromLarkway("medium")).toBe("medium");
    expect(codexEffortFromLarkway("high")).toBe("high");
  });

  it("maps larkway's 'max' to codex's 'xhigh' — codex has no 'max' tier", () => {
    expect(codexEffortFromLarkway("max")).toBe("xhigh");
  });

  it("passes an unrecognized value through unchanged (forward-compat, matches botLoader's advisory-only warn)", () => {
    expect(codexEffortFromLarkway("ultrathink")).toBe("ultrathink");
  });
});

describe("productizeCodexFailure", () => {
  it("turns readonly state DB stderr into a user-facing repair hint", () => {
    const msg = productizeCodexFailure(
      [
        "WARNING: proceeding, even though we could not update PATH: Operation not permitted (os error 1)",
        "failed to open state db at /Users/testuser/.codex/state_5.sqlite",
        "attempt to write a readonly database",
        "Error: failed to initialize in-process app-server client: Operation not permitted (os error 1)",
      ].join("\n"),
    );

    expect(msg).toContain("Codex 本地运行环境不可写");
    expect(msg).toContain("sudo chown -R");
    expect(msg).not.toContain("/Users/testuser/.codex/state_5.sqlite");
  });
});

// ---------------------------------------------------------------------------
// runCodex() — spawn-level integration tests (mock spawn, no real CLI)
// ---------------------------------------------------------------------------

/**
 * Build a fake ChildProcess with controllable stdout/stderr/signals.
 * Mirrors the helper in src/claude/runner.test.ts.
 */
function makeFakeCodexChild(opts: { initialLines?: string[] } = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    pid: number;
    killed: boolean;
    kill: (sig?: string) => void;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = new PassThrough(); // absorb stdin writes
  child.pid = 88888;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };

  for (const line of opts.initialLines ?? []) {
    stdout.write(line + "\n");
  }

  /** Emit 'exit' AND close stdout (normal path). */
  const triggerClose = (code = 0): void => {
    child.emit("exit", code);
    stdout.end();
    child.emit("close", code);
  };

  /** Emit 'exit' WITHOUT closing stdout (grandchild-holds-stdout scenario). */
  const triggerExit = (code = 0): void => {
    child.emit("exit", code);
    // Intentionally do NOT call stdout.end() — grandchild still holds pipe
  };

  return { child, stdout, stderr, triggerClose, triggerExit };
}

// Module-level mock: vi.mock is hoisted, must be at top level.
let __nextFakeCodexChild: ReturnType<typeof makeFakeCodexChild> | null = null;
let __lastSpawnArgs: { bin: string; args: string[] } | null = null;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (bin: string, args: string[], ..._rest: unknown[]) => {
      __lastSpawnArgs = { bin, args };
      if (__nextFakeCodexChild) {
        return __nextFakeCodexChild.child;
      }
      // Bare noop child (shouldn't normally reach here)
      const { EventEmitter } = require("node:events");
      const { PassThrough } = require("node:stream");
      const c = new EventEmitter();
      c.stdout = new PassThrough();
      c.stderr = new PassThrough();
      c.stdin = new PassThrough();
      c.pid = 0;
      c.killed = false;
      c.kill = () => {};
      return c;
    },
  };
});

describe("runCodex() — spawn-level integration", () => {
  it("accepts live input on a cold app-server while the event stream continues", async () => {
    const fake = makeFakeCodexChild({ initialLines: [APP_INIT_RESPONSE, APP_THREAD_RESPONSE, APP_TURN_RESPONSE] });
    __nextFakeCodexChild = fake;
    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "work" });
    const events = collectEvents(handle.events);
    await new Promise<void>((r) => setImmediate(r));
    const delivery = handle.steer!("Updated requirement");
    const writes = fake.child.stdin.read()?.toString().trim().split("\n").map((s: string) => JSON.parse(s));
    const steer = writes.find((x: { method: string }) => x.method === "turn/steer");
    expect(steer.params).toMatchObject({ threadId: APP_THREAD_ID, expectedTurnId: "turn-1" });
    fake.stdout.write(JSON.stringify({ id: steer.id, result: { turnId: "turn-1" } }) + "\n");
    expect((await delivery).status).toBe("accepted");
    fake.stdout.write(APP_TURN_COMPLETED + "\n");
    await events; expect((await handle.done).exitCode).toBe(0);
    fake.triggerClose();
  });
  afterEach(() => {
    __nextFakeCodexChild = null;
    __lastSpawnArgs = null;
  });

  // Helper: collect all events from an AsyncIterable
  async function collectEvents(
    events: AsyncIterable<{ type: string; [k: string]: unknown }>
  ) {
    const result: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const ev of events) result.push(ev);
    return result;
  }

  // These advance a fake clock through real runner code with mocked pipes;
  // they do not claim a three-hour live model/subprocess run.
  it.each([undefined, 0])("has no implicit deadline across 3h of activity (timeoutMs=%s)", async (timeoutMs) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild({ initialLines: [APP_INIT_RESPONSE, APP_THREAD_RESPONSE, APP_TURN_RESPONSE, appAgentStarted()] });
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "long task", timeoutMs });
      const events = collectEvents(handle.events);
      let settled = false;
      void handle.done.then(() => { settled = true; });
      for (let step = 0; step < 6; step++) {
        fake.stdout.write(appAgentDelta(`step ${step} `) + "\n");
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(settled).toBe(false);
        expect(fake.child.killed).toBe(false);
      }
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      const seen = await events;
      expect(seen.filter((event) => event.type === "answer_delta")).toHaveLength(6);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 0, sessionId: APP_THREAD_ID });
      expect((await handle.done).interrupted).toBeUndefined();
      expect((await handle.done).interruptionReason).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a silent in-flight tool alive for 3h by default", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const tool = { type: "mcpToolCall", id: "long-tool", server: "test", tool: "wait", arguments: {}, status: "inProgress" };
      const fake = makeFakeCodexChild({ initialLines: [APP_INIT_RESPONSE, APP_THREAD_RESPONSE, APP_TURN_RESPONSE, appToolItem("item/started", tool)] });
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "long tool" });
      const events = collectEvents(handle.events);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(fake.child.killed).toBe(false);
      fake.stdout.write(appToolItem("item/completed", { ...tool, status: "completed" }) + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      const seen = await events;
      expect(seen.filter((event) => event.type === "tool_use")).toHaveLength(1);
      expect(seen.filter((event) => event.type === "tool_result")).toHaveLength(1);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["kill", "abort"])("%s without a deadline settles a silent child and clears resources", async (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const killSpy = vi.spyOn(fake.child, "kill");
      const controller = new AbortController();
      const removeListener = vi.spyOn(controller.signal, "removeEventListener");
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "cancel me", abortSignal: controller.signal });
      const events = collectEvents(handle.events);
      if (action === "kill") handle.kill();
      else controller.abort();
      expect(killSpy).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(7_000);
      expect(killSpy).toHaveBeenCalledWith("SIGKILL");
      await expect(handle.done).resolves.toMatchObject({ exitCode: 1, interrupted: true, interruptionReason: "cancel" });
      await events;
      expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["cancel", "timeout"] as const)("preserves the first cold interruption reason: %s", async (firstReason) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "reason", timeoutMs: 1_000 });
      const events = collectEvents(handle.events);
      if (firstReason === "cancel") handle.kill();
      await vi.advanceTimersByTimeAsync(1_000);
      handle.kill(); // cannot relabel a timeout (or reset an earlier cancel)
      await vi.advanceTimersByTimeAsync(7_000);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 1, interrupted: true, interruptionReason: firstReason });
      await events;
      fake.triggerClose(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forced done after cancellation does not claim the native process exited", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "stubborn writer" });
      const events = collectEvents(handle.events);
      expect(handle.processExited).toBeDefined();
      let exited = false;
      void handle.processExited!.then(() => { exited = true; });
      handle.kill();
      await vi.advanceTimersByTimeAsync(7_000);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 1, interrupted: true, interruptionReason: "cancel" });
      await events;
      expect(exited).toBe(false);
      fake.triggerExit(1); // stdout can remain open; the actual writer is gone
      await handle.processExited;
      expect(exited).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an error with a live pid does not certify process exit", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;
    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "writer" });
    let exited = false;
    void handle.processExited!.then(() => { exited = true; });
    const rejects = expect(handle.done).rejects.toThrow("signal failed");
    fake.child.emit("error", new Error("signal failed"));
    await rejects;
    expect(exited).toBe(false);
    fake.triggerClose(1);
    await handle.processExited;
    expect(exited).toBe(true);
  });

  it("does not report cancellation as success when the child exits cleanly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "cancel me" });
      handle.kill();
      fake.triggerClose(0);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 1, interrupted: true, interruptionReason: "cancel" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a completed terminal state and creates no timers on a late kill", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const killSpy = vi.spyOn(fake.child, "kill");
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "done" });
      fake.triggerClose(0);
      await expect(handle.done).resolves.toMatchObject({ exitCode: 0 });
      handle.kill();
      expect(killSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([-1, Infinity, NaN, 2_147_483_648])("rejects invalid budget %s before spawning", async (timeoutMs) => {
    const { runCodex } = await import("./runner.js");
    expect(() => runCodex({ prompt: "invalid budget", timeoutMs })).toThrow(RangeError);
    expect(__lastSpawnArgs).toBeNull();
  });

  it("full happy path: app-server agentMessage deltas stream through answer_delta", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "list files", timeoutMs: 30_000 });

    // Collect events and gate triggerClose on seeing system_init so that
    // discoveredSessionId is populated in runner.ts before done resolves
    // (mirrors the pattern in src/claude/runner.test.ts).
    let resolveFirstEvent!: () => void;
    const firstEventSeen = new Promise<void>((r) => { resolveFirstEvent = r; });

    const eventsPromise = (async () => {
      const result: Array<{ type: string; [k: string]: unknown }> = [];
      for await (const ev of handle.events) {
        result.push(ev);
        resolveFirstEvent();
      }
      return result;
    })();

    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(appAgentStarted() + "\n");
      fake.stdout.write(appAgentDelta("Hel") + "\n");
      fake.stdout.write(appAgentDelta("lo world") + "\n");
      fake.stdout.write(appAgentCompleted("Hello world") + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      // Wait for events loop to observe system_init before emitting close,
      // so discoveredSessionId is populated in runner.ts before done resolves.
      void firstEventSeen.then(() => {
        fake.child.emit("close", 0);
        res();
      });
    }));

    const events = await eventsPromise;
    const result = await handle.done;

    // Check event sequence
    const types = events.map((e) => e["type"]);
    expect(types).toContain("system_init");
    expect(types).toContain("answer_delta");
    expect(types).toContain("result");

    // Validate specific events
    const systemInit = events.find((e) => e["type"] === "system_init");
    expect(systemInit).toMatchObject({ sessionId: APP_THREAD_ID });

    const answerText = events
      .filter((e) => e["type"] === "answer_delta")
      .map((e) => e["text"])
      .join("");
    expect(answerText).toBe("Hello world");
    expect(events.some((e) => e["type"] === "answer_snapshot")).toBe(false);

    const resultEvent = events.find((e) => e["type"] === "result");
    expect(resultEvent).toMatchObject({ stopReason: "end_turn" });

    // done resolves with sessionId captured from thread.started
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe(APP_THREAD_ID);
  });

  it("A0: fires spawn / first_line / session_init / first_content perf markers in order, each once", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const markers: string[] = [];
    const { runCodex } = await import("./runner.js");
    const handle = runCodex({
      prompt: "list files",
      timeoutMs: 30_000,
      onPerfMarker: (marker) => markers.push(marker),
    });

    // "spawn" fires synchronously inside runCodex(), before any stdout activity.
    expect(markers).toEqual(["spawn"]);

    let resolveFirstEvent!: () => void;
    const firstEventSeen = new Promise<void>((r) => { resolveFirstEvent = r; });
    const eventsPromise = (async () => {
      for await (const _ev of handle.events) {
        resolveFirstEvent();
      }
    })();

    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(appAgentStarted() + "\n");
      fake.stdout.write(appAgentDelta("Hello") + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      void firstEventSeen.then(() => {
        fake.child.emit("close", 0);
        res();
      });
    }));

    await eventsPromise;
    await handle.done;

    expect(markers).toEqual(["spawn", "first_line", "session_init", "first_content"]);
  });

  it("unknown events degrade to raw — no throw", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "test" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(JSON.stringify({ method: "some/futureEvent", params: { x: 1 } }) + "\n");
      fake.stdout.write(JSON.stringify({ method: "another/futureEvent", params: { x: 2 } }) + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    const events = await eventsPromise;
    const types = events.map((e) => e["type"]);
    // Unknown notifications become raw; turn/completed still emits result
    expect(types.filter((t) => t === "raw")).toHaveLength(2);
    expect(types).toContain("result");
  });

  it("sends cwd and policy fields through app-server JSON-RPC params", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({
      prompt: "continue the task",
      cwd: "/repo/worktree",
      permissionMode: "ask",
    });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    expect(__lastSpawnArgs).not.toBeNull();
    expect(__lastSpawnArgs!.args).toEqual(["app-server", "--stdio"]);

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{
      method?: string;
      params?: Record<string, unknown>;
    }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as {
        method?: string;
        params?: Record<string, unknown>;
      });

    const threadStart = requests.find((request) => request.method === "thread/start");
    expect(threadStart?.params).toMatchObject({
      cwd: "/repo/worktree",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      ephemeral: false,
      sessionStartSource: "startup",
    });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      threadId: APP_THREAD_ID,
      cwd: "/repo/worktree",
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
  });

  it("批C: passes opts.model through as turn/start.model (confirmed-supported app-server override)", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task", model: "gpt-5.4-codex" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).toMatchObject({ model: "gpt-5.4-codex" });
  });

  it("inherits the host reasoning-summary setting without a turn override", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).not.toHaveProperty("summary");
  });

  it("passes opts.effort through as turn/start.effort, mapped through codexEffortFromLarkway (max → xhigh)", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task", effort: "max" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).toMatchObject({ effort: "xhigh" });
  });

  it.each(["priority", null, undefined])("passes tier %s through cold resumed turns", async (serviceTier) => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task", resumeSessionId: "thread-a", serviceTier });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    if (serviceTier === undefined) expect(turnStart?.params).not.toHaveProperty("serviceTier");
    else {
      expect(turnStart?.params).toHaveProperty("serviceTier", serviceTier);
      expect(turnStart?.params).toHaveProperty("serviceTierForTurn", serviceTier ?? "default");
    }
  });

  it("omits turn/start.effort when opts.effort is unset — byte-identical to pre-existing behavior", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).not.toHaveProperty("effort");
  });

  it("批C: omits turn/start.model when opts.model is unset — byte-identical to pre-existing behavior", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "continue the task" });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    const stdinText: string = fake.child.stdin.read()?.toString("utf8") ?? "";
    const requests: Array<{ method?: string; params?: Record<string, unknown> }> = stdinText
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line: string) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params).not.toHaveProperty("model");
  });

  it("resume: app-server receives thread/resume over JSON-RPC", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({
      prompt: "continue the task",
      resumeSessionId: "019eabc123def456",
    });

    const eventsPromise = collectEvents(handle.events);
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_COMPLETED + "\n");
      res();
    }));

    await eventsPromise;
    await handle.done;

    // Verify spawn received correct argv for resume
    expect(__lastSpawnArgs).not.toBeNull();
    expect(__lastSpawnArgs!.args).toEqual(["app-server", "--stdio"]);
    const stdinText = fake.child.stdin.read()?.toString("utf8") ?? "";
    expect(stdinText).toContain('"method":"thread/resume"');
    expect(stdinText).toContain('"threadId":"019eabc123def456"');
  });

  describe("WP-7: thread/resume excludeTurns", () => {
    function outboundRequests(fake: ReturnType<typeof makeFakeCodexChild>) {
      const text: string = fake.child.stdin.read()?.toString("utf8") ?? "";
      return text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line: string) => JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> });
    }

    function threadResponse(id: number) {
      return JSON.stringify({ id, result: { thread: { id: APP_THREAD_ID, sessionId: APP_THREAD_ID, cwd: "/wt" } } });
    }

    function turnResponse(id: number) {
      return JSON.stringify({ id, result: { turn: { id: "turn-1", items: [], itemsView: "notLoaded", status: "inProgress" } } });
    }

    it("a resume asks for excludeTurns; a new thread's thread/start never carries it", async () => {
      const { runCodex } = await import("./runner.js");
      for (const resumeSessionId of [APP_THREAD_ID, undefined]) {
        const fake = makeFakeCodexChild();
        __nextFakeCodexChild = fake;
        const handle = runCodex({ prompt: "go", cwd: "/wt", resumeSessionId });
        const eventsPromise = collectEvents(handle.events);
        await new Promise<void>((res) => setImmediate(() => {
          fake.stdout.write(APP_INIT_RESPONSE + "\n");
          fake.stdout.write(APP_THREAD_RESPONSE + "\n");
          fake.stdout.write(APP_TURN_RESPONSE + "\n");
          fake.stdout.write(APP_TURN_COMPLETED + "\n");
          res();
        }));
        await eventsPromise;
        await expect(handle.done).resolves.toMatchObject({ exitCode: 0 });

        const thread = outboundRequests(fake).find((r) => r.method === "thread/resume" || r.method === "thread/start");
        if (resumeSessionId) {
          expect(thread?.method).toBe("thread/resume");
          expect(thread?.params).toEqual({
            threadId: APP_THREAD_ID,
            excludeTurns: true,
            cwd: "/wt",
            approvalPolicy: "never",
            sandbox: "danger-full-access",
          });
        } else {
          expect(thread?.method).toBe("thread/start");
          expect(thread?.params).not.toHaveProperty("excludeTurns");
        }
      }
    });

    it("an app-server that rejects the field gets exactly one retry without it, then the turn runs", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const fake = makeFakeCodexChild();
        __nextFakeCodexChild = fake;
        const { runCodex } = await import("./runner.js");
        const handle = runCodex({ prompt: "go", resumeSessionId: APP_THREAD_ID });
        const eventsPromise = collectEvents(handle.events);
        await new Promise<void>((res) => setImmediate(() => {
          fake.stdout.write(APP_INIT_RESPONSE + "\n");
          fake.stdout.write(JSON.stringify({
            id: 2,
            error: { code: -32600, message: "Invalid request: unknown field `excludeTurns`, expected one of `threadId`" },
          }) + "\n");
          fake.stdout.write(threadResponse(3) + "\n");
          fake.stdout.write(turnResponse(4) + "\n");
          fake.stdout.write(APP_TURN_COMPLETED + "\n");
          res();
        }));
        const events = await eventsPromise;
        await expect(handle.done).resolves.toMatchObject({ exitCode: 0, sessionId: APP_THREAD_ID });
        expect(events.some((e) => e.type === "system_init")).toBe(true);

        const requests = outboundRequests(fake);
        expect(
          requests.filter((r) => r.method === "thread/resume").map((r) => [r.id, r.params?.["excludeTurns"]]),
        ).toEqual([[2, true], [3, undefined]]);
        expect(requests.find((r) => r.method === "turn/start")?.id).toBe(4);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("a ghost thread's error keeps the wording the handler's stale-session recovery matches", async () => {
      // codex-cli 0.156.1 app-server, bogus threadId, isolated CODEX_HOME:
      // thread/resume answers -32600 "no rollout found for thread id <id>"
      // with and without excludeTurns alike. src/bridge/handler.ts marks the
      // record fresh-start only when the error carries BOTH substrings below.
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "go", resumeSessionId: APP_THREAD_ID });
      const doneOutcome = handle.done.then(() => "resolved", (err: Error) => err.message);
      const eventsPromise = collectEvents(handle.events);
      await new Promise<void>((res) => setImmediate(() => {
        fake.stdout.write(APP_INIT_RESPONSE + "\n");
        fake.stdout.write(JSON.stringify({
          id: 2,
          error: { code: -32600, message: `no rollout found for thread id ${APP_THREAD_ID}` },
        }) + "\n");
        res();
      }));
      await eventsPromise;
      const message = await doneOutcome;
      expect(message).toContain("thread/resume failed");
      expect(message).toContain("no rollout found");
      // Not mistaken for an excludeTurns rejection: no retry.
      const resumes = outboundRequests(fake).filter((r) => r.method === "thread/resume");
      expect(resumes.map((r) => r.params?.["excludeTurns"])).toEqual([true]);
    });

    it("any other thread/resume error still fails the turn — no retry", async () => {
      const fake = makeFakeCodexChild();
      __nextFakeCodexChild = fake;
      const { runCodex } = await import("./runner.js");
      const handle = runCodex({ prompt: "go", resumeSessionId: APP_THREAD_ID });
      const doneOutcome = handle.done.then(() => "resolved", (err: Error) => err.message);
      const eventsPromise = collectEvents(handle.events);
      await new Promise<void>((res) => setImmediate(() => {
        fake.stdout.write(APP_INIT_RESPONSE + "\n");
        fake.stdout.write(JSON.stringify({ id: 2, error: { code: -32600, message: "thread not found" } }) + "\n");
        res();
      }));
      await eventsPromise;
      expect(await doneOutcome).toContain("thread/resume failed: thread not found");
      expect(outboundRequests(fake).filter((r) => r.method === "thread/resume")).toHaveLength(1);
    });
  });

  it("done resolves even when child exits with code 1 (killed path)", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "test" });

    // Kill immediately
    handle.kill();

    // Simulate process responding to kill signal
    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.end();
      fake.child.emit("close", 1);
      res();
    }));

    // Drain events
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for await (const _ev of handle.events) { /* drain */ }

    // done should resolve (killed → resolve, not reject)
    const result = await handle.done;
    expect(result.exitCode).toBe(1);
  });

  it("BL-9: child exits with non-zero code but no 'close' — done rejects within 5s fallback", async () => {
    vi.useFakeTimers();

    const fake = makeFakeCodexChild({
      initialLines: [FIXTURE_THREAD_STARTED],
    });
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "test", timeoutMs: 60_000 });

    // Drain events in background
    const eventsLoopDone = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ev of handle.events) { /* drain */ }
    })();

    let doneSettled = false;
    let doneError: Error | undefined;
    const doneProm = handle.done
      .then(() => { doneSettled = true; })
      .catch((err: Error) => { doneSettled = true; doneError = err; });

    // Simulate crash: exit code 3, stdout never closes
    fake.triggerExit(3);

    await vi.advanceTimersByTimeAsync(100);
    expect(doneSettled).toBe(false);

    // Advance past EXIT_TO_CLOSE_GRACE_MS (5000ms)
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await eventsLoopDone;
    await doneProm;

    expect(doneSettled).toBe(true);
    // exit code 3, not via kill → should reject
    expect(doneError).toBeDefined();
    expect(doneError!.message).toMatch(/codex exited with code 3/);

    vi.useRealTimers();
  }, 15_000);

  it("BL-9: timeout fires → child is killed and done resolves after total-timeout fallback", async () => {
    vi.useFakeTimers();

    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    // Short timeout to keep test fast
    const handle = runCodex({ prompt: "test", timeoutMs: 1_000 });

    const eventsLoopDone = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ev of handle.events) { /* drain */ }
    })();

    let doneSettled = false;
    const doneProm = handle.done
      .then(() => { doneSettled = true; return undefined; })
      .catch(() => { doneSettled = true; return undefined; });

    await vi.advanceTimersByTimeAsync(100);
    expect(doneSettled).toBe(false);
    expect(fake.child.killed).toBe(false);

    // Stage 1: timeoutMs fires → doKill()
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.child.killed).toBe(true);

    // Child is silent (zombie) — Stage 2 fires after SIGKILL_GRACE_MS(5s)+2s slack
    await vi.advanceTimersByTimeAsync(7_000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await eventsLoopDone;
    await doneProm;

    expect(doneSettled).toBe(true);

    vi.useRealTimers();
  }, 20_000);

  it("bug scenario: child exits but stdout stays open — done resolves after 5s fallback", async () => {
    vi.useFakeTimers();

    const fake = makeFakeCodexChild({
      initialLines: [
        APP_INIT_RESPONSE,
        APP_THREAD_RESPONSE,
        APP_TURN_RESPONSE,
      ],
    });
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "test", timeoutMs: 60_000 });

    let eventsLoopResolved = false;
    const eventsLoopDone = (async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ev of handle.events) { /* drain */ }
      eventsLoopResolved = true;
    })();

    let doneResolved = false;
    const doneProm = handle.done.then((r) => {
      doneResolved = true;
      return r;
    });

    // Trigger exit WITHOUT closing stdout — grandchild bug scenario
    fake.triggerExit(0);

    // Before the 5s fallback: both must be blocked
    await vi.advanceTimersByTimeAsync(100);
    expect(eventsLoopResolved).toBe(false);
    expect(doneResolved).toBe(false);

    // Advance past EXIT_TO_CLOSE_GRACE_MS = 5000ms
    await vi.advanceTimersByTimeAsync(5_000);

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await eventsLoopDone;
    const result = await doneProm;

    expect(eventsLoopResolved).toBe(true);
    expect(doneResolved).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe(APP_THREAD_ID);

    vi.useRealTimers();
  }, 15_000);
});

describe("CodexAppServerLineParser + runCodex — turn/completed failure & interruption", () => {
  async function collectAll<T>(iter: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const item of iter) out.push(item);
    return out;
  }

  it("classifies turn/completed status failed/error/interrupted and formats structured TurnError", async () => {
    const { CodexAppServerLineParser, classifyCodexTurnCompletion, formatCodexTurnError } =
      await import("./runner.js");

    expect(
      formatCodexTurnError({
        message: "Selected model is at capacity. Please try a different model.",
        codexErrorInfo: "serverOverloaded",
        additionalDetails: null,
      }),
    ).toBe("[serverOverloaded] Selected model is at capacity. Please try a different model.");

    expect(
      formatCodexTurnError({
        message: "Upstream connection failed",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
        additionalDetails: "gateway reset",
      }),
    ).toBe("[httpConnectionFailed (HTTP 503)] Upstream connection failed gateway reset");

    expect(
      classifyCodexTurnCompletion({
        method: "turn/completed",
        params: {
          threadId: APP_THREAD_ID,
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message: "Selected model is at capacity.",
              codexErrorInfo: "serverOverloaded",
            },
          },
        },
      }),
    ).toEqual({
      outcome: "failed",
      errorMessage: "[serverOverloaded] Selected model is at capacity.",
    });

    // Preceding non-retryable error notification feeds turn/completed when turn.error is null
    const parser = new CodexAppServerLineParser();
    const errEvs = [
      ...parser.parseMessage({
        method: "error",
        params: {
          threadId: APP_THREAD_ID,
          turnId: "turn-1",
          willRetry: false,
          error: {
            message: "Context length exceeded",
            codexErrorInfo: "contextWindowExceeded",
          },
        },
      }),
    ];
    expect(errEvs).toEqual([{ type: "raw", raw: expect.any(Object) }]);

    const doneEvs = [
      ...parser.parseMessage({
        method: "turn/completed",
        params: {
          threadId: APP_THREAD_ID,
          turn: { id: "turn-1", items: [], status: "error", error: null },
        },
      }),
    ];
    expect(doneEvs).toEqual([
      expect.objectContaining({ type: "result", stopReason: "failed" }),
    ]);
    expect(parser.lastTurnCompletion).toEqual({
      outcome: "failed",
      errorMessage: "[contextWindowExceeded] Context length exceeded",
    });

    // Transient willRetry=true error must NOT poison a subsequent completed turn
    const retryParser = new CodexAppServerLineParser();
    [...retryParser.parseMessage({
      method: "error",
      params: {
        threadId: APP_THREAD_ID,
        turnId: "turn-2",
        willRetry: true,
        error: { message: "transient blip", codexErrorInfo: "serverOverloaded" },
      },
    })];
    const okEvs = [
      ...retryParser.parseMessage({
        method: "turn/completed",
        params: {
          threadId: APP_THREAD_ID,
          turn: { id: "turn-2", items: [], status: "completed", error: null },
        },
      }),
    ];
    expect(okEvs).toEqual([
      expect.objectContaining({ type: "result", stopReason: "end_turn" }),
    ]);
    expect(retryParser.lastTurnCompletion).toEqual({ outcome: "completed" });
  });

  it("runCodex rejects handle.done when turn/completed reports status=failed", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "trigger capacity failure" });
    const doneErrPromise = handle.done.then(
      () => undefined,
      (err: Error) => err,
    );
    const eventsPromise = collectAll(handle.events);

    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: APP_THREAD_ID,
            turn: {
              id: "turn-1",
              items: [],
              status: "failed",
              error: {
                message: "Selected model is at capacity. Please try a different model.",
                codexErrorInfo: "serverOverloaded",
              },
            },
          },
        }) + "\n",
      );
      res();
    }));

    const events = await eventsPromise;
    const err = await doneErrPromise;
    expect(events.find((e) => e.type === "result")).toMatchObject({
      type: "result",
      stopReason: "failed",
    });
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("serverOverloaded");
    expect(err?.message).toContain("Selected model is at capacity");
  });

  it("runCodex resolves interrupted=true when turn/completed reports status=interrupted without error", async () => {
    const fake = makeFakeCodexChild();
    __nextFakeCodexChild = fake;

    const { runCodex } = await import("./runner.js");
    const handle = runCodex({ prompt: "interrupted turn" });
    const eventsPromise = collectAll(handle.events);

    await new Promise<void>((res) => setImmediate(() => {
      fake.stdout.write(APP_INIT_RESPONSE + "\n");
      fake.stdout.write(APP_THREAD_RESPONSE + "\n");
      fake.stdout.write(APP_TURN_RESPONSE + "\n");
      fake.stdout.write(
        JSON.stringify({
          method: "turn/completed",
          params: {
            threadId: APP_THREAD_ID,
            turn: { id: "turn-1", items: [], status: "interrupted", error: null },
          },
        }) + "\n",
      );
      res();
    }));

    const events = await eventsPromise;
    const result = await handle.done;
    expect(events.find((e) => e.type === "result")).toMatchObject({
      type: "result",
      stopReason: "interrupted",
    });
    expect(result).toMatchObject({
      exitCode: 1,
      interrupted: true,
      sessionId: APP_THREAD_ID,
    });
  });
});
