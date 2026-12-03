export const domainErrorCodes = [
  "INVALID_ARGUMENT", "NOT_FOUND", "AMBIGUOUS_PROJECT", "AMBIGUOUS_CONVERSATION", "GATEWAY_UNAVAILABLE",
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
