import { PLUGIN_RULES_MD } from "../copy/agent-copy.js";
import { PACKAGE_NAME, VERSION } from "../version.js";

export const PLUGIN_LOGO = "assets/logo.svg";
export const PLUGIN_README = "README.md";
export const SUGGESTED_PROMPTS = [
  "查看 AGY Easy Manager 网关状态和全部活跃项目",
  "按三层渐进模式总结其他项目最近一次排查会话的结论",
  "给指定会话排队发送任务并等待本轮完成后返回结果",
] as const;
export const SIDECAR_DIR = "sidecars/gateway";
export const SIDECAR_MANIFEST = SIDECAR_DIR + "/sidecar.json";

function json(value: object): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function createPluginManifests(version = VERSION) {
  const hook = { type: "command", command: "node --no-warnings dist/hooks/cli.js", timeout: 5 };
  return {
    files: {
      "rules/AGENTS.md": PLUGIN_RULES_MD,
      "plugin.json": json({
        name: PACKAGE_NAME,
        displayName: "AGY Easy Manager",
        version,
        description: "零侵入 Antigravity 本地会话管理网关插件，支持跨项目发现、三层结构化阅读、受控发信排队与两阶段安全删除。",
        logo: PLUGIN_LOGO,
        author: { name: "ONEGAYI" },
        repository: "https://github.com/ONEGAYI/agy-easy-manager",
        suggestedPrompts: [...SUGGESTED_PROMPTS],
      }),
      "mcp_config.json": json({
        mcpServers: {
          gateway: {
            command: "node",
            args: ["${PLUGIN_ROOT}/dist/mcp/cli.js"],
            timeoutSeconds: 180,
            env: { PLUGIN_ROOT: "${PLUGIN_ROOT}", PLUGIN_DATA: "${PLUGIN_DATA}", NODE_NO_WARNINGS: "1" },
          },
        },
      }),
      "hooks.json": json({ [PACKAGE_NAME]: { SessionStart: [hook], Stop: [hook] } }),
      [SIDECAR_DIR + "/main.mjs"]: 'import "../../dist/gateway/cli.js";\n',
    },
    // 发现该清单即启动，不纳入普通文件写入批次。
    sidecar: json({
      command: "node",
      args: ["main.mjs"],
      restart_policy: "always",
      display_name: "AGY Easy Manager Gateway",
      description: "Zero-intrusion local Conversation management gateway for Antigravity.",
      has_web_ui: false,
    }),
  };
}
