import { resourceTools } from "./resource-tools";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProcess, which } from "./process";
import type { ExecutionRequest, ExecutionResult, HealthResult, NormalizedError, ProviderAdapter, ProviderSettingsInput, ToolGrants } from "./types";

/** Map abstract grants onto Claude Code built-in tools. MCP servers are always disabled. */
export function claudeToolList(g: ToolGrants): string[] {
  const tools: string[] = [];
  if (g.workspaceRead || g.workspaceWrite) tools.push("Read", "Grep", "Glob");
  if (g.workspaceWrite) tools.push("Edit", "Write");
  if (g.webAccess) tools.push("WebSearch", "WebFetch");
  if (g.runCommands.length) tools.push("Bash");
  return tools;
}

export function claudeAllowedTools(g: ToolGrants): string[] {
  const allowed = claudeToolList(g).filter((t) => t !== "Bash");
  // Bash only for explicitly allow-listed command prefixes, e.g. "pnpm test" → Bash(pnpm test:*)
  for (const cmd of g.runCommands) allowed.push(`Bash(${cmd.replace(/[()]/g, "")}:*)`);
  return allowed;
}

export function buildClaudeArgs(req: Pick<ExecutionRequest, "jsonSchema" | "model" | "tools">, systemPromptFile: string): string[] {
  const tools = claudeToolList(req.tools);
  const hasWorkspaceTools = tools.length > 0;
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    // Isolation: no user/project settings or hooks, no MCP connectors, no slash commands.
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--disable-slash-commands",
    // Keep Claude Code's agentic prompt when tools are used; otherwise use ours alone.
    hasWorkspaceTools ? "--append-system-prompt-file" : "--system-prompt-file",
    systemPromptFile,
    "--json-schema",
    JSON.stringify(req.jsonSchema),
    "--tools",
    tools.join(","),
  ];
  const allowed = claudeAllowedTools(req.tools);
  if (allowed.length) args.push("--allowedTools", ...allowed);
  if (req.model) args.push("--model", req.model);
  return args;
}

function binary(settings: ProviderSettingsInput): string | null {
  return settings.binaryPath || process.env.CLAUDE_BIN || which("claude");
}

/** Environment for the child: never forward HQ secrets or API keys implicitly. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keep = ["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "HOMEDRIVE", "HOMEPATH", "LANG", "TERM", "ComSpec", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"];
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.DISABLE_AUTOUPDATER = "1";
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  return env;
}

export const claudeCodeAdapter: ProviderAdapter = {
  key: "claude-code",
  label: "Claude Code CLI",
  mode: "subscription",
  description:
    "Runs the official Claude Code CLI in headless print mode using its existing login (Claude Pro/Max subscription, or an API key if the CLI is configured that way). Usage counts against the subscription's rate limits.",
  capabilities: {
    structuredOutput: true,
    workspaceRead: true,
    workspaceWrite: true,
    webAccess: true,
    streaming: true,
    cancellation: true,
    usageReporting: "tokens_and_cost",
    limitReporting: true,
  },

  async healthCheck(settings, signal = new AbortController().signal) {
    const bin = binary(settings);
    if (!bin) return { status: "unavailable", detail: { reason: "claude binary not found on PATH" } };
    const res = await runProcess({ command: bin, args: ["auth", "status"], timeoutMs: 20_000, signal, env: childEnv() });
    signal.throwIfAborted();
    if (res.timedOut) return { status: "unavailable", detail: { reason: "Claude auth status timed out in the worker." } };
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      return { status: "unavailable", detail: { reason: "Run claude auth status inside the worker and check the CLI installation." } };
    }
    try {
      const info = JSON.parse(res.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
      if (info.loggedIn === false) return { status: "unauthenticated", detail: { reason: "Run `claude` and log in, or `claude auth login`" } };
      if (res.exitCode !== 0 || info.loggedIn !== true) return { status: "unavailable", detail: { reason: "Check claude auth status inside the worker." } };
      const effectiveMode = info.authMethod === "claude.ai" ? "subscription" : "api";
      signal.throwIfAborted();
      const version = await runProcess({ command: bin, args: ["--version"], timeoutMs: 15_000, signal, env: childEnv() });
      if (version.exitCode !== 0 || version.timedOut || version.cancelled) return { status: "unavailable", detail: { reason: "CLI version check failed. Check the worker installation and retry." } };
      return {
        status: "healthy",
        detail: { authMethod: info.authMethod, subscriptionType: info.subscriptionType, effectiveMode, version: version.stdout.trim(), binary: bin },
        // Claude Code accepts model aliases; administrators may configure full model ids.
        models: ["haiku", "sonnet", "opus"],
      } satisfies HealthResult;
    } catch {
      return { status: "unavailable", detail: { reason: "Unrecognized auth status. Check claude auth status inside the worker." } };
    }
  },

  async execute(req, settings): Promise<ExecutionResult> {
    const bin = binary(settings);
    if (!bin) return { ok: false, error: { code: "PROVIDER_UNAVAILABLE", message: "claude binary not found", retryable: false } };
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hq-claude-"));
    const sysFile = path.join(tmp, "system.md");
    await writeFile(sysFile, req.systemPrompt, "utf8");
    const useReader = req.tools.workspaceRead && !req.tools.workspaceWrite && Boolean(req.cwd);
    const cwd = req.tools.workspaceWrite ? req.cwd ?? tmp : tmp;
    const args = buildClaudeArgs(useReader ? { ...req, tools: { ...req.tools, workspaceRead: false } } : req, sysFile);
    const server = await resourceTools(req, tmp);
    if (server.names.length) {
      args[args.indexOf("--mcp-config") + 1] = JSON.stringify({ mcpServers: { hq_resources: { command: server.command, args: server.args } } });
      args.push("--allowedTools", ...server.names.map((name) => `mcp__hq_resources__${name}`));
    }

    let structured: unknown;
    let resultText = "";
    let sessionId: string | undefined;
    let usage: Record<string, unknown> | undefined;
    let costUsd: number | undefined;
    let durationMs: number | undefined;
    let isError = false;
    let apiErrorStatus: number | undefined;
    let limitedUntil: Date | undefined;
    let model: string | undefined;
    let toolCalls = 0;
    const errorTexts: string[] = [];

    try {
      const res = await runProcess({
        command: bin,
        args,
        cwd,
        stdin: req.prompt,
        env: childEnv(),
        timeoutMs: req.timeoutSec * 1000,
        signal: req.signal,
        onStdoutLine: (line) => {
          let ev: Record<string, any>;
          try {
            ev = JSON.parse(line);
          } catch {
            return;
          }
          switch (ev.type) {
            case "system":
              if (ev.subtype === "init") {
                model = ev.model;
                req.onEvent({ type: "status", message: `Claude Code session started (${ev.model ?? "default model"})` });
              }
              break;
            case "assistant":
              for (const block of ev.message?.content ?? []) {
                if (block.type === "text" && block.text?.trim()) req.onEvent({ type: "text", text: block.text });
                if (block.type === "tool_use" && block.name !== "StructuredOutput") {
                  toolCalls++;
                  req.onEvent({ type: "tool_use", tool: block.name, input: block.input ?? {} });
                }
              }
              break;
            case "user":
              for (const block of ev.message?.content ?? []) {
                if (block.type === "tool_result") {
                  const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
                  if (content === "Structured output provided successfully") continue;
                  req.onEvent({ type: "tool_result", ok: !block.is_error, summary: content.slice(0, 500) });
                }
              }
              break;
            case "rate_limit_event": {
              const info = ev.rate_limit_info ?? {};
              req.onEvent({ type: "rate_limit", info });
              // Only a rejection is a limit; "allowed_warning" (e.g. 80% of the weekly quota) is informational.
              const until = rateLimitRejectedUntil(info);
              if (until) limitedUntil = until;
              break;
            }
            case "result":
              structured = ev.structured_output;
              resultText = typeof ev.result === "string" ? ev.result : "";
              sessionId = ev.session_id;
              usage = ev.usage;
              costUsd = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : undefined;
              durationMs = ev.duration_ms;
              isError = Boolean(ev.is_error);
              apiErrorStatus = ev.api_error_status ?? undefined;
              if (isError) errorTexts.push(String(ev.result ?? ev.subtype ?? "error"));
              break;
          }
        },
        onStderrLine: (line) => errorTexts.push(line),
      });

      const u = (usage ?? {}) as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
      const providerUsage = {
        inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) || undefined,
        outputTokens: u.output_tokens,
        // List-price equivalent reported by the CLI; under a subscription this is not billed.
        costUsd,
        costKind: "subscription" as const,
        durationMs: durationMs ?? res.durationMs,
        toolCalls,
      };

      if (res.cancelled) return { ok: false, error: { code: "CANCELLED", message: "Execution cancelled", retryable: false }, usage: providerUsage };
      if (res.timedOut) return { ok: false, error: { code: "TIMEOUT", message: `Timed out after ${req.timeoutSec}s`, retryable: true }, usage: providerUsage };

      // A successful structured result is authoritative: stale warnings/limit metadata must not turn it into a failure.
      const succeeded = !isError && structured !== undefined;
      const err = succeeded ? null : classifyClaudeError(isError, apiErrorStatus, errorTexts.join("\n"), limitedUntil, res.exitCode);
      if (err) return { ok: false, error: err, rawText: resultText, usage: providerUsage, externalSessionId: sessionId };
      if (structured === undefined) {
        return {
          ok: false,
          error: { code: "INVALID_OUTPUT", message: "Claude Code returned no structured output", retryable: true },
          rawText: resultText,
          usage: providerUsage,
          externalSessionId: sessionId,
        };
      }
      return { ok: true, output: structured, rawText: resultText, usage: providerUsage, externalSessionId: sessionId, model };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  },
};

/** Reset time of a rate-limit event that actually rejected the request; undefined for allowed/allowed_warning. */
export function rateLimitRejectedUntil(info: { status?: unknown; resetsAt?: unknown }): Date | undefined {
  if (info.status !== "rejected") return undefined;
  const secs = Number(info.resetsAt);
  // Unknown reset → caller falls back to a short cooldown rather than an arbitrary long one.
  return Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000) : new Date(Date.now() + 5 * 60_000);
}

/**
 * Classifies a failed Claude Code run. Limit detection only trusts structured signals (a rejected
 * rate_limit_event, HTTP 429) or the CLI's own error result text, never stray stderr chatter.
 */
export function classifyClaudeError(isError: boolean, status: number | undefined, text: string, limitedUntil: Date | undefined, exitCode: number | null): NormalizedError | null {
  const lower = text.toLowerCase();
  const failed = isError || (exitCode !== 0 && exitCode !== null);
  if (limitedUntil || status === 429 || (failed && /usage limit reached|limit reached|rate limit|5-hour limit|weekly limit|out of extra usage/.test(lower))) {
    return { code: "PROVIDER_LIMITED", message: "Claude subscription usage limit reached", retryable: true, retryAfter: limitedUntil };
  }
  if (status === 401 || status === 403 || (failed && /not logged in|please run \/login|invalid api key|oauth token (has )?expired|authentication_error/.test(lower))) {
    return { code: "PROVIDER_UNAUTHENTICATED", message: "Claude Code is not authenticated", retryable: false };
  }
  if (status === 400) return { code: "INVALID_REQUEST", message: text.slice(0, 1000) || "Anthropic API rejected the request (400)", retryable: false };
  if (status && status >= 500) return { code: "PROVIDER_UNAVAILABLE", message: `Anthropic API error ${status}`, retryable: true };
  if (failed && /econnreset|enotfound|etimedout|eai_again|socket hang up|network error|fetch failed/.test(lower)) {
    return { code: "PROVIDER_UNAVAILABLE", message: `Network error reaching Anthropic: ${text.slice(0, 300)}`, retryable: true };
  }
  if (isError) return { code: "EXECUTION_ERROR", message: text.slice(0, 1000) || "Claude Code reported an error", retryable: true };
  if (exitCode !== 0 && exitCode !== null) {
    return { code: "EXECUTION_ERROR", message: `claude exited with code ${exitCode}: ${text.slice(0, 800)}`, retryable: true };
  }
  return null;
}
