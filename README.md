# AGY Easy Manager

![AGY Easy Manager 首屏横幅](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/hero-banner.png)

**让当前窗口的 Agent 替你跑腿：跨项目找会话、翻历史、互相传话、排队等结果**。

以前同时推进多个项目，你总得在好几个 Antigravity 窗口之间轮着切换、手动复制粘贴传话、翻侧边栏找旧记录、逐个点开新建或清理会话。装上 `AGY Easy Manager` 后，你不用离开当前聊天窗口，也不用记任何底层工具名——**直接用自然语言提一句，Agent 就能替你安全完成这些原本必须人工手操的跨项目协作**。

插件基于 Antigravity 官方旁路网关、Stdio MCP 与生命周期钩子运行于本机回环（Node.js ≥24，零外部编译依赖），不修改全局 `config.json`、不劫持官方远控。

[给 Agent 的新能力](#给你的-agent-装上这些新能力) · [实机界面实拍](#实机界面与开箱体验) · [真宿主探针实测](#真实宿主探针实测) · [工作原理与边界](#零侵入官方通道架构) · [一句话安装](#一句话安装与启用) · [进阶与运维](#进阶与运维)

---

## 给你的 Agent 装上这些新能力

你在 Antigravity 里始终只需要面对当前这一个聊天框。装上插件后，原本需要你切窗口、复制粘贴、人肉盯进度的操作，现在全部交由 Agent 在后台代劳：

| 以前必须你亲自手操 | 现在 Agent 直接替你做到 | 你在聊天窗口只需说 |
| --- | --- | --- |
| **两个窗口轮着切、手动搬运消息**：在项目 A 问完，复制结论贴进项目 B，等 B 跑完再切回去把答案贴回 A | **自动跨项目传话与排队等回执**：把任务直接派给另一个项目的会话并等它答复；对方正忙就自动排队，不打断当前工作，也不会把上一轮旧回复串线带回来 | 「让后端仓库的接口联调会话帮我核对返回字段，如果它正忙就排队，等跑完把结论告诉我」 |
| **人肉翻旧窗口、摘抄上下文**：为了参考另一个会话的排查结果，切过去翻半天复制重点；如果硬塞整份记录又直接撑爆上下文 | **跨会话省流翻阅与摘要**：直接翻看任意项目的历史对话——先快速扫目录定位到关键几轮，再只抽取纯净问答正文，把 3.19 MiB 大长会话压到 0.15% | 「帮我翻一下 `@[某会话]` 最近一次的根因分析，直接总结给我」 |
| **侧边栏大海捞针、同名目录分不清**：开了十几个历史会话和多个同名仓库，每次都得一个个点开确认是哪条 | **全机项目盘点与别名直达**：一键查清本机所有活跃项目与工作区路径，给同名目录绑上好记的别名，结合关键词、运行状态或 `@[conversation]` 精准定位 | 「列出全部项目，把 `api-v2` 目录绑个别名叫 core，找里面没归档的鉴权会话」 |
| **逐个切出去开新窗口或小心翼翼删废会话**：想在其他项目另起炉灶得先切窗口、选模型；大扫除时怕看错标题删掉还在跑的对话 | **隔空开新任务与风控确认删除**：原地为其他项目指定模型新建会话、批量改名/置顶/归档；删会话前先给你拉一份含风险标注的预演清单，点头确认后才动手 | 「在 frontend 项目用 Flash 新开一个会话跑构建检查」 / 「找出带 temp 标签的旧会话，先列清单给我看再删」 |

---

## 实机界面与开箱体验

下图采集自 **独立隔离的 Antigravity 2.x 桌面宿主**（独立 `--user-data-dir` 与干净插件目录，通过 CDP 2x DPR 实拍，零私人数据）。启用后，插件详情页自带 **3 条一键可点的中文快捷指令**；其背后的 12 个分级 MCP 工具与 `SessionStart / Stop` 钩子由 Agent 按需自动调度，日常使用无需你手动操作任何工具面板：

![独立隔离 Antigravity 宿主实机 UI 实拍](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/plugin-real-host-ui.png)

---

## 真实宿主探针实测

以下实测数据来自 **独立沙盒 Gateway（`--sandbox`）+ 真实 Antigravity Language Server** 的真机探针测试；临时演示会话均打唯一标记，测后经两阶段删除核验归零，全部输出严格脱敏。

### 1. 跨会话翻历史：把 3.19 MiB 原始转录压到 0.15% 纯净正文

> **痛点**：过去想让当前 Agent 参考另一个窗口的排查经验，只能你自己切过去翻记录、摘抄重点贴回来；如果直接让 Agent 读整份原始会话文件，动辄数 MiB 的思考过程和冗长命令输出会把当前上下文一次撑爆。

- **像翻书一样先看目录再翻正文**：Agent 会先扫一遍各轮的时间、模型与摘要目录（L0），定位到目标轮次后再只拉取纯净问答（L1），只有需要查某一步原始工具返回时才精确切片（L2）。
- **自动净化与防泄露**：剥离内部思考与大段杂项输出；读取过程中自动遮蔽本机凭证并保持完整数值精度。
- **平时不占聊天预算**：12 项后台能力采用分级按需加载，常驻仅注入 3 条核心使用规则，不会在每轮对话里白白浪费你的上下文空间。

![三层渐进阅读真实宿主探针实测](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/three-tier-reading-probe.png)

在一条真实 **103 轮 / 1,315 步** 长会话上的只读探针实测：

| 读取方式 | 返回体积 | 占完整转录比例 | 实测耗时 | 实际效果 |
| --- | --- | --- | --- | --- |
| 原始 `transcript_full.jsonl`（全量） | `3,340,231 B`（3.19 MiB） | `100.00%` | — | 含全量思考与日志，极易撑爆上下文 |
| 原始 `transcript.jsonl`（紧凑版） | `2,344,239 B`（2.24 MiB） | `70.18%` | — | 截断超大字段后仍超 2.2 MiB |
| **L0 目录视图**（全部 103 轮） | **`40,979 B`**（40.0 KiB） | **`1.23%`**（省 **98.77%**） | **`20 ms`** | 全局扫盘、快速锁定目标轮次 |
| **L1 纯净正文**（最近 2 轮问答） | **`5,053 B`**（4.9 KiB） | **`0.15%`**（省 **99.85%**） | **`14 ms`** | 直接拿核心结论，省掉 99.85% 体积 |
| **L2 单步切片**（单步 `limit: 2000`） | **`729 B`**（0.7 KiB） | **`0.02%`**（省 **99.98%**） | **`15 ms`** | 必要时精确续读某一步完整工具输出 |

---

### 2. 互相发信、忙碌排队、防串线回执与安全删除

> **痛点**：过去两个会话互相协作全靠人切窗口复制粘贴；如果交给 Agent 代发消息，最怕对方正在跑旧任务被强行打断，或者错把对方上一轮的旧结论当成这次的新答复带回来。

- **对方正忙自动排队，也可随时调整**：目标会话正在执行任务时，新消息会自动进入该会话专属的本地串行队列（你也可让 Agent 帮你查看队列、撤回任务，或把还没发出去的旧指令直接替换成新版）。
- **只带回真正对应的新答复，绝不串线**：对方跑完旧任务时，后台只放行下一条排队消息；只有当对应本次委托的新回合真正结束、或对方显式发回同线程回信时，Agent 才会把答案带回给你。
- **删前必出风险清单，点头确认才动手**：整理废会话时，Agent 会先为你展示每条目标的标题、所属项目、回合数以及「运行中 / 置顶 / 星标」风险标识，拿到你的确认授权后（120 秒内有效且锁定目标集合）才会真正执行删除。

![跨 Project 忙碌排队、防串线回执与两阶段删除实测](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/serial-dispatch-probe.png)

| 探针验证环节 | 实测观测结果 | 耗时 |
| --- | --- | --- |
| Project B 运行旧回合期间从 Project A 发信 | 目标忙碌自动入队（`deliveryStatus: "queued"`），旧任务未被中断 | `7 ms` |
| 实时查看目标待发队列 | 队列准确显示 1 条待发任务（`queuedCount: 1`） | `5 ms` |
| 旧回合结束 → 自动出队唤醒 → 取回回执 | 零泄露旧回合标记（`leakedOldMarker: false`），精确命中新回合第 3 轮回答 | `18.84 s`（含 B 新回合推理） |
| 阶段 1 删除预演（不传确认令牌） | 仅输出 2 条待删目标风险预览（`dryRun: true`），0 条被删 | `10 ms` |
| 阶段 2 确认删除与删后全库复核 | 携带绑定令牌完成删除（`deletedIds: 2`），含归档复查 **0 残留** | `35 ms` |

---

### 3. 一句话跨项目定位：别名消歧 + 原生引用直达

- **同名目录起别名**：比如本机同时打开两个叫 `app` 的项目，只需在聊天里让 Agent 给它们分别绑定别名（如 `web-app` 和 `api-core`），以后直接喊别名即可操作，彻底告别一串 UUID。
- **全机统一筛选**：支持按项目、关键词、正则（后台隔离线程防卡死）、运行中或归档状态查找目标会话。
- **原生 `@[conversation]` 直接贴**：从 Antigravity 输入框直接 `@` 引用任意会话，Agent 就能精确认出它；如果不小心多贴了几个引用导致目标不唯一，Agent 会先停下来向你确认，避免张冠李戴。

---

## 零侵入官方通道架构

![零侵入官方通道架构与数据边界](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/architecture-flow.png)

1. **官方 Plugin Sidecar 托管**：网关随插件启停，仅监听本机 `127.0.0.1`，强校验来源与读写权限、免疫环境变量代理，并对本机凭证做私有文件权限（`0o600` / Windows ACL）与全链路脱敏保护。
2. **标准官方通道**：读取、创建、更新与删除均走官方 Connect RPC `product.v1.ConversationService`；跨会话唤醒走官方 `agentapi send-message`（自动剥离父会话上下文避免跨项目路由冲突）。
3. **内置 `node:sqlite` WAL 状态层**：零原生 C++ 编译依赖，单文件维护项目别名、信箱线程、派发队列、防抢跑屏障、删除预演令牌与审计日志六张表。
4. **生命周期钩子静默降级**：`SessionStart` / `Stop` 自动同步工作区路径并驱动空闲出队；内置 5 秒超时与离线静默返回 `{}`，绝不拖慢日常对话。

---

## 一句话安装与启用

### 推荐方式：直接让 Antigravity 帮你装

不用自己手敲命令行——在 Antigravity 任意对话窗口里，直接把下面这段提示词复制发给它即可（需本机已装 **Node.js `>= 24.0.0`**，支持 Windows / macOS / Linux）：

```text
帮我安装 AGY Easy Manager 插件（仓库：https://github.com/ONEGAYI/agy-easy-manager.git）：
1. 先检查本机 Node.js 版本是否 >= 24.0.0（不满足请停下来提醒我）。
2. 将仓库克隆到合适目录，依次运行 npm ci 和 npm run install-plugin，把插件安装到本机 ~/.gemini/config/plugins/agy-easy-manager。
3. 全程不要改动全局 config.json；完成后告诉我安装结果，并提醒我去启用插件和 Sidecar。
```

> 装完之后只需做两步开关：
> 1. 在 Antigravity 打开 **Customizations → Installed**，启用 **AGY Easy Manager**。
> 2. 打开该插件下的 Sidecar 服务开关：`sidecars.agy-easy-manager/gateway`。
>
> 开启后不用记任何命令，直接在插件详情页点击内置推荐指令，或在聊天窗口直接说出你的跨项目需求即可体验；后续升级也只需对 Antigravity 说一句「拉取 `agy-easy-manager` 最新代码并重装插件」。

<details>
<summary><strong>手动命令行安装与运行前提（可选：自行克隆并构建安装）</strong></summary>

#### 运行前提

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| **Antigravity Desktop** | 支持插件 Sidecar、Stdio MCP 与 `hooks.json` | 零侵入运行，不修改全局 `config.json` |
| **Node.js** | `>= 24.0.0` | 直接使用内置 `node:sqlite`，免装编译工具链 |
| **操作系统** | Windows / macOS / Linux | 握手与令牌自动受当前用户私有权限保护 |

#### 手动步骤

```bash
# 1. 克隆仓库并安装锁定依赖
git clone https://github.com/ONEGAYI/agy-easy-manager.git
cd agy-easy-manager
npm ci

# 2. 离线构建并安装到 ~/.gemini/config/plugins/agy-easy-manager
npm run install-plugin
```

> 安装器带跨进程锁、离线打包生产依赖与 `README.md` / `assets/logo.svg`，所有产物核验就位后最后原子发布 `sidecar.json`，不联网、不触碰 `config.json`。安装完成后同样在 **Customizations → Installed** 启用 **AGY Easy Manager** 与 `sidecars.agy-easy-manager/gateway`。

</details>

---

## 进阶与运维

<details>
<summary><strong>试装预览、覆盖升级与离线重装参数</strong></summary>

只想检查安装产物、不写入真实插件目录时，可指定独立 `--target` 路径：

```bash
npm run install-plugin -- --target "./out/plugin-preview"
```

- **覆盖升级**：直接再次执行 `npm run install-plugin`。脚本先在隔离临时目录完成编译与校验，再撤下旧 `sidecar.json`、替换运行时与清单，核验通过后原子发布新 `sidecar.json`。
- **复用已有构建**：刚执行过 `npm run build` 时，可追加 `--skip-build` 跳过重复编译。
- **目录保护**：拒绝写入非空且不属于 `agy-easy-manager` 的目录，防止误覆盖其他文件。

完整锁恢复与发布流程见 [安装插件与真宿主烟测指南](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/install-and-smoke.md)。

</details>

<details>
<summary><strong>按需运行真实宿主端到端烟测</strong></summary>

启用插件与 Sidecar 后，可复用托管 Gateway 或使用 `--sandbox` 启动完全独立的沙盒 Gateway，端到端验证跨 Project 创建、唤醒、等待回执、L0/L1/L2 分层阅读与两阶段删除：

```bash
# 方式 1：使用独立沙盒 Gateway（不触碰日常托管状态库，测完自动销毁临时目录）
npm run build
node scripts/smoke-real-host.mjs --sandbox

# 方式 2：直连已运行的托管 Sidecar
node scripts/smoke-real-host.mjs --plugin-dir "<插件目录>" --plugin-data "<PLUGIN_DATA>"
```

- 省略 `--project-a` / `--project-b` 时会自动挑选两个不同 Project；测试会话均带唯一标记，测后自动走预演与确认清理。
- 日常 `npm test` 仅运行在进程内 Fake 宿主与临时目录，不会触碰你的任何真实会话。

详见 [docs/install-and-smoke.md](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/install-and-smoke.md)。

</details>

<details>
<summary><strong>供开发者参考：全部 12 个后台 MCP 工具（日常对话由 Agent 自动调用，用户无需记忆）</strong></summary>

| 分组 | 工具名 | 作用简述 |
| --- | --- | --- |
| **发现与阅读** | `list_projects` | 列出或搜索活跃 Project、工作区路径与自定义别名 |
| | `list_conversations` | 按项目、关键词/正则、标签、运行与归档状态检索会话（兼容 `@[conversation]`） |
| | `read_conversation_messages` | 按 `outline` → `turns` → `step` 三层渐进阅读跨项目会话消息 |
| **生命周期与别名** | `create_conversation` | 在指定 Project 或 `outside-of-project` 创建带初始 prompt 的新会话（可选模型） |
| | `update_conversation` | 局部更新会话标题、置顶、星标、归档、运行时标签或分组 |
| | `delete_conversation` | 两阶段 Dry-Run 预演与 120 秒单次令牌确认删除 |
| | `manage_project_alias` | 列出、设置或移除自定义 Project 别名 |
| **跨会话通信与队列** | `send_message` | 异步发送受控信封并记入信箱线程，支持 `queue` / `reject` / `replace_pending` |
| | `wait_reply` | 短超时等待显式回信或精确匹配的新回合结束（默认 30 秒，上限 120 秒） |
| | `manage_queue` | 查看或取消待发队列信封，按线程检索信箱历史与投递状态 |
| **系统与帮助** | `gateway_status` | 查看 Gateway 健康、LS 连通性、已知 Project 数与队列概况 |
| | `help` | 按需返回全部工具索引或单个工具的完整参数说明与调用示例 |

</details>

<details>
<summary><strong>本地开发与离线自动化测试</strong></summary>

```bash
npm run typecheck   # 严格 TypeScript 类型检查
npm run build       # 编译源码与测试套件
npm test            # 运行全部离线自动化契约测试（原生 node:test + 进程内 Fake 宿主）
```

</details>

---

## 已知边界

- **不支持对既有会话原地切换模型**：受 Antigravity 官方公开通道限制，模型只能在新建会话时指定，不支持中途更改已有会话的模型（详见 [ADR-0001](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/adr/0001-official-sidecar-gateway.md)）。
- **新 Project 与 0 轮空会话限制**：刚刚新建、尚未产生任何对话的 Project 需待创建首个会话后自动发现；跨会话发信仅面向已初始化会话，0 轮空会话会被主动拦截。
- **短超时等待与严禁兜底**：单次等待回复最长 120 秒，超时后目标仍在正常执行，Agent 可继续接续等待；若无法唯一可靠匹配本次委托的回复，绝不以「最新回复」兜底。
- **严格限定本机回环**：Gateway 仅监听本机 `127.0.0.1`，强校验来源与令牌权限且绕过环境代理，不提供公网或跨机远程访问。

---

## 按需直达文档

| 文档 | 内容简介 |
| --- | --- |
| [安装插件与真宿主烟测指南](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/install-and-smoke.md) | 离线安装、覆盖升级、进程锁排障与真宿主手动烟测指南 |
| [模型可见文案单一事实源](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/agent-copy.md) | 12 个 MCP 工具可见描述、分级指引与插件常驻规则契约 |
| [领域统一术语表](https://github.com/ONEGAYI/agy-easy-manager/blob/main/GLOSSARY.md) | 全仓库统一领域术语表（Gateway、Conversation、Project、Dispatch Queue 等） |
| [架构决策记录 (ADR)](https://github.com/ONEGAYI/agy-easy-manager/tree/main/docs/adr) | 官方旁路、软约束与 Dry-Run、内置 SQLite、分级指引、串行队列等核心决策 |
| [官方通道调研与探针基线](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/research.md) | Antigravity 官方通道调研记录与已知宿主边界 |
