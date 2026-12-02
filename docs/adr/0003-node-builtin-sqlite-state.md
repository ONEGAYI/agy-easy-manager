---
status: accepted
---

# ADR-0003：采用 Node 24 内置 `node:sqlite` 持久化网关状态，会话本体以 LS 为单一事实源

网关、MCP Server 与 Hook 脚本统一采用 TypeScript（ESM，目标 Node 24，匹配 Antigravity 官方 `sidecar_sdk` 运行时），并使用 Node 24 内置的 `node:sqlite` 单文件数据库持久化网关自有状态（信箱线程、消息信封、项目别名、Dry-Run 确认令牌与审计日志）；会话本体与原始转录文件仍以 Antigravity Language Server 及本地 `transcript.jsonl` 为单一事实源，不在 SQLite 中冗余存储完整会话正文。

## Considered Options

- **第三方原生插件（`better-sqlite3`）**：在 Windows 跨环境分发插件时易遭遇 ABI / 编译工具链问题；实测系统 Node 24.20 与 Antigravity `agy-node` 24.22 均内置 `node:sqlite`，零原生编译负担。
- **纯 JSON/JSONL 文件**：难以原子处理并发读写、线程检索、确认令牌过期回收与队列状态流转。
