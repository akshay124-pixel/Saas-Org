export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "POLICY_DENIED"
  | "APPROVAL_REQUIRED"
  | "BUDGET_EXCEEDED"
  | "KILL_SWITCH"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_UNAUTHENTICATED"
  | "PROVIDER_LIMITED"
  | "INVALID_OUTPUT"
  | "TIMEOUT"
  | "CANCELLED"
  | "INTERNAL";

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  POLICY_DENIED: 403,
  APPROVAL_REQUIRED: 409,
  BUDGET_EXCEEDED: 402,
  KILL_SWITCH: 423,
  PROVIDER_UNAVAILABLE: 503,
  PROVIDER_UNAUTHENTICATED: 503,
  PROVIDER_LIMITED: 429,
  INVALID_OUTPUT: 422,
  TIMEOUT: 504,
  CANCELLED: 499,
  INTERNAL: 500,
};

export class HqError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "HqError";
    this.status = STATUS[code];
  }
}

export const isHqError = (e: unknown): e is HqError => e instanceof HqError;
