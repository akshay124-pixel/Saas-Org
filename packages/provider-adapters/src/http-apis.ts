import type { ExecutionRequest, ExecutionResult, HealthResult, NormalizedError, ProviderAdapter, ProviderSettingsInput } from "./types";

/**
 * Direct API adapters (API-billed). They have no workspace/tool access: they receive the
 * prompt and must return structured JSON. Costs are recorded as token counts; a USD cost is
 * computed only from administrator-configured prices (never hardcoded).
 */

async function postJson(url: string, body: unknown, headers: Record<string, string>, signal: AbortSignal, timeoutSec: number) {
  const timeout = AbortSignal.timeout(timeoutSec * 1000);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, timeout]),
  });
  const text = await res.text();
  let json: any = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

function httpError(status: number, message: string, retryAfter?: string | null): NormalizedError {
  if (status === 401 || status === 403) return { code: "PROVIDER_UNAUTHENTICATED", message, retryable: false };
  if (status === 429) {
    const secs = retryAfter ? Number(retryAfter) : NaN;
    return { code: "PROVIDER_LIMITED", message, retryable: true, retryAfter: Number.isFinite(secs) ? new Date(Date.now() + secs * 1000) : undefined };
  }
  if (status >= 500) return { code: "PROVIDER_UNAVAILABLE", message, retryable: true };
  return { code: "EXECUTION_ERROR", message, retryable: false };
}

function abortError(req: ExecutionRequest, e: unknown): ExecutionResult {
  if (req.signal.aborted) return { ok: false, error: { code: "CANCELLED", message: "Execution cancelled", retryable: false } };
  const name = (e as Error)?.name;
  if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: { code: "TIMEOUT", message: "Request timed out", retryable: true } };
  return { ok: false, error: { code: "PROVIDER_UNAVAILABLE", message: (e as Error)?.message ?? "Network error", retryable: true } };
}

const noKey = (): HealthResult => ({ status: "unauthenticated", detail: { reason: "No API key configured" } });

/* -------------------------------- Anthropic ------------------------------- */

export const anthropicApiAdapter: ProviderAdapter = {
  key: "anthropic-api",
  label: "Anthropic API",
  mode: "api",
  description: "Official Anthropic Messages API. Billed per token to the configured API key.",
  capabilities: { structuredOutput: true, workspaceRead: false, workspaceWrite: false, webAccess: false, streaming: false, cancellation: true, usageReporting: "tokens", limitReporting: true },
  async healthCheck(s) {
    if (!s.apiKey) return noKey();
    try {
      const res = await fetch(`${s.baseUrl ?? "https://api.anthropic.com"}/v1/models?limit=100`, {
        headers: { "x-api-key": s.apiKey, "anthropic-version": "2023-06-01" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return { status: res.status === 401 ? "unauthenticated" : "unavailable", detail: { httpStatus: res.status } };
      const json = (await res.json()) as { data?: { id: string }[] };
      return { status: "healthy", detail: { effectiveMode: "api" }, models: (json.data ?? []).map((m) => m.id) };
    } catch (e) {
      return { status: "unavailable", detail: { reason: (e as Error).message } };
    }
  },
  async execute(req, s) {
    if (!s.apiKey) return { ok: false, error: { code: "PROVIDER_UNAUTHENTICATED", message: "No Anthropic API key configured", retryable: false } };
    if (!req.model) return { ok: false, error: { code: "EXECUTION_ERROR", message: "No model configured for the Anthropic API provider", retryable: false } };
    try {
      const started = Date.now();
      const r = await postJson(
        `${s.baseUrl ?? "https://api.anthropic.com"}/v1/messages`,
        {
          model: req.model,
          max_tokens: 16000,
          system: req.systemPrompt,
          messages: [{ role: "user", content: req.prompt }],
          tools: [{ name: "submit_result", description: "Submit the final structured result", input_schema: req.jsonSchema }],
          tool_choice: { type: "tool", name: "submit_result" },
        },
        { "x-api-key": s.apiKey, "anthropic-version": "2023-06-01" },
        req.signal,
        req.timeoutSec,
      );
      if (r.status !== 200) return { ok: false, error: httpError(r.status, r.json?.error?.message ?? `HTTP ${r.status}`, r.headers.get("retry-after")) };
      const block = (r.json?.content ?? []).find((b: any) => b.type === "tool_use");
      const usage = { inputTokens: r.json?.usage?.input_tokens, outputTokens: r.json?.usage?.output_tokens, costKind: "unavailable" as const, durationMs: Date.now() - started };
      if (!block) return { ok: false, error: { code: "INVALID_OUTPUT", message: "Model did not call submit_result", retryable: true }, usage };
      return { ok: true, output: block.input, rawText: JSON.stringify(block.input), usage, model: r.json?.model };
    } catch (e) {
      return abortError(req, e);
    }
  },
};

/* --------------------------------- OpenAI -------------------------------- */

export const openaiApiAdapter: ProviderAdapter = {
  key: "openai-api",
  label: "OpenAI API",
  mode: "api",
  description: "Official OpenAI Responses API with JSON-schema output. Billed per token to the configured API key.",
  capabilities: { structuredOutput: true, workspaceRead: false, workspaceWrite: false, webAccess: false, streaming: false, cancellation: true, usageReporting: "tokens", limitReporting: true },
  async healthCheck(s) {
    if (!s.apiKey) return noKey();
    try {
      const res = await fetch(`${s.baseUrl ?? "https://api.openai.com"}/v1/models`, { headers: { authorization: `Bearer ${s.apiKey}` }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { status: res.status === 401 ? "unauthenticated" : "unavailable", detail: { httpStatus: res.status } };
      const json = (await res.json()) as { data?: { id: string }[] };
      return { status: "healthy", detail: { effectiveMode: "api" }, models: (json.data ?? []).map((m) => m.id).sort() };
    } catch (e) {
      return { status: "unavailable", detail: { reason: (e as Error).message } };
    }
  },
  async execute(req, s) {
    if (!s.apiKey) return { ok: false, error: { code: "PROVIDER_UNAUTHENTICATED", message: "No OpenAI API key configured", retryable: false } };
    if (!req.model) return { ok: false, error: { code: "EXECUTION_ERROR", message: "No model configured for the OpenAI API provider", retryable: false } };
    try {
      const started = Date.now();
      const r = await postJson(
        `${s.baseUrl ?? "https://api.openai.com"}/v1/responses`,
        {
          model: req.model,
          instructions: req.systemPrompt,
          input: req.prompt,
          text: { format: { type: "json_schema", name: "result", schema: req.jsonSchema, strict: false } },
        },
        { authorization: `Bearer ${s.apiKey}` },
        req.signal,
        req.timeoutSec,
      );
      if (r.status !== 200) return { ok: false, error: httpError(r.status, r.json?.error?.message ?? `HTTP ${r.status}`, r.headers.get("retry-after")) };
      const text: string =
        r.json?.output_text ??
        (r.json?.output ?? []).flatMap((o: any) => o.content ?? []).find((c: any) => c.type === "output_text")?.text ??
        "";
      const usage = { inputTokens: r.json?.usage?.input_tokens, outputTokens: r.json?.usage?.output_tokens, costKind: "unavailable" as const, durationMs: Date.now() - started };
      try {
        return { ok: true, output: JSON.parse(text), rawText: text, usage, model: r.json?.model };
      } catch {
        return { ok: false, error: { code: "INVALID_OUTPUT", message: "Response was not valid JSON", retryable: true }, rawText: text, usage };
      }
    } catch (e) {
      return abortError(req, e);
    }
  },
};

/* --------------------------------- Gemini -------------------------------- */

export const geminiApiAdapter: ProviderAdapter = {
  key: "gemini-api",
  label: "Google Gemini API",
  mode: "api",
  description: "Optional Google Gemini API with JSON output. Billed to the configured API key.",
  capabilities: { structuredOutput: true, workspaceRead: false, workspaceWrite: false, webAccess: false, streaming: false, cancellation: true, usageReporting: "tokens", limitReporting: true },
  async healthCheck(s) {
    if (!s.apiKey) return noKey();
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models`, { headers: { "x-goog-api-key": s.apiKey }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { status: res.status === 400 || res.status === 403 ? "unauthenticated" : "unavailable", detail: { httpStatus: res.status } };
      const json = (await res.json()) as { models?: { name: string }[] };
      return { status: "healthy", detail: { effectiveMode: "api" }, models: (json.models ?? []).map((m) => m.name.replace(/^models\//, "")) };
    } catch (e) {
      return { status: "unavailable", detail: { reason: (e as Error).message } };
    }
  },
  async execute(req, s) {
    if (!s.apiKey) return { ok: false, error: { code: "PROVIDER_UNAUTHENTICATED", message: "No Gemini API key configured", retryable: false } };
    if (!req.model) return { ok: false, error: { code: "EXECUTION_ERROR", message: "No model configured for Gemini", retryable: false } };
    try {
      const started = Date.now();
      const r = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent`,
        {
          systemInstruction: { parts: [{ text: req.systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: req.prompt }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: req.jsonSchema },
        },
        { "x-goog-api-key": s.apiKey },
        req.signal,
        req.timeoutSec,
      );
      if (r.status !== 200) return { ok: false, error: httpError(r.status, r.json?.error?.message ?? `HTTP ${r.status}`, r.headers.get("retry-after")) };
      const text: string = (r.json?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
      const usage = { inputTokens: r.json?.usageMetadata?.promptTokenCount, outputTokens: r.json?.usageMetadata?.candidatesTokenCount, costKind: "unavailable" as const, durationMs: Date.now() - started };
      try {
        return { ok: true, output: JSON.parse(text), rawText: text, usage };
      } catch {
        return { ok: false, error: { code: "INVALID_OUTPUT", message: "Response was not valid JSON", retryable: true }, rawText: text, usage };
      }
    } catch (e) {
      return abortError(req, e);
    }
  },
};

/* --------------------------------- Ollama -------------------------------- */

export const ollamaAdapter: ProviderAdapter = {
  key: "ollama",
  label: "Ollama (local models)",
  mode: "local",
  description: "Local models served by Ollama. No per-token cost; quality depends on the model.",
  capabilities: { structuredOutput: true, workspaceRead: false, workspaceWrite: false, webAccess: false, streaming: false, cancellation: true, usageReporting: "tokens", limitReporting: false },
  async healthCheck(s: ProviderSettingsInput) {
    const base = s.baseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
    try {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) return { status: "unavailable", detail: { httpStatus: res.status } };
      const json = (await res.json()) as { models?: { name: string }[] };
      const models = (json.models ?? []).map((m) => m.name);
      return { status: models.length ? "healthy" : "unavailable", detail: { baseUrl: base, effectiveMode: "local", reason: models.length ? undefined : "No models pulled" }, models };
    } catch (e) {
      return { status: "unavailable", detail: { baseUrl: base, reason: `Ollama not reachable: ${(e as Error).message}` } };
    }
  },
  async execute(req, s) {
    const base = s.baseUrl ?? process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
    if (!req.model) return { ok: false, error: { code: "EXECUTION_ERROR", message: "No Ollama model configured", retryable: false } };
    try {
      const started = Date.now();
      const r = await postJson(
        `${base}/api/chat`,
        { model: req.model, stream: false, format: req.jsonSchema, messages: [{ role: "system", content: req.systemPrompt }, { role: "user", content: req.prompt }] },
        {},
        req.signal,
        req.timeoutSec,
      );
      if (r.status !== 200) return { ok: false, error: httpError(r.status, r.json?.error ?? `HTTP ${r.status}`) };
      const text: string = r.json?.message?.content ?? "";
      const usage = { inputTokens: r.json?.prompt_eval_count, outputTokens: r.json?.eval_count, costKind: "actual" as const, costUsd: 0, durationMs: Date.now() - started };
      try {
        return { ok: true, output: JSON.parse(text), rawText: text, usage };
      } catch {
        return { ok: false, error: { code: "INVALID_OUTPUT", message: "Model output was not valid JSON", retryable: true }, rawText: text, usage };
      }
    } catch (e) {
      return abortError(req, e);
    }
  },
};
