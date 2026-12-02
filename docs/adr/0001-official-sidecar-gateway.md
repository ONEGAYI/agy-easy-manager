---
status: accepted
---

# ADR-0001：采用官方旁路 Sidecar 网关，不逆向内部 RPC 且不实现旧会话原地换模

我们决定将 `agy-easy-manager` 构建为完全基于 Antigravity 官方公开通道（Plugin Sidecar `sidecar_sdk`、`product.v1.ConversationService`、`agentapi`、`hooks.json`）的旁路本地网关，不侵入或劫持官方远控功能，也不逆向底层未公开 ConnectRPC（如 `SendUserCascadeMessage`）。由此带来的取舍是**旧会话原地切换模型暂定为已知限制，不做实现**（新建会话仍可精准指定模型档位或完整模型 ID）。

## Considered Options

- **逆向共享 Hub LS 内部 RPC（如 `SendUserCascadeMessage` / `StreamAgentStateUpdates`）**：虽然可支持旧会话原地切模型与底层流推送，但强依赖未公开 Protobuf 极易随 LS 升级断裂，且投递形态等价于冒充人类 UI 输入，权限半径过大。
- **官方旁路通道（已采纳）**：本机实测确认 Plugin Sidecar 通过官方 `sidecar_sdk` 可 100% 打通跨项目秒级唤醒并保留 `<SYSTEM_MESSAGE>` 非人类溯源标记，零侵入且随版本演进最稳健。
