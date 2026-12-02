# AGENTS.md

本文件为 `agy-easy-manager` 仓库的单一事实源规则文件；`CLAUDE.md` 通过 `@AGENTS.md` 引用本文件。

## 项目定位

`agy-easy-manager` 是面向 Antigravity 的零侵入本地会话管理网关插件（Plugin Sidecar + MCP Server + Hooks），基于 Antigravity 官方公开通道（`sidecar_sdk`、`ConversationService`、`agentapi`、`hooks.json`）实现跨会话/跨项目创建、受控发信与管理，不侵入或劫持官方远控功能。

## 文档与提交规范

- 规格、设计文档、ADR、术语表、CHANGELOG 及 Git 提交信息/PR 默认使用**中文**。
- 提交信息采用 `类型: 简述` 格式（`feat` / `fix` / `refactor` / `docs` / `chore` / `style` / `perf` / `test`），**正文必填**，说明做了什么、为什么做及影响范围，多模块变更按列表分条说明；关联 Issue/PR 时在末尾注明（如 `Close #123`）。
- 已知边界与研究基线见 `docs/research.md`。
- 模型可见文案（MCP 工具 `description`、`help` 手册、响应 `nextStep` 提示与插件 `rules/AGENTS.md`）以 `docs/agent-copy.md` 为单一事实源，实现代码须原样消费，禁止防御性扩写。

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`ONEGAYI/agy-easy-manager`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root, created lazily). See `docs/agents/domain.md`.

## 文件树（简版速览）

```
<!-- file-tree:tree:begin 由脚本渲染，禁止手改 -->
agy-easy-manager/
├── .agents/            # 仓库级 Agent 定制目录
│   └── skills/ # 仓库级 Agent 技能目录
│       └── file-tree/ # 文件树维护技能与查看器
├── .gitignore          # Git 忽略规则配置
├── AGENTS.md           # 仓库 Agent 规则单一事实源
├── CLAUDE.md           # Claude 规则入口
├── docs/               # 项目调研、规范与决策文档
│   ├── adr/          # 架构决策记录目录
│   │   ├── 0001-official-sidecar-gateway.md        # ADR: 官方旁路网关与换模限制
│   │   ├── 0002-soft-policy-hard-delete-dry-run.md # ADR: 软约束与删除预演确认
│   │   ├── 0003-node-builtin-sqlite-state.md       # ADR: 内置 SQLite 状态分层
│   │   ├── 0004-progressive-guidance-exposure.md   # ADR: 工具分级指引暴露
│   │   └── 0005-gateway-serial-dispatch-queue.md   # ADR: 网关串行派发队列
│   ├── agent-copy.md # 模型可见文案与指引契约
│   ├── agents/       # 工程技能仓库配置目录
│   │   ├── domain.md        # 领域文档消费与布局约定
│   │   ├── issue-tracker.md # GitHub Issues 票仓操作约定
│   │   └── triage-labels.md # Issue 分诊五类标签映射表
│   └── research.md   # 远控网关调研与本机探针记录
├── GLOSSARY.md         # 领域统一术语表
├── package-lock.json   # npm 依赖精确锁文件
├── package.json        # Node 24 ESM 工程清单与脚本
├── scripts/            # 构建与测试辅助脚本目录
│   └── test.mjs # 原生 node:test 运行入口
├── src/                # 插件核心源码目录
│   ├── copy/      # 模型可见文案常量模块目录
│   │   └── agent-copy.ts # 模型可见文案单一消费源
│   ├── gateway/   # 本地 HTTP Gateway 模块
│   │   ├── auth.ts      # Bearer Token 鉴权校验
│   │   ├── cli.ts       # Gateway CLI 启动入口
│   │   ├── handshake.ts # 网关握手文件私有发布与归属清理
│   │   ├── server.ts    # HTTP Gateway 服务与门禁
│   │   └── status.ts    # LS 健康与 Project 统计
│   ├── host/      # Antigravity 宿主适配层
│   │   └── antigravity-host.ts # 唯一宿主边界接口与真实实现
│   ├── mcp/       # Stdio MCP 与网关客户端
│   │   ├── cli.ts            # Stdio MCP 可执行入口
│   │   ├── gateway-client.ts # 网关直连客户端与握手空窗重试
│   │   └── server.ts         # MCP 工具注册、参数校验与错误映射
│   ├── security/  # 回环网络校验与凭证脱敏模块目录
│   │   ├── loopback-http.ts # 免疫环境代理的直连回环 HTTP 客户端
│   │   ├── loopback.ts      # 回环 Host 权威地址严格校验
│   │   └── redaction.ts     # CSRF 令牌统一脱敏器
│   ├── state/     # 内置 SQLite 持久化状态层目录
│   │   └── database.ts # SQLite 五表初始化与写锁
│   └── version.ts # 包名与版本号共享常量
├── test/               # 端到端契约测试与宿主夹具目录
│   ├── agent-copy-contract.test.ts # 模型可见文案逐字一致与长度护栏测试
│   ├── antigravity-host.test.ts    # 真实宿主适配层与防代理泄漏测试
│   ├── fixtures/                   # 测试夹具与单一宿主替身目录
│   │   ├── agent-copy-spec.ts       # agent-copy 文档解析器
│   │   └── fake-antigravity-host.ts # 进程内 Fake 宿主测试接缝
│   ├── gateway-security.test.ts    # Gateway 安全与停机契约测试
│   ├── mcp-e2e.test.ts             # Stdio MCP 全链路端到端契约测试
│   ├── state-database.test.ts      # SQLite 建表、持久化与回滚契约测试
│   └── tsconfig.json               # 测试套件 TypeScript 编译配置
├── tsconfig.build.json # 源码编译输出配置
└── tsconfig.json       # TS 全仓严格类型检查配置
<!-- file-tree:tree:end -->
```

## 文件树标签词表

<!-- file-tree:tags:begin 由脚本渲染，禁止手改 -->
| 标签 | 说明 |
| --- | --- |
<!-- file-tree:tags:end -->
