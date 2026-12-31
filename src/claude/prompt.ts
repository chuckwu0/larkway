/** Feishu facts + minimal output transport contract for a native agent runtime. */
import type { ParsedMessage } from "../lark/message.js";
import { isMainChatQuoteReply, isSyntheticSessionKey } from "../lark/message.js";
import {
  DEFAULT_CONTINUATION_TRIGGER_TYPE,
  DEFAULT_MENTION_TYPES,
  deriveTriggerFacts,
  hasContentBeyondText,
  mentionedOthers,
  quotedMessageId,
} from "../agent/triggerFacts.js";
import { ANSWER_BEGIN_MARKER, ANSWER_END_MARKER } from "../agent/answerChannel.js";
import type { TaskCandidate } from "../tasklist/types.js";

const AGENT_MEMORY_MAX_CHARS = 4000;

/** Repo location is a pointer; agent_workspace never promises a prepared clone. */
export interface RepoRef {
  slug: string;
  cachePath: string;
  url?: string;
}

/** @deprecated Use RepoRef. */
export type ReadonlyRepoRef = RepoRef;

export interface PromptConventions {
  runtime?: "legacy" | "agent_workspace";
  worktreePath: string;
  agentWorkspacePath?: string;
  workspaceSessionPath?: string;
  workspaceReposPath?: string;
  stateFilePath?: string;
  repoCachePath?: string;
  primaryRepoUrl?: string;
  defaultBranch?: string;
  defaultProjectSlug?: string;
  extraRepoPaths?: RepoRef[];
  /** Legacy scratch-directory mode only. */
  readOnly?: boolean;
  /** Env var name only, never its value. */
  gitlabTokenEnvName?: string;
  devHostname: string;
  portRangeStart: number;
  portRangeEnd: number;
}

export interface PeerBot {
  id: string;
  name: string;
  description: string;
}

export interface RuntimeWarning {
  label: string;
  command?: string;
  reason?: string;
  installHint?: string;
}

export interface RenderPromptInput {
  parsed: ParsedMessage;
  isNewThread: boolean;
  conventions: PromptConventions;
  queuedFollowups?: Array<{ senderOpenId: string; text: string }>;
  peers?: PeerBot[];
  turn_taking_limit?: number;
  botName?: string;
  /**
   * This bot's open_id in its own app scope. Keeps the bot itself out of the
   * `mentioned_others` fact; absent, a lone mention is taken to be the bot.
   */
  botOpenId?: string;
  /**
   * In a group lobby session (`lobby-<chat_id>`), explicitly states whether
   * the user `@`-mentioned THIS bot directly (prevents false `[SILENT]` when
   * a message `@`s both this bot and another colleague and the bot's own `@`
   * placeholder was stripped from `parsed.text`).
   */
  explicitlyMentionedBot?: boolean;
  /**
   * Periodic nudge on sticky `lobby-<chat_id>` sessions reminding the agent
   * to refresh `summary.md` with durable group agreements and active topics.
   */
  lobbySummaryNudge?: boolean;
  /**
   * Undigested silent-absorb group context notes captured into
   * `sessions/lobby-<chat_id>/context-inbox.md` by the zero-LLM intake path.
   */
  groupContextInbox?: {
    path: string;
    summaryPath: string;
    content: string;
  };
  /**
   * Living group mission charter (`sessions/lobby-<chat_id>/summary.md`)
   * inherited by fresh `om_*` topic sessions spawned in a `group_lobby` chat.
   */
  groupCharterExcerpt?: {
    path: string;
    content: string;
  };
  /**
   * First-hop unpacked content for a quoted parent message (`parent_id`) or a
   * `merge_forward` chat-history bundle, avoiding an extra initial CLI fetch.
   */
  referencedContext?: {
    quoted?: {
      messageId: string;
      senderId?: string;
      msgType?: string;
      excerpt: string;
    };
    mergedForward?: {
      messageId: string;
      itemCount?: number;
      excerpt: string;
    };
  };
  /** Codex uses its native final-answer channel; other adapters use markers. */
  backend?: string;
  /** Legacy identity only. Agent workspaces use their native AGENTS.md. */
  agentMemory?: string;
  extraRepoPaths?: RepoRef[];
  larkCliProfile?: string;
  /**
   * The bot's lark-cli reads the host's shared config (`lark_cli_isolated:
   * false`, or no bot id): there the profile is what picks this bot's
   * identity, so delta turns repeat it — native compaction may drop the full
   * prompt's pointers, and a lark-cli call without it would act as the
   * host's default profile. An isolated config dir holds only this bot's
   * profile. Absent = isolated.
   */
  larkCliSharedConfig?: boolean;
  runtimeWarnings?: RuntimeWarning[];
  /**
   * Delta turns skip `<runtime-warnings>` only when the handler reports the
   * set unchanged since the session last received it. Absent = changed.
   */
  runtimeWarningsChanged?: boolean;
  /**
   * Delta turns only: the list is empty and the session may still hold an
   * earlier warning in its native history (the list emptied since it last
   * received one, or this process never delivered it — a restart). On a delta
   * turn a missing block is the steady state, so without this line the agent
   * could not tell "unchanged" from "resolved".
   */
  runtimeWarningsCleared?: boolean;
  taskHandleTasklistGuid?: string;
  taskHandleClaimed?: boolean;
  taskHandleCandidates?: readonly TaskCandidate[];
  /**
   * Delta turns skip repeating the unclaimed `<task-handle>` candidates block
   * when the handler reports the candidate snapshot unchanged since the last
   * successful turn on this session. Absent = changed (backward compatible).
   */
  taskHandleCandidatesChanged?: boolean;
  /** Observed facts only; neither fact imposes task-card creation. */
  threadTurnCount?: number;
  threadHasTaskCard?: boolean;
  taskRoot?: {
    guid: string;
    summary: string;
    topicLink?: string;
    claimed: boolean;
    justClaimed?: boolean;
  };
  /** Neutral changes in operator-owned workspace files since the last turn. */
  mtimeFacts?: string[];
  /** Default delta; new threads and explicit reseeds always receive full context. */
  promptMode?: "full" | "delta";
  stickySessionKey?: string;
  /** Explicit fresh-start handover supplied by the handler, not a renderer decision. */
  sessionReseed?: {
    reason: "history-limit" | "idle-gap" | "poison-reset" | "ghost-purge" | "configuration-change";
    summaryExcerpt?: string;
    transcriptTail?: string;
    transcriptPath: string;
  };
  reseedWarning?: boolean;
  senderIsOwner?: "yes" | "no" | "unknown";
  knowledgeDir?: string;
  /** Bounded manifest supplied by the handler; knowledge bodies stay on disk. */
  knowledgeMap?: string;
  /** Resend only the output contract when an existing native session upgrades. */
  communicationContractChanged?: boolean;
}

// ---------------------------------------------------------------------------
// Rendering helpers. This module is deliberately fs-free: values are facts
// supplied by the handler, never a reason to run a task-specific workflow.
// ---------------------------------------------------------------------------

function block(tag: string, lines: string[]): string[] {
  return lines.length > 0 ? [`<${tag}>`, ...lines, `</${tag}>`] : [];
}

function csv(items: string[]): string {
  return items.length > 0 ? items.join(",") : "(none)";
}

function answerContract(backend: string): string {
  if (backend === "antigravity") {
    return "正常输出最终答案，bridge 使用 Antigravity 原生结果正文。结束回合前先停掉本轮不再需要的非 daemon 后台任务，避免拖住结果返回。";
  }
  if (backend === "codex") {
    return `正常输出最终答案,bridge 使用 Codex 原生 final_answer 通道。旧版 runtime 可兼容独立行 ${ANSWER_BEGIN_MARKER} / ${ANSWER_END_MARKER} marker。`;
  }
  return `给用户的正文放在独立行 ${ANSWER_BEGIN_MARKER} / ${ANSWER_END_MARKER} 之间;marker 外为内部过程。`;
}

/** Output transport only. Choosing a task, workflow, or presentation is the agent's job. */
function renderStateContract(input: RenderPromptInput, full: boolean): string[] {
  const target = input.conventions.stateFilePath ?? `${input.conventions.worktreePath}/.larkway/state.json`;
  const backend = input.backend ?? "claude";
  if (!full && !input.communicationContractChanged) {
    // The full contract already sits in native history. One line keeps the
    // marker habit alive; the state path stays because it is the only state
    // pointer left once native compaction drops the first turn, so the line
    // names every use of it (cards, task_handle, handoffs), not cards alone.
    return block("contract-anchor", [
      "进展与补充分开。",
      backend === "codex" || backend === "antigravity"
        ? `卡片/任务/交接声明写 ${target}。`
        : `正文放独立行 ${ANSWER_BEGIN_MARKER} / ${ANSWER_END_MARKER} 之间;卡片/任务/交接声明写 ${target}。`,
    ]);
  }
  return block("state-contract", [
    answerContract(backend),
    "面向用户直接回答或说明实质进展；不要播报例行工具/技能调用或内部轮次状态。需要用户行动时说明原因和下一步。",
    "主卡展示当前进展与结论。进展写card_progress:{message_id:主卡触发message_id,text:摘要}(仅实质变化时更新;普通过程不展示)。",
    "需要单独回复运行中追加输入时，可用lark-cli以bot身份回复该message_id；重要补充或真实@人也发普通消息(带 --reply-in-thread 与稳定 --idempotency-key，at标签，仅回复当前话题自身 thread_id/message_id 禁跨楼回群主区其他om_以免劈空话题，勿重复写进主卡；不确定先核对勿盲发)。",
    `纯文字回答不用写 state.json。需要结构化卡片时可写 ${target}。`,
    "state.json: {status:\"ready\"|\"in_progress\"|\"failed\", lifecycle?:\"processing\"|\"suspended\"|\"active\"|\"closed\", title?, waiting_on?, notify_users?, blocking_reason?, last_message?, error?, updated_at?};原子替换勿沿旧时间。需拍板设 lifecycle:\"suspended\"(配choices);单次工具错误不等于任务失败。",
    "可选字段: choices:[{label,value}](最多5个,value逐字回传),choice_prompt,questions:[{id,prompt,options}](多题表单);deliverable_doc_title?:云文档(>=24k或显式转,deliverable_doc:false禁用);content_blocks:[{type:\"markdown\",content}|{type:\"image\",img_key,alt?}](最多12块/4图,覆盖正文)。",
    (input.peers?.length ?? 0) > 0
      ? "可选交互: response_surface:{post:{mentions:[{user_id}]}} 仅视觉@(不唤醒Bot);唤醒peer用 handoffs:[{to,text}](最多3条,to为peer名,text自包含)。"
      : "可选交互: response_surface:{post:{mentions:[{user_id}]}} 仅视觉@。",
    ...(input.taskHandleTasklistGuid || input.taskHandleClaimed || input.taskRoot?.claimed ? [
      "兼容任务投影: task_handle:{create?:{summary,due?},guid?,note?,due?,due_reason?,blocked?,done?};仅显式使用既有任务投影时声明。done 表示交付,非本轮结束。",
    ] : []),
    ...(input.stickySessionKey?.startsWith("lobby-") ? [
      "群主区控制: 无需插话且未派发话题时写 suppress_reply:true 或仅输出 [SILENT](绝对0出卡;严禁发『已静默』提示语); react_emoji:\"OK\"(仅点表情); topic_dispatches:[{anchor_message_id:\"om_...\",prompt}](开启或续接独立话题会话:派发话题时务必就地给出一句自然回复,bridge会自动附上直达话题链接,勿设suppress_reply;汇报本群话题/任务进展时也必须附上 sessions.json 中的 topicLink 或任务链接,绝不让用户翻群找话题或任务)。",
    ] : []),
    "bridge 管理卡片更新,不要自行 PATCH/PUT。业务链接直接放正文;无需固定格式或额外任务卡,是否主动建云文档由自身技能/规范决定。",
  ]);
}

function renderPeers(peers: PeerBot[] | undefined): string[] {
  if (!peers?.length) return [];
  return block("peer-bots", [
    ...peers.map((p) => `- ${p.name} (open_id: ${p.id}): ${p.description}`),
    "交接接口:state.json handoffs 或真实post+at标签;纯文本@不会触达。卡片正文不能作为peer可读上下文,交接文本需自包含。是否协作由任务决定。",
  ]);
}

// A markdown link (its URL may be cut by the poller's excerpt truncation, so
// the closing paren is optional) or a bare URL. URL characters are visible
// ASCII except ")": Chinese text often runs straight on after a link, and the
// poller's cut mark must stay outside the URL.
const DESCRIPTION_URL = /\[([^\]]*)\]\((https?:\/\/[\x21-\x28\x2A-\x7E]*)\)?|https?:\/\/[\x21-\x28\x2A-\x7E]+/g;
const TOPIC_ID_PARAM = /[?&](?:open_thread_id|openthreadid)=(omt_[A-Za-z0-9_-]+)/g;
const EXCERPT_CUT_MARK = "…";

/**
 * Mechanical candidate-description compaction. Bridge-created task
 * descriptions are dominated by an applink whose only useful part is the
 * topic id, the agent's exact-match signal; the rest of every URL is dropped
 * and a link keeps its label.
 */
export function compactCandidateDescription(description: string): { thread?: string; text: string } {
  const complete = new Set<string>();
  const cutShort: string[] = [];
  const text = description.replace(
    DESCRIPTION_URL,
    (match: string, label: string | undefined, linkUrl: string | undefined, offset: number) => {
      const url = linkUrl ?? match;
      // Where the URL stops in the description: before a markdown link's ")".
      const urlEnd = offset + match.length - (match.endsWith(")") ? 1 : 0);
      for (const param of url.matchAll(TOPIC_ID_PARAM)) {
        // An id that runs into the excerpt's cut mark may be missing characters.
        const cut = param.index + param[0].length === url.length && description[urlEnd] === EXCERPT_CUT_MARK;
        if (cut) cutShort.push(param[1]!);
        else complete.add(param[1]!);
      }
      return label ?? "";
    },
  );
  // Only an unambiguous id is a match signal: two topics (a reference link
  // beside the work topic, say) or a cut-off id of another topic yield none.
  const [only, ...others] = complete;
  const thread = only && others.length === 0 && cutShort.every((id) => only.startsWith(id)) ? only : undefined;
  return { thread, text: text.replace(/\s+/g, " ").trim() };
}

function renderCandidate(candidate: TaskCandidate, full: boolean, topicId: string | undefined): string {
  const { thread, text } = compactCandidateDescription(candidate.descriptionExcerpt ?? "");
  // Candidates change between polls, so a delta turn may be the first to show
  // one. A candidate pointing at this very topic keeps its description: it is
  // the one a claim would act on, and only the description tells a task
  // converted from this topic from one a peer bot created here ("由 X 创建").
  const withText = full || (thread !== undefined && thread === topicId);
  return `- guid=${candidate.guid} | summary=${candidate.summary}` +
    (thread ? ` | thread=${thread}` : "") +
    (withText && text ? ` | description: ${text}` : "");
}

function renderTaskContext(input: RenderPromptInput, full: boolean, topicId: string | undefined): string[] {
  const root = input.taskRoot;
  if (root) {
    return block("task-root", [
      `task_guid: ${root.guid}`,
      `task_summary: ${root.summary || "(无标题)"}`,
      ...(root.topicLink ? [`topic_link: ${root.topicLink}`] : []),
      `task_root_claimed: ${root.claimed ? "yes" : "no"}`,
      ...(root.justClaimed ? ["task_root_just_claimed: yes"] : []),
    ]);
  }
  if (!input.taskHandleTasklistGuid) return [];
  const candidates = input.taskHandleCandidates ?? [];
  if (!input.taskHandleClaimed && candidates.length === 0) return [];
  if (!full && !input.taskHandleClaimed && input.taskHandleCandidatesChanged === false) return [];
  return block("task-handle", [
    // Not needed to claim (task_handle takes the task guid), but kept on delta
    // turns too: task-handle skill copies installed before delta prompts
    // recognise the block by this line.
    `task_handle_tasklist_guid: ${input.taskHandleTasklistGuid}`,
    `task_handle_claimed: ${input.taskHandleClaimed ? "yes" : "no"}`,
    ...(input.taskHandleClaimed
      ? ["已有关联任务,task_handle 可表达 note/due/blocked/done。"]
      : candidates.map((c) => renderCandidate(c, full, topicId))),
  ]);
}

function renderWarnings(warnings: RuntimeWarning[] | undefined, delta: boolean, cleared: boolean): string[] {
  if (!warnings?.length) {
    return delta && cleared ? block("runtime-warnings", ["当前未检测到本机能力缺失(此前如有提示,均已恢复)。"]) : [];
  }
  return block("runtime-warnings", [
    "以下是本机能力事实,是否影响当前任务由你判断:",
    ...warnings.map((w) =>
      `- ${w.label}${w.command ? ` (${w.command})` : ""}` +
      `${w.reason ? `: ${w.reason}` : ""}${w.installHint ? `; ${w.installHint}` : ""}`),
    // A delta turn repeats the block only when the list changed.
    ...(delta ? ["以上为当前全部缺失项;此前提示过、这里未列出的已恢复。"] : []),
  ]);
}

function renderWorkspace(input: RenderPromptInput): string[] {
  const c = input.conventions;
  const extraRepos = input.extraRepoPaths ?? c.extraRepoPaths ?? [];
  if (c.runtime !== "agent_workspace") {
    if (!c.repoCachePath) return [];
    return block("workspace", [
      `- worktree_path: ${c.worktreePath}${c.readOnly ? " (scratch,无git branch)" : ""}`,
      `- repo_cache_path: ${c.repoCachePath} (bridge已准备的缓存,可选复用)`,
      `- repo: ${c.defaultProjectSlug ?? "repo"}; branch: ${c.defaultBranch ?? "main"}`,
      ...extraRepos.map((repo) => `- ${repo.slug}: ${repo.cachePath}${repo.url ? ` url=${repo.url}` : ""}`),
      "项目指南/skills 位于项目目录,按任务需要使用。",
    ]);
  }
  const lines = [
    `agent_workspace_path: ${c.agentWorkspacePath}`,
    `topic_session_path: ${c.workspaceSessionPath}`,
    `summary_file_path: ${c.workspaceSessionPath ?? c.worktreePath}/summary.md`,
    `workspace_repos_dir: ${c.workspaceReposPath}`,
    "身份与工作方式以 workspace 的 AGENTS.md / CLAUDE.md 和 runtime 配置为准。路径是指针,不要求开工前重复读取。仓库未由bridge准备;是否clone、读取上下文或整理记忆由任务决定。",
  ];
  if (c.defaultProjectSlug) {
    lines.push(`repo: ${c.defaultProjectSlug}; branch: ${c.defaultBranch ?? "main"}` +
      `${c.repoCachePath ? `; suggested_path: ${c.repoCachePath}` : ""}` +
      `${c.primaryRepoUrl ? `; url: ${c.primaryRepoUrl}` : ""}`);
  }
  for (const repo of extraRepos) {
    lines.push(`repo: ${repo.slug}; suggested_path: ${repo.cachePath}${repo.url ? `; url: ${repo.url}` : ""}`);
  }
  if (input.knowledgeDir) lines.push(`org_knowledge_dir: ${input.knowledgeDir}`);
  if (input.knowledgeMap?.trim()) {
    lines.push(...block("org-knowledge-map", [input.knowledgeMap.trim()]));
  }
  return block("agent-workspace", lines);
}

function renderReseed(reseed: RenderPromptInput["sessionReseed"]): string[] {
  if (!reseed) return [];
  return block("session-reseed", [
    `fresh_start_reason: ${reseed.reason};此前后端对话不在本会话上下文中。以下是可用交接摘录,可能不完整。`,
    ...(reseed.summaryExcerpt ? ["summary_excerpt:", reseed.summaryExcerpt] : []),
    ...(reseed.transcriptTail ? ["transcript_tail:", reseed.transcriptTail] : []),
    `transcript_path: ${reseed.transcriptPath}`,
  ]);
}

function renderMentioned(person: { name?: string; openId?: string }): string {
  if (person.name && person.openId) return `${person.name} (${person.openId})`;
  return person.name ?? person.openId ?? "";
}

function sceneFacts(parsed: ParsedMessage, isNewThread: boolean, stickySessionKey?: string): string {
  if (parsed.raw.chat_type === "p2p") return "p2p_direct_message";
  if (stickySessionKey?.startsWith("lobby-")) return "group_main_chat_lobby";
  return (!parsed.raw.root_id || isMainChatQuoteReply(parsed.raw)) && isNewThread
    ? "group_message_opens_topic"
    : "topic_continuation";
}

/** Native history carries static context; continuation turns need only fresh facts. */
export async function renderPrompt(input: RenderPromptInput): Promise<string> {
  const { parsed, conventions: c } = input;
  // A caller carrying a reseed must never accidentally start on a delta prompt.
  const full = input.isNewThread || !!input.sessionReseed || (input.promptMode ?? "delta") === "full";
  const trigger = deriveTriggerFacts(parsed, input.isNewThread, input.larkCliProfile);
  const profile = input.larkCliProfile ? ` --profile ${input.larkCliProfile}` : "";
  const attachments = parsed.attachments.map((a) => a.fileKey);
  const images = parsed.attachments.filter((a) => a.fileType === "image").map((a) => a.fileKey);
  const owner = input.senderIsOwner ?? "unknown";
  // Both are gone from the parsed text: every @ is stripped, and a quote-reply
  // carries only the new text. Stated on every turn that has them.
  const others = mentionedOthers(parsed, input.botOpenId);
  const quoted = quotedMessageId(parsed);
  const messageRefs = [
    ...(others.length > 0 ? [`mentioned_others: ${others.map(renderMentioned).join(", ")}`] : []),
    ...(quoted ? [`quoted_message:   lark-cli api GET /open-apis/im/v1/messages/${quoted}${profile} --as bot`] : []),
  ];

  const isLobby = Boolean(input.stickySessionKey?.startsWith("lobby-"));
  const isSilentTriage = parsed.raw.larkway_silent_triage === true;
  const lobbyTriggerFacts = [
    ...(isLobby && input.explicitlyMentionedBot === true
      ? ["mentioned_bot:    yes (用户显式@了你,必须回复,严禁输出[SILENT]或suppress_reply)"]
      : []),
    ...(isSilentTriage
      ? [
          "silent_triage:    yes (后台静默研判:确认无风险/误报/无需打扰时写suppress_reply:true或仅输出[SILENT]保持0消息,可选patrol_note:\"≤240字简短巡检备注\"写入看板;确认真风险/需人工知晓时直接输出精炼结论,bridge会自动发往群主区;如需开专项话题将topic_dispatches[].anchor_message_id设为\"self\")",
        ]
      : []),
  ];

  // The sender is the `ou_…:` prefix of every user-message line, never a separate fact.
  const facts = full ? [
    `thread_id:        ${parsed.threadId}`,
    ...(input.stickySessionKey ? [`session_key:      ${input.stickySessionKey}`] : []),
    `message_id:       ${parsed.messageId}`,
    `chat_id:          ${parsed.chatId}`,
    `sender_is_owner:  ${owner}`,
    `is_new_thread:    ${input.isNewThread}`,
    `trigger_type:     ${trigger.triggerType}`,
    `mention_type:     ${trigger.mentionType}`,
    ...lobbyTriggerFacts,
    `scene_type:       ${sceneFacts(parsed, input.isNewThread, input.stickySessionKey)}`,
    `chat_type:        ${trigger.chatType}`,
    `feishu_thread_id: ${trigger.feishuThreadId ?? "none"}`,
    `feishu_root_id:   ${trigger.feishuRootId ?? "none"}`,
    `raw_pointer:      ${trigger.rawMessagePointer}`,
    ...messageRefs,
    `attachments:      ${csv(attachments)}`,
    `feishu_doc_links: ${csv(parsed.feishuDocLinks)}`,
    `images:           ${csv(images)}`,
  ] : [
    // Delta: session constants already sit in native history, so only this
    // message's facts and deviations from an ordinary continuation. chat_id
    // and a real topic id survive native compaction as reply/history anchors.
    `message_id:       ${parsed.messageId}`,
    `chat_id:          ${parsed.chatId}`,
    ...(input.larkCliSharedConfig && input.larkCliProfile ? [`lark_cli_profile: ${input.larkCliProfile} (bot身份)`] : []),
    ...(owner !== "unknown" ? [`sender_is_owner:  ${owner}`] : []),
    ...(trigger.triggerType !== DEFAULT_CONTINUATION_TRIGGER_TYPE ? [`trigger_type:     ${trigger.triggerType}`] : []),
    ...(!DEFAULT_MENTION_TYPES.has(trigger.mentionType) ? [`mention_type:     ${trigger.mentionType}`] : []),
    ...lobbyTriggerFacts,
    ...(trigger.feishuThreadId?.startsWith("omt_") ? [`feishu_thread_id: ${trigger.feishuThreadId}`] : []),
    // Also for a resource that arrived as a text marker, a card/sticker with no
    // readable text, or an @ / quote the parsed text dropped.
    ...(hasContentBeyondText(parsed) || messageRefs.length > 0 ? [`raw_pointer:      ${trigger.rawMessagePointer}`] : []),
    ...messageRefs,
    ...(attachments.length > 0 ? [`attachments:      ${csv(attachments)}`] : []),
    ...(parsed.feishuDocLinks.length > 0 ? [`feishu_doc_links: ${csv(parsed.feishuDocLinks)}`] : []),
    ...(images.length > 0 ? [`images:           ${csv(images)}`] : []),
  ];
  const pointers = [
    "以下上下文按需获取;当前消息足够时可直接回答。",
    // Only real topic ids are valid thread-history API targets. Bare om_ roots
    // and synthetic p2p session keys use the chat pointer instead.
    ...(trigger.feishuThreadId?.startsWith("omt_") ? [
      `topic_history: lark-cli im +threads-messages-list --thread ${trigger.feishuThreadId}${profile} --as bot --sort asc --page-size 50 --no-reactions`,
    ] : []),
    `chat_history: lark-cli im +chat-messages-list --chat-id ${parsed.chatId}${profile} --as bot --sort desc --page-size 20 --no-reactions`,
    ...(!isSyntheticSessionKey(parsed.threadId) &&
      trigger.chatType !== "p2p" &&
      parsed.threadId.startsWith("om_") &&
      parsed.threadId !== parsed.messageId ? [
      `root_message: lark-cli api GET /open-apis/im/v1/messages/${parsed.threadId}${profile} --as bot`,
    ] : []),
    ...(parsed.feishuDocLinks.length > 0 ? [`document: lark-cli docs +fetch --doc <doc-url>${profile} --as bot`] : []),
    ...(input.larkCliProfile ? [`lark_cli_profile: ${input.larkCliProfile} (bot身份)`] : []),
    ...(c.gitlabTokenEnvName ? [`gitlab_token_env_name: ${c.gitlabTokenEnvName}`] : []),
    ...((c.defaultProjectSlug || c.repoCachePath || (input.extraRepoPaths ?? c.extraRepoPaths ?? []).length > 0)
      ? [`dev_hostname: ${c.devHostname}; port_range: ${c.portRangeStart}-${c.portRangeEnd}`]
      : []),
  ];
  // Workspace identity is projected into native AGENTS.md. Never repeat the
  // legacy persona there (including BYO workspaces owned by the operator).
  const legacyMemory = c.runtime !== "agent_workspace" ? input.agentMemory?.trim() : undefined;
  const memoryChars = Array.from(legacyMemory ?? "");
  const identity = full && memoryChars.length > 0 ? block("agent-memory", [
    memoryChars.slice(0, AGENT_MEMORY_MAX_CHARS).join("") +
      (memoryChars.length > AGENT_MEMORY_MAX_CHARS ? "\n…(legacy身份注入已截断)" : ""),
  ]) : [];
  const userLines = [
    `${parsed.senderOpenId}: ${parsed.text}`,
    ...((input.queuedFollowups?.length ?? 0) > 0 ? [
      "追加消息(按到达顺序,已合并进本轮):",
      ...input.queuedFollowups!.map((f) => `${f.senderOpenId}: ${f.text}`),
    ] : []),
  ];
  const sections = [
    identity,
    ...(full || input.runtimeWarningsChanged !== false
      ? [renderWarnings(input.runtimeWarnings, !full, input.runtimeWarningsCleared === true)]
      : []),
    block("thread-context", facts),
    ...(full ? [block("context-pointers", pointers)] : []),
    renderStateContract(input, full),
    ...(full ? [renderWorkspace(input), renderPeers(input.peers)] : []),
    block("workspace-file-changes", input.mtimeFacts ?? []),
    renderTaskContext(input, full, trigger.feishuThreadId),
    renderReseed(input.sessionReseed),
    ...(input.groupCharterExcerpt ? [
      block("group-charter", [
        `source: ${input.groupCharterExcerpt.path}`,
        "以下为本群当前生效的目标契约与长期约束,请在本专项话题执行时一并遵守:",
        input.groupCharterExcerpt.content,
      ]),
    ] : []),
    ...(input.groupContextInbox ? [
      block("group-context-inbox", [
        `inbox_path: ${input.groupContextInbox.path}`,
        `summary_path: ${input.groupContextInbox.summaryPath}`,
        "说明: 以下为本群近期静默吸收的群外上下文与红线约束(尚未归并进 summary.md)。本轮执行或研判时请直接遵守;顺手把仍长期有效的条文合并进 summary.md 并清空本文件中已消化条目:",
        input.groupContextInbox.content,
      ]),
    ] : []),
    ...(!input.isNewThread && (input.reseedWarning || input.lobbySummaryNudge) ? [
      block("session-notice", [
        ...(input.reseedWarning ? ["reseed_threshold_near: true;已配置的会话重开阈值临近,请顺手更新当前会话目录 summary.md 留存关键长期口径与活跃进展。"] : []),
        ...(!input.reseedWarning && input.lobbySummaryNudge ? ["lobby_summary_due: true;请顺手把本群近期重要长期口径、工作规则与活跃专项脉络更新到当前会话目录 summary.md。"] : []),
      ]),
    ] : []),
    ...(input.referencedContext?.quoted || input.referencedContext?.mergedForward ? [
      block("referenced-messages", [
        ...(input.referencedContext.quoted ? [
          `quoted_message_id: ${input.referencedContext.quoted.messageId}${input.referencedContext.quoted.senderId ? `; sender: ${input.referencedContext.quoted.senderId}` : ""}${input.referencedContext.quoted.msgType ? `; msg_type: ${input.referencedContext.quoted.msgType}` : ""}`,
          input.referencedContext.quoted.excerpt,
        ] : []),
        ...(input.referencedContext.mergedForward ? [
          `merged_forward_id: ${input.referencedContext.mergedForward.messageId}${input.referencedContext.mergedForward.itemCount !== undefined ? `; items: ${input.referencedContext.mergedForward.itemCount}` : ""}`,
          input.referencedContext.mergedForward.excerpt,
        ] : []),
      ]),
    ] : []),
    block("user-message", userLines),
  ];
  return sections.filter((section) => section.length > 0).map((section) => section.join("\n")).join("\n\n");
}
