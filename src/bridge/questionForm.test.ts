import { describe, expect, it } from "vitest";
import {
  buildQuestionFormElement,
  formatQuestionFormFallbackText,
  formatQuestionFormSubmission,
  normalizeQuestionFormSpec,
  QUESTION_FORM_CALLBACK_KIND,
  QUESTION_FORM_DEFAULT_SUBMIT_LABEL,
  QUESTION_FORM_EXTRA_NOTE_FIELD,
  QUESTION_FORM_NAME,
  QUESTION_FORM_SKIP_CONTRACT_LINE,
  QUESTION_FORM_SKIP_LABEL,
  QUESTION_FORM_SKIP_VALUE,
  QUESTION_FORM_SUBMIT_NAME,
  questionFieldName,
  QuestionFormSpecSchema,
  questionFormElementCount,
  questionFormToken,
  QuestionItemSchema,
  resolveQuestionFormInput,
  type QuestionFormSpecInput,
} from "./questionForm.js";

function sampleSpec(overrides: Partial<QuestionFormSpecInput> = {}): QuestionFormSpecInput {
  return {
    questions: [
      {
        id: "env",
        prompt: "部署到哪个环境？",
        options: [
          { label: "测试环境", value: "deploy_staging", recommended: true },
          { label: "预发环境", value: "deploy_pre" },
          { label: "暂不部署" },
        ],
      },
      {
        id: "run-tests",
        prompt: "是否先跑完整回归？",
        allow_skip: true,
        options: [
          { label: "跑完整单测", value: "full_tests", recommended: true },
          { label: "仅跑变更相关单测", value: "targeted_tests" },
        ],
      },
    ],
    ...overrides,
  };
}

describe("questionForm — Zod schemas & normalization", () => {
  it("applies defaults (allow_skip=true, allow_note=true, submit_label='提交确认')", () => {
    const parsed = normalizeQuestionFormSpec(sampleSpec());
    expect(parsed.allow_note).toBe(true);
    expect(parsed.submit_label).toBe(QUESTION_FORM_DEFAULT_SUBMIT_LABEL);
    expect(parsed.questions[0]!.allow_skip).toBe(true);
    expect(parsed.questions[1]!.allow_skip).toBe(true);
  });

  it("enforces question count (1..10) and option count (2..8) bounds", () => {
    expect(QuestionFormSpecSchema.safeParse({ questions: [] }).success).toBe(false);

    const eleven = Array.from({ length: 11 }, (_, i) => ({
      id: `q${i + 1}`,
      prompt: `问题 ${i + 1}`,
      options: [{ label: "A" }, { label: "B" }],
    }));
    expect(QuestionFormSpecSchema.safeParse({ questions: eleven }).success).toBe(false);

    const ten = eleven.slice(0, 10);
    expect(QuestionFormSpecSchema.safeParse({ questions: ten }).success).toBe(true);

    expect(
      QuestionItemSchema.safeParse({
        id: "one_opt",
        prompt: "只有一个选项",
        options: [{ label: "唯一" }],
      }).success,
    ).toBe(false);

    const nineOpts = Array.from({ length: 9 }, (_, i) => ({ label: `选项 ${i + 1}` }));
    expect(
      QuestionItemSchema.safeParse({
        id: "nine_opts",
        prompt: "选项过多",
        options: nineOpts,
      }).success,
    ).toBe(false);

    expect(
      QuestionItemSchema.safeParse({
        id: "eight_opts",
        prompt: "八个选项",
        options: nineOpts.slice(0, 8),
      }).success,
    ).toBe(true);
  });

  it("rejects duplicate question ids, field-name collisions, duplicate option values, and reserved skip value", () => {
    expect(
      QuestionFormSpecSchema.safeParse({
        questions: [
          { id: "dup", prompt: "Q1", options: [{ label: "A" }, { label: "B" }] },
          { id: "dup", prompt: "Q2", options: [{ label: "C" }, { label: "D" }] },
        ],
      }).success,
    ).toBe(false);

    // Hyphen vs underscore collide on q_deploy_env
    expect(
      QuestionFormSpecSchema.safeParse({
        questions: [
          { id: "deploy-env", prompt: "Q1", options: [{ label: "A" }, { label: "B" }] },
          { id: "deploy_env", prompt: "Q2", options: [{ label: "C" }, { label: "D" }] },
        ],
      }).success,
    ).toBe(false);

    // Distinct non-ASCII IDs do NOT collide
    expect(
      QuestionFormSpecSchema.safeParse({
        questions: [
          { id: "环境", prompt: "Q1", options: [{ label: "A" }, { label: "B" }] },
          { id: "版本", prompt: "Q2", options: [{ label: "C" }, { label: "D" }] },
        ],
      }).success,
    ).toBe(true);

    // Duplicate effective option values
    expect(
      QuestionItemSchema.safeParse({
        id: "dup_opt",
        prompt: "Q",
        options: [
          { label: "方案A", value: "same" },
          { label: "方案B", value: "same" },
        ],
      }).success,
    ).toBe(false);

    // Reserved skip sentinel value
    expect(
      QuestionItemSchema.safeParse({
        id: "bad_skip",
        prompt: "Q",
        options: [
          { label: "A", value: QUESTION_FORM_SKIP_VALUE },
          { label: "B" },
        ],
      }).success,
    ).toBe(false);
  });

  it("maps ASCII, hyphenated, and non-ASCII ids to valid Feishu form field names", () => {
    expect(questionFieldName("env")).toBe("q_env");
    expect(questionFieldName("run-tests")).toBe("q_run_tests");
    const zhA = questionFieldName("环境");
    const zhB = questionFieldName("版本");
    expect(zhA).toMatch(/^q_[0-9a-f]{10}$/);
    expect(zhB).toMatch(/^q_[0-9a-f]{10}$/);
    expect(zhA).not.toBe(zhB);
  });

  it("computes deterministic 24-hex tokens sensitive to spec changes", () => {
    const t1 = questionFormToken(sampleSpec(), "请确认部署");
    const t2 = questionFormToken(sampleSpec(), "请确认部署");
    const t3 = questionFormToken(sampleSpec(), "另一个标题");
    const t4 = questionFormToken(sampleSpec({ allow_note: false }), "请确认部署");

    expect(t1).toMatch(/^[0-9a-f]{24}$/);
    expect(t1).toBe(t2);
    expect(t1).not.toBe(t3);
    expect(t1).not.toBe(t4);
  });

  it("resolves shorthand questions or full questionForm, returning null when absent/empty", () => {
    expect(resolveQuestionFormInput(undefined, undefined)).toBeNull();
    expect(resolveQuestionFormInput(undefined, [])).toBeNull();
    const fromArray = resolveQuestionFormInput(undefined, sampleSpec().questions, "顶部提示");
    expect(fromArray?.questions).toHaveLength(2);
    expect(fromArray?.prompt).toBe("顶部提示");
  });
});

describe("questionForm — buildQuestionFormElement (Feishu CardKit 2.0)", () => {
  it("builds valid CardKit 2.0 form container with select_static, ⭐ 推荐, 跳过此题, extra_note input, and submit button", () => {
    const spec = sampleSpec({
      submit_label: "确认并继续",
      questions: [
        {
          id: "env",
          prompt: "目标环境（联系 @Bob(ou_test_user_9999) ）",
          allow_skip: false,
          options: [
            { label: "测试环境", value: "staging", recommended: true },
            { label: "已经带 ⭐ 推荐", value: "already_star", recommended: true },
            { label: "联系 @ou_test_user_8888", value: "contact" },
          ],
        },
        {
          id: "style",
          prompt: "日志级别",
          allow_skip: true,
          options: [{ label: "info" }, { label: "debug" }],
        },
      ],
    });

    const el = buildQuestionFormElement({
      spec,
      token: "tok_fixed_1234",
      threadId: "om_root_thread_1",
      chatType: "p2p",
      elementId: "question_form",
    });

    expect(el["tag"]).toBe("form");
    expect(el["name"]).toBe(QUESTION_FORM_NAME);
    expect(el["element_id"]).toBe("question_form");
    expect(el["direction"]).toBe("vertical");

    const children = el["elements"] as Array<Record<string, unknown>>;
    expect(children).toHaveLength(6); // 2*(md+select) + input + button
    expect(questionFormElementCount(spec)).toBe(7); // 1 form + 6 children

    // Question 1 markdown sanitizes raw open_id
    expect(children[0]).toEqual({
      tag: "markdown",
      content: "**1. 目标环境（联系 @Bob ）**",
    });

    // Question 1 select_static: required=true, no skip option, ⭐ 推荐 badge (not doubled), open_id sanitized
    expect(children[1]).toMatchObject({
      tag: "select_static",
      name: "q_env",
      required: true,
      width: "fill",
    });
    const q1Opts = children[1]!["options"] as Array<{ text: { content: string }; value: string }>;
    expect(q1Opts).toEqual([
      { text: { tag: "plain_text", content: "测试环境 ⭐ 推荐" }, value: "staging" },
      { text: { tag: "plain_text", content: "已经带 ⭐ 推荐" }, value: "already_star" },
      { text: { tag: "plain_text", content: "联系 @相关成员" }, value: "contact" },
    ]);

    // Question 2 select_static: allow_skip=true → required=false + 跳过此题 sentinel
    expect(children[3]).toMatchObject({
      tag: "select_static",
      name: "q_style",
      required: false,
    });
    const q2Opts = children[3]!["options"] as Array<{ text: { content: string }; value: string }>;
    expect(q2Opts[q2Opts.length - 1]).toEqual({
      text: { tag: "plain_text", content: QUESTION_FORM_SKIP_LABEL },
      value: QUESTION_FORM_SKIP_VALUE,
    });

    // Extra note input
    expect(children[4]).toMatchObject({
      tag: "input",
      name: QUESTION_FORM_EXTRA_NOTE_FIELD,
      input_type: "multiline_text",
      required: false,
      placeholder: { tag: "plain_text", content: "补充说明（可选）" },
    });

    // Submit button: Card JSON 2.0 form_action_type: "submit" + behaviors callback carrying routing metadata
    expect(children[5]).toEqual({
      tag: "button",
      name: QUESTION_FORM_SUBMIT_NAME,
      text: { tag: "plain_text", content: "确认并继续" },
      type: "primary",
      form_action_type: "submit",
      behaviors: [
        {
          type: "callback",
          value: {
            kind: QUESTION_FORM_CALLBACK_KIND,
            token: "tok_fixed_1234",
            larkway_thread_id: "om_root_thread_1",
            larkway_chat_type: "p2p",
          },
        },
      ],
    });
  });

  it("omits extra_note when allow_note=false and omits larkway_chat_type for sticky p2p- threads", () => {
    const el = buildQuestionFormElement({
      spec: sampleSpec({ allow_note: false }),
      threadId: "p2p-oc_chat_1",
      chatType: "p2p",
    });
    const children = el["elements"] as Array<Record<string, unknown>>;
    expect(children.some((c) => c["tag"] === "input")).toBe(false);
    const submitBtn = children[children.length - 1]!;
    const behaviors = submitBtn["behaviors"] as Array<{ value: Record<string, unknown> }>;
    expect(behaviors[0]!.value).not.toHaveProperty("larkway_chat_type");
    expect(behaviors[0]!.value["larkway_thread_id"]).toBe("p2p-oc_chat_1");
  });

  it("produces readable fallback plain text when needed", () => {
    const fallback = formatQuestionFormFallbackText(sampleSpec());
    expect(fallback).toContain("部署到哪个环境？");
    expect(fallback).toContain("测试环境 ⭐ 推荐");
  });
});

describe("questionForm — formatQuestionFormSubmission", () => {
  it("formats fully answered submission with deterministic prompt and card collapse summary", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: "deploy_staging",
      q_run_tests: "targeted_tests",
      extra_note: "先只验证支付链路",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.answered).toEqual([
      {
        id: "env",
        prompt: "部署到哪个环境？",
        label: "测试环境",
        value: "deploy_staging",
        recommended: true,
      },
      {
        id: "run-tests",
        prompt: "是否先跑完整回归？",
        label: "仅跑变更相关单测",
        value: "targeted_tests",
      },
    ]);
    expect(res.skipped).toEqual([]);
    expect(res.extraNote).toBe("先只验证支付链路");

    expect(res.prompt).toContain("用户已提交确认表单：");
    expect(res.prompt).toContain("- [env] 部署到哪个环境？：测试环境 (value: deploy_staging)");
    expect(res.prompt).toContain("- [run-tests] 是否先跑完整回归？：仅跑变更相关单测 (value: targeted_tests)");
    expect(res.prompt).toContain("补充说明：\n先只验证支付链路");
    expect(res.prompt).not.toContain("已跳过项：");

    expect(res.summary).toContain("✅ **已提交确认**");
    expect(res.summary).toContain("- **部署到哪个环境？**：测试环境");
    expect(res.summary).toContain("- **是否先跑完整回归？**：仅跑变更相关单测");
    expect(res.summary).toContain("- **补充说明**：先只验证支付链路");

    expect(res.plainSummary).toBe(
      [
        "✅ 已提交确认",
        "• 部署到哪个环境？：测试环境",
        "• 是否先跑完整回归？：仅跑变更相关单测",
        "• 补充说明：先只验证支付链路",
      ].join("\n"),
    );
    expect(res.plainSummary).not.toContain("**");
    expect(res.plainSummary).not.toContain("_");
  });

  it("omits redundant (value: ...) when option value equals label", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: "暂不部署",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.prompt).toContain("- [env] 部署到哪个环境？：暂不部署");
    expect(res.prompt).not.toContain("(value: 暂不部署)");
  });

  it("lists skipped questions (both blank and explicit sentinel) with the high-risk non-approval contract", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: "deploy_pre",
      q_run_tests: QUESTION_FORM_SKIP_VALUE,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.answered).toHaveLength(1);
    expect(res.skipped).toEqual([
      { id: "run-tests", prompt: "是否先跑完整回归？", reason: "explicit" },
    ]);
    expect(res.prompt).toContain("已跳过项：");
    expect(res.prompt).toContain("- [run-tests] 是否先跑完整回归？");
    expect(res.prompt).toContain(QUESTION_FORM_SKIP_CONTRACT_LINE);
    expect(res.summary).toContain("- **是否先跑完整回归？**：_已跳过_");
  });

  it("accepts note-only submission when all questions allow_skip=true", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: "",
      q_run_tests: "",
      extra_note: "先别动，等我 10 分钟后给配置\n第二行备注 @Alice(ou_test_user_1234)",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.answered).toEqual([]);
    expect(res.skipped).toHaveLength(2);
    expect(res.skipped.every((s) => s.reason === "blank")).toBe(true);
    expect(res.prompt).toContain(QUESTION_FORM_SKIP_CONTRACT_LINE);
    expect(res.prompt).not.toContain("已确认项：");
    expect(res.summary).toContain("- **部署到哪个环境？**：_已跳过_");
    expect(res.summary).toContain("  > 第二行备注 @Alice");
    expect(res.summary).not.toContain("ou_test_user_1234");
  });

  it("accepts explicit skip-only submission when user intentionally chose 跳过此题", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: QUESTION_FORM_SKIP_VALUE,
      q_run_tests: QUESTION_FORM_SKIP_VALUE,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.answered).toEqual([]);
    expect(res.skipped).toHaveLength(2);
    expect(res.prompt).toContain(QUESTION_FORM_SKIP_CONTRACT_LINE);
  });

  it("rejects completely empty submissions with a helpful toast string", () => {
    for (const empty of [null, undefined, {}, { q_env: "", q_run_tests: "   ", extra_note: "  " }]) {
      const res = formatQuestionFormSubmission(sampleSpec(), empty);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.reason).toBe("empty");
      expect(res.toast).toContain("请至少选择一项或填写补充说明");
    }

    // When allow_note=false, ignores extra_note and tailors the toast copy
    const noNoteRes = formatQuestionFormSubmission(sampleSpec({ allow_note: false }), {
      extra_note: "尝试绕过",
    });
    expect(noNoteRes.ok).toBe(false);
    if (!noNoteRes.ok) {
      expect(noNoteRes.reason).toBe("empty");
      expect(noNoteRes.toast).toBe("请至少选择一项后再提交。");
    }
  });

  it("rejects missing or skipped required questions (allow_skip: false)", () => {
    const spec = sampleSpec({
      questions: [
        {
          id: "env",
          prompt: "目标环境",
          allow_skip: false,
          options: [
            { label: "Staging", value: "staging" },
            { label: "Prod", value: "prod" },
          ],
        },
        {
          id: "cache",
          prompt: "清理缓存",
          allow_skip: true,
          options: [{ label: "是" }, { label: "否" }],
        },
      ],
    });

    const missingBlank = formatQuestionFormSubmission(spec, {
      q_cache: "是",
    });
    expect(missingBlank.ok).toBe(false);
    if (!missingBlank.ok) {
      expect(missingBlank.reason).toBe("missing_required");
      expect(missingBlank.missingIds).toEqual(["env"]);
      expect(missingBlank.toast).toContain("目标环境");
    }

    const skipAttempt = formatQuestionFormSubmission(spec, {
      q_env: QUESTION_FORM_SKIP_VALUE,
      extra_note: "跳过试试",
    });
    expect(skipAttempt.ok).toBe(false);
    if (!skipAttempt.ok) {
      expect(skipAttempt.reason).toBe("missing_required");
      expect(skipAttempt.missingIds).toEqual(["env"]);
    }
  });

  it("rejects unrecognized/stale option values", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      q_env: "deleted_option_v1",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("invalid_option");
      expect(res.invalidIds).toEqual(["env"]);
      expect(res.toast).toContain("无效或已过期");
    }
  });

  it("falls back cleanly to raw question id keys when q_<id> is absent", () => {
    const res = formatQuestionFormSubmission(sampleSpec(), {
      env: "deploy_staging",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.answered[0]!.value).toBe("deploy_staging");
  });
});
