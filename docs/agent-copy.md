# 模型可见文案与指引契约（Agent-Facing Copy Single Source of Truth）

> **原样消费契约（致所有实现代理 / Codex）**：本文件是 `agy-easy-manager` 全部模型可见文案（MCP 工具 `description`、`help` 手册、响应内嵌 `nextStep` 提示、插件 `rules/AGENTS.md`）的**唯一事实源**。实现代码必须**逐字原样复用**本文定义的字符串与模板（仅替换 `{{placeholder}}` 动态变量），禁止防御性扩写、追加免责声明、重复 JSON Schema 已有字段说明或私自新增提示条款。

## 硬性长度与反膨胀护栏（纳入契约测试断言）

- 单条 MCP 工具 `description`：**≤ 80 字符**，单行，不含换行符。
- 插件常驻规则 `rules/AGENTS.md`：**≤ 10 行**（含标题与空行）。
- `help()` 索引输出：**≤ 20 行**；单个工具手册：**≤ 25 行**。
- 响应 `nextStep` 字段：**≤ 120 字符**，单行。
- JSON Schema 属性描述：仅对枚举语义或非自明格式添加 **≤ 25 字符**短注；自明基础字段（如 `title`、`content`、`pinned`、`starred`、`archived`、`pageSize`、`pageToken`）不写冗余长注。

---

## 一、12 个 MCP 工具精简 `description`（Tier 1 常驻指针）

| 工具名 | 锁定 `description`（逐字复用） |
|---|---|
| `help` | `查询任意工具完整手册、参数语义与示例；不传 tool 返回工具索引。` |
| `gateway_status` | `查看本地 Gateway 健康状态、LS 连通性、Project 数与待发队列概况。` |
| `list_projects` | `列出活跃 Project、工作区路径与 Project Alias；支持标准子串或正则过滤。` |
| `list_conversations` | `列出或检索 Conversation 及其工作区；支持项目过滤、正则及消费 @[conversation] 的 ID/前缀/标题。` |
| `read_conversation_messages` | `跨项目结构化阅读 Conversation 消息；初次按 mode: outline -> turns -> step 逐级深入。` |
| `create_conversation` | `在指定 Project 或 outside-of-project 创建新 Conversation；须提供初始 prompt，可指定模型。` |
| `update_conversation` | `更新 Conversation 标注（标题、置顶、星标、归档、运行时标签或分组）。` |
| `delete_conversation` | `两阶段安全删除 Conversation：首次省略 confirmToken 预演风险清单，获用户许可后携令牌确认。` |
| `manage_project_alias` | `列出、设置或删除自定义 Project Alias，用于跨项目可读寻址。` |
| `send_message` | `向已初始化 Conversation 异步发信并记入 Mailbox Thread；目标忙时按 ifBusy 入队、拒发或替换。` |
| `wait_reply` | `短超时等待指定线程显式回信或目标回合结束（默认 30s，上限 120s）。` |
| `manage_queue` | `查看或取消 Dispatch Queue 待发信封，及按线程检索 Mailbox Thread 历史。` |

### 非自明参数短注清单（Schema `.describe()` 仅允许使用下列精简短注）

- `query` / `pattern`：`搜索词；默认子串匹配，matchMode="regex" 时按正则匹配`
- `matchMode`：`匹配模式：substring（默认）或 regex`
- `project`：`目标 Project 的 projectId、Project Alias 或目录简称`
- `conversation`：`目标 Conversation 的精确 UUID、唯一短前缀或标题`
- `mode`（`read_conversation_messages`）：`渐进视图：outline（目录）| turns（正文）| step（单步原文）`
- `mode`（`manage_queue`）：`操作模式：queue | threads | thread_detail | cancel`
- `ifBusy`：`忙碌策略：queue（默认入队）| reject（拒发）| replace_pending（替换同线程待发）`
- `fromConversationId`：`发送方 Conversation ID；期望回信时传入当前会话 ID`
- `confirmToken`：`Dry-Run 阶段签发的一次性确认令牌；留空则仅预演`
- `model`：`模型档位（flash_lite/flash/pro）或完整模型 ID`

---

## 二、`help` 工具完整手册（Tier 2 按需披露）

### 2.1 无参索引（`help()`）

```text
agy-easy-manager 工具索引（调 help({ tool: "<名称>" }) 查完整手册）：
[发现与阅读]
- list_projects: 列出/搜索 Project、工作区与别名
- list_conversations: 列出/搜索 Conversation 与工作区（兼容 @[conversation]）
- read_conversation_messages: 三层渐进阅读（outline -> turns -> step）
[生命周期与别名]
- create_conversation: 创建带初始 prompt 的新 Conversation（支持指定模型）
- update_conversation: 更新标题、置顶、星标、归档、运行时标签与分组
- delete_conversation: 两阶段 Dry-Run 确认删除 Conversation
- manage_project_alias: 增删查自定义 Project Alias
[跨会话通信与队列]
- send_message: 异步发信（支持跨项目、线程关联与 ifBusy 策略）
- wait_reply: 短超时等待显式回信或目标回合完成
- manage_queue: 查看/取消 Dispatch Queue 及检索 Mailbox Thread
[系统与帮助]
- gateway_status: 检查 Gateway、LS 连通性与队列概况
- help: 查询本索引或指定工具完整手册
```

### 2.2 单工具完整手册（`help({ tool: "<name>" })`）

#### `help`
```text
用途：按需获取工具索引或单个工具的完整参数说明、行为边界与调用示例。
参数：
- tool（可选）：工具名；省略时返回全部工具分组索引。
示例：help({ tool: "read_conversation_messages" })
```

#### `gateway_status`
```text
用途：检查本地 Gateway 健康状态、与 Antigravity LS 的连通性、已知 Project 数与待发队列概况。
参数：无。
返回：version、uptimeSec、lsConnected、projectCount、queuedEnvelopeCount、activeWaiters。
示例：gateway_status({})
```

#### `list_projects`
```text
用途：列出活跃 Project 及其工作区路径、自动目录简称与自定义 Project Alias。
参数：
- query（可选）：过滤 Project 名称、别名或工作区路径。
- matchMode（可选）：substring（默认，忽略大小写）或 regex。
边界：非法正则直接返回参数错误；新建尚无会话的 Project 需待产生首个 Conversation 后自动发现。
示例：list_projects({ query: "vsidian|easy", matchMode: "regex" })
```

#### `list_conversations`
```text
用途：列出或检索 Conversation 及其绑定工作区，原生支持消费 @[conversation] 提供的 UUID、短前缀或标题。
参数：
- project（可选）：按 projectId、Project Alias 或目录简称过滤；省略查全机。
- query（可选）：匹配标题、摘要、UUID 或短前缀。
- matchMode（可选）：substring（默认）或 regex。
- tags（可选）：按不可变创建标签（metadata.tags）过滤。
- includeArchived（可选）：是否包含已归档会话，默认 false。
- runState（可选）：按 RUN_STATE_IDLE / RUN_STATE_RUNNING 过滤。
- pageSize / pageToken（可选）：分页控制，默认 20，最大 100。
示例：list_conversations({ project: "vsidian", query: "Markdown", includeArchived: false })
```

#### `read_conversation_messages`
```text
用途：跨 Project 以确定性结构抽取阅读 Conversation 消息，避免读取整份原始 transcript.jsonl。
推荐路径：初次调用依次按 outline -> turns -> step 逐级深入。
参数：
- conversation（必填）：精确 UUID、唯一短前缀或可唯一匹配的标题。
- mode（可选，默认 outline）：
  - outline：每轮返回 turnIndex、stepRange、时间、模型、输入首句、折叠工具计数、最终回复摘要、错误标记。
  - turns：纯净人机与系统消息正文（剔除 thinking 与 GENERIC 大段输出），保留折叠工具名清单。
  - step：按 stepIndex 从完整转录分片读取单一步骤原文。
- tail / turnRange（turns 模式可选）：tail 默认 5（最近 N 轮）；turnRange 为 [start, end]。
- query / matchMode（turns 模式可选）：按子串或正则筛选命中回合。
- maxChars（turns 模式可选，默认 12000）：正文字符预算上限，超长截断并给钻取提示。
- stepIndex / offset / limit（step 模式）：stepIndex 必填；offset 默认 0，limit 默认 4000。
示例：read_conversation_messages({ conversation: "5ff1d54f", mode: "outline" })
```

#### `create_conversation`
```text
用途：在指定 Project（或 outside-of-project）创建并冷启动新 Conversation。
参数：
- prompt（必填，非空）：首条任务指令；禁止创建无法被跨会话唤醒的 0 轮空 Conversation。
- project（可选）：projectId、Project Alias 或目录简称；省略或传 "outside-of-project" 时无工作区绑定。
- model（可选，默认 flash）：档位别名（flash_lite / flash / pro）或完整模型 ID；非法值透传可用模型列表。
- title（可选）：初始展示标题。
- tags（可选）：写入不可变 metadata.tags，供 list_conversations 过滤。
限制：不支持对已有 Conversation 原地切换模型。
示例：create_conversation({ project: "agy-easy-manager", model: "flash", title: "接口核查", prompt: "检查路由测试覆盖" })
```

#### `update_conversation`
```text
用途：局部更新既有 Conversation 的可变 annotations（未传字段保持不变）。
参数：
- conversation（必填）：精确 UUID、唯一短前缀或唯一标题。
- title / archived / pinned / starred（可选）：更新标题或状态标记。
- tags（可选）：更新可变 annotations.tags（与创建期 metadata.tags 独立）。
- conversationGroupId（可选）：设置分组 ID；传空串 "" 清空分组。
示例：update_conversation({ conversation: "5ff1d54f", pinned: true, title: "S3 后台保活" })
```

#### `delete_conversation`
```text
用途：永久删除一个或多个 Conversation；强制两阶段 Dry-Run Token 二次确认。
阶段 1（Dry-Run）：仅传 conversations，省略 confirmToken；返回每个目标的标题、Project、工作区、runState、最后更新时间、回合数、风险告警（运行中/置顶/星标）及 120s 有效的一次性 confirmToken。
阶段 2（执行）：向用户展示预览并获明确许可后，携带完全一致的 conversations 列表与 confirmToken 再次调用。
参数：
- conversations（必填）：单个或批量 Conversation 标识数组。
- confirmToken（可选）：阶段 1 签发的确认令牌。
示例：delete_conversation({ conversations: ["5ff1d54f"] })
```

#### `manage_project_alias`
```text
用途：管理自定义 Project Alias，用于多项目同名目录消歧或简短寻址。
参数：
- action（必填）：list | set | remove。
- alias（set/remove 必填）：可读别名字符串。
- projectId（set 必填）：目标 Project 的真实 UUID。
示例：manage_project_alias({ action: "set", alias: "vsidian", projectId: "7d105ded-16fb-435c-8bd7-2fe882f69a79" })
```

#### `send_message`
```text
用途：向同项目或跨项目已初始化 Conversation 异步发送受控 Envelope，记入 Mailbox Thread 并唤醒目标。
参数：
- to（必填）：目标 Conversation 的 UUID、唯一短前缀或唯一标题。
- content（必填）：消息正文。
- title（可选）：目标端消息展示标题。
- fromConversationId（可选）：发送方 Conversation ID；期望对方回信时传入当前会话 ID。
- threadId（可选）：归入既有 Mailbox Thread；省略时自动新建线程。
- ifBusy（可选，默认 queue）：目标正忙或已有排队时的 Busy Policy：
  - queue：进入该目标的网关串行 Dispatch Queue，待空闲后顺次投递。
  - reject：立即拒发并返回目标状态与当前排队数。
  - replace_pending：用本消息替换同线程尚未派发的旧排队信封。
边界：0 轮未初始化空会话会直接拦截报错；内置 hopCount<=5 防环路、频控与短时重复去重。
示例：send_message({ to: "5ff1d54f", fromConversationId: "<当前ID>", content: "请同步最新测试结论", ifBusy: "queue" })
```

#### `wait_reply`
```text
用途：短超时阻塞等待指定线程或目标 Conversation 的新回复，识别显式回信与回合结束双信号。
参数：
- threadId（必填）：send_message 返回的 Mailbox Thread ID。
- timeoutSec（可选，默认 30，上限 120）：最大等待秒数。
返回：
- replyKind="explicit"：对方主动向同线程回信，返回回信正文。
- replyKind="turn_completed"：对方完成本轮回答进入 IDLE（未显式回信），自动返回其最新一轮 L1 最终回复。
- status="timed_out"：超时未完成，消息仍在正常执行。
示例：wait_reply({ threadId: "thr_01...", timeoutSec: 30 })
```

#### `manage_queue`
```text
用途：查看或取消网关本地 Dispatch Queue 待发信封，及检索 Mailbox Thread 与 Envelope 历史。
参数：
- mode（必填）：
  - queue：查看待发队列（可按 conversation 过滤）。
  - threads：分页列出 Mailbox Thread（可按 project / conversation 过滤）。
  - thread_detail：按 threadId 查看该线程全部 Envelope 与投递状态。
  - cancel：按 envelopeId 取消尚未派发给 LS 的排队信封。
- conversation / threadId / envelopeId（按 mode 传入）。
示例：manage_queue({ mode: "cancel", envelopeId: "env_01..." })
```

---

## 三、响应内嵌 `nextStep` 提示模板（Progressive Branch Pointers）

所有分层、分页、排队或预演响应在顶层返回 `nextStep` 字符串；仅命中对应分支时输出以下锁定模板：

| 触发分支 | 锁定 `nextStep` 模板（单行 ≤ 120 字符） |
|---|---|
| `read_conversation_messages` (`outline`) | `已返回目录。调 read_conversation_messages({ conversation: "{{id}}", mode: "turns", tail: 5 }) 读正文。` |
| `read_conversation_messages` (`turns`, 未截断) | `需查工具输出或报错时，调 read_conversation_messages({ conversation: "{{id}}", mode: "step", stepIndex: <步号> })。` |
| `read_conversation_messages` (`turns`, 已截断) | `正文已截断。缩小 turnRange，或调 read_conversation_messages({ conversation: "{{id}}", mode: "step", stepIndex: <步号> })。` |
| `read_conversation_messages` (`step`, 有剩余分片) | `当前步骤仍有剩余内容，传 offset: {{nextOffset}} 继续分片读取。` |
| `list_projects` | `用返回的 projectId 或 alias 调 list_conversations({ project: "<id或alias>" }) 查看会话。` |
| `list_conversations` (有 `nextPageToken`) | `传 pageToken: "{{nextPageToken}}" 翻页；阅读会话先调 read_conversation_messages(mode="outline")。` |
| `list_conversations` (末页) | `阅读会话先调 read_conversation_messages({ conversation: "<id>", mode: "outline" })，发信调 send_message。` |
| `delete_conversation` (Dry-Run 预演) | `尚未删除。向用户展示以上风险清单并获许可后，{{ttlSeconds}}s 内携原目标 ID 与 confirmToken 再次调用 delete_conversation。` |
| `send_message` (`dispatched`) | `已派发（threadId={{threadId}}）。等回复调 wait_reply，查记录调 manage_queue(mode="thread_detail")。` |
| `send_message` (`queued`) | `目标正忙，已排第 {{position}} 位（threadId={{threadId}}）。可调 manage_queue 撤回，或设 ifBusy="replace_pending" 覆盖。` |
| `send_message` (`replaced`) | `已替换同线程尚未派发的旧排队信封（threadId={{threadId}}），待目标空闲后派发。` |
| `wait_reply` (`timed_out`) | `等待超时，目标可能仍在运行。可稍后重试 wait_reply，或调 read_conversation_messages(mode="outline") 查进展。` |
| `manage_queue` (`threads`) | `调 manage_queue({ mode: "thread_detail", threadId: "<threadId>" }) 查看完整信封与状态流转。` |
| 参数校验错误兜底 | `参数无效，调 help({ tool: "{{toolName}}" }) 查看完整参数与示例。` |

---

## 四、插件常驻规则 `rules/AGENTS.md` 定稿（Always-Loaded，严控 ≤ 10 行）

打包至插件目录 `rules/AGENTS.md` 时**逐字使用以下内容**（共 5 行，零防御性冗余）：

```markdown
# agy-easy-manager 插件规则

- **用户许可门禁**：执行跨 Project 操作（发信、创建、修改）或确认 `delete_conversation` 前，先向用户说明目标 Project、Conversation 标题/ID 与影响范围并取得明确许可；删除先经 Dry-Run 预览展示风险清单，获批后再携 `confirmToken` 执行。
- **渐进阅读优先**：查阅其他 Conversation 历史时，优先调用 `read_conversation_messages` 并按 `outline` -> `turns` -> `step` 逐级深入，替代直接读取原始 `transcript.jsonl`。
- **寻址与回信上下文**：用户经 `@[conversation]` 引用会话时直接消费其 `Conversation ID`；调用 `send_message` 且期望回传时传入当前会话 `fromConversationId`；需查完整参数与边界时调用 `help`。
```
