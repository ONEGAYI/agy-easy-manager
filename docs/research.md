# agy-easy-manager 技术调研与探针实测记录

- **调研日期**：2026-12-02
- **实测环境**：Windows / Antigravity Desktop (`hub-2.37.0`)，本机未在 `PATH` 安装独立 `agy` CLI
- **目标定位**：设计一个**零侵入官方远控**、**保留双层鉴权**、支持**选择性流量分发**的 Antigravity 本地会话管理网关插件，实现跨会话创建、管理、消息投递（含跨项目发信强需求），并预留未来接入 Tailscale P2P 的扩展能力。

---

## 一、开源生态调研：自部署远控与网关通信参考

### 1.1 官方远控自部署 + Tailscale 直连方案

| 项目 / 资料 | 核心架构 | 对本项目的关键参考点 |
|---|---|---|
| [`AFSlayer/antigravity-server`](https://github.com/AFSlayer/antigravity-server)（`agy-server`） | 架在本地 `language_server`（LS）前的反向代理与 PWA 补丁层，用自定义域名 / LAN / Tailscale 替代 Google 官方远控中继 | 1. 拦截并终结 `/connect-websocket`，对大体积初始会话列表做压缩并调宽移动网络 Ping 超时；<br>2. 重写硬编码 `127.0.0.1:<port>`，在网关层做 CSRF Token 持久化、gRPC 状态码转换与后端重启无感重连；<br>3. 外层叠加独立密码认证（PBKDF2-HMAC-SHA256）与限流 |
| Arun Babu Neelicattu：[Secure Tailscale Access via Caddy](https://abn.is/writing/remote-control-for-google-antigravity-secure-tailscale-access-via-caddy) | Tailscale Tailnet + 本地 Caddy 反向代理 | **核心踩坑**：LS 强校验回环 `Host` 头，直接用 `tailscale serve` 透传外部域名会报 `Unauthorized Host (Localhost only)`；必须由本地反代/网关重写回环 `Host: 127.0.0.1`、按需处理本地自签 TLS 并透传 SSE/流式长连接 |

### 1.2 直连 Language Server 内部 RPC 的开源项目

| 项目 | 通信协议与方式 | 说明 |
|---|---|---|
| [`tysonnbt/Antigravity-Deck`](https://github.com/tysonnbt/Antigravity-Deck) | 本地 LS Connect 协议 + 服务端流 `StreamAgentStateUpdates` → WebSocket / SSE | 多会话远程控制台，示范了 CSRF 鉴权、配对密钥以及实时订阅运行态与“等待输入”事件 |
| [`jkfujinami/antigravity-client`](https://github.com/jkfujinami/antigravity-client) | 逆向前端重构 Protobuf Schema，直连 LS（`ls_core`）的 ConnectRPC / gRPC-Web | 不依赖桌面端 Electron 窗口的独立 TypeScript 客户端，涉及 `StartCascade`、`SendUserCascadeMessage` 等底层调用 |
| [`pikapikaspeedup/Antigravity-Mobility-CLI`](https://github.com/pikapikaspeedup/Antigravity-Mobility-CLI) | 包装本地共享 Hub LS，对外暴露 REST / WebSocket / MCP / 微信网关 | 结合 `~/.gemini/config/projects/` 处理多项目路由，通过 `SendUserCascadeMessage` 与 `StreamAgentStateUpdates` 桥接外部客户端 |
| [`jlcodes99/cockpit-tools`](https://github.com/jlcodes99/cockpit-tools) | VS Code 侧扩展直连 LS 内部 RPC | 涉及 `SendUserCascadeMessage`、`GetCascadeTrajectory` 等内部接口 |

### 1.3 官方 CLI / SDK 协议参考

- **官方 ACP（Agent Client Protocol）**：`agy acp` 内置 JSON-RPC 2.0 over stdio 服务端；社区封装参考 [`shubzkothekar/antigravity-acp`](https://github.com/shubzkothekar/antigravity-acp)。适合未来兼容 CLI 会话。
- **官方 Python SDK**：[`google-antigravity/antigravity-sdk-python`](https://github.com/google-antigravity/antigravity-sdk-python)（及 Java 端口 `glaforge/antigravity-java-sdk`），内部通过 WebSocket 驱动随包分发的 Go `localharness` 子进程，可参考主控进程与运行时之间的事件流与工具审批协议。

### 1.4 仅作对比参考的 CDP 路线（不采用）

`Mario4272/ag_bridge`、`EvanDbg/antigravity-remote-dev`、`ythx-101/antigravity-bridge` 等项目通过 `--remote-debugging-port` 走 Chrome DevTools Protocol 读写桌面端 DOM。虽然同样可配合 Tailscale，但强耦合 UI 结构且脆弱，**不适合作为会话编排网关底座**。

---

## 二、Antigravity 官方公开能力盘点（零逆向底座）

在探查本机内置文档与官方在线文档后，确认 Antigravity 已开放一整套无需逆向底层 Protobuf 即可组合使用的官方通道：

### 2.1 运行时环境变量（Agent Shell 实测已注入）

| 环境变量 | 实测形态 | 用途 |
|---|---|---|
| `ANTIGRAVITY_LS_ADDRESS` | `localhost:<port>`（实测为纯 HTTP，如 `localhost:53705`） | 本地 Language Server ConnectRPC 地址 |
| `ANTIGRAVITY_CSRF_TOKEN` | 36 位 UUID | 调用本地 LS 接口必填的鉴权头 |
| `ANTIGRAVITY_AGENTAPI_EXE` | `.../antigravity/resources/bin/language_server.exe` | 内置 `agentapi` CLI 可执行入口 |
| `ANTIGRAVITY_CONVERSATION_ID` | 当前会话 UUID | 标识调用方会话 |
| `ANTIGRAVITY_PROJECT_ID` | 当前项目 UUID | 标识调用方所属项目 |
| `ANTIGRAVITY_TRAJECTORY_ID` | 当前轨迹 UUID | 轨迹标识 |
| `ANTIGRAVITY_APP_DATA_DIR` | `C:/Users/<user>/.gemini/antigravity` | 会话产物与 `transcript.jsonl` 根目录 |
| `ANTIGRAVITY_LS_VERSION` | `hub-2.37.0` | 当前 LS 版本 |

### 2.2 官方 `product.v1.ConversationService`（Connect HTTP+JSON）

- **调用方式**：`POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`
- **必填请求头**：
  - `Content-Type: application/json`
  - `Connect-Protocol-Version: 1`
  - `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`
- **健康检查**：`GET http://$ANTIGRAVITY_LS_ADDRESS/healthz` → `{"instanceId":"...","status":"ok"}`
- **公开方法清单**：
  - `CreateConversation`：创建会话，支持 `projectId`、`environmentId`、`title`、`tags`、`model`、初始 `prompt`
  - `ListConversations`：分页列举顶层会话，支持按 `projectId`、`parentConversationId`、`tags`、`includeArchived` 过滤
  - `GetConversation`：读取单个会话的 `metadata`、`annotations` 与 `state`（`summary`、`runState`、`updateTime`）
  - `UpdateConversation`：局部更新 `annotations`（`title`、`archived`、`pinned`、`starred`、`tags`、`conversationGroupId`）
  - `DeleteConversation`：永久删除会话

> 另注：LS 自身在 `exa.language_server_pb.LanguageServerService` 上已对高危状态变更 RPC（`JetboxWriteState`、`DeletePlugin`、`InstallCustomization`）实施子进程限制，天然具备安全门禁。

### 2.3 官方 `agentapi` CLI

实测 `& $env:ANTIGRAVITY_AGENTAPI_EXE agentapi --help` 输出三个官方子命令：

```text
get-conversation-metadata <conversation_id>
new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] [--profile=<profile>] <prompt>
send-message [--title=<title>] <recipient_id> <content>
```

### 2.4 官方插件扩展原语（Plugin 打包形态）

一个标准 Antigravity Plugin（`~/.gemini/config/plugins/<pluginName>/`）可天然整合三类官方能力：

1. **Plugin Sidecar**（`sidecars/<sidecarName>/sidecar.json`，详见 `https://antigravity.google/docs/sidecars.md`）：
   - 由 Antigravity App 托管常驻后台进程（自动拉起、崩溃重启、日志归档、独立数据目录 `ANTIGRAVITY_EXECUTABLE_DATA_DIR`，并将 `agentapi` 自动加入 `PATH`）。
   - **默认关闭**，需用户显式在 `~/.gemini/config/config.json` 中 `sidecars.<plugin>/<name>.enabled: true` 启用，天然尊重用户授权边界。
2. **Plugin MCP Server**（`mcp_config.json`）：支持 Stdio 与 Streamable HTTP，可作为各会话调用本地网关的标准工具入口。
3. **Plugin Hooks**（`hooks.json`）：支持 `SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop`；其中 `SessionStart` 与 `Stop`（含 `conversationId`、`fullyIdle`、`terminationReason`、`transcriptPath`、`workspacePaths`）可作为**事件推流来源**，无需逆向内部 gRPC 流即可在会话启动或回合结束时秒级通知网关。

---

## 三、本机探针实测记录与已确认边界

所有探针测试均限定在临时 `flash_lite` 测试会话中进行，不触碰任何既有会话与项目文件，测完均已调用 `DeleteConversation` 删除并复核返回 `not_found`。

### 3.1 会话创建、唤醒与独立网关模拟闭环

| 探针项 | 调用方式 | 实测结果 | 关键发现 |
|---|---|---|---|
| 空会话创建（不带 `prompt`） | `ConversationService/CreateConversation` | `200 OK`，`runState: RUN_STATE_IDLE` | 独立顶层会话（`rootConversationId == id`，无 `parentConversationId`） |
| 向 0 轮空会话发消息 | `agentapi send-message` | 返回 `EXIT=0` | **重要坑点**：消息仅写入 `.system_generated/messages/undelivered/<msgId>.json`，**不会唤醒从未初始化过的 0 轮空会话** |
| 带初始 `prompt` 创建会话 | `ConversationService/CreateConversation` | `200 OK`，立即 `RUN_STATE_RUNNING` | 首轮完成后回到 `RUN_STATE_IDLE`，生成 `transcript.jsonl` |
| 向已初始化的同项目空闲会话发消息 | `agentapi send-message`（带源会话环境） | `EXIT=0`，**秒级唤醒**（`IDLE → RUNNING → IDLE`） | 保留上下文缓存（`cache_read_tokens: 16290`），`undelivered` 清空；转录中标记为 `source: "SYSTEM", type: "SYSTEM_MESSAGE"`，带 `sender=<源会话ID>` 且明示 `not actually sent by the user` |
| 剥离会话环境模拟独立网关续发 | 清空 `CONVERSATION_ID` / `PROJECT_ID` / `SOURCE_METADATA`，仅保留 `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` | `EXIT=0`，**秒级唤醒**（`ACK_GATEWAY`） | 独立常驻网关进程无需依附任何活跃会话即可驱动 `agentapi send-message`，目标看到的 `sender=system` |
| 标注更新与销毁 | `UpdateConversation` / `DeleteConversation` | 均 `200 OK`，删后 `GetConversation` 返回 `not_found` | **重要区分**：`CreateConversation` 写入的 `tags` 在不可变的 `metadata.tags`（`ListConversations` 按此过滤）；`UpdateConversation` 修改的是可变的 `annotations.tags`，两者并存互不覆盖 |

### 3.2 模型指定与切换探针

- **新会话指定模型：完全支持**
  - `CreateConversation` 同时支持档位别名与完整模型 ID（含 effort 后缀）：
    - `"flash_lite"` → 实测 `gemini-3.5-flash-lite`
    - `"flash"` → 实测 `gemini-4-hydrogen-tiered-high`
    - `"gemini-3.5-flash-lite"`（显式 ID）→ 实测 `gemini-3.5-flash-lite`
    - 非法模型名 → `HTTP 400 invalid_argument`，并直接返回当前账号完整可用模型清单（涵盖 `claude-opus-5-5-*`、`claude-sonnet-5-5-*`、`gemini-3.5-flash-lite`、`gemini-3.8-flash-tiered`、`gemini-4-carbon-*`、`gemini-4-hydrogen-*`、`gemini-4-neon-*`、`gemini-pro-orchestrator*`）
  - 创建时锁定的模型在后续 `agentapi send-message` 续发轮次中**持续保持**，不会回退默认模型。
  - `agentapi new-conversation --model=...` 同样生效（自动继承当前 `projectId`，文档说明不可用 ID 会自动回退 `flash` 档位；额外支持 `--profile` 但不支持 `tags`）。
- **旧会话原地切换模型：官方公开通道不支持（已定稿为限制，暂不做实现）**
  - `UpdateConversation` 传顶层 `model` 或 `annotations.model` → protojson 静默丢弃未知字段（`200 OK` 但第 2 轮实测未变）
  - `agentapi send-message --model=...` → `EXIT=1`（`flag provided but not defined: -model`）
  - `agentapi send-message` 内容写 `/model flash ...` → 以 `<SYSTEM_MESSAGE>` 投递，不解析斜杠命令，第 2 轮实测未变
  - `hooks.json` 的 `PreInvocation` → 仅只读 `modelName`，无模型覆盖字段
  - **决策结论**：不为了原地切模型引入内部未公开 RPC 逆向依赖；**原地切换旧会话模型暂定为已知限制，不做实现**（后续如有需要可在网关层用“创建新模型会话 + 摘要交接”的方式无侵入替代）。

### 3.3 跨项目创建与发信探针

| 探针项 | 调用方式 | 实测结果 |
|---|---|---|
| 省略 `projectId` 创建 | `ConversationService/CreateConversation` | `200 OK`，归入 `projectId: "outside-of-project"`，`workspaceUris` 为空，首轮正常执行 |
| 传入另一已有项目的 `projectId` 创建 | `ConversationService/CreateConversation` | `200 OK`，落入目标项目且**自动绑定目标项目工作区**（`workspaceUris` 生效），首轮正常执行 |
| 传入无效 `projectId` 创建 | `ConversationService/CreateConversation` | `404 Not Found`（强校验：`project "..." not found`） |
| 项目 A 会话 → `outside-of-project` 发信 | `agentapi send-message` | **被拒（`EXIT=1`）**：`PermissionDenied: source project_id "3a595501-..." does not match target project_id "outside-of-project"` |
| 项目 A 会话 → 项目 B 会话发信 | `agentapi send-message` | **被拒（`EXIT=1`）**：`PermissionDenied: source project_id "3a595501-..." does not match target project_id "7d105ded-..."` |

**根因解析**：Antigravity 的文件访问策略、联网策略、沙盒与命令授权均按项目（Project-Level）独立配置，LS 在 `agentapi send-message` 上强制校验 `source project_id == target project_id`，防止低权限项目的会话直接把指令注入到高权限项目。

### 3.4 Plugin Sidecar 实测与官方 `sidecar_sdk` 重大发现（跨项目发信已完全打通）

通过临时 Plugin Sidecar（`agy-sidecar-probe`，测完已连同 3 个临时会话一并删除）实测验证了 Antigravity `hub-2.37.0` 托管的真实 Sidecar 运行时环境与跨项目发信能力：

1. **Plugin Sidecar 环境变量自动全量注入**：
   - `ANTIGRAVITY_LS_ADDRESS`（如 `localhost:53705`）
   - `ANTIGRAVITY_CSRF_TOKEN`（独立 32 位令牌；实测直连 `ConversationService/ListConversations` 返回 `200 OK`）
   - `ANTIGRAVITY_AGENTAPI_EXE`（指向 `language_server.exe`）
   - `ANTIGRAVITY_SIDECAR_WEB_PORT` 与 `ANTIGRAVITY_SIDECAR_UI_TOKEN`（用于 `has_web_ui` 回环 Web 服务与平台自带 per-sidecar 鉴权网关）
   - `ANTIGRAVITY_EXECUTABLE_DATA_DIR`、`PLUGIN_ROOT`、`PLUGIN_DATA`、`ANTIGRAVITY_SOURCE_METADATA`（`{"sidecar": {...}}`）
   - **无 `ANTIGRAVITY_CONVERSATION_ID`**（不隶属于单个会话上下文）

2. **官方内置 `sidecar_sdk` 运行时库**：
   - Antigravity 为 Node Sidecar 自动注入 ESM 解析器，可直接 `import { SidecarApp } from 'sidecar_sdk'`（实体位于 `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/index.mjs`）。
   - `SidecarApp` 原生封装了三个官方方法：
     - `sendMessage(conversationId, message, { title, projectId })`
     - `startConversation(message, { model = 'flash', projectId })`
     - `getConversationMetadata(conversationId)`
   - 同时内置绑定 `127.0.0.1:$ANTIGRAVITY_SIDECAR_WEB_PORT` 与 `x-sidecar-token` 校验的本地 HTTP 服务框架（注释明确说明：Sidecar 仅绑回环，外部访问由平台网关鉴权转发）。

3. **跨项目发信实测 6/6 全通（秒级唤醒）**：
   - 在 Sidecar 内调用官方 `SidecarApp.sendMessage`，分别以**默认参数**和**显式目标 `projectId`**，向 3 个不同作用域的已初始化空闲会话发信：
     - **本项目（`3a595501-...`）**：均 `ok: true`，秒级唤醒并回复 `SC_DEFAULT_projectA` / `SC_EXPLICIT_projectA`
     - **另一已有项目（`7d105ded-...`）**：均 `ok: true`，秒级唤醒并回复 `SC_DEFAULT_projectB` / `SC_EXPLICIT_projectB`
     - **`outside-of-project`**：均 `ok: true`，秒级唤醒并回复 `SC_DEFAULT_outside` / `SC_EXPLICIT_outside`
   - 投递到所有目标会话的 `transcript.jsonl` 均保留 `source: "SYSTEM", type: "SYSTEM_MESSAGE"` 与 `sender=system`（明示 `not actually sent by the user`），不冒充人类身份，不破坏目标项目的工具审批与沙盒防线。
   - **权限设计真相**：Antigravity 的设计是“**单会话上下文不可直接跨项目发信**（防某个受污染会话直接捅穿其他项目），而**托管的 Plugin Sidecar 拥有官方跨项目编排权限**”。这与我们的“本地网关集中做跨项目白名单策略 + 双层鉴权”架构完美契合。

4. **两个 Windows / 生命周期实测坑点**：
   - **Windows `agentapi.bat` `EINVAL` 坑**：在 Windows 上对 `PATH` 里的 `agentapi.bat` 直接调 Node `execFileSync` 会报 `EINVAL`；必须优先走 `process.env.ANTIGRAVITY_AGENTAPI_EXE` 传 `['agentapi', ...args]`（或直接使用官方 `sidecar_sdk` 的 `SidecarApp`，其内部已规避此问题）。
   - **Plugin Sidecar 发现即自启竞态**：在 `hub-2.37.0` 中，已启用插件目录下的 `sidecars/<name>/sidecar.json` 一旦落盘即被自动拉起；安装/更新脚本时务必**先落盘代码与依赖，最后再写入 `sidecar.json`**，避免启动竞态。

---

## 四、重点专题：跨项目发信的开源解法对比

鉴于**跨项目发信是本项目的强需求**，同时又要兼顾“零侵入官方远控、保留鉴权、不越权”的原则，梳理开源社区（Antigravity 生态 + 通用多 Agent 编排生态）中解决跨项目通信的 4 种主流模式：

### 4.1 四种主流开源方案拆解

#### 方案 A：MCP 邮局 / Product Bus（异步信箱 + Hook 投递）
- **代表项目**：
  - [`Dicklesworthstone/mcp_agent_mail`](https://github.com/Dicklesworthstone/mcp_agent_mail) / `mcp_agent_mail_rust`
  - [`MikkoParkkola/mcp-gateway`](https://github.com/MikkoParkkola/mcp-gateway)（`agent-bus`）
- **实现机制**：
  - 架设跨项目共享的本地 MCP 邮局（SQLite / Git 持久化），用 **Product Bus** 将多个关联项目（如前端仓 + 后端仓）绑定到同一条通信总线上。
  - 项目 A 的会话调用 MCP 工具（如 `send_mail`）把带 `thread_id`、`from_project`、`to_project/session` 的消息写入邮局，网关校验跨项目白名单策略。
  - 项目 B 的会话通过主动轮询（`check_inbox`）或 `PreInvocation` / `Stop` Hook 自动拉取未读邮件并注入本轮上下文；同时可配合文件租约（Advisory File Reservations）避免多 Agent 并发踩踏。
- **优缺点**：
  - **优点**：100% 不依赖宿主私有协议、天然保留完整跨项目审计日志与线程视图、跨 Desktop / CLI / 甚至不同 Agent 工具通用。
  - **短板**：**纯邮局模式无法把项目 B 里一个已经空闲（`RUN_STATE_IDLE`）的会话从睡眠态秒级唤醒**——必须等对方有下一次回合或配合“唤醒器”。

#### 方案 B：共享网关邮局 + 官方用户级 Sidecar / 派单唤醒（混合官方路线）
- **架构来源**：结合 `mcp_agent_mail` 的集中式邮局 + Antigravity 官方 `sidecars.md` + `ConversationService` 的公开能力。
- **实现机制**：
  1. **消息平面（统一走网关邮局）**：项目 A 通过 MCP 把跨项目消息提交给本地网关；网关核验用户配置的**跨项目路由白名单**（例如明确允许 `projectA → projectB`）、跳数限制（防死循环）和内容审计后落盘。
  2. **唤醒 / 投递平面（由用户显式授权的本地网关执行，而非项目 A 直接越权调用）**：
     - **已实测可用的官方路径 1（跨项目新建协作会话）**：若目标项目尚未有对应处理会话或属于一次性派单任务，网关直接调官方 `ConversationService/CreateConversation(projectId=targetProject, prompt=...)` 在项目 B 自动绑定工作区并启动执行。
     - **已实测确认的官方路径 2（Plugin Sidecar 官方跨项目投递，6/6 全通）**：见 3.4 节实测——Antigravity 原生内置 `sidecar_sdk`（`SidecarApp.sendMessage`），托管的 Plugin Sidecar 拥有官方跨项目投递权限，对本项目、另一项目、`outside-of-project` 既有会话均可秒级唤醒且保留 `<SYSTEM_MESSAGE>` 防伪造标记。网关层只需做好**跨项目路由白名单、会话作用域鉴权与防环路限流**即可安全开放跨项目互发。
     - **兜底路径 3（Hook 注入）**：对于已有活跃运行中的目标会话，也可通过 `PreInvocation` / `Stop` Hook 将邮局未读信件以 `injectSteps`（`systemMessage`）平滑送达。
- **优缺点**：
  - **优点**：完全在官方公开文档与用户显式授权框架内运转；既保留邮局的线程/历史/防环路能力，又能解决跨项目唤醒问题。
  - **短板**：方案 2b 的真实 Sidecar 权限边界需要建最小插件骨架后由用户启用一次实测敲定。

#### 方案 C：独立中控台直连共享 Hub LS 内部 RPC（`SendUserCascadeMessage`）
- **代表项目**：[`tysonnbt/Antigravity-Deck`](https://github.com/tysonnbt/Antigravity-Deck)、[`pikapikaspeedup/Antigravity-Mobility-CLI`](https://github.com/pikapikaspeedup/Antigravity-Mobility-CLI)、[`jkfujinami/antigravity-client`](https://github.com/jkfujinami/antigravity-client)、[`jlcodes99/cockpit-tools`](https://github.com/jlcodes99/cockpit-tools)。
- **实现机制**：Antigravity 2.0 所有项目运行在同一个共享 Hub LS 下；开源中控台模拟前端 UI 直接调用内部 ConnectRPC `SendUserCascadeMessage(cascadeId, ...)` 向任意项目的既有会话写入用户级消息，并订阅 `StreamAgentStateUpdates`。
- **优缺点**：
  - **优点**：可直接唤醒任意项目的任意既有会话，无项目隔离报错，且支持在请求体里附带模型配置。
  - **短板与风险**：
    1. 强依赖**未公开内部 Protobuf/RPC**，版本升级易碎；
    2. 投递形态等价于“冒充人类用户输入”，若缺少严密鉴权与隔离，跨项目提示词注入风险明显高于 `agentapi send-message` 的 `<SYSTEM_MESSAGE>` 形态。

#### 方案 D：外部编排器托管多项目 ACP / CLI 子进程
- **代表项目**：Obsidian *Claudian*、[`shubzkothekar/antigravity-acp`](https://github.com/shubzkothekar/antigravity-acp)、`claude-squad` / `ccmux`。
- **实现机制**：中控网关为每个项目分别拉起受控的 `agy acp` / CLI 会话，由网关统一在内存中路由跨项目消息。
- **优缺点**：协议最标准，但**无法操作用户在 Antigravity 桌面端 UI 中打开的原生会话**，与你的桌面端管理插件目标存在偏差（可作为未来的 CLI 扩展后端）。

### 4.2 跨项目发信方案对比矩阵

| 维度 | 方案 A：纯 MCP 邮局 | 方案 B：网关邮局 + 官方 Sidecar / 派单唤醒（推荐） | 方案 C：逆向内部 `SendUserCascadeMessage` | 方案 D：外部 ACP / CLI 多路复用 |
|---|---|---|---|---|
| **零逆向 / 仅用官方公开通道** | 是 | 是 | 否（依赖内部 proto） | 是 |
| **操作桌面端原生既有会话** | 需对方主动拉取 | 是（同项目与跨项目均已通过官方 `sidecar_sdk` 实测全通） | 是 | 否（仅管自拉起的 CLI 会话） |
| **唤醒空闲态目标会话** | 否（异步拉取） | 是（新建任务与跨项目既有会话均已实测秒级唤醒） | 是 | 是（仅自托管会话） |
| **安全边界与不冒充人类身份** | 高 | 高（用户显式白名单 + `<SYSTEM_MESSAGE>` 溯源） | 低（等价人类 UI 输入，权限半径大） | 高 |
| **维护稳定性** | 极高 | 高 | 中低（随 LS 版本变动） | 高 |

### 4.3 对 `agy-easy-manager` 的推荐落地策略

建议采用 **方案 B（本地网关内置跨项目邮局 + 显式路由策略 + 可插拔投递适配器）**：

1. **统一抽象为“网关消息总线（Broker）”**：
   - 所有跨会话 / 跨项目发信统一通过插件 MCP 工具提交到本地网关（而不是让 Agent 在 shell 里裸调 `agentapi`）。
   - 网关落盘消息信封（`messageId`、`threadId`、`fromConversationId`、`fromProjectId`、`toConversationId`、`toProjectId`、`hopCount`、`status`），统一执行**跨项目白名单校验、跳数防死循环、频率限流与审计日志**。
2. **按目标状态与项目关系分层投递（Transport Adapter）**：
   - **同项目既有会话（已初始化）**：直接通过官方 `agentapi send-message` 秒级唤醒，并标记投递成功。
   - **跨项目派发新任务**：校验跨项目白名单通过后，通过官方 `ConversationService/CreateConversation` 携带目标 `projectId`、指定 `model` 与任务 `prompt`（附带回信指引与 `threadId`）直接拉起新会话。
   - **跨项目续发既有会话**：由本地网关（Plugin Sidecar）校验跨项目路由白名单与跳数上限后，直接调用官方 `sidecar_sdk` 的 `SidecarApp.sendMessage(targetConvId, envelope, { title, projectId: targetProjectId })` 秒级唤醒目标会话；同时可叠加 **`PreInvocation` / `Stop` Hook** 将邮局未读信件与回合完成回执同步回网关。**完全无需引入方案 C 的内部未公开 RPC。**

---

## 五、已达成共识的总体架构原则

1. **零侵入旁路模式**：不修改 Antigravity 客户端文件、不劫持官方远控开关与中继；网关作为官方 Plugin Sidecar + MCP Server 并行挂载，用户自主开关。
2. **L7 选择性流量分发（白名单路由）**：绝不做 LS 600+ RPC 的透明反代；网关只开放明确定义的会话观测、创建、标注管理与受控发信接口，其余未注册路径一律拒绝。
3. **双层鉴权不降级**：
   - **南向（网关 → 本机 LS）**：仅走回环 `127.0.0.1` / `localhost`，原样携带 `x-antigravity-csrf-token`，绝不向外部透出该凭证；目标会话的命令审批、文件访问与沙盒策略仍完全由 Antigravity 原生强制执行。
   - **北向（调用方 → 网关）**：本机 MCP / Named Pipe / 回环端口使用最小权限 Scoped Token；未来如需开放 Tailscale P2P，默认关闭，仅用户显式启用后绑定 Tailnet 并叠加 Tailscale 身份校验与白名单策略。
4. **已知限制明确登记**：原地切换旧会话模型因官方公开通道均不支持，**暂定为限制，不做实现**。

---

## 六、下一步设计重点（底层技术不确定性已全部清零）

> 此前最大的两项不确定性（Sidecar 环境变量注入、跨项目既有会话秒级唤醒）已通过 `probe2` / `probe3` 实测 **100% 官方通道闭环**，底层已无阻塞项。

1. **正式架构设计（`docs/design.md`）**：基于 **Plugin Sidecar（`sidecar_sdk` 本地网关） + MCP Server（工具暴露） + Hooks（`SessionStart` / `Stop` 回执推送）** 三件套，细化接口契约与数据模型。
2. **双层鉴权与跨项目白名单策略**：定义默认同项目放行、跨项目显式白名单授权、`hopCount` 防死循环、频率限流、审计日志，以及未来可选的 Tailscale P2P 接入边界（保留不侵入官方远控原则）。
3. **项目发现与别名映射**：目前通过 `ConversationService/ListConversations`（不传 `projectId`）结合 `get-conversation-metadata` 可反查已有活跃项目 ID 与 `workspaceUris`，后续可叠加用户可读别名（如 `frontend` / `backend` → `projectId`）降低 Agent 误发风险。
4. **插件安装/发布打包规范**：落盘时确保业务脚本先就位、最后写 `sidecar.json`，避免 `hub-2.37.0` 发现即自启的冷启动竞态。
