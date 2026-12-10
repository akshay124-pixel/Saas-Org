import { resourceTools } from "./resource-tools";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runProcess, which } from "./process";
import { normalizeStrictOutput, strictSchemaIssues, toStrictJsonSchema } from "./strict-schema";
import type { ExecutionResult, NormalizedError, ProviderAdapter, ProviderSettingsInput } from "./types";

/**
 * Resolve how to launch codex without a shell. On Windows npm installs a .cmd/.ps1 shim;
 * we launch the package's JS entry with the current node binary instead.
 */
export function resolveCodex(settings: ProviderSettingsInput): { command: string; prefix: string[] } | null {
  const explicit = settings.binaryPath || process.env.CODEX_BIN;
  const found = explicit || which("codex");
  if (!found) return null;
  if (process.platform === "win32" && /\.(cmd|ps1|bat)$/i.test(found)) {
    const js = path.join(path.dirname(found), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(js)) return { command: process.execPath, prefix: [js] };
    return null;
  }
  if (found.endsWith(".js")) return { command: process.execPath, prefix: [found] };
  return { command: found, prefix: [] };
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keep = ["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "HOMEDRIVE", "HOMEPATH", "LANG", "ComSpec", "CODEX_HOME"];
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

export const codexAdapter: ProviderAdapter = {
  key: "codex",
  label: "Codex CLI",
  mode: "subscription",
  description:
    "Runs the official OpenAI Codex CLI (`codex exec`) non-interactively using its existing login (ChatGPT plan or API key). Sandboxed read-only or workspace-write.",
  capabilities: {
    structuredOutput: true,
    workspaceRead: true,
    workspaceWrite: true,
    webAccess: false,
    streaming: true,
    cancellation: true,
    usageReporting: "tokens",
    limitReporting: false,
  },

  async healthCheck(settings, signal = new AbortController().signal) {
    const launch = resolveCodex(settings);
    if (!launch) return { status: "unavailable", detail: { reason: "codex CLI not found (npm i -g @openai/codex)" } };
    const res = await runProcess({ command: launch.command, args: [...launch.prefix, "login", "status"], timeoutMs: 20_000, signal, env: childEnv() });
    const out = `${res.stdout}\n${res.stderr}`;
    signal.throwIfAborted();
    if (res.timedOut) return { status: "unavailable", detail: { reason: "Codex login status timed out in the worker." } };
    if (/not logged in/i.test(out)) return { status: "unauthenticated", detail: { reason: "Run `codex login` inside the worker" } };
    const chatgpt = /chatgpt/i.test(out);
    const apiKey = /api key/i.test(out);
    if (res.exitCode !== 0 || (!chatgpt && !apiKey)) return { status: "unavailable", detail: { reason: "Codex login status failed. Run codex login status inside the worker." } };
    signal.throwIfAborted();
    const version = await runProcess({ command: launch.command, args: [...launch.prefix, "--version"], timeoutMs: 15_000, signal, env: childEnv() });
    if (version.exitCode !== 0 || version.timedOut || version.cancelled) return { status: "unavailable", detail: { reason: "CLI version check failed. Check the worker installation and retry." } };
    return {
      status: "healthy",
      detail: { authMethod: chatgpt ? "chatgpt" : "api_key", effectiveMode: chatgpt ? "subscription" : "api", version: version.stdout.trim() },
    };
  },

  async execute(req, settings): Promise<ExecutionResult> {
    const launch = resolveCodex(settings);
    if (!launch) return { ok: false, error: { code: "PROVIDER_UNAVAILABLE", message: "codex CLI not found", retryable: false } };
    // Codex sends --output-schema with strict: true; convert our canonical schema to strict form.
    const strictSchema = toStrictJsonSchema(req.jsonSchema);
    const issues = strictSchemaIssues(strictSchema);
    if (issues.length) {
      req.onEvent({ type: "log", level: "error", message: `Output schema is not strict-compatible: ${issues.slice(0, 10).join("; ")}` });
      return { ok: false, error: { code: "INVALID_REQUEST", message: `Output schema is not strict-compatible: ${issues.slice(0, 5).join("; ")}`, retryable: false } };
    }
    const tmp = await mkdtemp(path.join(os.tmpdir(), "hq-codex-"));
    const schemaFile = path.join(tmp, "schema.json");
    await writeFile(schemaFile, JSON.stringify(strictSchema), "utf8");
    const sandbox = req.tools.workspaceWrite ? "workspace-write" : "read-only";
    const args = [
      ...launch.prefix,
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config", // isolation: no user MCP servers or profiles
      "--skip-git-repo-check",
      "-c",
      'approval_policy="never"',
      "-c",
      'web_search="disabled"',
      "-s",
      sandbox,
      "--output-schema",
      schemaFile,
      "-C",
      req.tools.workspaceWrite ? req.cwd ?? tmp : tmp,
    ];
    if (!req.tools.workspaceWrite) {
      args.push("--disable", "shell_tool", "--disable", "unified_exec");
      const server = await resourceTools(req, tmp);
      if (server.names.length) {
        args.push("-c", `mcp_servers.hq_resources.command=${JSON.stringify(server.command)}`,
          "-c", `mcp_servers.hq_resources.args=${JSON.stringify(server.args)}`,
          "-c", "mcp_servers.hq_resources.required=true",
          "-c", `mcp_servers.hq_resources.enabled_tools=${JSON.stringify(server.names)}`);
        for (const name of server.names) args.push("-c", `mcp_servers.hq_resources.tools.${name}.approval_mode="approve"`);
      }
    }
    if (req.model) args.push("-m", req.model);
    args.push("-");

    let lastMessage = "";
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let threadId: string | undefined;
    let failure: string | undefined;
    let turnCompleted = false;
    const streamErrors: string[] = [];
    let toolCalls = 0;
    try {
      const res = await runProcess({
        command: launch.command,
        args,
        cwd: req.tools.workspaceWrite ? req.cwd ?? tmp : tmp,
        // Codex has no separate system prompt flag; prepend ours.
        stdin: `${req.systemPrompt}\n\n---\n\n${req.prompt}`,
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
          if (ev.type === "thread.started") {
            threadId = ev.thread_id;
            req.onEvent({ type: "status", message: "Codex session started" });
          } else if (ev.type === "item.completed" || ev.type === "item.started") {
            const item = ev.item ?? {};
            if (ev.type === "item.completed" && item.type === "agent_message") lastMessage = item.text ?? "";
            if (item.type === "mcp_tool_call" && ev.type === "item.started") {
              toolCalls++;
              req.onEvent({ type: "tool_use", tool: String(item.tool), input: item.arguments ?? {} });
            }
            if (item.type === "command_execution") {
              if (ev.type === "item.started") {
                toolCalls++;
                req.onEvent({ type: "tool_use", tool: "shell", input: { command: item.command } });
              } else req.onEvent({ type: "tool_result", tool: "shell", ok: item.exit_code === 0, summary: String(item.aggregated_output ?? "").slice(0, 500) });
            }
            if (ev.type === "item.completed" && item.type === "file_change") req.onEvent({ type: "tool_use", tool: "file_change", input: { changes: item.changes } });
          } else if (ev.type === "turn.completed") {
            turnCompleted = true;
            inputTokens = ev.usage?.input_tokens;
            outputTokens = ev.usage?.output_tokens;
          } else if (ev.type === "turn.failed") {
            failure = String(ev.error?.message ?? ev.message ?? "Codex turn failed");
          } else if (ev.type === "error") {
            // Stream errors may be transient (Codex reconnects); they only count if the turn never completes.
            streamErrors.push(String(ev.error?.message ?? ev.message ?? "Codex error"));
          }
        },
      });
      const usage = { inputTokens, outputTokens, costKind: "subscription" as const, durationMs: res.durationMs, toolCalls };
      if (res.cancelled) return { ok: false, error: { code: "CANCELLED", message: "Execution cancelled", retryable: false }, usage };
      if (res.timedOut) return { ok: false, error: { code: "TIMEOUT", message: `Timed out after ${req.timeoutSec}s`, retryable: true }, usage };
      const fatal = failure ?? (!turnCompleted && streamErrors.length ? streamErrors.at(-1) : undefined);
      const err = turnCompleted && !failure && res.exitCode === 0 ? null : classifyCodexError(fatal ?? (res.exitCode !== 0 ? res.stderr : ""), res.exitCode);
      if (err) return { ok: false, error: err, rawText: lastMessage, usage, externalSessionId: threadId };
      if (!lastMessage.trim()) return { ok: false, error: { code: "INVALID_OUTPUT", message: "Codex returned no final message", retryable: true }, usage, externalSessionId: threadId };
      try {
        return { ok: true, output: normalizeStrictOutput(req.jsonSchema, JSON.parse(stripFence(lastMessage))), rawText: lastMessage, usage, externalSessionId: threadId };
      } catch {
        return { ok: false, error: { code: "INVALID_OUTPUT", message: "Codex final message was not valid JSON", retryable: true }, rawText: lastMessage, usage };
      }
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  },
};

/** Tolerates a final message wrapped in a ```json fence. */
function stripFence(text: string): string {
  const m = text.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m ? m[1]! : text;
}

export function classifyCodexError(text: string, exitCode: number | null): NormalizedError | null {
  if (!text && exitCode === 0) return null;
  const lower = text.toLowerCase();
  // 400-class request rejections (bad schema/params) fail identically on every retry.
  if (/invalid_json_schema|invalid schema for response_format|invalid_request_error|unsupported_parameter|"status":\s*400|http 400/.test(lower))
    return { code: "INVALID_REQUEST", message: text.slice(0, 1000), retryable: false };
  if (/usage limit|rate limit|rate_limit|\b429\b|quota|too many requests/.test(lower)) return { code: "PROVIDER_LIMITED", message: "Codex usage limit reached", retryable: true };
  if (/not logged in|unauthorized|\b401\b|please log ?in|codex login|token (has )?expired|refresh token/.test(lower)) return { code: "PROVIDER_UNAUTHENTICATED", message: "Codex is not authenticated", retryable: false };
  if (/econnreset|enotfound|etimedout|eai_again|stream disconnected|network error|connection (refused|reset)|\b50[234]\b/.test(lower))
    return { code: "PROVIDER_UNAVAILABLE", message: `Codex could not reach the provider: ${text.slice(0, 300)}`, retryable: true };
  if (!text) return { code: "EXECUTION_ERROR", message: `codex exited with code ${exitCode}`, retryable: true };
  return { code: "EXECUTION_ERROR", message: text.slice(0, 1000), retryable: true };
}
