import { afterEach, describe, expect, it, vi } from "vitest";
import { routeExecution, type RoutableProvider } from "@hq/agent-runtime";
import { classifyClaudeError, classifyCodexError, claudeCodeAdapter, codexAdapter, normalizeStrictOutput, rateLimitRejectedUntil, strictSchemaIssues, toStrictJsonSchema } from "@hq/provider-adapters";
import { clearStaleProviderLimit } from "../../packages/orchestration/src/service/executions";
import { runProcess } from "../../packages/provider-adapters/src/process";

vi.mock("../../packages/provider-adapters/src/process", async (load) => ({
  ...(await load<typeof import("../../packages/provider-adapters/src/process")>()),
  runProcess: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const ok = { stdout: "", stderr: "", exitCode: 0, cancelled: false, timedOut: false, durationMs: 1 };
const req = (jsonSchema: Record<string, unknown> = { type: "object", properties: { reply: { type: "string" } }, required: ["reply"] }) => ({
  executionId: "e1", systemPrompt: "sys", prompt: "hi", jsonSchema, timeoutSec: 10, signal: new AbortController().signal, onEvent: () => {},
  tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
});
const WEEKLY_RESET = Date.parse("2026-12-13T02:00:00Z") / 1000;

describe("Claude Code limit handling", () => {
  const run = (lines: unknown[], extra: Partial<typeof ok> = {}, stderr: string[] = []) =>
    vi.mocked(runProcess).mockImplementation(async (o: any) => {
      for (const l of lines) o.onStdoutLine?.(JSON.stringify(l));
      for (const l of stderr) o.onStderrLine?.(l);
      return { ...ok, ...extra };
    });
  const success = { type: "result", subtype: "success", is_error: false, result: "OK", structured_output: { reply: "OK" }, usage: { input_tokens: 3, output_tokens: 1 } };

  it("succeeds when weekly usage is at a warning level (the production false positive)", async () => {
    run([{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.8, resetsAt: WEEKLY_RESET } }, success]);
    const r = await claudeCodeAdapter.execute(req(), {});
    expect(r).toMatchObject({ ok: true, output: { reply: "OK" } });
  });

  it("a successful result wins over stray limit text on stderr", async () => {
    run([success], {}, ["warning: approaching rate limit"]);
    expect((await claudeCodeAdapter.execute(req(), {})).ok).toBe(true);
  });

  it("still respects a genuine rejection with its reset time", async () => {
    run([
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: WEEKLY_RESET } },
      { type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|" + WEEKLY_RESET },
    ], { exitCode: 1 });
    const r = await claudeCodeAdapter.execute(req(), {});
    expect(r).toMatchObject({ ok: false, error: { code: "PROVIDER_LIMITED", retryable: true } });
    expect((r as any).error.retryAfter).toEqual(new Date(WEEKLY_RESET * 1000));
  });

  it("only rejected rate-limit events produce a reset time", () => {
    expect(rateLimitRejectedUntil({ status: "allowed", resetsAt: WEEKLY_RESET })).toBeUndefined();
    expect(rateLimitRejectedUntil({ status: "allowed_warning", resetsAt: WEEKLY_RESET })).toBeUndefined();
    expect(rateLimitRejectedUntil({ status: "rejected", resetsAt: WEEKLY_RESET })).toEqual(new Date(WEEKLY_RESET * 1000));
    expect(rateLimitRejectedUntil({ status: "rejected" })!.getTime()).toBeLessThan(Date.now() + 10 * 60_000);
  });

  it("distinguishes auth, schema, network and execution errors", () => {
    expect(classifyClaudeError(true, 401, "", undefined, 1)?.code).toBe("PROVIDER_UNAUTHENTICATED");
    expect(classifyClaudeError(true, undefined, "Not logged in · Please run /login", undefined, 1)?.code).toBe("PROVIDER_UNAUTHENTICATED");
    expect(classifyClaudeError(true, 400, "invalid schema", undefined, 1)).toMatchObject({ code: "INVALID_REQUEST", retryable: false });
    expect(classifyClaudeError(false, undefined, "fetch failed ECONNRESET", undefined, 1)).toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true });
    expect(classifyClaudeError(true, undefined, "boom", undefined, 1)?.code).toBe("EXECUTION_ERROR");
    expect(classifyClaudeError(false, undefined, "", undefined, 0)).toBeNull();
    // Limit words outside a failed run are not a limit.
    expect(classifyClaudeError(false, undefined, "rate limit mentioned in logs", undefined, 0)).toBeNull();
  });
});

describe("strict schemas: nested objects, records and unknowns", () => {
  const nested = {
    $ref: "#/definitions/Root",
    definitions: {
      Root: {
        type: "object",
        properties: {
          meta: { type: "object", properties: { owner: { type: "object", properties: { name: { type: "string" }, email: { type: "string" } }, required: ["name"] } } },
          items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, tags: { type: "object", additionalProperties: { type: "string" } }, extra: {} }, required: ["id"] } },
          note: { type: "string", minLength: 1 },
        },
        required: ["meta", "items"],
      },
    },
  };

  it("sets additionalProperties:false and requires every property at every depth", () => {
    const strict = toStrictJsonSchema(nested) as any;
    expect(strictSchemaIssues(strict)).toEqual([]);
    expect(strict.type).toBe("object");
    const objects: any[] = [];
    const walk = (n: any) => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== "object") return;
      if ((Array.isArray(n.type) ? n.type : [n.type]).includes("object")) objects.push(n);
      Object.values(n).forEach(walk);
    };
    walk(strict);
    expect(objects.length).toBeGreaterThanOrEqual(4);
    for (const o of objects) {
      expect(o.additionalProperties).toBe(false);
      expect([...o.required].sort()).toEqual(Object.keys(o.properties).sort());
    }
    expect(strict.properties.meta.properties.owner.properties.email.type).toEqual(["string", "null"]);
  });

  it("flags schemas Codex would reject before sending them", () => {
    expect(strictSchemaIssues({ type: "object", properties: { a: { type: "object", properties: { b: { type: "string" } } } } })).toEqual(
      expect.arrayContaining(["schema: additionalProperties must be false", "schema.properties.a: additionalProperties must be false", "schema.properties.a.properties.b: must be listed in required"]),
    );
    expect(strictSchemaIssues({ anyOf: [{ type: "object" }] })).toContain("schema: root must be a plain object schema");
  });

  it("decodes dynamic records and unknown values back to the canonical contract", () => {
    const out = normalizeStrictOutput(nested, { meta: { owner: { name: "A", email: null } }, items: [{ id: "1", tags: '{"k":"v"}', extra: "[1,2]" }], note: null });
    expect(out).toEqual({ meta: { owner: { name: "A" } }, items: [{ id: "1", tags: { k: "v" }, extra: [1, 2] }] });
  });
});

describe("Codex CLI event parsing", () => {
  const settings = { binaryPath: process.execPath } as never;
  const final = { type: "item.completed", item: { type: "agent_message", text: '{"reply":"done"}' } };

  it("ignores a transient stream error when the turn completes", async () => {
    vi.mocked(runProcess).mockImplementation(async (o: any) => {
      for (const l of [{ type: "thread.started", thread_id: "t" }, { type: "error", message: "Reconnecting... 1/5" }, final, { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } }]) o.onStdoutLine?.(JSON.stringify(l));
      return ok;
    });
    expect(await codexAdapter.execute(req(), settings)).toMatchObject({ ok: true, output: { reply: "done" }, usage: { inputTokens: 5 } });
  });

  it("fails on a stream error when the turn never completes, and on an empty final message", async () => {
    vi.mocked(runProcess).mockImplementation(async (o: any) => {
      o.onStdoutLine?.(JSON.stringify({ type: "error", message: "stream disconnected before completion" }));
      return { ...ok, exitCode: 1 };
    });
    expect(await codexAdapter.execute(req(), settings)).toMatchObject({ ok: false, error: { code: "PROVIDER_UNAVAILABLE", retryable: true } });
    vi.mocked(runProcess).mockResolvedValue(ok);
    expect(await codexAdapter.execute(req(), settings)).toMatchObject({ ok: false, error: { code: "INVALID_OUTPUT" } });
  });

  it("refuses a schema that cannot be made strict without spawning the CLI", async () => {
    const r = await codexAdapter.execute(req({ anyOf: [{ type: "string" }, { type: "number" }] }), settings);
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST", retryable: false } });
    expect(runProcess).not.toHaveBeenCalled();
  });

  it("classifies the production schema rejection as permanent", () => {
    const e = classifyCodexError("HTTP 400: invalid_json_schema Invalid schema for response_format 'codex_output_schema': schema.additionalProperties is required to be supplied and to be false when strict is true.", 1);
    expect(e).toMatchObject({ code: "INVALID_REQUEST", retryable: false });
    expect(classifyCodexError("Not logged in. Run codex login", 1)?.code).toBe("PROVIDER_UNAUTHENTICATED");
  });
});

describe("provider recovery and fallback routing", () => {
  const caps = { structuredOutput: true, workspaceRead: true, workspaceWrite: true, webAccess: true };
  const p = (id: string, over: Partial<RoutableProvider> = {}): RoutableProvider => ({ id, providerKey: id, mode: "subscription", enabled: true, health: "healthy", limitedUntil: null, priority: 0, capabilities: caps, tierModels: {}, ...over });
  const now = new Date("2026-12-10T00:00:00Z");

  it("falls back from a limited or schema-rejecting provider to the next eligible one", () => {
    const providers = [p("claude-code", { limitedUntil: new Date("2026-12-13T02:00:00Z"), health: "limited" }), p("codex", { priority: 1 })];
    expect(routeExecution(providers, { tier: "standard" as any, needs: {}, allowPaidApi: false, now })).toMatchObject({ ok: true, providerKey: "codex" });
    providers[1]!.health = "unavailable";
    expect(routeExecution(providers, { tier: "standard" as any, needs: {}, allowPaidApi: false, now })).toMatchObject({ ok: false });
  });

  it("never falls back to an unauthorized paid API", () => {
    const providers = [p("codex", { health: "unavailable" }), p("anthropic-api", { mode: "api" })];
    expect(routeExecution(providers, { tier: "standard" as any, needs: {}, allowPaidApi: false, now }).ok).toBe(false);
    expect(routeExecution(providers, { tier: "standard" as any, needs: {}, allowPaidApi: true, now })).toMatchObject({ ok: true, providerKey: "anthropic-api" });
  });

  it("a successful execution clears the persisted limit for its provider", async () => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue(Promise.resolve()) });
    const db = { update: vi.fn().mockReturnValue({ set }) } as any;
    await clearStaleProviderLimit(db, { input: { providerConfigId: "pc1" } } as any);
    expect(set).toHaveBeenCalledWith({ health: "healthy", limitedUntil: null });
    await clearStaleProviderLimit(db, { input: {} } as any);
    expect(db.update).toHaveBeenCalledTimes(1);
  });
});
