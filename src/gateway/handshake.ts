import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { GATEWAY_TOKEN_PATTERN } from "./auth.js";

const MAX_PREVIOUS_TOKENS = 16;
const MAX_LIVE_TOKENS = 32;
const credential = z.object({
  pid: z.number().int().positive(),
  token: z.string().regex(GATEWAY_TOKEN_PATTERN),
});
const handshakeSchema = credential.extend({
  host: z.enum(["127.0.0.1", "localhost", "[::1]"]),
  port: z.number().int().min(1).max(65535),
  version: z.string().min(1),
  startedAt: z.iso.datetime(),
  previousTokens: z.array(credential).max(MAX_PREVIOUS_TOKENS).optional(),
});
const tokenFile = z.object({ tokens: z.array(credential).max(MAX_LIVE_TOKENS) });

export type GatewayHandshake = Readonly<z.infer<typeof handshakeSchema>>;
type Credential = z.infer<typeof credential>;

let windowsUserSid: string | undefined;
// 同一进程的多个 Gateway 可以共用 scoped token；文件按 (pid, token) 去重。
const localRegistrations = new Map<string, Set<ReadonlySet<string>>>();

function restrictWindowsAcl(path: string): void {
  const root = process.env.SystemRoot;
  if (!root) throw new Error("SystemRoot is required to secure Gateway credentials");
  const system32 = join(root, "System32");
  if (!windowsUserSid) {
    let output: string;
    try {
      output = execFileSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      throw new Error("Cannot determine the current Windows user SID");
    }
    windowsUserSid = /,"(S-1-(?:[0-9]+-)+[0-9]+)"\s*$/.exec(output)?.[1];
    if (!windowsUserSid) throw new Error("Cannot determine the current Windows user SID");
  }
  try {
    execFileSync(join(system32, "icacls.exe"), [path, "/inheritance:r", "/grant:r", `*${windowsUserSid}:(F)`], {
      windowsHide: true, stdio: "ignore",
    });
  } catch {
    throw new Error("Cannot restrict the Windows Gateway credential ACL");
  }
}

function handshakePath(pluginDataDir: string): string {
  return join(pluginDataDir, "gateway.json");
}

export function readHandshake(pluginDataDir: string): GatewayHandshake {
  return handshakeSchema.parse(JSON.parse(readFileSync(handshakePath(pluginDataDir), "utf8")));
}

function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readLegacyTokens(pluginDataDir: string): Credential[] {
  try {
    const { pid, token, previousTokens = [] } = readHandshake(pluginDataDir);
    return [{ pid, token }, ...previousTokens];
  } catch {
    // 缺失、不可读或损坏的旧握手不参与交接。
    return [];
  }
}

function readRegisteredTokens(path: string): Credential[] {
  try {
    return tokenFile.parse(JSON.parse(readFileSync(path, "utf8"))).tokens;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    // 不能带着不完整的脱敏集启动，也不能把解析异常中的凭证内容传给日志。
    throw new Error("Cannot read the Gateway credential file");
  }
}

/** 调用方须在同一 SQLite 写锁下执行注册或退出清理。 */
export function registerGatewayTokens(pluginDataDir: string, ownTokens: readonly string[], isAlive = isPidAlive) {
  const path = resolve(pluginDataDir, "gateway-tokens.json");
  const live = new Map<string, Credential>();
  const remember = ({ pid, token }: Credential) => live.set(pid + ":" + token, { pid, token });
  for (const entry of [...readRegisteredTokens(path), ...readLegacyTokens(pluginDataDir)]) {
    if (isAlive(entry.pid)) remember(entry);
  }
  for (const token of ownTokens) remember({ pid: process.pid, token });
  if (live.size > MAX_LIVE_TOKENS) throw new Error("Too many live Gateway credentials to register");
  const tokens = [...live.values()];
  publishPrivateJson(path, { tokens });

  const own = new Set(ownTokens);
  const local = localRegistrations.get(path) ?? new Set<ReadonlySet<string>>();
  local.add(own);
  localRegistrations.set(path, local);
  return {
    secrets: [...new Set(tokens.map(({ token }) => token))],
    removeOwned() {
      local.delete(own);
      if (local.size === 0) localRegistrations.delete(path);
      const shared = new Set([...local].flatMap((registration) => [...registration]));
      const remaining = readRegisteredTokens(path).filter(({ pid, token }) =>
        isAlive(pid) && (pid !== process.pid || !own.has(token) || shared.has(token)));
      if (remaining.length > 0) publishPrivateJson(path, { tokens: remaining });
      else rmSync(path, { force: true });
    },
  };
}

export async function readHandshakeAsync(pluginDataDir: string, signal: AbortSignal): Promise<GatewayHandshake> {
  return handshakeSchema.parse(JSON.parse(await readFile(handshakePath(pluginDataDir), { encoding: "utf8", signal })));
}

export function publishHandshake(pluginDataDir: string, handshake: GatewayHandshake): void {
  publishPrivateJson(handshakePath(pluginDataDir), handshake);
}

function publishPrivateJson(path: string, content: object): void {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      if (process.platform === "win32") {
        restrictWindowsAcl(temporaryPath);
      } else if ((statSync(temporaryPath).mode & 0o777) !== 0o600) {
        fchmodSync(fd, 0o600);
        if ((statSync(temporaryPath).mode & 0o777) !== 0o600) {
          throw new Error("Cannot restrict Gateway credentials to the current user");
        }
      }
      writeFileSync(fd, JSON.stringify(content) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

export function removeOwnedHandshake(pluginDataDir: string, token: string): void {
  const path = handshakePath(pluginDataDir);
  let current: { token?: unknown } | null;
  try {
    current = JSON.parse(readFileSync(path, "utf8")) as typeof current;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (current?.token === token) rmSync(path, { force: true });
}
