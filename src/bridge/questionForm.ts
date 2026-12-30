/**
 * src/bridge/questionForm.ts
 *
 * Thin-channel multi-question confirmation form schema, CardKit 2.0 `form`
 * element builder, and deterministic submission formatter/validator for
 * `⏸ 等待确认` cards.
 *
 * Design constraints:
 *   - 100% pure (zero I/O, zero network, zero imports from `src/lark/` so
 *     `card.ts`, `cardkitSurface.ts`, `channelClient.ts`, `stateFile.ts`, and
 *     `handler.ts` can all share this module without cycles).
 *   - 100% additive: existing single-choice `choices` cards remain untouched
 *     when `questions` / `questionForm` is absent.
 *   - Bridge-opaque: never infers business workflows from prompts/options.
 *     Enforces only structural bounds, empty/required validation, open_id
 *     sanitization on operator-facing surfaces, and the explicit skip safety
 *     contract (skipped questions NEVER approve high-risk/irreversible actions).
 */

import { createHash } from "node:crypto";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/** Feishu Card JSON 2.0 `form` container `name`. */
export const QUESTION_FORM_NAME = "larkway_question_form";
/** Feishu Card JSON 2.0 submit button `name` inside the `form` container. */
export const QUESTION_FORM_SUBMIT_NAME = "larkway_question_form_submit";
/** Feishu Card JSON 2.0 `input` `name` for optional free-text notes. */
export const QUESTION_FORM_EXTRA_NOTE_FIELD = "extra_note";
/** Sentinel dropdown `value` when the operator explicitly chooses to skip a question. */
export const QUESTION_FORM_SKIP_VALUE = "__larkway_skip__";
/** Operator-facing label for the skip option in `select_static`. */
export const QUESTION_FORM_SKIP_LABEL = "跳过此题";
/** Default submit button label when `submit_label` is omitted. */
export const QUESTION_FORM_DEFAULT_SUBMIT_LABEL = "提交确认";
/** Default orange card header title for suspended confirmation form cards. */
export const QUESTION_FORM_DEFAULT_HEADER_TITLE = "⏸ 等待确认";
/** Callback `action.value.kind` tag identifying a multi-question form submission. */
export const QUESTION_FORM_CALLBACK_KIND = "question_form";
/** Explicit safety contract appended whenever one or more questions are skipped. */
export const QUESTION_FORM_SKIP_CONTRACT_LINE =
  "跳过约定：上述已跳过的问题允许你结合上下文自行判断处理；但「跳过」绝不构成对高风险或不可逆操作（如生产变更、删除数据、外发消息、权限扩张等）的批准——涉及此类操作仍须再次明确请用户确认。";

// ---------------------------------------------------------------------------
// Pure field naming & sanitization helpers
// ---------------------------------------------------------------------------

/**
 * Deterministic Feishu Card JSON 2.0 form field name (`q_<id>`) for a question.
 *
 * - ASCII `[A-Za-z0-9_-]+` IDs map predictably to `q_<id>` (hyphens normalized
 *   to underscores so the field name stays within `[A-Za-z0-9_]`).
 * - Non-ASCII / symbolic IDs incorporate a short SHA-256 suffix so distinct
 *   non-ASCII IDs (e.g. `"环境"` vs `"版本"`) never collide.
 */
export function questionFieldName(questionId: string): string {
  const trimmed = questionId.trim();
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return `q_${trimmed.replace(/-/g, "_")}`;
  }
  const ascii = trimmed
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 10);
  return ascii ? `q_${ascii}_${hash}` : `q_${hash}`;
}

/**
 * Strip leaked raw Feishu `open_id` mentions from operator-facing plain text /
 * markdown while preserving valid `<at id=ou_xxx></at>` tags and inline code
 * spans (mirrors `sanitizeOperatorMarkdown` in `src/lark/card.ts`).
 */
export function sanitizeQuestionDisplayText(text: string): string {
  if (!text) return text;
  return text
    .split(/(`[^`\n]+`)/g)
    .map((piece, idx) => {
      if (idx % 2 === 1) return piece;
      return piece
        .replace(/@([^\s@()（）[\]`<>]+)\s*[(（]ou_[A-Za-z0-9_-]{8,}[)）]/g, "@$1")
        .replace(/(^|[\s,;:，；：([{（【])@ou_[A-Za-z0-9_-]{8,}/g, "$1@相关成员");
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Zod schemas & TypeScript types
// ---------------------------------------------------------------------------

const optionalTrimmedString = (maxLen: number) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().min(1).max(maxLen).optional(),
  );

export const QuestionOptionSchema = z.object({
  label: z.string().trim().min(1).max(120),
  value: optionalTrimmedString(500),
  recommended: z.boolean().optional(),
});

export type QuestionOption = z.infer<typeof QuestionOptionSchema>;
export type QuestionOptionInput = z.input<typeof QuestionOptionSchema>;

export const QuestionItemSchema = z
  .object({
    id: z.string().trim().min(1).max(48),
    prompt: z.string().trim().min(1).max(300),
    options: z.array(QuestionOptionSchema).min(2).max(8),
    allow_skip: z.boolean().default(true),
  })
  .superRefine((item, ctx) => {
    const seenValues = new Set<string>();
    for (let i = 0; i < item.options.length; i += 1) {
      const opt = item.options[i]!;
      const effectiveValue = opt.value ?? opt.label;
      if (effectiveValue === QUESTION_FORM_SKIP_VALUE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["options", i, "value"],
          message: `option value "${QUESTION_FORM_SKIP_VALUE}" is reserved for skip`,
        });
      }
      if (seenValues.has(effectiveValue)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["options", i],
          message: `duplicate option value "${effectiveValue}" in question "${item.id}"`,
        });
      }
      seenValues.add(effectiveValue);
    }
  });

export type QuestionItem = z.infer<typeof QuestionItemSchema>;
export type QuestionItemInput = z.input<typeof QuestionItemSchema>;

export const QuestionItemsArraySchema = z
  .array(QuestionItemSchema)
  .min(1)
  .max(10)
  .superRefine((items, ctx) => {
    const seenIds = new Set<string>();
    const seenFields = new Set<string>();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (seenIds.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "id"],
          message: `duplicate question id "${item.id}"`,
        });
      }
      seenIds.add(item.id);
      const fieldName = questionFieldName(item.id);
      if (seenFields.has(fieldName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "id"],
          message: `question id "${item.id}" collides on form field name "${fieldName}"`,
        });
      }
      seenFields.add(fieldName);
    }
  });

export const QuestionFormSpecSchema = z.object({
  questions: QuestionItemsArraySchema,
  allow_note: z.boolean().default(true),
  submit_label: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().min(1).max(40).default(QUESTION_FORM_DEFAULT_SUBMIT_LABEL),
  ),
  /** Optional form-level intro prompt (e.g. sourced from `choice_prompt`). */
  prompt: optionalTrimmedString(1000),
});

export type QuestionFormSpec = z.infer<typeof QuestionFormSpecSchema>;
export type QuestionFormSpecInput = z.input<typeof QuestionFormSpecSchema>;

// ---------------------------------------------------------------------------
// Normalization & deterministic token
// ---------------------------------------------------------------------------

/**
 * Normalize a `QuestionFormSpecInput` into a fully-defaulted `QuestionFormSpec`.
 * Uses Zod defaults (`allow_skip: true`, `allow_note: true`, `submit_label: "提交确认"`).
 */
export function normalizeQuestionFormSpec(spec: QuestionFormSpecInput): QuestionFormSpec {
  return QuestionFormSpecSchema.parse(spec);
}

/**
 * Resolve optional `questionForm` / shorthand `questions` props passed to card
 * renderers into a normalized `QuestionFormSpec` (or `null` when absent/empty).
 * Never throws on empty arrays so callers can safely pass `questions: []`.
 */
export function resolveQuestionFormInput(
  questionForm?: QuestionFormSpecInput,
  questions?: readonly QuestionItemInput[],
  prompt?: string,
): QuestionFormSpec | null {
  if (questionForm && questionForm.questions.length > 0) {
    const merged: QuestionFormSpecInput = {
      ...questionForm,
      ...(prompt && !questionForm.prompt ? { prompt } : {}),
    };
    const parsed = QuestionFormSpecSchema.safeParse(merged);
    if (parsed.success) return parsed.data;
    return normalizeFallbackSpec(merged);
  }
  if (questions && questions.length > 0) {
    const input: QuestionFormSpecInput = {
      questions: [...questions],
      ...(prompt ? { prompt } : {}),
    };
    const parsed = QuestionFormSpecSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    return normalizeFallbackSpec(input);
  }
  return null;
}

/** Defensive default fill for programmatic callers that bypass schema parsing. */
function normalizeFallbackSpec(spec: QuestionFormSpecInput): QuestionFormSpec {
  return {
    questions: spec.questions.slice(0, 10).map((q) => ({
      id: q.id.trim(),
      prompt: q.prompt.trim(),
      options: q.options.slice(0, 8).map((opt) => ({
        label: opt.label.trim(),
        ...(typeof opt.value === "string" && opt.value.trim() ? { value: opt.value.trim() } : {}),
        ...(opt.recommended !== undefined ? { recommended: opt.recommended } : {}),
      })),
      allow_skip: q.allow_skip ?? true,
    })),
    allow_note: spec.allow_note ?? true,
    submit_label:
      typeof spec.submit_label === "string" && spec.submit_label.trim()
        ? spec.submit_label.trim()
        : QUESTION_FORM_DEFAULT_SUBMIT_LABEL,
    ...(typeof spec.prompt === "string" && spec.prompt.trim()
      ? { prompt: spec.prompt.trim() }
      : {}),
  };
}

/**
 * Compute a stable 24-hex-char version/token for a `QuestionFormSpec`, matching
 * the hashing contract of `decisionVersion` in `src/lark/decisionVersion.ts`.
 * Used for atomic single-submission guards in `decision.json`.
 */
export function questionFormToken(spec: QuestionFormSpecInput, prompt?: string): string {
  const parsed = QuestionFormSpecSchema.safeParse(spec);
  const normalized = parsed.success ? parsed.data : normalizeFallbackSpec(spec);
  const effectivePrompt = (prompt ?? normalized.prompt ?? "").trim();
  return createHash("sha256")
    .update(
      JSON.stringify([
        QUESTION_FORM_CALLBACK_KIND,
        effectivePrompt,
        normalized.allow_note,
        normalized.submit_label,
        normalized.questions,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

// ---------------------------------------------------------------------------
// CardKit 2.0 `form` container builder
// ---------------------------------------------------------------------------

export interface BuildQuestionFormElementOptions {
  spec: QuestionFormSpecInput;
  /** Optional form-level prompt (e.g. `choicePrompt`) folded into token calculation. */
  prompt?: string;
  /** Optional explicit token override; defaults to `questionFormToken(spec, prompt)`. */
  token?: string;
  /** Optional originating thread key embedded for cross-restart callback routing. */
  threadId?: string;
  /** Optional originating chat_type (`"p2p"` | `"group"`) for cross-restart callback routing. */
  chatType?: string;
  /** Optional CardKit 2.0 `element_id` (e.g. `"question_form"`). */
  elementId?: string;
  /** Optional sanitizer for operator-visible markdown/labels. */
  sanitizeText?: (text: string) => string;
}

function plainText(content: string): { tag: "plain_text"; content: string } {
  return { tag: "plain_text", content };
}

function formatOptionDisplayLabel(
  opt: QuestionOption,
  sanitize: (text: string) => string,
): string {
  const base = sanitize(opt.label).trim() || opt.label;
  if (!opt.recommended) return base;
  return base.includes("⭐") ? base : `${base} ⭐ 推荐`;
}

/**
 * Count total Card 2.0 elements contributed by a `QuestionFormSpec` (the outer
 * `form` container plus all inner markdown, `select_static`, `input`, and
 * `button` components).
 */
export function questionFormElementCount(spec: QuestionFormSpecInput): number {
  const parsed = QuestionFormSpecSchema.safeParse(spec);
  const normalized = parsed.success ? parsed.data : normalizeFallbackSpec(spec);
  // 1 (form container) + 2 per question (markdown + select_static) + optional input + 1 submit button
  return 1 + normalized.questions.length * 2 + (normalized.allow_note ? 1 : 0) + 1;
}

/**
 * Build a native Feishu Card JSON 2.0 `tag: "form"` container element.
 *
 * Per Feishu Card JSON 2.0 specification:
 * - Placed directly under `body.elements` (never nested inside another container).
 * - Every interactive child (`select_static`, `input`, `button`) has a unique `name`.
 * - Submit `button` uses `form_action_type: "submit"` and `behaviors: [{ type: "callback", value }]`
 *   so Feishu dispatches `card.action.trigger` carrying both `action.value`
 *   (`{ kind: "question_form", token, larkway_thread_id?, larkway_chat_type? }`)
 *   and `action.form_value` (keyed by `q_<id>` and `extra_note`).
 */
export function buildQuestionFormElement(
  opts: BuildQuestionFormElementOptions,
): Record<string, unknown> {
  const parsed = QuestionFormSpecSchema.safeParse(opts.spec);
  const normalized = parsed.success ? parsed.data : normalizeFallbackSpec(opts.spec);
  const sanitize = opts.sanitizeText ?? sanitizeQuestionDisplayText;
  const effectivePrompt = (opts.prompt ?? normalized.prompt ?? "").trim() || undefined;
  const token = opts.token ?? questionFormToken(normalized, effectivePrompt);
  const embedP2pChatType =
    opts.chatType === "p2p" &&
    !(typeof opts.threadId === "string" && opts.threadId.startsWith("p2p-"));

  const formElements: Record<string, unknown>[] = [];
  const multi = normalized.questions.length > 1;

  for (let i = 0; i < normalized.questions.length; i += 1) {
    const q = normalized.questions[i]!;
    const cleanPrompt = sanitize(q.prompt).trim() || q.prompt;
    formElements.push({
      tag: "markdown",
      content: multi ? `**${i + 1}. ${cleanPrompt}**` : `**${cleanPrompt}**`,
    });

    const selectOptions: Array<{
      text: { tag: "plain_text"; content: string };
      value: string;
    }> = q.options.map((opt) => ({
      text: plainText(formatOptionDisplayLabel(opt, sanitize)),
      value: opt.value ?? opt.label,
    }));

    if (q.allow_skip) {
      selectOptions.push({
        text: plainText(QUESTION_FORM_SKIP_LABEL),
        value: QUESTION_FORM_SKIP_VALUE,
      });
    }

    formElements.push({
      tag: "select_static",
      name: questionFieldName(q.id),
      required: !q.allow_skip,
      width: "fill",
      placeholder: plainText(q.allow_skip ? "请选择（可跳过）" : "请选择（必选）"),
      options: selectOptions,
    });
  }

  if (normalized.allow_note) {
    formElements.push({
      tag: "input",
      name: QUESTION_FORM_EXTRA_NOTE_FIELD,
      input_type: "multiline_text",
      rows: 2,
      auto_resize: true,
      max_rows: 4,
      max_length: 1000,
      width: "fill",
      required: false,
      placeholder: plainText("补充说明（可选）"),
    });
  }

  const cleanSubmitLabel =
    sanitize(normalized.submit_label).trim() || QUESTION_FORM_DEFAULT_SUBMIT_LABEL;

  const callbackValue: Record<string, unknown> = {
    kind: QUESTION_FORM_CALLBACK_KIND,
    token,
    ...(opts.threadId ? { larkway_thread_id: opts.threadId } : {}),
    ...(embedP2pChatType ? { larkway_chat_type: "p2p" } : {}),
  };

  formElements.push({
    tag: "button",
    name: QUESTION_FORM_SUBMIT_NAME,
    text: plainText(cleanSubmitLabel),
    type: "primary",
    form_action_type: "submit",
    behaviors: [
      {
        type: "callback",
        value: callbackValue,
      },
    ],
  });

  return {
    tag: "form",
    name: QUESTION_FORM_NAME,
    ...(opts.elementId ? { element_id: opts.elementId } : {}),
    direction: "vertical",
    vertical_spacing: "8px",
    elements: formElements,
  };
}

/**
 * Plain-text fallback list of questions used ONLY if an extreme card exceeds
 * Feishu's 30KB byte limit and must shed the form into continuation posts.
 */
export function formatQuestionFormFallbackText(spec: QuestionFormSpecInput): string {
  const parsed = QuestionFormSpecSchema.safeParse(spec);
  const normalized = parsed.success ? parsed.data : normalizeFallbackSpec(spec);
  const lines = ["待确认问题："];
  for (let i = 0; i < normalized.questions.length; i += 1) {
    const q = normalized.questions[i]!;
    const opts = q.options
      .map((o) => formatOptionDisplayLabel(o, sanitizeQuestionDisplayText))
      .join(" / ");
    lines.push(`${i + 1}. ${sanitizeQuestionDisplayText(q.prompt)}（选项：${opts}${q.allow_skip ? "；可跳过" : "；必选"}）`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Submission parsing, validation & deterministic formatting
// ---------------------------------------------------------------------------

export interface QuestionFormAnswerEntry {
  id: string;
  prompt: string;
  label: string;
  value: string;
  recommended?: boolean;
}

export interface QuestionFormSkippedEntry {
  id: string;
  prompt: string;
  /** `"explicit"` when user selected `"跳过此题"`, `"blank"` when left unset. */
  reason: "explicit" | "blank";
}

export type FormatQuestionFormSubmissionResult =
  | {
      ok: true;
      /** Clean, deterministic prompt sent back to the agent thread. */
      prompt: string;
      /** Concise markdown summary for updating/collapsing the submitted card. */
      summary: string;
      /** Plain-text confirmation summary (zero raw `**`/`_`) for Feishu post receipts. */
      plainSummary: string;
      answered: QuestionFormAnswerEntry[];
      skipped: QuestionFormSkippedEntry[];
      extraNote?: string;
    }
  | {
      ok: false;
      reason: "empty" | "missing_required" | "invalid_option";
      /** Helpful operator-facing toast/feedback string (does not burn a turn). */
      toast: string;
      missingIds?: string[];
      invalidIds?: string[];
    };

function readRawFieldString(
  formValue: Record<string, unknown> | null | undefined,
  primaryKey: string,
  fallbackKey?: string,
): string {
  if (!formValue || typeof formValue !== "object") return "";
  let raw: unknown = formValue[primaryKey];
  if (raw === undefined && fallbackKey && fallbackKey !== primaryKey) {
    raw = formValue[fallbackKey];
  }
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const nested = (raw as Record<string, unknown>)["value"];
    if (typeof nested === "string") return nested.trim();
  }
  return "";
}

/**
 * Format a concise operator-facing markdown summary suitable for collapsing or
 * patching the submitted Feishu confirmation card.
 */
export function formatQuestionFormSummary(opts: {
  questions: readonly QuestionItem[];
  answered: readonly QuestionFormAnswerEntry[];
  skipped: readonly QuestionFormSkippedEntry[];
  extraNote?: string;
}): string {
  const answeredById = new Map(opts.answered.map((a) => [a.id, a]));
  const skippedById = new Map(opts.skipped.map((s) => [s.id, s]));
  const lines: string[] = ["✅ **已提交确认**"];

  for (const q of opts.questions) {
    const cleanPrompt = sanitizeQuestionDisplayText(q.prompt);
    const ans = answeredById.get(q.id);
    if (ans) {
      const cleanLabel = sanitizeQuestionDisplayText(ans.label);
      lines.push(`- **${cleanPrompt}**：${cleanLabel}`);
      continue;
    }
    if (skippedById.has(q.id)) {
      lines.push(`- **${cleanPrompt}**：_已跳过_`);
    }
  }

  if (opts.extraNote) {
    const cleanNote = sanitizeQuestionDisplayText(opts.extraNote);
    if (cleanNote.includes("\n")) {
      const quoted = cleanNote
        .split("\n")
        .map((line) => `  > ${line}`)
        .join("\n");
      lines.push(`- **补充说明**：\n${quoted}`);
    } else {
      lines.push(`- **补充说明**：${cleanNote}`);
    }
  }

  return lines.join("\n");
}

/**
 * Format a clean plain-text confirmation receipt suitable for Feishu `post`
 * replies (`buildPostContent` emits `tag: "text"` with no markdown parsing, so
 * raw `**` / `_` would render literally).
 */
export function formatQuestionFormPlainSummary(opts: {
  questions: readonly QuestionItem[];
  answered: readonly QuestionFormAnswerEntry[];
  skipped: readonly QuestionFormSkippedEntry[];
  extraNote?: string;
}): string {
  const answeredById = new Map(opts.answered.map((a) => [a.id, a]));
  const skippedById = new Map(opts.skipped.map((s) => [s.id, s]));
  const lines: string[] = ["✅ 已提交确认"];

  for (const q of opts.questions) {
    const cleanPrompt = sanitizeQuestionDisplayText(q.prompt);
    const ans = answeredById.get(q.id);
    if (ans) {
      const cleanLabel = sanitizeQuestionDisplayText(ans.label);
      lines.push(`• ${cleanPrompt}：${cleanLabel}`);
      continue;
    }
    if (skippedById.has(q.id)) {
      lines.push(`• ${cleanPrompt}：已跳过`);
    }
  }

  if (opts.extraNote) {
    const cleanNote = sanitizeQuestionDisplayText(opts.extraNote)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" / ");
    if (cleanNote) {
      lines.push(`• 补充说明：${cleanNote}`);
    }
  }

  return lines.join("\n");
}

/**
 * Parse, validate, and format a Feishu CardKit 2.0 `form_value` callback payload
 * against its originating `QuestionFormSpec`.
 *
 * Validation rules:
 * - Rejects completely empty submissions (no option selected and no extra note)
 *   with a helpful toast string so accidental Submit clicks never burn a turn.
 * - Rejects missing or skipped answers for questions where `allow_skip: false`.
 * - Rejects unrecognized option values not declared in the question's options.
 * - Preserves deterministic ordering and appends the explicit skip safety
 *   contract whenever any question is skipped.
 */
export function formatQuestionFormSubmission(
  spec: QuestionFormSpecInput,
  formValue: Record<string, unknown> | null | undefined,
): FormatQuestionFormSubmissionResult {
  const parsed = QuestionFormSpecSchema.safeParse(spec);
  const normalized = parsed.success ? parsed.data : normalizeFallbackSpec(spec);

  const extraNote = normalized.allow_note
    ? readRawFieldString(formValue, QUESTION_FORM_EXTRA_NOTE_FIELD) || undefined
    : undefined;

  const answered: QuestionFormAnswerEntry[] = [];
  const skipped: QuestionFormSkippedEntry[] = [];
  const missingRequired: QuestionItem[] = [];
  const invalidOptionIds: string[] = [];
  let hadExplicitSelection = false;

  for (const q of normalized.questions) {
    const fieldName = questionFieldName(q.id);
    const rawVal = readRawFieldString(formValue, fieldName, q.id);

    if (!rawVal) {
      if (!q.allow_skip) {
        missingRequired.push(q);
      } else {
        skipped.push({ id: q.id, prompt: q.prompt, reason: "blank" });
      }
      continue;
    }

    // Match declared options first (so an option literally labeled "跳过此题"
    // would still resolve if ever declared; QUESTION_FORM_SKIP_VALUE is reserved).
    const matchedOption =
      rawVal !== QUESTION_FORM_SKIP_VALUE
        ? q.options.find((opt) => (opt.value ?? opt.label) === rawVal) ??
          q.options.find((opt) => opt.label === rawVal)
        : undefined;

    if (matchedOption) {
      hadExplicitSelection = true;
      answered.push({
        id: q.id,
        prompt: q.prompt,
        label: matchedOption.label,
        value: matchedOption.value ?? matchedOption.label,
        ...(matchedOption.recommended ? { recommended: true } : {}),
      });
      continue;
    }

    if (rawVal === QUESTION_FORM_SKIP_VALUE || rawVal === QUESTION_FORM_SKIP_LABEL) {
      if (!q.allow_skip) {
        missingRequired.push(q);
      } else {
        hadExplicitSelection = true;
        skipped.push({ id: q.id, prompt: q.prompt, reason: "explicit" });
      }
      continue;
    }

    invalidOptionIds.push(q.id);
  }

  if (invalidOptionIds.length > 0) {
    return {
      ok: false,
      reason: "invalid_option",
      invalidIds: invalidOptionIds,
      toast: "表单中存在无效或已过期的选项，请重新选择或查看最新回复。",
    };
  }

  // Reject completely empty submission (neither any option selected nor any note entered).
  if (!hadExplicitSelection && !extraNote) {
    return {
      ok: false,
      reason: "empty",
      toast: normalized.allow_note
        ? "请至少选择一项或填写补充说明后再提交。"
        : "请至少选择一项后再提交。",
    };
  }

  if (missingRequired.length > 0) {
    const names = missingRequired
      .map((q) => sanitizeQuestionDisplayText(q.prompt))
      .join("、");
    return {
      ok: false,
      reason: "missing_required",
      missingIds: missingRequired.map((q) => q.id),
      toast: `请先完成必选项：${names}`,
    };
  }

  const sections: string[] = ["用户已提交确认表单："];

  if (answered.length > 0) {
    const answeredLines = answered.map((entry) =>
      entry.value !== entry.label
        ? `- [${entry.id}] ${entry.prompt}：${entry.label} (value: ${entry.value})`
        : `- [${entry.id}] ${entry.prompt}：${entry.label}`,
    );
    sections.push(`已确认项：\n${answeredLines.join("\n")}`);
  }

  if (skipped.length > 0) {
    const skippedLines = skipped.map((entry) => `- [${entry.id}] ${entry.prompt}`);
    sections.push(
      `已跳过项：\n${skippedLines.join("\n")}\n${QUESTION_FORM_SKIP_CONTRACT_LINE}`,
    );
  }

  if (extraNote) {
    sections.push(`补充说明：\n${extraNote}`);
  }

  const prompt = sections.join("\n\n");
  const summary = formatQuestionFormSummary({
    questions: normalized.questions,
    answered,
    skipped,
    extraNote,
  });
  const plainSummary = formatQuestionFormPlainSummary({
    questions: normalized.questions,
    answered,
    skipped,
    extraNote,
  });

  return {
    ok: true,
    prompt,
    summary,
    plainSummary,
    answered,
    skipped,
    ...(extraNote ? { extraNote } : {}),
  };
}
