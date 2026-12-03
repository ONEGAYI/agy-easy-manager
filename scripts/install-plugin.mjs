import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

async function loadInstaller() {
  const source = new URL("../src/", import.meta.url);
  // Node 24 可直接加载可擦除类型的 TS；仅在装载安装器时，将源码内的相对 .js 导入指回 .ts。
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(source.href) && /^\.\.?\/.*\.js$/.test(specifier)) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
        if (url.href.startsWith(source.href)) return nextResolve(url.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import(new URL("plugin/install.ts", source));
  } finally {
    hooks.deregister();
  }
}

try {
  const { values } = parseArgs({ options: {
    target: { type: "string" }, "skip-build": { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("用法：npm run install-plugin -- [--target <插件目录>] [--skip-build]");
  } else {
    if (values.target !== undefined && !values.target.trim()) throw new Error("--target 不能为空");
    const targetDir = resolve(values.target ?? join(homedir(), ".gemini", "config", "plugins", "agy-easy-manager"));
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const { installPlugin } = await loadInstaller();
    installPlugin({ targetDir, repoRoot, buildIsolatedDist: !values["skip-build"] });
    console.log("插件已安装到：" + targetDir);
    console.log("在 Antigravity 设置中启用 AGY Easy Manager 插件，再启用 sidecars.agy-easy-manager/gateway。");
    if (values.target !== undefined) console.log("自定义目录仅在 Antigravity 扫描该位置时生效。");
  }
} catch (error) {
  console.error("安装失败：" + error.message);
  process.exitCode = 1;
}
