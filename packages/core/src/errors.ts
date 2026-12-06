export type ErrorCode =
  | "ASSET_UNREADABLE"
  | "EXPORT_FAILED"
  | "ADOBE_NOT_CONFIGURED"
  | "ADOBE_NOT_SIGNED_IN"
  | "ADOBE_AUTH"
  | "ADOBE_RATE_LIMIT"
  | "ADOBE_REQUEST_FAILED"
  | "FACES_UNAVAILABLE"
  | "AWS_AUTH"
  | "AWS_RATE_LIMIT"
  | "AWS_REQUEST_FAILED"
  | "LLM_AUTH"
  | "LLM_RATE_LIMIT"
  | "LLM_REQUEST_FAILED"
  | "LLM_BAD_REPLY"
  | "IMAGEN_AUTH"
  | "IMAGEN_REQUEST_FAILED"
  | "CANCELLED";

/** Error with a stable code that the UI maps to a message and a remedy. */
export class VivahError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryable = false,
    /** How long the service asked callers to wait before trying again, when it said. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "VivahError";
  }
}

export function errorCodeOf(err: unknown): ErrorCode | "UNKNOWN" {
  return err instanceof VivahError ? err.code : "UNKNOWN";
}
