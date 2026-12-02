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
├── .agents/    # 仓库级 Agent 定制目录
│   └── skills/ # 仓库级 Agent 技能目录
│       └── file-tree/ # 文件树维护技能与查看器
├── .gitignore  # Git 忽略规则配置
├── AGENTS.md   # 仓库 Agent 规则单一事实源
├── CLAUDE.md   # Claude 规则入口
├── docs/       # 项目调研、规范与决策文档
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
└── GLOSSARY.md # 领域统一术语表
<!-- file-tree:tree:end -->
```

## 文件树标签词表

<!-- file-tree:tags:begin 由脚本渲染，禁止手改 -->
| 标签 | 说明 |
| --- | --- |
<!-- file-tree:tags:end -->
