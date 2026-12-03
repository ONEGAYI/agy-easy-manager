export const domainErrorCodes = [
  "INVALID_ARGUMENT", "NOT_FOUND", "AMBIGUOUS_PROJECT", "AMBIGUOUS_CONVERSATION", "GATEWAY_UNAVAILABLE",
  "DRY_RUN_TOKEN_NOT_FOUND", "DRY_RUN_TOKEN_EXPIRED", "DRY_RUN_TOKEN_CONSUMED", "DRY_RUN_TARGET_MISMATCH",
  "UNINITIALIZED_CONVERSATION", "TARGET_BUSY", "ENVELOPE_NOT_CANCELLABLE", "HOP_LIMIT_EXCEEDED",
  "RATE_LIMITED", "DUPLICATE_MESSAGE", "DISPATCH_FAILED", "TRANSCRIPT_LIMIT_EXCEEDED",
] as const;

export type DomainErrorCode = (typeof domainErrorCodes)[number];

export type DomainErrorDetails = {
  targetRunState?: string | null;
  queuedCount?: number;
  status?: string;
  messageId?: string;
  threadId?: string;
};

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly candidates?: readonly object[],
    readonly details?: DomainErrorDetails,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
