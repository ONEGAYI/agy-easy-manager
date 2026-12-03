export const domainErrorCodes = [
  "INVALID_ARGUMENT", "NOT_FOUND", "AMBIGUOUS_PROJECT", "AMBIGUOUS_CONVERSATION", "GATEWAY_UNAVAILABLE",
  "UNINITIALIZED_CONVERSATION", "TARGET_BUSY", "ENVELOPE_NOT_CANCELLABLE", "HOP_LIMIT_EXCEEDED",
  "RATE_LIMITED", "DUPLICATE_MESSAGE", "DISPATCH_FAILED",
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
