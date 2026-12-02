export function createRedactor(secret = process.env.ANTIGRAVITY_CSRF_TOKEN) {
  const text = (value: string) => secret ? value.replaceAll(secret, "[REDACTED]") : value;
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
    json(value: object): string {
      return JSON.stringify(value, (_key, item: unknown) => typeof item === "string" ? text(item) : item);
    },
  };
}

export type Redactor = ReturnType<typeof createRedactor>;
