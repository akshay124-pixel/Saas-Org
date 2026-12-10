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

/** Founder-facing text for a failed agent execution. Raw provider detail stays in server logs and execution records. */
export function friendlyExecutionError(code: string | undefined): string {
  switch (code) {
    case "PROVIDER_LIMITED":
      return "The AI provider's usage limit was reached. Please try again later.";
    case "PROVIDER_UNAUTHENTICATED":
      return "The AI provider needs to be re-authenticated. Check Settings → Providers.";
    case "PROVIDER_UNAVAILABLE":
      return "No AI provider is available right now. Check Settings → Providers.";
    case "TIMEOUT":
      return "The assistant took too long to respond. Please try again.";
    case "CANCELLED":
      return "The request was cancelled.";
    case "INVALID_OUTPUT":
      return "The assistant returned a response in an unexpected format. Please try again.";
    case "INVALID_REQUEST":
      return "The AI provider rejected the request because of a configuration problem. Details were logged for the administrator.";
    default:
      return "The assistant could not complete your request. Please try again.";
  }
}

/**
 * The assistant error to show founders: only when the most recent request (by queue time) ended in
 * failure or timeout. A later success, a pending/running retry or a cancellation supersedes older failures.
 */
export function latestAssistantError(
  executions: { status: string; error: { code?: string } | null; queuedAt: Date | string }[],
): { code: string | undefined; message: string } | null {
  let latest: (typeof executions)[number] | undefined;
  for (const e of executions) if (!latest || new Date(e.queuedAt).getTime() > new Date(latest.queuedAt).getTime()) latest = e;
  if (!latest || (latest.status !== "failed" && latest.status !== "timed_out")) return null;
  const code = latest.error?.code ?? (latest.status === "timed_out" ? "TIMEOUT" : undefined);
  return { code, message: friendlyExecutionError(code) };
}
