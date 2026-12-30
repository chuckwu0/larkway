/**
 * src/bridge/agyModeCommand.ts
 *
 * Antigravity (`agy`) native `/swarm` and `/goal` slash-command support for
 * Feishu threads, composable in any order with each other and `/effort <level>`.
 *
 * Key design guarantees (empirically verified against `agy 1.6.x` stream-json):
 *   1. Leading-only recognition: only messages that explicitly START with
 *      `/swarm` and/or `/goal` (optionally paired with leading `/effort <level>`)
 *      activate native `agy` slash-command expansion. Ordinary turns pass
 *      `--disable-slash-commands` to `agy` so mentioning `/goal` mid-sentence
 *      never accidentally activates the goal stop hook while workspace/global
 *      `SKILL.md` discovery remains fully intact.
 *   2. Byte-0 hoisting: Larkway wraps user messages after `<thread-context>`
 *      and `<state-contract>`, which hides `/swarm` from `agy`'s prefix
 *      matcher. Hoisting `/swarm <task>`, `/goal <task>`, or `/swarm /goal <task>`
 *      (always placing `/swarm` at byte 0 when both are combined) lets `agy`
 *      natively expand both `native_swarm` and goal mode while keeping all
 *      Larkway context blocks intact underneath.
 *   3. Feishu headless loop contract: instructs the Swarm coordinator to stay
 *      in-turn via `swarm_wait` + `read_board` until workers and verifier finish
 *      and to publish milestone updates through `card_progress` rather than
 *      printing terminal-only `/swarm board` or `open_board` instructions.
 *   4. Output sanitization: strips internal `<!-- GOAL_COMPLETE -->` /
 *      `<!-- GOAL_CANCELLED -->` markers so Feishu cards stay clean.
 *   5. Low-profile UX: open by default, unadvertised on ordinary turns and
 *      ordinary `/effort` queries (transparent to general users).
 */

import { extractText, parseMessage } from "../lark/message.js";
import type { LarkMessageEvent } from "../lark/transport.js";
import {
  formatEffortProgressSuffix,
  type ParsedEffortCommand,
} from "./effortCommand.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AgyMode = "swarm" | "goal" | "swarm+goal";

/** Optional per-bot YAML gate (`agy_commands:` in bots/*.yaml). */
export interface AgyCommandsPolicy {
  /** Set `false` to disable `/swarm` and `/goal` on this bot. Defaults to `true`. */
  enabled?: boolean;
  /** When `true`, `/swarm` is restricted to `bot.owner_open_id`. Defaults to `false`. */
  swarm_owner_only?: boolean;
  /** When `true`, `/goal` is restricted to `bot.owner_open_id`. Defaults to `false`. */
  goal_owner_only?: boolean;
}

export interface ParsedLeadingCommands {
  effortCmd: ParsedEffortCommand | null;
  agyMode: AgyMode | null;
  prompt: string;
}

export type ResolveAgyModeResult =
  | { ok: true; mode: AgyMode }
  | {
      ok: false;
      code: "unsupported_backend" | "disabled" | "owner_only" | "empty_task";
      message: string;
    };

// ---------------------------------------------------------------------------
// Unified leading command-chain parser (/effort + /swarm + /goal in any order)
// ---------------------------------------------------------------------------

const LEADING_EFFORT_RE = /^\/effort(?:\s+([\s\S]*))?$/i;
const LEADING_AGY_MODE_RE = /^\/(swarm|goal)(?:(?:\s+([\s\S]*))|$)/i;

/**
 * Parse leading bridge slash commands from normalized message text.
 * Supports single commands and any ordering of `/effort <arg>`, `/swarm`, and `/goal`:
 *   - `/effort` | `/effort <arg>` | `/effort <arg> <prompt>`
 *   - `/swarm <task>` | `/goal <objective>`
 *   - `/swarm /goal <task>` | `/goal /swarm <task>`
 *   - `/effort <arg> /swarm /goal <task>` (and all other permutations)
 *
 * Strictly ignores mid-sentence mentions (`介绍一下 /goal 和 /swarm`) and
 * longer identifiers (`/swarms`, `/goals`, `/effortless`).
 */
export function parseLeadingCommandsText(text: string): ParsedLeadingCommands {
  let rest = text.trim();
  let effortCmd: ParsedEffortCommand | null = null;
  let hasSwarm = false;
  let hasGoal = false;

  for (let step = 0; step < 4; step += 1) {
    if (!rest.startsWith("/")) break;

    if (!effortCmd) {
      const effMatch = LEADING_EFFORT_RE.exec(rest);
      if (effMatch) {
        const afterEffort = (effMatch[1] ?? "").trim();
        if (!afterEffort) {
          effortCmd = { kind: "query" };
          rest = "";
          break;
        }
        const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(afterEffort);
        if (!tokenMatch) {
          effortCmd = { kind: "query" };
          rest = "";
          break;
        }
        const rawArg = tokenMatch[1]!;
        const argLower = rawArg.toLowerCase();
        const afterArg = (tokenMatch[2] ?? "").trim();
        effortCmd =
          argLower === "default" || argLower === "reset"
            ? { kind: "reset", rawArg, prompt: afterArg }
            : { kind: "set", rawArg, prompt: afterArg };
        rest = afterArg;
        continue;
      }
    }

    const modeMatch = LEADING_AGY_MODE_RE.exec(rest);
    if (modeMatch) {
      const matched = modeMatch[1]!.toLowerCase();
      if (matched === "swarm") hasSwarm = true;
      else if (matched === "goal") hasGoal = true;
      rest = (modeMatch[2] ?? "").trim();
      continue;
    }

    break;
  }

  const agyMode: AgyMode | null =
    hasSwarm && hasGoal ? "swarm+goal" : hasSwarm ? "swarm" : hasGoal ? "goal" : null;

  // Sync stripped prompt back into effortCmd so callers reading effortCmd.prompt
  // never see already-consumed `/swarm` or `/goal` tokens.
  if (effortCmd && effortCmd.kind !== "query") {
    effortCmd = { ...effortCmd, prompt: rest };
  }

  return {
    effortCmd,
    agyMode,
    prompt: rest,
  };
}

export function parseLeadingCommands(event: LarkMessageEvent): ParsedLeadingCommands {
  return parseLeadingCommandsText(extractText(event));
}

/**
 * True when an inbound event carries any leading bridge slash command
 * (`/effort`, `/swarm`, `/goal`), used to prevent steering or coalescing.
 */
export function hasLeadingBridgeCommand(event: LarkMessageEvent): boolean {
  const parsed = parseLeadingCommands(event);
  return parsed.effortCmd !== null || parsed.agyMode !== null;
}

/** Whether the remaining message after command stripping carries real work payload. */
export function hasLeadingCommandPayload(
  parsed: ParsedLeadingCommands,
  event: LarkMessageEvent,
): boolean {
  if (parsed.prompt.length > 0) return true;
  try {
    return parseMessage(event).attachments.length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Policy & backend validation
// ---------------------------------------------------------------------------

function formatModeLabel(mode: AgyMode): string {
  return mode === "swarm+goal" ? "/swarm + /goal" : `/${mode}`;
}

export function resolveAgyModeCommand(
  parsed: ParsedLeadingCommands,
  opts: {
    backend?: string;
    policy?: AgyCommandsPolicy;
    senderOpenId?: string;
    ownerOpenId?: string;
    hasPayload: boolean;
  },
): ResolveAgyModeResult | null {
  if (!parsed.agyMode) return null;

  const mode = parsed.agyMode;
  const label = formatModeLabel(mode);
  const backend = (opts.backend ?? "claude").toLowerCase();

  if (backend !== "antigravity") {
    return {
      ok: false,
      code: "unsupported_backend",
      message: `⚠️ ${label} 仅支持 Antigravity（Gemini）底座，当前 Bot 运行在 ${backend} 底座。`,
    };
  }

  if (opts.policy?.enabled === false) {
    return {
      ok: false,
      code: "disabled",
      message: `⚠️ 当前 Bot 未开启 ${label} 指令。`,
    };
  }

  const includesSwarm = mode === "swarm" || mode === "swarm+goal";
  const includesGoal = mode === "goal" || mode === "swarm+goal";
  const blocked: string[] = [];
  if (opts.ownerOpenId && opts.senderOpenId !== opts.ownerOpenId) {
    if (includesSwarm && opts.policy?.swarm_owner_only === true) blocked.push("/swarm");
    if (includesGoal && opts.policy?.goal_owner_only === true) blocked.push("/goal");
  }
  if (blocked.length > 0) {
    return {
      ok: false,
      code: "owner_only",
      message: `⚠️ ${blocked.join(" / ")} 仅限 Bot 维护者使用。`,
    };
  }

  if (!opts.hasPayload) {
    const message =
      mode === "swarm+goal"
        ? "ℹ️ 用法：发「/swarm /goal <任务与验收标准>」启动多智能体持续协作模式。"
        : mode === "swarm"
          ? "ℹ️ 用法：发「/swarm <任务描述>」启动多智能体并行协作。"
          : "ℹ️ 用法：发「/goal <目标与验收标准>」进入持续推进模式。";
    return { ok: false, code: "empty_task", message };
  }

  return { ok: true, mode };
}

// ---------------------------------------------------------------------------
// Byte-0 prompt hoisting + Feishu headless loop contract
// ---------------------------------------------------------------------------

const FEISHU_SWARM_CONTRACT = [
  "<feishu-mode-contract>",
  "当前运行在飞书无头通道（无本地 Swarm UI、无 /swarm board 终端面板）。",
  "1. 不要输出 open_board 链接，也不要让用户运行 /swarm board。",
  "2. 派发 workers 后持续跟进直至全部 workers 通过 @coordinator 汇报 [done] 且 verifier 验收通过（首轮 swarm add 后可结束该子回合等待看板唤醒，后续子回合使用 swarm_wait 与 read_board 跟进）。",
  "3. 协作推进或等待 worker 期间，阶段进展一律写入 state.json 的 card_progress（message_id 填本轮入站 message_id）；不要在等待唤醒前的对话正文输出“已派发/正在等待/中间进度”等过渡句，待全部完成后再一次性输出完整清晰的最终交付结论。",
  "4. 仅在确实遇到必须由用户拍板的阻塞问题时，在飞书明确提问后结束本轮；用户后续回复会恢复同一会话继续协调。",
  "5. 开启 /swarm 不豁免当前 workspace 已约定的工程与协作门禁（如任务/工单登记、分支与评审规范），进入代码改造或交付收尾前仍须按 workspace 规则补齐。",
  "</feishu-mode-contract>",
].join("\n");

const FEISHU_GOAL_CONTRACT = [
  "<feishu-mode-contract>",
  "当前运行在飞书无头通道。请按目标与验收标准持续推进直至全部交付物经真实输出核验通过；期间有实质进展变化时通过 state.json 的 card_progress（message_id 填本轮入站 message_id）同步，不要在未达成目标前输出中间过渡正文，最终一次性输出完整清晰的交付结论。开启 /goal 不豁免当前 workspace 已约定的工程与协作门禁（如任务/工单登记、分支与评审规范）。",
  "</feishu-mode-contract>",
].join("\n");

const FEISHU_SWARM_GOAL_CONTRACT = [
  "<feishu-mode-contract>",
  "当前运行在飞书无头通道（无本地 Swarm UI、无 /swarm board 终端面板），并已同时开启 Swarm 多智能体协作与 Goal 持续验收模式。",
  "1. 不要输出 open_board 链接，也不要让用户运行 /swarm board。",
  "2. 派发 workers 后持续跟进（首轮 swarm add 后可结束该子回合等待看板唤醒，后续子回合使用 swarm_wait 与 read_board 跟进），结合 Goal 审计要求核对每项交付物的真实输出与验证证据，直至全部 workers 完成（[done]）且 verifier 验收全部通过。",
  "3. 协作、等待与自检推进期间，阶段进展一律写入 state.json 的 card_progress（message_id 填本轮入站 message_id）；不要在等待唤醒或自检延续前于对话正文输出“已派发/正在等待/中间总结”等过渡句，待全部验收通过后再一次性输出完整清晰的最终交付结论。",
  "4. 仅在确实遇到必须由用户拍板的阻塞问题时，在飞书明确提问后再暂停等待用户回复。",
  "5. 开启 /swarm / /goal 不豁免当前 workspace 已约定的工程与协作门禁（如任务/工单登记、分支与评审规范），进入代码改造或交付收尾前仍须按 workspace 规则补齐。",
  "</feishu-mode-contract>",
].join("\n");

/**
 * Place `/swarm <task>`, `/goal <task>`, or `/swarm /goal <task>` at byte 0 of
 * the prompt sent to `agy` so native Antigravity slash-command expansion
 * activates cleanly (with `/swarm` ALWAYS at byte 0 when both are combined)
 * while retaining all Larkway context/contract blocks underneath.
 */
export function hoistAgyModePrompt(
  mode: AgyMode,
  taskText: string,
  renderedPrompt: string,
): string {
  const headline = taskText.trim() || "请处理本轮附带的文件或图片任务";
  const prefix = mode === "swarm+goal" ? "/swarm /goal" : `/${mode}`;
  const contract =
    mode === "swarm+goal"
      ? FEISHU_SWARM_GOAL_CONTRACT
      : mode === "swarm"
        ? FEISHU_SWARM_CONTRACT
        : FEISHU_GOAL_CONTRACT;
  return `${prefix} ${headline}\n\n${contract}\n\n${renderedPrompt}`;
}

// ---------------------------------------------------------------------------
// Output sanitization & CardKit light hints
// ---------------------------------------------------------------------------

const GOAL_CONTROL_MARKER_RE = /\s*<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->\s*/gi;

const PROVISIONAL_WAIT_PARA_MAX_CHARS = 280;
const MIN_SUBSTANTIVE_REMAINDER_CHARS = 40;
const PROVISIONAL_WAIT_PATTERNS: readonly RegExp[] = [
  /^(?:正在等待|正等待|等待.{0,36}(?:返回|完成|结果|结束|汇报|汇总|执行))/,
  /^正在并行.{0,220}(?:待.{0,40}完成后继续|正在等待|正等待|汇总完成后|调研汇总|结果返回)/,
  /^已(?:从|拿到|完成|启动|发起|触发|派发).{0,220}(?:正在等待|正等待|等待.{0,36}(?:返回|完成|结果|汇总)|待.{0,36}完成后继续)/,
  /(?:正在等待|正等待).{0,48}(?:返回|完成|结果|结束|汇总)[。！!.…]?$/,
  /^(?:waiting\s+for\b|awaiting\b|standing\s+by\b)/i,
  /waiting\s+for\s+.{0,60}\s+to\s+(?:finish|complete|return|respond)\.?$/i,
];

function isProvisionalWaitParagraph(para: string): boolean {
  const trimmed = para.trim();
  if (!trimmed || trimmed.length > PROVISIONAL_WAIT_PARA_MAX_CHARS) return false;
  if (/^(?:#{1,6}\s|```|\||[-*+]\s|\d+\.\s|>)/.test(trimmed)) return false;
  return PROVISIONAL_WAIT_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Defensive fallback when Antigravity CLI concatenates mid-turn subagent-wait
 * status lines ahead of the final deliverable in `result.response` and step
 * boundaries were not observed on stdout or `transcript.jsonl`.
 *
 * Strips ONLY short leading provisional-wait lines/paragraphs when substantial
 * non-empty final content follows (`>= 80` chars), never touching single-turn
 * answers or real conclusions.
 */
export function stripLeadingProvisionalWaitParagraphs(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return normalized;

  const lines = normalized.split("\n");
  let idx = 0;
  let strippedAny = false;

  while (idx < lines.length) {
    const line = lines[idx]!.trim();
    if (!line) {
      if (!strippedAny) break;
      idx += 1;
      continue;
    }
    if (!isProvisionalWaitParagraph(line)) break;
    const remainder = lines.slice(idx + 1).join("\n").trim();
    if (remainder.length < MIN_SUBSTANTIVE_REMAINDER_CHARS) break;
    strippedAny = true;
    idx += 1;
  }

  return strippedAny ? lines.slice(idx).join("\n").trim() : text.trim();
}

/**
 * Strip Antigravity internal goal-mode HTML comment sentinels and any leaked
 * leading mid-turn subagent-wait chatter so Feishu cards stay clean.
 */
export function sanitizeAntigravityControlMarkers(text: string): string {
  if (!text) return text;
  const withoutMarkers = text.includes("<!--")
    ? text
        .replace(GOAL_CONTROL_MARKER_RE, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : text;
  return stripLeadingProvisionalWaitParagraphs(withoutMarkers);
}

/**
 * Compose the in-progress CardKit status-line suffix from optional non-default
 * effort and optional `/swarm` / `/goal` / `/swarm + /goal` mode. Returns `""` on ordinary turns.
 */
export function buildTurnStatusSuffix(opts: {
  nonDefaultEffort?: string;
  agyMode?: AgyMode | null;
}): string {
  if (!opts.agyMode) {
    return opts.nonDefaultEffort ? formatEffortProgressSuffix(opts.nonDefaultEffort) : "";
  }
  const modeTag =
    opts.agyMode === "swarm+goal"
      ? "🐝 Swarm + 🎯 Goal 协作中"
      : opts.agyMode === "swarm"
        ? "🐝 Swarm 协作中"
        : "🎯 Goal 模式";
  if (opts.nonDefaultEffort) {
    return ` · 🧠 ${opts.nonDefaultEffort} · ${modeTag}`;
  }
  return ` · ${modeTag}`;
}

/** Single light hint line appended to finalized card tail for `/swarm` / `/goal` turns. */
export function formatAgyModeFinalTailLine(mode: AgyMode): string {
  if (mode === "swarm+goal") return "🐝 Swarm + 🎯 Goal 协作完成";
  return mode === "swarm" ? "🐝 Swarm 多智能体协作完成" : "🎯 Goal 模式已完成验收";
}
