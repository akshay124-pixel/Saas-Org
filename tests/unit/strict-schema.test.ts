import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyCodexError, codexAdapter, normalizeStrictOutput, strictSchemaIssues, toStrictJsonSchema } from "@hq/provider-adapters";
import { OUTPUT_SCHEMAS, friendlyExecutionError, jsonSchemaFor, type OutputSchemaKey } from "@hq/shared";
import { runProcess } from "../../packages/provider-adapters/src/process";

vi.mock("../../packages/provider-adapters/src/process", async (load) => ({
  ...(await load<typeof import("../../packages/provider-adapters/src/process")>()),
  runProcess: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const KEYS = Object.keys(OUTPUT_SCHEMAS) as OutputSchemaKey[];

describe("strict structured-output schemas", () => {
  it.each(KEYS)("%s converts to an OpenAI strict-compatible schema", (key) => {
    const canonical = jsonSchemaFor(key);
    expect(strictSchemaIssues(canonical).length).toBeGreaterThan(0); // the production failure
    const strict = toStrictJsonSchema(canonical);
    expect(strictSchemaIssues(strict)).toEqual([]);
    expect(strict.additionalProperties).toBe(false);
    expect(jsonSchemaFor(key)).toEqual(canonical); // conversion does not mutate the shared schema
  });

  it("represents optional assistant fields as required nullable types", () => {
    const s = toStrictJsonSchema(jsonSchemaFor("assistant_reply")) as any;
    expect(s.required).toEqual(["intent", "reply", "missionTitle", "missionObjective"]);
    expect(s.properties.missionTitle.type).toEqual(["string", "null"]);
    expect(s.properties.reply.maxLength).toBeUndefined();
  });

  it("round-trips strict replies back into the canonical Zod contracts", () => {
    const assistant = normalizeStrictOutput(jsonSchemaFor("assistant_reply"), { intent: "answer", reply: "Hi", missionTitle: null, missionObjective: null });
    expect(assistant).toEqual({ intent: "answer", reply: "Hi" });
    expect(OUTPUT_SCHEMAS.assistant_reply.safeParse(assistant).success).toBe(true);

    const proposal = { intent: "create_mission", reply: "Proposed.", missionTitle: "Security review", missionObjective: "Audit auth flows" };
    expect(OUTPUT_SCHEMAS.assistant_reply.parse(normalizeStrictOutput(jsonSchemaFor("assistant_reply"), proposal))).toEqual(proposal);

    const plan = normalizeStrictOutput(jsonSchemaFor("mission_plan"), {
      title: "Plan it", summary: "A summary of the mission", assumptions: [], risks: [], requiresFounderApproval: true, approvalReason: null,
      tasks: [{ key: "audit-auth", title: "Audit auth", description: "Review all auth flows", role: "security-engineer", kind: "review", dependsOn: [], acceptanceCriteria: ["Report"], priority: 1 }],
      finalDeliverable: "A report",
    }) as Record<string, unknown>;
    expect(plan).not.toHaveProperty("approvalReason");
    expect(OUTPUT_SCHEMAS.mission_plan.safeParse(plan).success).toBe(true);

    const task = normalizeStrictOutput(jsonSchemaFor("task_result"), {
      status: "completed", summary: "Done it all", deliverable: "# Report", findings: [], assumptions: [], blockers: [], acceptanceCriteria: [], patch: null,
      recommendations: [{ title: "Add MFA", category: "security", rationale: "r", evidence: [{ claim: "c", source: null }], expectedBenefit: "b", effort: "S", confidence: "high", risks: "none", suggestedNextAction: "n", priority: "high" }],
      sources: [{ ref: "https://example.com", title: null, retrievedAt: null, quality: "primary" }],
      proposedActions: [{ actionType: "github.pr.create", description: "Open PR", params: '{"branch":"fix","draft":true}', reason: "r", riskLevel: "low", rollbackPlan: null }],
    }) as any;
    expect(task.proposedActions[0].params).toEqual({ branch: "fix", draft: true });
    expect(task.sources[0]).toEqual({ ref: "https://example.com", quality: "primary" });
    expect(OUTPUT_SCHEMAS.task_result.safeParse(task).success).toBe(true);
  });
});

describe("codex adapter", () => {
  const req = (key: OutputSchemaKey) => ({
    executionId: "e1", systemPrompt: "sys", prompt: "hello", jsonSchema: jsonSchemaFor(key), tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
    timeoutSec: 10, signal: new AbortController().signal, onEvent: () => {},
  });
  const settings = { binaryPath: process.execPath } as never;

  it("sends a strict schema and returns canonical output", async () => {
    let sent: any;
    vi.mocked(runProcess).mockImplementation(async (o: any) => {
      sent = JSON.parse(await readFile(o.args[o.args.indexOf("--output-schema") + 1], "utf8"));
      o.onStdoutLine?.(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ intent: "clarify", reply: "Which product?", missionTitle: null, missionObjective: null }) } }));
      return { stdout: "", stderr: "", exitCode: 0, cancelled: false, timedOut: false, durationMs: 1 };
    });
    const r = await codexAdapter.execute(req("assistant_reply"), settings);
    expect(strictSchemaIssues(sent)).toEqual([]);
    expect(r).toMatchObject({ ok: true, output: { intent: "clarify", reply: "Which product?" } });
    expect((r as any).output).not.toHaveProperty("missionTitle");
  });

  it("treats a provider schema rejection as non-retryable", async () => {
    const msg = `{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"invalid_json_schema","message":"Invalid schema for response_format 'codex_output_schema'"}}`;
    vi.mocked(runProcess).mockImplementation(async (o: any) => {
      o.onStdoutLine?.(JSON.stringify({ type: "turn.failed", error: { message: msg } }));
      return { stdout: "", stderr: "", exitCode: 1, cancelled: false, timedOut: false, durationMs: 1 };
    });
    const r = await codexAdapter.execute(req("assistant_reply"), settings);
    expect(r).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST", retryable: false } });
    expect(classifyCodexError("rate limit exceeded", 1)?.retryable).toBe(true);
    expect(classifyCodexError("boom", 1)?.code).toBe("EXECUTION_ERROR");
  });

  it("shows founders a friendly message instead of raw provider JSON", () => {
    expect(friendlyExecutionError("INVALID_REQUEST")).not.toMatch(/[{}]|invalid_json_schema/);
    expect(friendlyExecutionError(undefined)).toMatch(/try again/);
  });
});
