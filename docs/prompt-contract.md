# Bridge ↔ Agent 输入输出契约

Larkway 传递飞书触发事实、可选资源指针和最小输出协议。任务理解、上下文获取、工程工作流和记忆管理由原生 Agent runtime 与工作区决定。本文服从 [产品与技术原则](principles.md) 和 [Provisioning 模型](provisioning-model.md)。

## 输入：首轮完整，续轮增量

新后端会话收到完整 prompt；`agent_workspace` 续轮默认 `promptMode: delta`，只传变化事实、输出通道提示和用户消息。旧 runtime 默认仍为 `full`。`promptMode: full` 可显式恢复每轮完整上下文。显式重开后端会话时必须发送完整 prompt；带 `sessionReseed` 的 renderer 输入也会强制完整渲染。

完整 prompt 的组成：

| 块 | 内容 | 条件 |
|---|---|---|
| `agent-memory` | legacy bot 的身份文本，最多 4,000 字符 | 仅 legacy runtime；不注入 agent workspace |
| `runtime-warnings` | 本机缺失能力、诊断、安装提示 | 有检测结果时；delta 续轮仅在结果变化时（handler 未声明“未变化”即照发），并注明列表完整、未列出的此前缺失项已恢复；列表变空（含 bridge 重启后该 session 的第一轮）时 delta 发一行“当前未检测到缺失”，只发一次 |
| `thread-context` | 当前消息、会话、资源和 owner 事实；delta 只列本条消息的事实和偏离常态的值（见下） | 每轮 |
| `context-pointers` | 按需取消息/历史/文档的命令、profile、env 名；仅配置了仓库指针时附带 `dev_hostname` / `port_range` | 完整 prompt |
| `state-contract` | 输出通道和可选卡片字段概要（`handoffs` 仅在配置了 `peers` 时注入） | 完整 prompt |
| `contract-anchor` | 一行：答案 marker 提示（Codex 省略）及 state 路径（卡片、任务、交接声明都写在这里） | delta 续轮 |
| `agent-workspace` / `workspace` | workspace/session/repo/知识库位置 | 完整 prompt |
| `peer-bots` | peer 名册与交接接口 | 完整 prompt，且有配置；不注入 turn-taking 工作流参数 |
| `workspace-file-changes` | 工作区文件变化事实 | 有变化时，包括 delta |
| `task-root` / `task-handle` | 任务分享入口或关联/候选任务事实 | 有相关任务时，包括 delta（未认领候选在 delta 续轮仅于快照变化时重发，避免重复注入未变清单；清单 guid 行照带；候选只带 guid、summary、话题 id；指向本话题的候选另带描述） |
| `session-reseed` | 明确重开会话的原因、摘要和转录摘录、完整转录路径 | 显式恢复时 |
| `user-message` | 用户原文和按到达顺序合并的追加消息 | 每轮 |

身份和工作方式在 agent workspace 的 `AGENTS.md` / `CLAUDE.md` 与原生 runtime 配置中。已投影的身份不再次通过 `<agent-memory>` 注入；自带工作区也不会被旧 `memory_file` 在 prompt 中覆盖。legacy bot 仍保留其身份文本兼容。

静态提示不在每个续轮重复。修改工作区指南通过文件变化事实告知 Agent；是否读取由任务与 runtime 决定。新安装能力、peer 名册等静态信息在新会话或显式 full 模式中更新。

## 触发事实与资源指针

`thread-context` 提供：

- `thread_id`：Larkway 话题锚点；sticky 单聊（`p2p-<chat_id>`）与升级群主区会话（`lobby-<chat_id>`）另带 `session_key`。
- `message_id`、`chat_id`、`sender_is_owner`；发送者即 `user-message` 每行的 `ou_…:` 前缀，不另列。
- `is_new_thread`、`trigger_type`、`mention_type`、`scene_type`、`chat_type`。
- `feishu_thread_id`、`feishu_root_id`：平台实际话题和首楼标识。
- `raw_pointer`：读取当前原始消息的命令。
- `mentioned_others`：消息里本 bot 以外被 @ 的人（`姓名 (open_id)`，不含 @所有人）；`quoted_message`：话题内引用回复某条消息（被引用的不是话题首楼）时，读取被引用消息的命令。解析文本会去掉所有 @，引用回复的正文也不含被引用内容，这两行是唯一线索；有值时首轮和续轮都给。
- `attachments`、`images`、`feishu_doc_links`：资源指针。
- 不注入 `thread_turn_count`、`thread_has_task_card` 或 `turn_taking_limit`；这些不属于当前消息必要事实。

delta 续轮的 `thread-context` 只列会变化的事实，会话常量已在原生历史中：

- 每轮：`message_id`、`chat_id`。`chat_id` 在原生压缩后仍是回帖和取历史的锚点。
- 有值时：真实 `omt_` 话题的 `feishu_thread_id`；bot 使用宿主共享 lark-cli 配置（`lark_cli_isolated: false`）时的 `lark_cli_profile`（共享配置里靠 profile 选定本 bot 身份，原生压缩后首轮指针可能不在上下文中；独立配置目录只有本 bot 的 profile，不重复）；配置了 owner 时的 `sender_is_owner`；非空的 `attachments`、`images`、`feishu_doc_links`；`mentioned_others`、`quoted_message`；原始消息含解析文本之外的内容时附 `raw_pointer`（有附件、正文里有资源标记如 `![image]` 后接资源地址 / `<file key=…/>`、没有可读文本，或有上述 @ / 引用）。
- 偏离常态时：`trigger_type`（常态为 `topic_continuation`）、`mention_type`（`bot_or_user_mention` 与 `no_mention_metadata` 都算常态：是否带 mention 元数据取决于送达路径，不反映用户行为）。
- 只在完整 prompt 出现：`thread_id`、`session_key`、`is_new_thread`、`scene_type`、`chat_type`、`feishu_root_id`。

无法确认 bot 自身 open_id 时，保留全部实际 mention，不把唯一 mention 猜成 bot 自己。`top_level_message` / `group_message_opens_topic` 描述入口，不声称用户实际 @。

所有命令只是可选指针。当前用户消息和原生会话历史足够时，可以直接回答，不要求任何工具调用。

历史指针遵守真实标识：仅 `omt_` 话题 id 用于 `+threads-messages-list`；普通 `om_` 消息锚点和 `p2p-...` 会话键不作为该 API 的话题 id。单聊和无真实话题的消息提供 chat-history 指针。synthetic session key 不生成 root-message API 指针。

`lark-cli` 示例带本 bot 的 `--profile`（如有）和 `--as bot`。token 只传 env var 名称，不传值。文档链接出现时才附文档读取提示；仓库位置和 URL 是指针，不表示 bridge 已 clone/fetch/install。legacy 已准备的缓存可作为可选加速路径。

这些情况都不规定额外工作：

- 无附件不表示素材必然在首楼。
- “继续”“看上面”等短消息不自动要求重新拉取完整飞书历史。
- 第二次对话不自动要求建立任务卡。
- 一个工具失败不等于整个任务失败。
- 交付结果不要求统一导出飞书文档或采用固定模板。
- 缺少工具的诊断不自动授权安装或修改宿主环境。

## 输出：原生答案与可选 state

显式原生 `commentary` 的完成段落通过独立过程回复通道立即显示；它不是 final，不结束轮次，也不写任务评论。原生 final 仍按下文处理。运行中追加消息保留各自消息 ID、发送者、引用与资源指针，由 backend 的输入协议送入同一轮次；详见 [实时协作](live-collaboration.md)。

面向用户直接回答或说明实质进展，不播报例行工具/技能调用、内部步骤或轮次状态。卡片主区只展示当前答复，最终答复替换过程正文，较早回复默认折叠；不自动加“过程回复/本轮结果/本轮已结束”等标签。

Codex 使用原生 `final_answer` 通道：已知 final phase 的消息直接流式显示；phase 尚未确定时等待完成项，避免把 commentary 因 marker 误当答案。旧版无 phase 的 runtime 仍可在完成项中使用独立行 `LARKWAY_ANSWER_BEGIN` / `LARKWAY_ANSWER_END` marker。Claude 及暂未提供原生答案 phase 的 adapter 使用该 marker；marker 外文本不作为流式答案。

纯文字回答无需写 `state.json`、创建任务卡或维护摘要。完成原生 turn 即可；热进程可以继续驻留，不要求 Agent 退出其 runtime 进程。bridge 负责流式卡片、节流、finalize 和网络恢复，Agent 不自行 PATCH/PUT bridge 管理的卡片。

需要状态或结构化交互时，可原子替换本 session 的 `.larkway/state.json`。`status` 为必需字段；若显式填写 `updated_at`，使用本次写入的 ISO 时间。省略时间时 bridge 使用文件 mtime，旧文件不作为新一轮回复。

```json
{
  "status": "ready",
  "last_message": "请选择目标环境。",
  "choice_prompt": "部署到哪里？",
  "choices": [
    {"label": "测试环境", "value": "将本次修改部署到测试环境。"},
    {"label": "暂不部署", "value": "保留修改，本轮不部署。"}
  ]
}
```

| 字段 | 协议 |
|---|---|
| `status` | `ready`、`in_progress`、`failed`；由 Agent 描述任务结果（若写入 `suspended` / `waiting_human` / `waiting_for_input`，bridge 兼容归一为 `status: "ready"` 并自动记 `lifecycle: "suspended"`） |
| `lifecycle` / `title` | 可选会话生命周期（`processing`、`suspended`、`active`、`closed`）与短语义标题（最多 120 字符）；`suspended` 表示本轮已收尾但正等待人工确认/补充输入，卡片头默认标 `⏸ 等待确认`。群话题在开始执行时记为 `processing`（未捕获异常或 `/stop` 时回退原态）；无失败/停止、无挂起后台任务且未显式声明 `suspended` / `active` / 真实持续中声明时，群话题正常收尾自动收敛为 `closed`（非群话题收敛为 `active`）——若中途仅写过裸 `status: "in_progress"` 或仅用于进展心跳（未声明 `lifecycle` / `last_message` / `card_title` / `choices` / `questions`）、随后交付完整可信终稿且 `backgroundTasksPending === 0`，不会卡在 `processing`（真实 `backgroundTasksPending > 0`、显式 `lifecycle: "processing"` 或带 `last_message` / `card_title` 的 `in_progress` 仍保留 `processing`） |
| `waiting_on` / `blocking_reason` | `lifecycle: "suspended"` 时可选声明待响应对象（`ou_...` 或角色说明）与一句话阻塞原因；在启用 `group_lobby` 的群中同步高亮至该群原生群公告状态面板并按需发一条带真实 `omt_` 深链的顶层提醒，在普通群中不发群主区消息（仅在已关联 `task_handle` 且未另写 `blocked` 时机械同步阻塞评论） |
| `last_message` / `error` | 可选正文覆盖 / 错误说明；业务链接直接写在正文里 |
| `choices` / `choice_prompt` | 最多 5 个 `{label,value}` 单选按钮，点击后 `value` 逐字回传；与多题表单 100% 兼容 |
| `questions` / `question_form` | 可选结构化多题确认表单：`questions` 为 1–10 题数组（每题 `{id, prompt, options(2–8项, 可选 value/recommended), allow_skip?(默认 true)}`），`question_form` 为完整对象（`{questions, prompt?, allow_note?(默认 true), submit_label?(默认 "提交确认")}`）。非 `failed` 时隐含进入 `lifecycle: "suspended"`，渲染橙色 `⏸ 等待确认` 原生 CardKit 2.0 表单并通过 `decision.json` 原子校验消耗（详见 [实时协作](live-collaboration.md)）；软失败解析，非法结构不影响同文件其他有效字段；仅在完整 `state-contract` 中简要提示，绝不注入 delta 续轮 |
| `patrol_note` | 仅用于 `silent_triage` 后台静默巡检的可选简短备注（去首尾空白，最多 240 字符，软失败解析）；当本轮确认无风险并静默收口时，bridge 原子写入该群 `patrol-health.json` 并原地刷新群公告值守区，保持主群 0 消息（仅在 `silent_triage` 触发行提示） |
| `content_blocks` | 有序 markdown/image 块，最多 12 块、其中最多 4 图；非空时为主正文，图片 `img_key` 由 Agent 取得 |
| `card_progress` | 可选 `{message_id,text,plan_steps?}`，当前主卡的简短进展（文本最多 2,000 字符，可选最多 6 条 `{title,status}` 步骤清单）；运行中临时展示，`finalize` 时自动隐藏，不改变业务状态 |
| `response_surface.post.mentions` | `{user_id}` 数组，仅用于视觉 @ |
| `handoffs` | 最多 3 个 `{to,text}`；bridge 发带真实 at 标签的 post 并直递本地 peer，`text` 自包含 |
| `suppress_reply` / `react_emoji` | 群主区常驻会话（`lobby-<chat_id>`）可选：静默结束本轮不创建卡片，或仅给触发消息添加表情回应 |
| `topic_dispatches` | 群主区常驻会话可选：最多 3 个 `{anchor_message_id,prompt}`，在指定 `om_` 消息锚点拉起或续接标准话题会话 |
| `task_handle` | 仅已配置清单或已有任务关联时，在契约中介绍兼容接口；按需声明 `{create:{summary,due?}}`、`guid`、`note`、`due`/`due_reason`、`blocked`、`done`；不因聊天轮数自动要求使用 |

tasklist 候选行形如 `guid=… | summary=… | thread=omt_…`：`thread` 由 bridge 从描述里的 applink 机械提取（被摘录截断的 id 不提取；描述指向多个话题时不给出），是与本话题 `feishu_thread_id` 精确对照的信号；URL 本身不注入。完整 prompt 另附去掉 URL 的描述摘录。清单 guid 行 `task_handle_tasklist_guid` 与块同条件出现（有候选或已认领），首轮和续轮都带：认领只需要任务 guid，这一行是为已安装的旧版 task-handle skill 保留的块识别标志。delta 续轮的描述摘录只留给 `thread` 等于本话题 `feishu_thread_id` 的候选：候选随轮询变化，续轮才出现的候选此前没有注入过描述，而指向本话题的那一条正是认领会作用的对象，描述里的「由 X 创建」是区分同话题其他 bot 自建任务的依据（摘录的 200 字符上限只计链接以外的文字，链接保持完整、渲染时再去掉，所以 bridge 自建任务在长链接之后的这一行能看到）。已知取舍：续轮才出现、描述里没有话题链接的候选只带 guid 和 summary，agent 只能按 summary 判断。

任务分享入口的 `task-root` 块只暴露 guid、summary、回链、认领状态和刚认领事实。其评论模式由用户在任务中心确认完成；是否评论或声明交付由当前任务决定。该块替代 tasklist 候选块，避免提供冲突目标。

peer 卡片正文并非可靠的 peer 输入通道。需要交接时使用自包含的 `handoffs` 文本或真实 post + at 标签；不强制增加 ack、台账或 deadline 流程。

bridge 发本轮终卡的同时发出 `handoffs` 镜像 post：另一个 bridge 进程里的 peer 可能在本轮卡片定稿之前被唤醒（CardKit 定稿失败时，也可能早于兜底卡出现）；同一进程内的 peer 等终卡投递结束、本轮任务认领落地之后才收到。终卡投递失败时，已声明的 handoff 照常发出，本轮随后记为失败；bridge 生成的失败卡或兜底 post 追加一行「已交接给 <peer 显示名>」（多个用顿号分隔），只列生成那张卡时镜像 post 已经发出的 peer（CardKit 定稿失败后立即补发的兜底卡不含同一进程内的 peer：它的镜像要等终卡投递结束才发），没有已发出的交接则不加这一行；用户重新 @ 后重跑的一轮，或断线重连补抓（gap-fill）把这条消息重新投递后重跑的一轮，如果再次声明 handoff，peer 会再收到一次（agent 已跑完的轮次不走稳态自动重投）。

## 运行中沟通与卡片进展

主任务卡只显示显式 `card_progress:{message_id,text}`；`message_id` 必须是该活跃主卡的触发消息，摘要在实质变化时原子更新。普通 commentary 不自动展示，也不折叠或分段补发。

运行中追加输入带 `task_card_message_id`（主卡触发 ID）及 `ordinary_reply`（以当前输入为目标的 lark-cli bot 回复命令指针），并沿用 delta 精简规则（普通纯文本追问省略空附件/链接/@ 列表、常态 `trigger_type` 与非必要的 `raw_pointer`）。是否需要单独回应由 Agent 判断；需要时，追问答复、主动重要补充和需要真实 @ 人的沟通可由 Agent 使用原生工具发新普通消息；该指针不由 bridge 执行，不改变 Agent 权限或既有任务工作流。最终答案仍用于主任务的交付结论。

已有 native session 的输出契约版本变更时，仅补发一次完整 `state-contract`，不重复 workspace/peer 指针、不重开原生会话；版本随 session 记录保存。稳定续轮仍只发短 anchor。

## 连续性与预算

原生 runtime 管理会话历史与压缩。桥接 prompt 不假定 “resume 无压缩”，不把累积字符数解释为原生当前 context 用量。确需重开会话时，`session-reseed` 明确说明此前原生对话不在上下文中，并提供可用的摘要、转录摘录与文件指针；摘录可能不完整，不被视为事实完备的替代上下文。

renderer 为纯函数式转换：不读文件、不取飞书历史、不调用模型。行为测试约束最小 agent-workspace 问答：完整 prompt 少于 2,600 字符，delta 少于 410 字符。该预算不包含用户额外材料、peer 名册、repo 指针和知识地图。另有生产形态固定场景（3 个 peer、repo、4 条带 applink 描述的候选、已配置 owner，另含 sticky 单聊变体）按 backend 约束包装码点数（总长减去用户原文）：无候选 delta 不超过 550（Codex 532），每条候选行 delta 不超过 121、完整不超过 140。这些是字符预算，不冒充 tokenizer 统计或耗时测量。

新增 prompt 内容前先检查：它是必需通道协议、当前触发事实，还是 Agent 可以按任务自行决定的流程？后者应放在工作区指南或 skill，避免所有任务持续支付无关提示和工具成本。

## 契约 v3 的迁移边界

任务分享仅提供来源事实，不在 Agent 启动前自动认领，不附带任务关闭/评论流程。显式 state 声明、既有任务关联与输出 API 保留；原有自动认领行为不再作为新输入的默认。其他已启用的历史任务扩展不在本次重构范围内，不能据此声称已移除全部任务子系统。

契约升级只在下一次正常输入时重发输出协议，不启动新 turn、不更换 native session、不主动通知运行中的 Agent 重读规则。旧运行上下文中的指令不会被后台擦除。既有用户角色里要求通知或验收的规则仍由该角色管理。
