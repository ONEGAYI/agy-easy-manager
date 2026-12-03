export const domainErrorCodes = [
  "INVALID_ARGUMENT", "NOT_FOUND", "AMBIGUOUS_PROJECT", "AMBIGUOUS_CONVERSATION", "GATEWAY_UNAVAILABLE",
  "DRY_RUN_TOKEN_NOT_FOUND", "DRY_RUN_TOKEN_EXPIRED", "DRY_RUN_TOKEN_CONSUMED", "DRY_RUN_TARGET_MISMATCH",
] as const;

export type DomainErrorCode = (typeof domainErrorCodes)[number];

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly candidates?: readonly object[],
  ) {
    super(message);
    this.name = "DomainError";
  }
}
