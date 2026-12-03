import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

try {
  const { values } = parseArgs({ options: { target: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log("用法：npm run install-plugin -- [--target <插件目录>]");
  } else {
    if (values.target !== undefined && !values.target.trim()) throw new Error("--target 不能为空");
    const targetDir = resolve(values.target ?? join(homedir(), ".gemini", "config", "plugins", "agy-easy-manager"));
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const { installPlugin } = await import("../dist/plugin/install.js");
    installPlugin({ targetDir, repoRoot });
    console.log("插件已安装到：" + targetDir);
    console.log("在 Antigravity 设置中启用 AGY Easy Manager 插件，再启用 sidecars.agy-easy-manager/gateway。");
    if (values.target !== undefined) console.log("自定义目录仅在 Antigravity 扫描该位置时生效。");
  }
} catch (error) {
  console.error("安装失败：" + error.message);
  process.exitCode = 1;
}
