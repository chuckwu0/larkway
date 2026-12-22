/**
 * src/bridge/effortCommand.ts
 *
 * Thread-level `/effort` command parser, multi-backend level validator, and
 * Feishu user-facing receipt / card-hint formatters.
 *
 * Semantics (thread-locking model):
 *   - `/effort`                   → out-of-band read-only status query (0 token)
 *   - `/effort <level>`           → out-of-band lock for this thread (0 token,
 *                                   does not interrupt an in-flight turn)
 *   - `/effort <level> <prompt>`  → locks this thread to `<level>`, strips the
 *                                   prefix, and runs this turn immediately
 *   - `/effort default|reset`     → clears thread override (0 token if bare;
 *                                   runs at Bot default if followed by prompt)
 *   - invalid / unsupported level → out-of-band error reply (0 token, never
 *                                   mutates existing override or spawns agent)
 */

import { extractText, parseMessage } from "../lark/message.js";
import type { LarkMessageEvent } from "../lark/transport.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Optional per-bot YAML gate (`effort_override:` in bots/*.yaml). */
export interface EffortOverridePolicy {
  /** Set `false` to disable `/effort` switching on this bot. Defaults to `true`. */
  enabled?: boolean;
  /** Optional allowlist restricting which canonical levels users may select. */
  allowed_levels?: string[];
  /** When `true`, `xhigh` / `max` are restricted to `bot.owner_open_id`. */
  xhigh_owner_only?: boolean;
}

export type ParsedEffortCommand =
  | { kind: "query" }
  | { kind: "reset"; rawArg: string; prompt: string }
  | { kind: "set"; rawArg: string; prompt: string };

export interface BackendEffortSpec {
  backend: string;
  model?: string;
  /** True when the configured model has a fixed reasoning depth (e.g. Orchestrator). */
  fixed: boolean;
  fixedReason?: string;
  /** Canonical selectable levels in ascending order. */
  levels: readonly string[];
  /** Friendly lowercase alias → canonical level map. */
  aliases: Readonly<Record<string, string>>;
}

export type ResolveEffortResult =
  | { ok: true; kind: "query"; spec: BackendEffortSpec; allowedLevels: readonly string[]; enabled: boolean }
  | { ok: true; kind: "reset"; prompt: string; spec: BackendEffortSpec }
  | {
      ok: true;
      kind: "set";
      level: string;
      rawArg: string;
      aliasedFrom?: string;
      prompt: string;
      spec: BackendEffortSpec;
    }
  | {
      ok: false;
      code: "disabled" | "fixed_model" | "invalid_level" | "not_allowed" | "owner_only";
      message: string;
      spec: BackendEffortSpec;
    };

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const EFFORT_COMMAND_RE = /^\/effort(?:\s+([\s\S]*))?$/i;

/**
 * Parse a normalized message text (already stripped of `@_user_N` mentions)
 * into a `/effort` command, or `null` if the message is not a `/effort` command.
 *
 * Requires `/effort` at the start followed by end-of-string or whitespace, so
 * words like `/effortless` or mid-sentence mentions of `/effort xhigh` are
 * never mis-intercepted.
 */
export function parseEffortCommandText(text: string): ParsedEffortCommand | null {
  const trimmed = text.trim();
  const match = EFFORT_COMMAND_RE.exec(trimmed);
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  if (!rest) return { kind: "query" };

  const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  if (!tokenMatch) return { kind: "query" };

  const rawArg = tokenMatch[1]!;
  const argLower = rawArg.toLowerCase();
  const prompt = (tokenMatch[2] ?? "").trim();

  if (argLower === "default" || argLower === "reset") {
    return { kind: "reset", rawArg, prompt };
  }
  return { kind: "set", rawArg, prompt };
}

/** Parse `/effort ...` from a raw Feishu inbound event. */
export function parseEffortCommand(event: LarkMessageEvent): ParsedEffortCommand | null {
  return parseEffortCommandText(extractText(event));
}

/** Fast predicate used by steering and coalescing guards. */
export function isEffortCommand(event: LarkMessageEvent): boolean {
  return parseEffortCommand(event) !== null;
}

/**
 * Whether a `/effort <arg> ...` command carries task payload (inline prompt
 * text or attached media/files) and should therefore run immediately as a turn
 * after locking/resetting the thread effort.
 */
export function hasEffortInlinePayload(cmd: ParsedEffortCommand, event: LarkMessageEvent): boolean {
  if (cmd.kind === "query") return false;
  if (cmd.prompt.length > 0) return true;
  try {
    return parseMessage(event).attachments.length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Multi-backend capability matrix & alias normalization
// ---------------------------------------------------------------------------

export function resolveBackendEffortSpec(backend?: string, model?: string): BackendEffortSpec {
  const b = (backend ?? "claude").toLowerCase();
  const m = (model ?? "").toLowerCase();

  if (b === "antigravity") {
    if (m.includes("orchestrator")) {
      return {
        backend: "antigravity",
        model,
        fixed: true,
        fixedReason: "当前模型为固定思考深度，不支持调整 effort 档位。",
        levels: [],
        aliases: {},
      };
    }
    if (m.includes("carbon")) {
      return {
        backend: "antigravity",
        model,
        fixed: false,
        levels: ["low", "medium", "high"],
        aliases: {},
      };
    }
    if (m.includes("neon") || m.includes("helium") || m.includes("hydrogen")) {
      return {
        backend: "antigravity",
        model,
        fixed: false,
        levels: ["low", "medium", "high", "xhigh"],
        aliases: {
          extra: "xhigh",
          "extra-high": "xhigh",
          extra_high: "xhigh",
        },
      };
    }
    return {
      backend: "antigravity",
      model,
      fixed: false,
      levels: ["low", "medium", "high", "xhigh", "max"],
      aliases: {
        extra: "xhigh",
        "extra-high": "xhigh",
        extra_high: "xhigh",
      },
    };
  }

  if (b === "codex") {
    return {
      backend: "codex",
      model,
      fixed: false,
      levels: ["low", "medium", "high", "xhigh"],
      aliases: {
        max: "xhigh",
        extra: "xhigh",
        "extra-high": "xhigh",
        extra_high: "xhigh",
        light: "low",
      },
    };
  }

  if (b === "claude") {
    return {
      backend: "claude",
      model,
      fixed: false,
      levels: ["low", "medium", "high", "max"],
      aliases: {
        xhigh: "max",
        extra: "max",
        "extra-high": "max",
        extra_high: "max",
      },
    };
  }

  if (b === "pi") {
    return {
      backend: "pi",
      model,
      fixed: false,
      levels: ["low", "medium", "high", "xhigh", "max"],
      aliases: {
        extra: "xhigh",
        "extra-high": "xhigh",
        extra_high: "xhigh",
      },
    };
  }

  return {
    backend: b,
    model,
    fixed: false,
    levels: ["low", "medium", "high", "max"],
    aliases: {},
  };
}

/**
 * Normalize a configured or user-supplied effort string to its canonical value
 * for the given backend/model (e.g., Codex `"max"` → `"xhigh"`).
 */
export function normalizeEffortForBackend(
  effort: string | undefined,
  backend?: string,
  model?: string,
): string | undefined {
  if (!effort) return undefined;
  const lower = effort.trim().toLowerCase();
  if (!lower) return undefined;
  const spec = resolveBackendEffortSpec(backend, model);
  return spec.aliases[lower] ?? lower;
}

export function effectiveAllowedLevels(
  spec: BackendEffortSpec,
  policy?: EffortOverridePolicy,
): readonly string[] {
  if (spec.fixed) return [];
  const configured = policy?.allowed_levels;
  if (!configured || configured.length === 0) return spec.levels;
  const normalizedSet = new Set(
    configured
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
      .map((item) => spec.aliases[item] ?? item),
  );
  return spec.levels.filter((level) => normalizedSet.has(level));
}

// ---------------------------------------------------------------------------
// Command resolution & policy validation
// ---------------------------------------------------------------------------

export function resolveEffortCommand(
  cmd: ParsedEffortCommand,
  opts: {
    backend?: string;
    model?: string;
    policy?: EffortOverridePolicy;
    senderOpenId?: string;
    ownerOpenId?: string;
  },
): ResolveEffortResult {
  const spec = resolveBackendEffortSpec(opts.backend, opts.model);
  const enabled = opts.policy?.enabled !== false;
  const allowedLevels = effectiveAllowedLevels(spec, opts.policy);
  const modelLabel = opts.model ? `当前模型 ${opts.model}` : `当前底座 ${spec.backend}`;

  if (cmd.kind === "query") {
    return { ok: true, kind: "query", spec, allowedLevels, enabled };
  }

  if (!enabled) {
    return {
      ok: false,
      code: "disabled",
      message: "⚠️ 当前 Bot 未开启 /effort 思考深度切换。",
      spec,
    };
  }

  if (cmd.kind === "reset") {
    return { ok: true, kind: "reset", prompt: cmd.prompt, spec };
  }

  if (spec.fixed) {
    return {
      ok: false,
      code: "fixed_model",
      message: `⚠️ ${modelLabel} 为固定思考深度，不支持调整 effort 档位。`,
      spec,
    };
  }

  const rawLower = cmd.rawArg.toLowerCase();
  const mapped = spec.aliases[rawLower] ?? rawLower;

  if (!spec.levels.includes(mapped)) {
    const avail = allowedLevels.length > 0 ? allowedLevels.join(" / ") : spec.levels.join(" / ");
    return {
      ok: false,
      code: "invalid_level",
      message: `⚠️ 不支持的思考深度 "${cmd.rawArg}"（${modelLabel} 可用：${avail}，恢复默认请发 /effort default）。`,
      spec,
    };
  }

  if (!allowedLevels.includes(mapped)) {
    const avail = allowedLevels.length > 0 ? allowedLevels.join(" / ") : "无";
    return {
      ok: false,
      code: "not_allowed",
      message: `⚠️ 当前 Bot 仅允许切换至：${avail}（不允许 "${mapped}"，恢复默认请发 /effort default）。`,
      spec,
    };
  }

  if (
    opts.policy?.xhigh_owner_only === true &&
    (mapped === "xhigh" || mapped === "max") &&
    opts.ownerOpenId &&
    opts.senderOpenId !== opts.ownerOpenId
  ) {
    return {
      ok: false,
      code: "owner_only",
      message: `⚠️ 档位 ${mapped} 仅限 Bot 维护者开启（其他可用档位：${allowedLevels.filter((l) => l !== "xhigh" && l !== "max").join(" / ") || "default"}）。`,
      spec,
    };
  }

  return {
    ok: true,
    kind: "set",
    level: mapped,
    rawArg: cmd.rawArg,
    ...(mapped !== rawLower ? { aliasedFrom: cmd.rawArg } : {}),
    prompt: cmd.prompt,
    spec,
  };
}

// ---------------------------------------------------------------------------
// User-facing reply & card hint formatters
// ---------------------------------------------------------------------------

export function formatEffortStatusReply(opts: {
  threadOverride?: string;
  defaultEffort?: string;
  model?: string;
  spec: BackendEffortSpec;
  allowedLevels: readonly string[];
  enabled: boolean;
  stickyP2p?: boolean;
}): string {
  const modelSuffix = opts.model ? ` · ${opts.model}` : ` · ${opts.spec.backend}`;
  const scopeLabel = opts.stickyP2p ? "当前单聊粘性会话" : "本话题";
  const lines: string[] = [];

  if (opts.threadOverride) {
    const defaultNote = opts.defaultEffort
      ? opts.threadOverride === opts.defaultEffort
        ? `与 Bot 默认一致`
        : `Bot 默认 ${opts.defaultEffort}`
      : "已覆盖默认";
    lines.push(`当前思考深度：${opts.threadOverride}（${scopeLabel}已锁定 · ${defaultNote}${modelSuffix}）`);
  } else if (opts.defaultEffort) {
    lines.push(`当前思考深度：${opts.defaultEffort}（跟随默认${modelSuffix}）`);
  } else {
    lines.push(`当前思考深度：默认（跟随底座默认配置${modelSuffix}）`);
  }

  if (!opts.enabled) {
    lines.push("当前 Bot 已关闭 /effort 档位切换。");
    return lines.join("\n");
  }

  if (opts.spec.fixed) {
    lines.push(opts.spec.fixedReason ?? "当前模型为固定思考深度，不支持调整。");
    return lines.join("\n");
  }

  if (opts.allowedLevels.length > 0) {
    lines.push(`可用档位：${opts.allowedLevels.join(" · ")}`);
  }

  const sampleLevel =
    opts.allowedLevels.includes("xhigh")
      ? "xhigh"
      : opts.allowedLevels.includes("max")
        ? "max"
        : opts.allowedLevels[opts.allowedLevels.length - 1] ?? "high";

  if (opts.threadOverride) {
    lines.push(`恢复默认：发 /effort default；也可发 /effort <档位> 切换其他档位`);
  } else {
    lines.push(
      `用法：发「/effort ${sampleLevel}」或「/effort ${sampleLevel} 你的问题」即可将${scopeLabel}锁定为 ${sampleLevel}；发「/effort default」恢复默认`,
    );
  }
  return lines.join("\n");
}

export function formatEffortSetReply(opts: {
  level: string;
  defaultEffort?: string;
  aliasedFrom?: string;
  inFlight: boolean;
  openedNewTopic: boolean;
  stickyP2p: boolean;
}): string {
  const aliasNote = opts.aliasedFrom ? `（已映射自 ${opts.aliasedFrom}）` : "";
  const defaultNote = opts.defaultEffort ? `（默认 ${opts.defaultEffort}）` : "";

  if (opts.openedNewTopic) {
    return (
      `✅ 已在此话题锁定思考深度为 ${opts.level}${aliasNote}${defaultNote}，请直接在本话题发需求；` +
      `也可在群主区直接「@我 /effort ${opts.level} 你的问题」一步开启并锁定。用完发 /effort default 恢复。`
    );
  }

  const scopeLabel = opts.stickyP2p ? "当前单聊粘性会话" : "本话题";
  if (opts.inFlight) {
    const runningNote = opts.defaultEffort ? `当前执行中的轮次仍按原档位完成` : `当前执行中的轮次不受影响`;
    return `✅ ${scopeLabel}思考深度已设为 ${opts.level}${aliasNote}（${runningNote}，下一轮起生效）。用完发 /effort default 恢复。`;
  }
  return `✅ ${scopeLabel}思考深度已锁定为 ${opts.level}${aliasNote}${defaultNote}，下一条消息起生效。用完发 /effort default 恢复。`;
}

export function formatEffortResetReply(opts: {
  defaultEffort?: string;
  hadOverride: boolean;
  inFlight: boolean;
  stickyP2p: boolean;
}): string {
  const defaultLabel = opts.defaultEffort ? `（${opts.defaultEffort}）` : "";
  const scopeLabel = opts.stickyP2p ? "当前单聊粘性会话" : "本话题";
  if (!opts.hadOverride) {
    return `ℹ️ ${scopeLabel}当前已跟随 Bot 默认思考深度${defaultLabel}，无需重置。`;
  }
  if (opts.inFlight) {
    return `✅ ${scopeLabel}已恢复跟随 Bot 默认思考深度${defaultLabel}（当前执行中的轮次不受影响，下一轮起生效）。`;
  }
  return `✅ ${scopeLabel}已恢复跟随 Bot 默认思考深度${defaultLabel}。`;
}

/**
 * In-progress CardKit status-line suffix appended ONLY when this turn runs at
 * a non-default effort (returns `""` at default so default turns stay zero-noise).
 */
export function formatEffortProgressSuffix(effectiveEffort: string): string {
  return ` · ⚡ 思考深度: ${effectiveEffort}（话题锁定）`;
}

/**
 * Single light hint line appended to the finalized card tail ONLY when this
 * turn ran at a non-default effort.
 */
export function formatEffortFinalTailLine(
  effectiveEffort: string,
  defaultEffort?: string,
): string {
  const defaultSuffix = defaultEffort ? ` ${defaultEffort}` : "";
  return `⚡ 当前话题已锁定 ${effectiveEffort} · 发 /effort default 恢复默认${defaultSuffix}`;
}
