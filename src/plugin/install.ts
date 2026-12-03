import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, copyFileSync, cpSync, fstatSync, globSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PACKAGE_NAME } from "../version.js";
import { createPluginManifests, PLUGIN_LOGO, PLUGIN_README, SIDECAR_DIR, SIDECAR_MANIFEST } from "./manifest.js";

export type InstallStep = "sidecar-withdrawn" | "runtime-synced" | "manifests-written" | "verified" | "sidecar-published";

export interface InstallPluginOptions {
  targetDir: string;
  repoRoot: string;
  onStep?: (step: InstallStep) => void;
  includeProdDependencies?: boolean;
  buildIsolatedDist?: boolean;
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
const INSTALL_LOCK_TIMEOUT_MS = 60_000;
const lockSleep = new Int32Array(new SharedArrayBuffer(4));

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

function normalizePath(path: string): string {
  const absolute = resolve(path);
  if (lstatSync(absolute, { throwIfNoEntry: false })) return realpathSync(absolute);
  return join(normalizePath(dirname(absolute)), basename(absolute));
}

function assertTargetPath(repoRoot: string, target: string): void {
  if (!relative(repoRoot, target)
    || dirname(target) === target
    || ["assets", "src", "dist", "node_modules"].some((dir) => within(join(repoRoot, dir), target))
    || ["dist", "node_modules"].some((dir) => within(join(target, dir), repoRoot))) {
    throw new Error("安装目标不能覆盖仓库或位于仓库的资源、源码、编译产物或依赖目录内：" + target);
  }
}

function validateTarget(target: string, includeProdDependencies: boolean): boolean {
  const directory = lstatSync(target, { throwIfNoEntry: false });
  if (!directory) return false;
  if (!directory.isDirectory()) throw new Error("安装目标不是普通目录：" + target);
  if (!readdirSync(target).length) return false;
  const manifest = join(target, "plugin.json");
  let owned = false;
  if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) {
    try {
      owned = readJson<{ name?: unknown } | null>(manifest)?.name === PACKAGE_NAME;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!owned) throw new Error("安装目标非空且不属于 agy-easy-manager：" + target);

  for (const dir of ["assets", "dist", "rules", "sidecars", SIDECAR_DIR, ...(includeProdDependencies ? ["node_modules"] : [])]) {
    const path = join(target, dir);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new Error("安装路径不是普通目录：" + path);
  }
  return true;
}

function withInstallLock(target: string, operation: () => void): void {
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const lockPath = join(parent, "." + basename(target) + ".agy-easy-manager-install.lock");
  const deadline = performance.now() + INSTALL_LOCK_TIMEOUT_MS;
  let fd: number;
  while (true) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("安装锁等待超时；另一进程正在安装，或需核对遗留锁：" + lockPath);
      Atomics.wait(lockSleep, 0, 0, Math.min(remaining, 25));
    }
  }
  const identity = fstatSync(fd, { bigint: true });
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n");
    operation();
  } finally {
    closeSync(fd);
    const current = lstatSync(lockPath, { throwIfNoEntry: false, bigint: true });
    if (current?.dev === identity.dev && current.ino === identity.ino) unlinkSync(lockPath);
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

function writeFileAtomically(path: string, contents: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, contents, typeof contents === "string" ? { encoding: "utf8", flag: "wx" } : { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function installPlugin({
  targetDir, repoRoot, onStep, includeProdDependencies = true, buildIsolatedDist = false,
}: InstallPluginOptions): void {
  const target = normalizePath(targetDir);
  const source = normalizePath(repoRoot);
  assertTargetPath(source, target);
  withInstallLock(target, () => {
    const upgrading = validateTarget(target, includeProdDependencies);
    if (!buildIsolatedDist) {
      installLocked(target, source, join(source, "dist"), upgrading, includeProdDependencies, onStep);
      return;
    }
    const parent = dirname(target);
    const isolatedDist = mkdtempSync(join(parent, ".agy-easy-manager-build-"));
    try {
      const compiler = join("node_modules", "typescript", "bin", "tsc");
      requireFiles(source, [compiler], "；请先在仓库执行 npm ci。");
      execFileSync(process.execPath, [join(source, compiler), "-p", "tsconfig.build.json", "--outDir", isolatedDist], {
        cwd: source, windowsHide: true, stdio: "inherit", timeout: 45_000,
      });
      installLocked(target, source, isolatedDist, upgrading, includeProdDependencies, onStep);
    } finally {
      const resolved = realpathSync(isolatedDist);
      if (relative(parent, resolved) !== basename(isolatedDist)) throw new Error("隔离构建目录已改变，未自动移除：" + isolatedDist);
      rmSync(resolved, { recursive: true });
    }
  });
}

function installLocked(
  target: string, repoRoot: string, sourceDist: string, upgrading: boolean,
  includeProdDependencies: boolean, onStep: InstallPluginOptions["onStep"],
): void {
  const runtimeFiles = new Set([
    ...entrypoints,
    ...globSync("**/*.ts", { cwd: join(repoRoot, "src") })
      .filter((path) => !path.endsWith(".d.ts"))
      .map((path) => path.slice(0, -3) + ".js"),
  ]);
  requireFiles(sourceDist, runtimeFiles, "；请先执行 npm run build。");
  requireFiles(repoRoot, [PLUGIN_LOGO, PLUGIN_README]);
  const logoBytes = readFileSync(join(repoRoot, PLUGIN_LOGO));
  const readmeBytes = readFileSync(join(repoRoot, PLUGIN_README));
  const { name, version, private: isPrivate, type, engines, dependencies } =
    readJson<RuntimePackage>(join(repoRoot, "package.json"));
  const runtimePackage: RuntimePackage = { name, version, private: isPrivate, type, engines, dependencies };
  const packages = includeProdDependencies ? productionPackages(repoRoot) : [];
  const { files, sidecar } = createPluginManifests(version);

  mkdirSync(target, { recursive: true });
  // 新目录先建立归属；首次复制中断后，下一次安装仍能识别并接手。
  if (!upgrading) writeFileAtomically(join(target, "plugin.json"), files["plugin.json"]);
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

  for (const [path, contents] of Object.entries(files)) {
    if (upgrading || path !== "plugin.json") writeFileAtomically(join(target, path), contents);
  }
  writeFileAtomically(join(target, PLUGIN_LOGO), logoBytes);
  writeFileAtomically(join(target, PLUGIN_README), readmeBytes);
  onStep?.("manifests-written");
  requireFiles(target, ["package.json", PLUGIN_LOGO, PLUGIN_README, ...Object.keys(files)]);
  requireFiles(targetDist, runtimeFiles);
  requireFiles(target, packages.map((path) => join(path, "package.json")));
  onStep?.("verified");

  // hub-2.37.0 发现 sidecar.json 就可能自启。原子重命名必须是最后一次发布写入。
  writeFileAtomically(sidecarPath, sidecar);
  onStep?.("sidecar-published");
}
