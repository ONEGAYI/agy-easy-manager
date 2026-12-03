export function createRedactor(secrets: string | readonly (string | undefined)[] | undefined = process.env.ANTIGRAVITY_CSRF_TOKEN) {
  const list = typeof secrets === "string" ? [secrets] : secrets ?? [];
  const known = new Set<string>();
  let unique: string[] = [];
  function addSecrets(secrets: readonly (string | undefined)[]) {
    for (const secret of secrets) if (secret) known.add(secret);
    unique = [...known].sort((a, b) => b.length - a.length);
  }
  addSecrets(list);
  function text(value: string): string {
    let pieces: (string | null)[] | undefined;
    for (const secret of unique) {
      if (!value.includes(secret)) continue;
      const next: (string | null)[] = [];
      for (const part of pieces ?? [value]) {
        if (part === null) { next.push(null); continue; }
        const [first, ...rest] = part.split(secret);
        next.push(first);
        // 先标记已替换的片段，避免下一个凭证匹配到占位符本身。
        for (const suffix of rest) next.push(null, suffix);
      }
      pieces = next;
    }
    return pieces?.map((part) => part ?? "[REDACTED]").join("") ?? value;
  }
  const message = (error: unknown) =>
    error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";

  return {
    text,
    addSecrets,
    details(error: unknown): string {
      return text(error instanceof Error ? error.stack ?? error.message : message(error));
    },
    error(error: unknown, context: string): Error {
      // 不保留原始 cause；上游异常可在自定义字段或子进程输出中含有凭证。
      return new Error(text(`${context}: ${message(error)}`));
    },
    json(value: unknown): string {
      return unique.length ? serializeRedactedJson(value, text) : JSON.stringify(value);
    },
  };
}

export type Redactor = ReturnType<typeof createRedactor>;

/** JSON.stringify 依次访问解码后的每层键和值，包括数组内嵌对象。 */
export function serializeRedactedJson(value: unknown, redactText: Redactor["text"]): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") return redactText(item);
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const entries = Object.entries(item);
    const keys = entries.map(([key]) => redactText(key));
    return entries.some(([key], index) => key !== keys[index])
      ? Object.fromEntries(entries.map(([, entry], index) => [keys[index], entry])) : item;
  });
}

export function redactUnparsedLine(line: string, redactText: Redactor["text"]): string {
  const raw = redactText(line);
  const decoded = raw.replace(/\\u([\da-f]{4})/gi, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const safe = redactText(decoded);
  return safe !== decoded ? safe : raw;
}
