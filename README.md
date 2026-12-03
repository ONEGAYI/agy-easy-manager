<div align="center">

<img src="docs/assets/hero-banner.svg" alt="AGY Easy Manager — 面向 Antigravity 的零侵入本地会话管理网关插件" width="100%" />

# AGY Easy Manager

**把分散在不同 Project 的 Antigravity 会话连成一张可控、省 Token、防串线的本地协作网。**

![Version](https://img.shields.io/badge/version-0.1.0-38BDF8?style=flat-square)
![Node.js](https://img.shields.io/badge/node-%3E%3D24.0.0-34D399?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-818CF8?style=flat-square)
![Mode](https://img.shields.io/badge/Antigravity-Zero--Intrusion%20Plugin-0EA5E9?style=flat-square)

[核心能力](#核心能力速览) · [场景演示](#核心场景演示) · [3 步极速上手](#3-步极速上手) · [进阶与运维](#进阶与运维) · [已知边界](#已知边界)

</div>

---

## 一眼看懂它如何工作

`AGY Easy Manager` 以 Antigravity 官方插件形态运行于本机回环（Sidecar + Stdio MCP + Hooks），**不修改全局配置、不劫持官方远控、不依赖额外原生编译环境**。你在任意会话里用自然语言提出需求，Agent 即可按权限与护栏安全地跨项目查阅、派活、等回执或整理会话。

```mermaid
flowchart LR
    A["当前 Conversation<br/>自然语言驱动"] -->|"Stdio MCP · 12 个分级指引工具"| B["AGY Easy Manager Gateway<br/>本机回环 · 私有 ACL · 凭证脱敏"]
    B --> C[("node:sqlite WAL<br/>别名 · 串行队列 · 审计 · 屏障")]
    B -->|"官方通道 · ConversationService / agentapi"| D["Project A 会话<br/>三层结构化阅读 / 生命周期管理"]
    B -->|"官方通道 · 串行 Dispatch Queue"| E["Project B 会话<br/>受控信封唤醒 · 防串线回执"]
    E -.->|"SessionStart / Stop Hooks"| B
```

---

## 核心能力速览

| 你遇到的痛点 | AGY Easy Manager 给你的体验 | 核心能力与入口 |
| --- | --- | --- |
| 多项目窗口来回切，记不住 UUID，同名目录分不清 | 一眼看完本机全部活跃 Project、工作区路径与自定义别名，直接接住 `@[conversation]` 引用、短前缀或标题 | `list_projects` · `list_conversations` · `manage_project_alias` |
| 想让 Agent 翻看旧会话，整份原始转录动辄几万 Token 直接撑爆上下文 | 先看回合目录，再拉纯净正文，需要细节才按步号分片钻取，上下文消耗降到最低 | `read_conversation_messages`（`outline` → `turns` → `step`） |
| 跨会话派活时怕打断正在运行的任务，更怕拿上一轮旧回复串线误判 | 目标正忙自动进入本地串行队列；Hook 空闲放行；只返回精确匹配新回合的结果，绝不盲取最新回复兜底 | `send_message` · `wait_reply` · `manage_queue` |
| 跨项目开新任务、整理归档或清理废会话，担心误删重要记录 | 随时跨 Project 冷启动新会话并指定模型；删除强制两阶段预演确认并留痕审计 | `create_conversation` · `update_conversation` · `delete_conversation` |

---

## 核心场景演示

### 1. 跨项目找会话，不再反复切窗口

> **痛点**：同时维护三四个仓库，昨天在另一个项目里讨论出的排查结论，今天想引用却得切项目翻半天。

- **全机统一检索**：按 Project 别名、工作区路径、运行状态、归档状态或正则表达式快速定位目标会话。
- **同名目录一键消歧**：给两个同名仓库绑上可读别名（如 `web-app` / `api-core`），从此告别原始 UUID。
- **原生引用即拿即用**：直接把 Antigravity 里的 `@[conversation]` 引用贴进对话，Agent 自动解析精确目标，误贴多条引用时主动拦截防误操作。

```text
你：帮我给仓库 A 绑个别名 "frontend"，再找一下里面关于「登录鉴权」且未归档的会话。
Agent：已绑定别名 frontend，并找到 2 条匹配会话（附 ID、运行状态与最后更新时间）。
```

---

### 2. 三层渐进阅读，告别上下文爆炸

> **痛点**：直接让 Agent 读取另一个会话的 `transcript.jsonl`，满屏思考过程和冗长工具输出瞬间吃光上下文预算。

- **先看目录，按需深入**：按 `outline` → `turns` → `step` 三层逐级读取，只拿当前决策需要的信息。
- **自动净化与防泄漏**：`turns` 自动剥离思考过程与大段杂项输出；读取与分片全程自动遮蔽本地凭证，且保留原始 JSON 格式与大整数精度。
- **极低常驻开销**：12 个 MCP 工具采用分级指引设计——常驻仅加载极简指针，完整参数手册经 `help` 按需获取。

| 维度 | 直接读取原始转录文件 | 使用 `read_conversation_messages` |
| --- | --- | --- |
| **首次全貌浏览** | 一次性吞入整份 JSONL，极易超预算 | `outline` 仅返回每轮步号区间、时间、模型、折叠工具计数与最终回复摘要 |
| **查阅核心结论** | 夹杂大段 `thinking` 与命令原文 | `turns` 只保留纯净对话正文与工具名清单，支持最近 N 轮、区间与关键词筛选 |
| **钻取单步细节** | 难以定位大文件里的某一步 | `step` 按精确 `stepIndex` 分片拉取完整原文，超长行流式探测不卡顿 |

---

### 3. 跨会话派活排队，防打断更防串线

> **痛点**：A 会话想把核查任务交给 B 会话，如果 B 正在跑旧回合，硬塞消息可能搅乱上下文，仓促读结果还容易把旧回复当新答案。

- **忙碌策略可控**：目标正忙时默认按 `queue` 排入该目标专属的本地串行队列，也支持 `reject` 直接拒发，或用 `replace_pending` 原地替换同线程尚未派发的旧消息。
- **Hook 驱动与防串线回执**：`SessionStart` / `Stop` Hooks 自动感知空闲并顺次放行队首；`wait_reply` 仅在收到显式同线程回信，或在宿主转录中可靠匹配已派发信封且该新回合结束后才返回结果，绝不拿「最新回复」凑数。
- **内置防失控安全阀**：自动限制跨会话传递跳数（`hopCount <= 5`）、60 秒频控与 30 秒短时去重，防止会话间互发陷入死循环。

```text
你：给 backend 项目里「接口联调」会话发条消息，请它确认 /v1/orders 的返回字段，如果它正忙就先排队，等它回复后总结给我。
Agent：目标当前正在运行，已排入该会话队列第 1 位（threadId=thr_...）。待旧回合结束后自动派发，并已取回新回合确认结果。
```

---

### 4. 两阶段安全删除，高危操作有护栏

> **痛点**：定期清理测试会话时，最怕 Agent 看错 ID 把正在运行、置顶或加星的重要对话直接删掉。

- **先预演，再确认**：首次调用 `delete_conversation` 不执行任何删除，只返回每个目标的标题、所属 Project、工作区、运行状态、回合数与风险标记（运行中 / 置顶 / 星标）。
- **120 秒单次绑定令牌**：只有在你明确点头后，Agent 才会携带绑定原目标集合的一次性 `confirmToken` 在 120 秒内完成删除；集合变化、过期或伪造令牌一律拦截。
- **全周期审计落盘**：删除意图与每条目标的最终执行结果自动写入本地 SQLite 审计表，中途断连或停机也不重放删除。

---

## 3 步极速上手

### 运行前提速查

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| **Antigravity Desktop** | 支持插件 Sidecar、Stdio MCP 与 `hooks.json` | 零侵入运行，不修改全局 `config.json` |
| **Node.js** | `>= 24.0.0` | 直接使用内置 `node:sqlite`，无需 C++ 编译环境 |
| **操作系统** | Windows / macOS / Linux | 握手与令牌自动受本机当前用户私有 ACL / `0o600` 保护 |

### 安装与启用

**第 1 步：克隆仓库并安装锁定依赖**

```bash
git clone https://github.com/ONEGAYI/agy-easy-manager.git
cd agy-easy-manager
npm ci
```

**第 2 步：离线构建并安装插件**

```bash
npm run install-plugin
```

> 默认安装至 `~/.gemini/config/plugins/agy-easy-manager`。安装器带跨进程锁、离线打包生产依赖，并保证全部文件与校验就位后才最后原子发布 Sidecar 清单，不联网、不改动 `config.json`。

**第 3 步：在 Antigravity 中启用插件**

1. 重载或打开 Antigravity 插件管理，启用 **AGY Easy Manager**。
2. 启用该插件下的 Sidecar 服务：`sidecars.agy-easy-manager/gateway`。
3. 在任意会话里直接询问「查看 `gateway_status`」或「列出我当前有哪些 Project」，确认已连通即可开始使用。

---

## 进阶与运维

<details>
<summary><strong>试装预览、覆盖升级与离线重装参数</strong></summary>

只想先检查安装产物、不写入真实插件目录时，指定独立 `--target` 路径：

```bash
npm run install-plugin -- --target "./out/plugin-preview"
```

- **覆盖升级**：直接再次执行 `npm run install-plugin`。脚本先在隔离临时目录完成编译与校验，再撤下旧 `sidecar.json`、替换运行时文件，校验通过后原子发布新 `sidecar.json`。
- **复用已有构建产物**：若刚执行过 `npm run build`，可追加 `--skip-build` 跳过重复编译。
- **目录保护**：拒绝写入非空且不属于 `agy-easy-manager` 的目标目录，防止误覆盖其他目录内容。

更多锁恢复与发布细节见 [安装插件与真宿主烟测指南](docs/install-and-smoke.md)。

</details>

<details>
<summary><strong>按需运行真实宿主端到端烟测</strong></summary>

启用插件与 Sidecar 后，可手动执行一次真实宿主烟测，验证跨 Project 创建、派发、L1/L2 读取与两阶段删除清理：

```bash
npm run smoke:real-host -- --plugin-dir "<插件目录>" --plugin-data "<PLUGIN_DATA>" --project-a "<Project A ID>" --project-b "<Project B ID>"
```

- 在宿主已注入 `PLUGIN_ROOT` 和 `PLUGIN_DATA` 时可省略目录参数；省略 Project 参数时会自动挑选两个不同 Project。
- 烟测会话均带有本次唯一创建标签，结束后经 Dry-Run 与确认令牌自动清理；日常 `npm test` 仅使用临时目录与进程内 Fake 宿主，不会触碰你的真实会话。

详见 [docs/install-and-smoke.md](docs/install-and-smoke.md)。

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
<summary><strong>本地开发与自动化测试</strong></summary>

```bash
npm run typecheck   # 严格 TypeScript 类型检查
npm run build       # 编译源码与测试套件
npm test            # 运行全部离线自动化契约测试（基于原生 node:test 与 Fake 宿主）
```

</details>

---

## 已知边界

- **不支持对已有会话原地切换模型**：受 Antigravity 官方公开通道限制，模型只能在 `create_conversation` 创建时指定，不支持中途修改既有会话的模型（见 [ADR-0001](docs/adr/0001-official-sidecar-gateway.md)）。
- **新 Project 与 0 轮空会话限制**：刚刚新建、尚未产生任何会话的 Project 需待创建首个 Conversation 后自动发现；跨会话发信仅面向已初始化的会话，0 轮空会话会被主动拦截。
- **短超时等待与严禁兜底**：`wait_reply` 单次最长等待 120 秒，超时后目标仍在正常执行；若宿主转录中无法唯一可靠匹配已派发信封，工具会继续等待显式回信或超时，绝不以「最新回复」兜底。
- **严格限定本机回环**：Gateway 仅监听本机回环地址，强校验 `Host` / `Origin` / Bearer Scope 且免疫环境代理设置，不提供公网或跨机远程访问。

---

## 按需直达文档

| 文档 | 内容简介 |
| --- | --- |
| [docs/install-and-smoke.md](docs/install-and-smoke.md) | 离线安装、覆盖升级、进程锁排障与真宿主手动烟测指南 |
| [docs/agent-copy.md](docs/agent-copy.md) | 12 个 MCP 工具可见文案、分级指引与插件常驻规则单一事实源 |
| [GLOSSARY.md](GLOSSARY.md) | 全仓库统一领域术语表（Gateway、Conversation、Project、Dispatch Queue 等） |
| [docs/adr/](docs/adr/) | 核心架构决策记录（官方旁路、软约束与 Dry-Run、内置 SQLite、分级指引、串行队列） |
| [docs/research.md](docs/research.md) | Antigravity 官方通道调研与本机探针记录 |
