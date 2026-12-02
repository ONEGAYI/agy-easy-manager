import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export type Scope = "read" | "write" | "admin";
export type ScopedToken = { token: string; scopes: readonly Scope[] };

export const GATEWAY_TOKEN_PATTERN = /^[A-Za-z0-9._~+\/-]+=*$/;

export function issueGatewayToken(): string {
  return randomBytes(32).toString("hex");
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export class TokenRegistry {
  readonly #entries: { digest: Buffer; scopes: ReadonlySet<Scope> }[];

  constructor(tokens: readonly ScopedToken[]) {
    const seen = new Set<string>();
    this.#entries = tokens.map(({ token, scopes }) => {
      if (!GATEWAY_TOKEN_PATTERN.test(token) || seen.has(token)) {
        throw new Error("Invalid or duplicate Gateway token");
      }
      seen.add(token);
      return { digest: digest(token), scopes: new Set(scopes) };
    });
  }

  authorize(authorization: string | undefined, scope: Scope): "unauthorized" | "forbidden" | "allowed" {
    const token = /^Bearer +([A-Za-z0-9._~+\/-]+=*)$/i.exec(authorization ?? "")?.[1];
    if (!token) return "unauthorized";
    const candidate = digest(token);
    let matched: ReadonlySet<Scope> | undefined;
    // 固定长度摘要比较；不因匹配到某个令牌提前退出。
    for (const entry of this.#entries) {
      if (timingSafeEqual(entry.digest, candidate)) matched = entry.scopes;
    }
    if (!matched) return "unauthorized";
    return matched.has(scope) ? "allowed" : "forbidden";
  }
}
