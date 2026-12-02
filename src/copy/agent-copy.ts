// 锁定文案逐字镜像自 docs/agent-copy.md；契约测试直接核对事实源。
export const TOOL_DESCRIPTIONS = {
  help: "查询任意工具完整手册、参数语义与示例；不传 tool 返回工具索引。",
  gateway_status: "查看本地 Gateway 健康状态、LS 连通性、Project 数与待发队列概况。",
  list_projects: "列出活跃 Project、工作区路径与 Project Alias；支持标准子串或正则过滤。",
  list_conversations: "列出或检索 Conversation 及其工作区；支持项目过滤、正则及消费 @[conversation] 的 ID/前缀/标题。",
  read_conversation_messages: "跨项目结构化阅读 Conversation 消息；初次按 mode: outline -> turns -> step 逐级深入。",
  create_conversation: "在指定 Project 或 outside-of-project 创建新 Conversation；须提供初始 prompt，可指定模型。",
  update_conversation: "更新 Conversation 标注（标题、置顶、星标、归档、运行时标签或分组）。",
  delete_conversation: "两阶段安全删除 Conversation：首次省略 confirmToken 预演风险清单，获用户许可后携令牌确认。",
  manage_project_alias: "列出、设置或删除自定义 Project Alias，用于跨项目可读寻址。",
  send_message: "向已初始化 Conversation 异步发信并记入 Mailbox Thread；目标忙时按 ifBusy 入队、拒发或替换。",
  wait_reply: "短超时等待指定线程显式回信或目标回合结束（默认 30s，上限 120s）。",
  manage_queue: "查看或取消 Dispatch Queue 待发信封，及按线程检索 Mailbox Thread 历史。",
} as const;

export type ToolName = keyof typeof TOOL_DESCRIPTIONS;

export const PARAM_DESCRIPTIONS = {
  query: "搜索词；默认子串匹配，matchMode=\"regex\" 时按正则匹配",
  pattern: "搜索词；默认子串匹配，matchMode=\"regex\" 时按正则匹配",
  matchMode: "匹配模式：substring（默认）或 regex",
  project: "目标 Project 的 projectId、Project Alias 或目录简称",
  conversation: "目标 Conversation 的精确 UUID、唯一短前缀或标题",
  "read_conversation_messages.mode": "渐进视图：outline（目录）| turns（正文）| step（单步原文）",
  "manage_queue.mode": "操作模式：queue | threads | thread_detail | cancel",
  ifBusy: "忙碌策略：queue（默认）| reject | replace_pending",
  fromConversationId: "发送方 Conversation ID；期望回信时传入当前会话 ID",
  confirmToken: "Dry-Run 阶段签发的一次性确认令牌；留空则仅预演",
  model: "模型档位（flash_lite/flash/pro）或完整模型 ID",
} as const;

export const HELP_INDEX = [
  "agy-easy-manager 工具索引（调 help({ tool: \"<名称>\" }) 查完整手册）：",
  "[发现与阅读]",
  "- list_projects: 列出/搜索 Project、工作区与别名",
  "- list_conversations: 列出/搜索 Conversation 与工作区（兼容 @[conversation]）",
  "- read_conversation_messages: 三层渐进阅读（outline -> turns -> step）",
  "[生命周期与别名]",
  "- create_conversation: 创建带初始 prompt 的新 Conversation（支持指定模型）",
  "- update_conversation: 更新标题、置顶、星标、归档、运行时标签与分组",
  "- delete_conversation: 两阶段 Dry-Run 确认删除 Conversation",
  "- manage_project_alias: 增删查自定义 Project Alias",
  "[跨会话通信与队列]",
  "- send_message: 异步发信（支持跨项目、线程关联与 ifBusy 策略）",
  "- wait_reply: 短超时等待显式回信或目标回合完成",
  "- manage_queue: 查看/取消 Dispatch Queue 及检索 Mailbox Thread",
  "[系统与帮助]",
  "- gateway_status: 检查 Gateway、LS 连通性与队列概况",
  "- help: 查询本索引或指定工具完整手册",
].join("\n");

export const HELP_MANUALS = {
  help: [
    "用途：按需获取工具索引或单个工具的完整参数说明、行为边界与调用示例。",
    "参数：",
    "- tool（可选）：工具名；省略时返回全部工具分组索引。",
    "示例：help({ tool: \"read_conversation_messages\" })",
  ].join("\n"),
  gateway_status: [
    "用途：检查本地 Gateway 健康状态、与 Antigravity LS 的连通性、已知 Project 数与待发队列概况。",
    "参数：无。",
    "返回：version、uptimeSec、lsConnected、projectCount（分页触顶时附 projectCountTruncated）、queuedEnvelopeCount、activeWaiters。",
    "示例：gateway_status({})",
  ].join("\n"),
  list_projects: [
    "用途：列出活跃 Project 及其工作区路径、自动目录简称与自定义 Project Alias。",
    "参数：",
    "- query（可选）：过滤 Project 名称、别名或工作区路径。",
    "- matchMode（可选）：substring（默认，忽略大小写）或 regex。",
    "边界：非法正则直接返回参数错误；新建尚无会话的 Project 需待产生首个 Conversation 后自动发现。",
    "示例：list_projects({ query: \"vsidian|easy\", matchMode: \"regex\" })",
  ].join("\n"),
  list_conversations: [
    "用途：列出或检索 Conversation 及其绑定工作区，原生支持消费 @[conversation] 提供的 UUID、短前缀或标题。",
    "参数：",
    "- project（可选）：按 projectId、Project Alias 或目录简称过滤；省略查全机。",
    "- query（可选）：匹配标题、摘要、UUID 或短前缀。",
    "- matchMode（可选）：substring（默认）或 regex。",
    "- tags（可选）：按不可变创建标签（metadata.tags）过滤。",
    "- includeArchived（可选）：是否包含已归档会话，默认 false。",
    "- runState（可选）：按 RUN_STATE_IDLE / RUN_STATE_RUNNING 过滤。",
    "- pageSize / pageToken（可选）：分页控制，默认 20，最大 100。",
    "示例：list_conversations({ project: \"vsidian\", query: \"Markdown\", includeArchived: false })",
  ].join("\n"),
  read_conversation_messages: [
    "用途：跨 Project 以确定性结构抽取阅读 Conversation 消息，避免读取整份原始 transcript.jsonl。",
    "推荐路径：初次调用依次按 outline -> turns -> step 逐级深入。",
    "参数：",
    "- conversation（必填）：精确 UUID、唯一短前缀或可唯一匹配的标题。",
    "- mode（可选，默认 outline）：",
    "  - outline：每轮返回 turnIndex、stepRange、时间、模型、输入首句、折叠工具计数、最终回复摘要、错误标记。",
    "  - turns：纯净人机与系统消息正文（剔除 thinking 与 GENERIC 大段输出），保留折叠工具名清单。",
    "  - step：按 stepIndex 从完整转录分片读取单一步骤原文。",
    "- tail / turnRange（turns 模式可选）：tail 默认 5（最近 N 轮）；turnRange 为 [start, end]。",
    "- query / matchMode（turns 模式可选）：按子串或正则筛选命中回合。",
    "- maxChars（turns 模式可选，默认 12000）：正文字符预算上限，超长截断并给钻取提示。",
    "- stepIndex / offset / limit（step 模式）：stepIndex 必填；offset 默认 0，limit 默认 4000。",
    "示例：read_conversation_messages({ conversation: \"5ff1d54f\", mode: \"outline\" })",
  ].join("\n"),
  create_conversation: [
    "用途：在指定 Project（或 outside-of-project）创建并冷启动新 Conversation。",
    "参数：",
    "- prompt（必填，非空）：首条任务指令；禁止创建无法被跨会话唤醒的 0 轮空 Conversation。",
    "- project（可选）：projectId、Project Alias 或目录简称；省略或传 \"outside-of-project\" 时无工作区绑定。",
    "- model（可选，默认 flash）：档位别名（flash_lite / flash / pro）或完整模型 ID；非法值透传可用模型列表。",
    "- title（可选）：初始展示标题。",
    "- tags（可选）：写入不可变 metadata.tags，供 list_conversations 过滤。",
    "限制：不支持对已有 Conversation 原地切换模型。",
    "示例：create_conversation({ project: \"agy-easy-manager\", model: \"flash\", title: \"接口核查\", prompt: \"检查路由测试覆盖\" })",
  ].join("\n"),
  update_conversation: [
    "用途：局部更新既有 Conversation 的可变 annotations（未传字段保持不变）。",
    "参数：",
    "- conversation（必填）：精确 UUID、唯一短前缀或唯一标题。",
    "- title / archived / pinned / starred（可选）：更新标题或状态标记。",
    "- tags（可选）：更新可变 annotations.tags（与创建期 metadata.tags 独立）。",
    "- conversationGroupId（可选）：设置分组 ID；传空串 \"\" 清空分组。",
    "示例：update_conversation({ conversation: \"5ff1d54f\", pinned: true, title: \"S3 后台保活\" })",
  ].join("\n"),
  delete_conversation: [
    "用途：永久删除一个或多个 Conversation；强制两阶段 Dry-Run Token 二次确认。",
    "阶段 1（Dry-Run）：仅传 conversations，省略 confirmToken；返回每个目标的标题、Project、工作区、runState、最后更新时间、回合数、风险告警（运行中/置顶/星标）及 120s 有效的一次性 confirmToken。",
    "阶段 2（执行）：向用户展示预览并获明确许可后，携带完全一致的 conversations 列表与 confirmToken 再次调用。",
    "参数：",
    "- conversations（必填）：单个或批量 Conversation 标识数组。",
    "- confirmToken（可选）：阶段 1 签发的确认令牌。",
    "示例：delete_conversation({ conversations: [\"5ff1d54f\"] })",
  ].join("\n"),
  manage_project_alias: [
    "用途：管理自定义 Project Alias，用于多项目同名目录消歧或简短寻址。",
    "参数：",
    "- action（必填）：list | set | remove。",
    "- alias（set/remove 必填）：可读别名字符串。",
    "- projectId（set 必填）：目标 Project 的真实 UUID。",
    "示例：manage_project_alias({ action: \"set\", alias: \"vsidian\", projectId: \"7d105ded-16fb-435c-8bd7-2fe882f69a79\" })",
  ].join("\n"),
  send_message: [
    "用途：向同项目或跨项目已初始化 Conversation 异步发送受控 Envelope，记入 Mailbox Thread 并唤醒目标。",
    "参数：",
    "- to（必填）：目标 Conversation 的 UUID、唯一短前缀或唯一标题。",
    "- content（必填）：消息正文。",
    "- title（可选）：目标端消息展示标题。",
    "- fromConversationId（可选）：发送方 Conversation ID；期望对方回信时传入当前会话 ID。",
    "- threadId（可选）：归入既有 Mailbox Thread；省略时自动新建线程。",
    "- ifBusy（可选，默认 queue）：目标正忙或已有排队时的 Busy Policy：",
    "  - queue：进入该目标的网关串行 Dispatch Queue，待空闲后顺次投递。",
    "  - reject：立即拒发并返回目标状态与当前排队数。",
    "  - replace_pending：用本消息替换同线程尚未派发的旧排队信封。",
    "边界：0 轮未初始化空会话会直接拦截报错；内置 hopCount<=5 防环路、频控与短时重复去重。",
    "示例：send_message({ to: \"5ff1d54f\", fromConversationId: \"<当前ID>\", content: \"请同步最新测试结论\", ifBusy: \"queue\" })",
  ].join("\n"),
  wait_reply: [
    "用途：短超时阻塞等待指定线程或目标 Conversation 的新回复，识别显式回信与回合结束双信号。",
    "参数：",
    "- threadId（必填）：send_message 返回的 Mailbox Thread ID。",
    "- timeoutSec（可选，默认 30，上限 120）：最大等待秒数。",
    "返回：",
    "- replyKind=\"explicit\"：对方主动向同线程回信，返回回信正文。",
    "- replyKind=\"turn_completed\"：在宿主转录可靠匹配已派发信封且该新回合结束后，返回对应 L1 最终回复；无法可靠匹配时不取最新回复兜底。",
    "- status=\"timed_out\"：超时未完成，消息仍在正常执行。",
    "示例：wait_reply({ threadId: \"thr_01...\", timeoutSec: 30 })",
  ].join("\n"),
  manage_queue: [
    "用途：查看或取消网关本地 Dispatch Queue 待发信封，及检索 Mailbox Thread 与 Envelope 历史。",
    "参数：",
    "- mode（必填）：",
    "  - queue：查看待发队列（可按 conversation 过滤）。",
    "  - threads：分页列出 Mailbox Thread（可按 project / conversation 过滤）。",
    "  - thread_detail：按 threadId 查看该线程全部 Envelope 与投递状态。",
    "  - cancel：按 envelopeId 取消尚未派发给 LS 的排队信封。",
    "- conversation / threadId / envelopeId（按 mode 传入）。",
    "示例：manage_queue({ mode: \"cancel\", envelopeId: \"env_01...\" })",
  ].join("\n"),
} as const satisfies Record<ToolName, string>;

export const NEXT_STEP_TEMPLATES = {
  read_conversation_messages_outline: "已返回目录。调 read_conversation_messages({conversation:\"{{id}}\",mode:\"turns\",tail:5})。",
  read_conversation_messages_turns: "查详情调 read_conversation_messages({conversation:\"{{id}}\",mode:\"step\",stepIndex:<步号>})。",
  read_conversation_messages_turns_truncated: "正文已截断。缩小 turnRange，或传 mode: \"step\" 与 stepIndex 钻取单步原文。",
  read_conversation_messages_step_remaining: "当前步骤仍有剩余内容，传 offset: {{nextOffset}} 继续分片读取。",
  list_projects: "用返回的 projectId 或 alias 调 list_conversations({ project: \"<id或alias>\" }) 查看会话。",
  list_conversations_next_page: "传 pageToken: \"{{nextPageToken}}\" 翻页；阅读会话先调 read_conversation_messages(mode=\"outline\")。",
  list_conversations_last_page: "阅读会话先调 read_conversation_messages({ conversation: \"<id>\", mode: \"outline\" })，发信调 send_message。",
  delete_conversation_dry_run: "尚未删除。向用户展示以上风险清单并获许可后，{{ttlSeconds}}s 内携原目标 ID 与 confirmToken 再次调用 delete_conversation。",
  send_message_dispatched: "已派发（threadId={{threadId}}）。等回复调 wait_reply，查记录调 manage_queue(mode=\"thread_detail\")。",
  send_message_queued: "目标正忙，已排第 {{position}} 位（threadId={{threadId}}）。可调 manage_queue 撤回，或设 ifBusy=\"replace_pending\" 覆盖。",
  send_message_replaced: "已替换同线程尚未派发的旧排队信封（threadId={{threadId}}），待目标空闲后派发。",
  wait_reply_timed_out: "等待超时，目标可能仍在运行。可稍后重试 wait_reply，或调 read_conversation_messages(mode=\"outline\") 查进展。",
  manage_queue_threads: "调 manage_queue({ mode: \"thread_detail\", threadId: \"<threadId>\" }) 查看完整信封与状态流转。",
  invalid_argument: "参数无效，调 help({ tool: \"{{toolName}}\" }) 查看完整参数与示例。",
} as const;

export type NextStepKey = keyof typeof NEXT_STEP_TEMPLATES;

export function renderNextStep(
  key: NextStepKey,
  variables: Readonly<Record<string, string | number>> = {},
): string {
  return NEXT_STEP_TEMPLATES[key].replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) throw new Error("Missing nextStep template variable");
    return String(variables[name]);
  });
}

export const PLUGIN_RULES_MD = [
  "# agy-easy-manager 插件规则",
  "",
  "- **用户许可门禁**：执行跨 Project 操作（发信、创建、修改）或确认 `delete_conversation` 前，先向用户说明目标 Project、Conversation 标题/ID 与影响范围并取得明确许可；删除先经 Dry-Run 预览展示风险清单，获批后再携 `confirmToken` 执行。",
  "- **渐进阅读优先**：查阅其他 Conversation 历史时，优先调用 `read_conversation_messages` 并按 `outline` -> `turns` -> `step` 逐级深入，替代直接读取原始 `transcript.jsonl`。",
  "- **寻址与回信上下文**：用户经 `@[conversation]` 引用会话时直接消费其 `Conversation ID`；调用 `send_message` 且期望回传时传入当前会话 `fromConversationId`；需查完整参数与边界时调用 `help`。",
].join("\n");
