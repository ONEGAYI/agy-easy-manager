# AGY Easy Manager

![AGY Easy Manager 首屏横幅](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/hero-banner.png)

**把分散在不同 Project 的 Antigravity 会话连成一张可控、省 Token、防串线的本地协作网**。

`AGY Easy Manager` 是面向 **Google Antigravity** 的零侵入本地会话管理网关插件（Official Sidecar + Stdio MCP + Lifecycle Hooks），基于 Node.js ≥24 原生 `node:sqlite` 运行于本机回环。不修改全局 `config.json`、不劫持官方远控、零原生依赖编译——你在任意会话里用自然语言提出需求，Agent 即可安全地跨项目找会话、三层省流读记录、排队派活等回执，以及两阶段预演删除。

[实机界面实拍](#实机界面与开箱体验) · [能力速览](#核心能力速览) · [真宿主探针实测](#真实宿主探针实测) · [架构与边界](#零侵入官方通道架构) · [3 步极速上手](#3-步极速上手) · [进阶与运维](#进阶与运维)

---

## 实机界面与开箱体验

下图采集自 **独立隔离的 Antigravity 2.x 桌面宿主**（独立 `--user-data-dir` 与干净插件目录，通过 CDP 2x DPR 实拍，零私人数据），展示安装启用后的真实插件卡片、插件详情页 3 条一键快捷指令、全部 12 个分级 MCP 工具与 `SessionStart / Stop` 双生命周期钩子：

![独立隔离 Antigravity 宿主实机 UI 实拍](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/plugin-real-host-ui.png)

---

## 核心能力速览

| 你遇到的痛点 | AGY Easy Manager 给你的体验 | 核心入口 |
| --- | --- | --- |
| 多项目窗口来回切，记不住 UUID，同名目录分不清 | 一眼看完本机全部活跃 Project、工作区路径与自定义别名；直接接住 `@[conversation]` 引用、短前缀或标题 | `list_projects` · `list_conversations` · `manage_project_alias` |
| 让 Agent 翻看旧会话，整份原始转录动辄数 MiB 瞬间撑爆上下文 | 按 `outline` → `turns` → `step` 三层渐进读取，实测把 3.19 MiB 压到 1.23% 目录或 0.15% 纯净正文 | `read_conversation_messages` |
| 跨会话派活怕打断运行中任务，更怕错把上一轮旧回复当成新答案 | 目标正忙自动进入本地串行队列；旧回合 `Stop` 只放行出队不串线，新回合精确匹配信封头才返回回执 | `send_message` · `wait_reply` · `manage_queue` |
| 跨项目冷启动任务或批量整理废会话，担心看错 ID 误删重要记录 | 随时跨 Project 指定模型建新会话；删除强制两阶段 Dry-Run 预演与 120 秒单次令牌确认，全程 SQLite 审计留痕 | `create_conversation` · `update_conversation` · `delete_conversation` |

---

## 真实宿主探针实测

以下数据与观测均来自 **独立沙盒 Gateway（`--sandbox`）+ 真实 Antigravity Language Server** 的实机探针测试；临时演示会话均打唯一 `metadata.tags`，测后经两阶段删除核验归零，全部输出严格脱敏。

### 1. 三层渐进阅读：把 3.19 MiB 原始转录压到 0.15% 纯净正文

> **痛点**：直接读取另一个会话的 `transcript.jsonl`，满屏思考过程与冗长工具日志会把当前对话上下文一次耗尽。

- **先看目录，按需深入**：`outline`（L0）仅拉取每轮步号区间、时间、模型、工具计数与首尾预览；定位目标轮次后再用 `turns`（L1）取纯净问答；确需单步原始工具回包时再用 `step`（L2）按 `offset / limit` 精确切片。
- **自动净化与凭证脱敏**：`turns` 自动剔除思考过程与大段杂项输出；读取与分片全程自动遮蔽本机 CSRF 与多代存活 Bearer Token，同时保留原始 JSON 格式与大整数精度。
- **极低常驻开销**：12 个 MCP 工具采用 Progressive Guidance 分级指引，常驻仅注入 3 行核心规则与短描述，完整参数手册经 `help` 按需加载。

![三层渐进阅读真实宿主探针实测](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/three-tier-reading-probe.png)

在一条真实 **103 轮 / 1,315 步** 长会话上的只读探针统计：

| 读取方式 | 返回体积 | 占完整转录比例 | 实测耗时 | 适用阶段 |
| --- | --- | --- | --- | --- |
| 原始 `transcript_full.jsonl`（全量） | `3,340,231 B`（3.19 MiB） | `100.00%` | — | 完整原始日志，极易超预算 |
| 原始 `transcript.jsonl`（紧凑版） | `2,344,239 B`（2.24 MiB） | `70.18%` | — | 截断超大字段后仍超 2.2 MiB |
| **L0 `outline`**（全部 103 轮目录） | **`40,979 B`**（40.0 KiB） | **`1.23%`**（省 **98.77%**） | **`20 ms`** | 全局快速扫盘、锁定目标轮次 |
| **L1 `turns`**（`tail: 2` 纯净问答） | **`5,053 B`**（4.9 KiB） | **`0.15%`**（省 **99.85%**） | **`14 ms`** | 获取核心结论与工具名清单 |
| **L2 `step`**（单步 `limit: 2000`） | **`729 B`**（0.7 KiB） | **`0.02%`**（省 **99.98%**） | **`15 ms`** | 精确钻取单步原文与分片续读 |

---

### 2. 跨 Project 忙碌排队、防串线回执与两阶段安全删除

> **痛点**：A 会话向 B 会话派活时，若 B 正在跑旧任务，硬插会打乱上下文，草率读取「最新回复」更会把旧答案串线给 A。

- **忙碌自动串行入队**：目标处于 `RUN_STATE_RUNNING` 时，默认 `ifBusy: "queue"` 将信封落盘排入目标专属串行队列（也支持 `reject` 拒发或 `replace_pending` 替换同线程未派发信封）。
- **旧 `Stop` 只放行、绝不串线**：`wait_reply` 仅在收到显式同线程回信，或于宿主转录中解包 `<SYSTEM_MESSAGE>` 精确匹配到本次已派发信封 `(threadId, messageId)` 且新回合结束后才返回结果，绝不拿「最新回复」兜底。
- **高危删除强制两阶段预演**：首次调用 `delete_conversation` 不删任何数据，仅返回目标风险清单（运行态 / 置顶 / 星标 / 回合数）与 120 秒一次性 `confirmToken`；携带绑定令牌确认后才执行删除并落盘 SQLite 审计。

![跨 Project 忙碌排队、防串线回执与两阶段删除实测](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/serial-dispatch-probe.png)

| 探针验证环节 | 实测观测结果 | 耗时 |
| --- | --- | --- |
| Project B 运行旧回合期间从 Project A 发信 | `deliveryStatus: "queued"`，自动入队不打断旧任务 | `7 ms` |
| `manage_queue(mode: "queue")` 实时查队 | 返回 `queuedCount: 1` | `5 ms` |
| 旧回合结束 → 自动出队唤醒 → `wait_reply` | `status: "replied"`、`replyKind: "turn_completed"`、`leakedOldMarker: false`、`matchedNewMarker: true`（`turnIndex: 3`, `stepRange: [4, 5]`） | `18.84 s`（含 B 新回合推理） |
| `delete_conversation` 阶段 1（Dry-Run 预演） | `dryRun: true`、`targets: 2`，返回绑定 `confirmToken` | `10 ms` |
| `delete_conversation` 阶段 2（确认删除与复核） | `dryRun: false`、`deletedIds: 2`，删后含归档检索 **0 残留** | `35 ms` |

---

### 3. 跨项目可读寻址与别名消歧

- **全机统一检索**：按 Project 别名、工作区路径、运行状态、归档状态或受保护正则快速筛选会话，隔离线程防 ReDoS 卡死。
- **同名目录一键消歧**：通过 `manage_project_alias` 为不同路径下的同名仓库绑定可读别名（如 `web-app` / `api-core`），告别长 UUID。
- **原生 `@[conversation]` 即拿即用**：直接把 Antigravity 会话引用贴进对话即可精准寻址；误贴多条引用时主动拦截，避免操作错对象。

---

## 零侵入官方通道架构

![零侵入官方通道架构与数据边界](https://raw.githubusercontent.com/ONEGAYI/agy-easy-manager/main/docs/images/architecture-flow.png)

1. **官方 Plugin Sidecar 托管**：Gateway 随插件以 Sidecar 形态常驻，仅监听 `127.0.0.1`，强校验 `Host` / `Origin` 与读写 Scope，免疫环境变量代理设置，多代存活 Bearer Token 与宿主 CSRF 均受本机当前用户私有 ACL（`0o600`）保护并全链路脱敏。
2. **标准官方通道**：读、建、改、删走官方 Connect RPC `product.v1.ConversationService`；跨会话受控唤醒走官方 `agentapi send-message`（自动剥离父会话上下文避免跨项目路由冲突）。
3. **内置 `node:sqlite` WAL 状态层**：零原生 C++ 编译依赖，单文件维护 `project_aliases`、`mailbox_threads`、`envelopes`、`target_barriers`、`dry_run_tokens` 与 `audit_logs` 六张持久化表。
4. **生命周期钩子静默降级**：`SessionStart` / `Stop` Hooks 自动同步工作区路径、维护防抢跑屏障并驱动队列出队；内置 5 秒总时限与网关离线静默返回 `{}`，绝不阻塞日常对话。

---

## 3 步极速上手

### 运行前提速查

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| **Antigravity Desktop** | 支持插件 Sidecar、Stdio MCP 与 `hooks.json` | 零侵入运行，不修改全局 `config.json` |
| **Node.js** | `>= 24.0.0` | 直接使用内置 `node:sqlite`，免装编译工具链 |
| **操作系统** | Windows / macOS / Linux | 握手与令牌自动受当前用户私有权限保护 |

### 安装与启用

**第 1 步：克隆仓库并安装锁定依赖**

```bash
git clone https://github.com/ONEGAYI/agy-easy-manager.git
cd agy-easy-manager
npm ci
```

**第 2 步：离线构建并安装到本地插件目录**

```bash
npm run install-plugin
```

> 默认安装至 `~/.gemini/config/plugins/agy-easy-manager`。安装器带跨进程锁、离线打包生产依赖与 `README.md` / `assets/logo.svg`，所有产物核验就位后最后原子发布 `sidecar.json`，不联网、不触碰 `config.json`。

**第 3 步：启用插件并直接对话体验**

1. 在 Antigravity 打开 **Customizations → Installed**，启用 **AGY Easy Manager**。
2. 启用该插件下的 Sidecar 服务：`sidecars.agy-easy-manager/gateway`。
3. 在插件详情页直接点击任意一条内置快捷指令，或在对话中输入：
   - 「**查看 AGY Easy Manager 网关状态和全部活跃项目**」
   - 「**按三层渐进模式总结其他项目最近一次排查会话的结论**」
   - 「**给指定会话排队发送任务并等待本轮完成后返回结果**」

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

启用插件与 Sidecar 后，可复用托管 Gateway 或使用 `--sandbox` 启动完全独立的沙盒 Gateway，端到端验证跨 Project 创建、唤醒、`wait_reply`、L0/L1/L2 分层阅读与两阶段删除：

```bash
# 方式 1：使用独立沙盒 Gateway（不触碰日常托管状态库，测完自动销毁临时目录）
npm run build
node scripts/smoke-real-host.mjs --sandbox

# 方式 2：直连已运行的托管 Sidecar
node scripts/smoke-real-host.mjs --plugin-dir "<插件目录>" --plugin-data "<PLUGIN_DATA>"
```

- 省略 `--project-a` / `--project-b` 时会自动挑选两个不同 Project；测试会话均带唯一 `metadata.tags`，测后自动走 Dry-Run 与 `confirmToken` 清理。
- 日常 `npm test` 仅运行在进程内 Fake 宿主与临时目录，不会触碰你的任何真实会话。

详见 [docs/install-and-smoke.md](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/install-and-smoke.md)。

</details>

<details>
<summary><strong>全部 12 个 MCP 工具速查</strong></summary>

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

- **不支持对既有会话原地切换模型**：受 Antigravity 官方公开通道限制，模型只能在 `create_conversation` 创建时指定，不支持中途更改已有会话的模型（详见 [ADR-0001](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/adr/0001-official-sidecar-gateway.md)）。
- **新 Project 与 0 轮空会话限制**：刚刚新建、尚未产生任何对话的 Project 需待创建首个 Conversation 后自动发现；跨会话发信仅面向已初始化会话，0 轮空会话会被主动拦截。
- **短超时等待与严禁兜底**：`wait_reply` 单次最长等待 120 秒，超时后目标仍在正常执行；若宿主转录中无法唯一可靠匹配本次信封，工具会继续等待或超时，绝不以「最新回复」兜底。
- **严格限定本机回环**：Gateway 仅监听本机 `127.0.0.1`，强校验 `Host` / `Origin` / Bearer Scope 且绕过环境代理，不提供公网或跨机远程访问。

---

## 按需直达文档

| 文档 | 内容简介 |
| --- | --- |
| [安装插件与真宿主烟测指南](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/install-and-smoke.md) | 离线安装、覆盖升级、进程锁排障与真宿主手动烟测指南 |
| [模型可见文案单一事实源](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/agent-copy.md) | 12 个 MCP 工具可见描述、分级指引与插件常驻规则契约 |
| [领域统一术语表](https://github.com/ONEGAYI/agy-easy-manager/blob/main/GLOSSARY.md) | 全仓库统一领域术语表（Gateway、Conversation、Project、Dispatch Queue 等） |
| [架构决策记录 (ADR)](https://github.com/ONEGAYI/agy-easy-manager/tree/main/docs/adr) | 官方旁路、软约束与 Dry-Run、内置 SQLite、分级指引、串行队列等核心决策 |
| [官方通道调研与探针基线](https://github.com/ONEGAYI/agy-easy-manager/blob/main/docs/research.md) | Antigravity 官方通道调研记录与已知宿主边界 |
