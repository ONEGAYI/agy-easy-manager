# agy-easy-manager 领域术语表

`agy-easy-manager` 面向 Antigravity 本地运行时的跨会话、跨项目编排与管理上下文；本文件定义全仓库统一使用的领域词汇。

## 核心实体

**Gateway（本地网关）**：
以旁路插件形态运行于本机回环的受控编排服务，对接 Antigravity 运行时并提供会话管理、信箱路由与结构化阅读能力。
_Avoid_: 反代、代理服务器、中继、远控服务

**Conversation（会话）**：
Antigravity 中一条独立的对话线程，以 `conversationId` 唯一标识并归属于某个 Project（或 `outside-of-project`）。
_Avoid_: Session、窗口、聊天室、Cascade

**Project（项目）**：
Antigravity 中独立的工作区与权限隔离边界，以 `projectId` 唯一标识，拥有各自的工作区路径、文件/联网策略与工具审批规则。
_Avoid_: 仓库、文件夹、工作空间

**Project Alias（项目别名）**：
网关为 `projectId` 维护的可读名称映射（自动源自工作区目录名并支持手工自定义），用于替代原始 UUID 进行跨项目寻址。
_Avoid_: 项目标签、昵称

## 跨会话通信

**Mailbox Thread（信箱线程）**：
网关维护的一组逻辑关联的跨会话或跨项目通信往来，以 `threadId` 聚合多条 Envelope 及其状态。
_Avoid_: 聊天记录、频道、队列

**Envelope（消息信封）**：
经由网关在 Conversation 间路由和持久化的单条受控消息记录，携带发送方、接收方、所属线程、跳数与投递状态。
_Avoid_: 请求体、通知、数据包

**Dispatch Queue（派发队列）**：
网关按目标 Conversation 维护的本地串行待发队列，在目标空闲前暂存待投递的 Envelope，支持查看、撤回与未派发替换。
_Avoid_: 消息池、缓冲区、undelivered 目录

**Busy Policy（忙碌策略）**：
向运行中或已有排队的 Conversation 发信时的处理规则，包括 `queue`（入队串行）、`reject`（直接拒发）与 `replace_pending`（替换同线程尚未派发的旧信封）。
_Avoid_: 重试策略、降级策略

## 阅读与安全护栏

**Message View（消息视图）**：
面向 Agent 上下文预算优化的结构化 Conversation 阅读投影，按回合目录（`outline`）、对话正文（`turns`）与单步钻取（`step`）三层渐进呈现，替代直接读取原始转录文件。
_Avoid_: Transcript View、日志转储、历史全文、截断文件

**Progressive Guidance（分级指引）**：
MCP 工具说明采用“精简 `description` + 专用 `help` 手册工具 + 响应内嵌下一步调用提示”的两级渐进暴露契约，用于压低常驻上下文开销。
_Avoid_: 帮助文档、工具提示词

**Dry-Run Token（预演确认令牌）**：
高危删除操作在首次预演阶段签发的一次性短效凭证（绑定精确目标 ID 集合），用于强制要求调用方完成两阶段二次确认。
_Avoid_: 密码、审批码、CSRF Token
