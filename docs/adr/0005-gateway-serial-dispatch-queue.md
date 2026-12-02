---
status: accepted
---

# ADR-0005：网关侧维护按会话串行的派发队列，而非直接透传 LS `undelivered` 队列

尽管 Antigravity Language Server 底层自带 `.system_generated/messages/undelivered/` FIFO 排队机制，我们决定在网关 SQLite 中按目标 Conversation 维护独立的**串行派发队列（Dispatch Queue）**，默认采用 `queue` 策略并支持 `reject` 与 `replace_pending`：目标正忙（`RUN_STATE_RUNNING`）或已有待发信封时先暂存于网关，待目标空闲后再逐条调用 `SidecarApp.sendMessage` 投递。

## Considered Options

- **直接透传 LS `undelivered/`**：实现最简，但消息一旦交出便无法在网关侧撤回、查看排队位置或对连续纠偏做 `replace_pending` 合并，易导致目标 Agent 重复执行过时指令。
- **网关侧串行派发队列（已采纳）**：保留出队前的全部控制权（可查、可撤、可替换）与统一防环路/频控拦截，代价是网关需通过 `Stop` Hook 配合低频保底轮询驱动下一条出队。由于官方 `Stop` 事件不含 mailbox `threadId`，空闲信号仅用于放行队列与触发回执核对，绝不能作为免匹配直接返回「最新回复」的依据；`wait_reply` 必须确认目标信封已实际派发并在宿主转录中可靠匹配该信封触发的新回合完成后再返回，避免排队期间旧回合 `Stop` 导致串线。
