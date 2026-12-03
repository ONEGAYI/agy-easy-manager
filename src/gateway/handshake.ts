import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { GATEWAY_TOKEN_PATTERN } from "./auth.js";

const MAX_PREVIOUS_TOKENS = 16;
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

export type GatewayHandshake = Readonly<z.infer<typeof handshakeSchema>>;

let windowsUserSid: string | undefined;

function restrictWindowsAcl(path: string): void {
  const root = process.env.SystemRoot;
  if (!root) throw new Error("SystemRoot is required to secure the Gateway handshake");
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
    throw new Error("Cannot restrict the Windows Gateway handshake ACL");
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

export function readLivePreviousTokens(pluginDataDir: string, isAlive = isPidAlive): z.infer<typeof credential>[] {
  let previous: GatewayHandshake;
  try {
    previous = readHandshake(pluginDataDir);
  } catch {
    // 缺失、不可读或损坏的旧握手不参与交接。
    return [];
  }
  const live = new Map<string, z.infer<typeof credential>>();
  for (const { pid, token } of [previous, ...(previous.previousTokens ?? [])]) {
    // 同一进程内也可运行多个实例，不能按 PID 去重。
    if (!live.has(token) && isAlive(pid)) live.set(token, { pid, token });
    if (live.size === MAX_PREVIOUS_TOKENS) break;
  }
  return [...live.values()];
}

export async function readHandshakeAsync(pluginDataDir: string, signal: AbortSignal): Promise<GatewayHandshake> {
  return handshakeSchema.parse(JSON.parse(await readFile(handshakePath(pluginDataDir), { encoding: "utf8", signal })));
}

export function publishHandshake(pluginDataDir: string, handshake: GatewayHandshake): void {
  const path = handshakePath(pluginDataDir);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      if (process.platform === "win32") {
        restrictWindowsAcl(temporaryPath);
      } else if ((statSync(temporaryPath).mode & 0o777) !== 0o600) {
        fchmodSync(fd, 0o600);
        if ((statSync(temporaryPath).mode & 0o777) !== 0o600) {
          throw new Error("Cannot restrict the Gateway handshake to the current user");
        }
      }
      writeFileSync(fd, JSON.stringify(handshake) + "\n");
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
