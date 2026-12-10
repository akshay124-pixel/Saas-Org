export type ExecutionMode = "subscription" | "api" | "local" | "manual" | "test";
export type CostKind = "actual" | "estimated" | "subscription" | "unavailable";

/** Abstract tool grants, mapped by each adapter onto its own tool system. */
export interface ToolGrants {
  /** Read/search files in the execution's workspace directory. */
  workspaceRead: boolean;
  /** Edit files inside the isolated workspace (never the host). */
  workspaceWrite: boolean;
  /** Allow-listed commands inside the workspace (tests, git status/diff). */
  runCommands: string[];
  /** Web search + fetch of public pages. */
  webAccess: boolean;
}

export const NO_TOOLS: ToolGrants = { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false };

export interface ExecutionRequest {
  executionId: string;
  systemPrompt: string;
  prompt: string;
  /** JSON Schema the final output must satisfy (provider-side enforcement where supported). */
  jsonSchema: Record<string, unknown>;
  model?: string | null;
  cwd?: string | null;
  /** Credential-free snapshot selected by the authorized backend. */
  vercelSnapshot?: string;
  tools: ToolGrants;
  timeoutSec: number;
  signal: AbortSignal;
  onEvent: (event: ProviderEvent) => void;
}

export type ProviderEvent =
  | { type: "status"; message: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; tool: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool?: string; ok: boolean; summary: string }
  | { type: "rate_limit"; info: Record<string, unknown> }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };

export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costKind: CostKind;
  durationMs?: number;
  toolCalls?: number;
}

export interface NormalizedError {
  code:
    | "PROVIDER_UNAVAILABLE"
    | "PROVIDER_UNAUTHENTICATED"
    | "PROVIDER_LIMITED"
    | "INVALID_OUTPUT"
    /** The provider rejected the request itself (e.g. output schema); retrying the same request cannot succeed. */
    | "INVALID_REQUEST"
    | "TIMEOUT"
    | "CANCELLED"
    | "EXECUTION_ERROR";
  message: string;
  retryable: boolean;
  /** When rate-limited, when the limit resets (if known). */
  retryAfter?: Date;
}

export type ExecutionResult =
  | { ok: true; output: unknown; rawText: string; usage: ProviderUsage; externalSessionId?: string; model?: string }
  | { ok: false; error: NormalizedError; rawText?: string; usage?: ProviderUsage; externalSessionId?: string };

export interface ProviderCapabilities {
  structuredOutput: boolean;
  workspaceRead: boolean;
  workspaceWrite: boolean;
  webAccess: boolean;
  streaming: boolean;
  cancellation: boolean;
  usageReporting: "tokens_and_cost" | "tokens" | "none";
  limitReporting: boolean;
}

export interface HealthResult {
  status: "healthy" | "unauthenticated" | "unavailable" | "limited";
  detail: Record<string, unknown>;
  models?: string[];
}

export interface ProviderSettingsInput {
  apiKey?: string;
  baseUrl?: string;
  binaryPath?: string;
}

export interface ProviderAdapter {
  key: string;
  label: string;
  mode: ExecutionMode;
  description: string;
  capabilities: ProviderCapabilities;
  /** Real check: binary present + authenticated, or API reachable with key. */
  healthCheck(settings: ProviderSettingsInput, signal?: AbortSignal): Promise<HealthResult>;
  execute(req: ExecutionRequest, settings: ProviderSettingsInput): Promise<ExecutionResult>;
}
