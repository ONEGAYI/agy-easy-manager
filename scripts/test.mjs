import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";

const files = globSync("dist/test/**/*.test.js").sort();
if (files.length === 0) {
  console.error("No compiled contract tests found in dist/test.");
  process.exitCode = 1;
} else {
  const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
