import { randomUUID } from "node:crypto";
import {
  copyFileSync, cpSync, globSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createPluginManifests, SIDECAR_DIR, SIDECAR_MANIFEST } from "./manifest.js";

export type InstallStep = "sidecar-withdrawn" | "runtime-synced" | "manifests-written" | "verified" | "sidecar-published";

export interface InstallPluginOptions {
  targetDir: string;
  repoRoot: string;
  onStep?: (step: InstallStep) => void;
  includeProdDependencies?: boolean;
}

type RuntimePackage = {
  name: string;
  version: string;
  private: boolean;
  type: string;
  engines: Record<string, string>;
  dependencies: Record<string, string>;
};
type LockedPackage = { version: string; dev?: boolean; optional?: boolean };

const entrypoints = ["gateway", "mcp", "hooks"].map((dir) => join(dir, "cli.js"));

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function requireFiles(root: string, paths: Iterable<string>, hint = ""): void {
  for (const path of paths) {
    const file = join(root, path);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("缺少文件：" + file + hint);
  }
}

function within(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return !isAbsolute(fromParent) && fromParent !== ".." && !fromParent.startsWith(".." + sep);
}

function assertTarget(repoRoot: string, target: string, includeProdDependencies: boolean): void {
  if (!relative(repoRoot, target)
    || ["src", "dist", "node_modules"].some((dir) => within(join(repoRoot, dir), target))
    || ["dist", "node_modules"].some((dir) => within(join(target, dir), repoRoot))) {
    throw new Error("安装目标不能覆盖仓库或位于仓库的源码、编译产物或依赖目录内：" + target);
  }
  for (const dir of ["dist", "rules", "sidecars", SIDECAR_DIR, ...(includeProdDependencies ? ["node_modules"] : [])]) {
    const path = join(target, dir);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new Error("安装路径不是普通目录：" + path);
  }
}

function productionPackages(root: string): string[] {
  const { packages } = readJson<{ packages: Record<string, LockedPackage> }>(join(root, "package-lock.json"));
  return Object.keys(packages).sort().filter((path) => {
    const locked = packages[path];
    if (!path || locked.dev) return false;
    if (!path.startsWith("node_modules/") || path.includes("\\") || path.split("/").includes("..")) {
      throw new Error("不支持的依赖安装路径：" + path);
    }
    const manifest = join(root, path, "package.json");
    if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) {
      if (locked.optional) return false;
      throw new Error("缺少生产依赖 " + path + "；请先在仓库执行 npm ci。");
    }
    if (readJson<{ version: string }>(manifest).version !== locked.version) {
      throw new Error("生产依赖版本与锁文件不一致：" + path + "；请先在仓库执行 npm ci。");
    }
    return true;
  });
}

function writeFileAtomically(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, contents, { encoding: "utf8", flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function installPlugin({ targetDir, repoRoot, onStep, includeProdDependencies = true }: InstallPluginOptions): void {
  const sourceDist = join(repoRoot, "dist");
  const runtimeFiles = new Set([
    ...entrypoints,
    ...globSync("**/*.ts", { cwd: join(repoRoot, "src") })
      .filter((path) => !path.endsWith(".d.ts"))
      .map((path) => path.slice(0, -3) + ".js"),
  ]);
  requireFiles(sourceDist, runtimeFiles, "；请先执行 npm run build。");
  const { name, version, private: isPrivate, type, engines, dependencies } =
    readJson<RuntimePackage>(join(repoRoot, "package.json"));
  const runtimePackage: RuntimePackage = { name, version, private: isPrivate, type, engines, dependencies };
  const packages = includeProdDependencies ? productionPackages(repoRoot) : [];
  const { files, sidecar } = createPluginManifests(version);

  mkdirSync(resolve(targetDir), { recursive: true });
  const target = realpathSync(targetDir);
  assertTarget(realpathSync(repoRoot), target, includeProdDependencies);
  const sidecarPath = join(target, SIDECAR_MANIFEST);
  rmSync(sidecarPath, { force: true });
  onStep?.("sidecar-withdrawn");

  writeFileAtomically(join(target, "package.json"), JSON.stringify(runtimePackage, null, 2) + "\n");
  const targetDist = join(target, "dist");
  rmSync(targetDist, { recursive: true, force: true });
  for (const path of runtimeFiles) {
    const destination = join(targetDist, path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(sourceDist, path), destination);
  }
  if (includeProdDependencies) {
    const targetModules = join(target, "node_modules");
    rmSync(targetModules, { recursive: true, force: true });
    mkdirSync(targetModules);
    for (const path of packages) {
      const source = resolve(repoRoot, path);
      cpSync(source, join(target, path), {
        recursive: true,
        dereference: true,
        // 嵌套依赖按锁文件的独立条目复制，不能随父包带入仅开发用途的依赖。
        filter: (entry) => entry !== join(source, "node_modules"),
      });
    }
  }
  onStep?.("runtime-synced");

  for (const [path, contents] of Object.entries(files)) writeFileAtomically(join(target, path), contents);
  onStep?.("manifests-written");
  requireFiles(target, ["package.json", ...Object.keys(files)]);
  requireFiles(targetDist, runtimeFiles);
  requireFiles(target, packages.map((path) => join(path, "package.json")));
  onStep?.("verified");

  // hub-2.37.0 发现 sidecar.json 就可能自启。原子重命名必须是最后一次发布写入。
  writeFileAtomically(sidecarPath, sidecar);
  onStep?.("sidecar-published");
}
