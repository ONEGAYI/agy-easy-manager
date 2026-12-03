export function createRedactor(secrets: string | readonly (string | undefined)[] | undefined = process.env.ANTIGRAVITY_CSRF_TOKEN) {
  const list = typeof secrets === "string" ? [secrets] : secrets ?? [];
  const unique = [...new Set(list.filter((secret): secret is string => Boolean(secret)))].sort((a, b) => b.length - a.length);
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
    details(error: unknown): string {
      return text(error instanceof Error ? error.stack ?? error.message : message(error));
    },
    error(error: unknown, context: string): Error {
      // 不保留原始 cause；上游异常可在自定义字段或子进程输出中含有凭证。
      return new Error(text(`${context}: ${message(error)}`));
    },
    json(value: unknown): string {
      return JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "string") return text(item);
        if (!item || typeof item !== "object" || Array.isArray(item) || !unique.length) return item;
        const entries = Object.entries(item);
        const keys = entries.map(([key]) => text(key));
        return entries.some(([key], index) => key !== keys[index])
          ? Object.fromEntries(entries.map(([, entry], index) => [keys[index], entry])) : item;
      });
    },
  };
}

export type Redactor = ReturnType<typeof createRedactor>;
