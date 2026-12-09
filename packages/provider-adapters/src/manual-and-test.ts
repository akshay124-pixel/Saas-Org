import type { ExecutionResult, ProviderAdapter } from "./types";

/**
 * Manual (human-assisted) execution. The worker never calls `execute`; it parks the execution
 * in `waiting_input` and shows the founder the exact prompt + schema to run in any tool they
 * are licensed to use (e.g. the ChatGPT or Claude apps). The founder pastes the JSON result back.
 */
export const manualAdapter: ProviderAdapter = {
  key: "manual",
  label: "Manual (human-assisted)",
  mode: "manual",
  description:
    "You run the prompt yourself in any AI tool you are licensed to use and paste the structured result back. Always available; no automation of consumer chat apps.",
  capabilities: { structuredOutput: true, workspaceRead: false, workspaceWrite: false, webAccess: true, streaming: false, cancellation: true, usageReporting: "none", limitReporting: false },
  async healthCheck() {
    return { status: "healthy", detail: { effectiveMode: "manual" } };
  },
  async execute(): Promise<ExecutionResult> {
    return { ok: false, error: { code: "EXECUTION_ERROR", message: "Manual provider is handled by the worker (waiting_input)", retryable: false } };
  },
};

/**
 * Deterministic TEST provider. Only registered when HQ_ENABLE_TEST_PROVIDER=1 and never in
 * production. Every string it produces is prefixed "[TEST PROVIDER]" so its output can never
 * be mistaken for real agent work.
 */
export const testAdapter: ProviderAdapter = {
  key: "test",
  label: "Deterministic test provider",
  mode: "test",
  description: "Synthetic, deterministic outputs for automated tests only. Not real AI work.",
  capabilities: { structuredOutput: true, workspaceRead: true, workspaceWrite: false, webAccess: true, streaming: true, cancellation: true, usageReporting: "none", limitReporting: false },
  async healthCheck() {
    return { status: "healthy", detail: { effectiveMode: "test", warning: "Synthetic outputs only" } };
  },
  async execute(req) {
    const directive = /\[\[test:(fail|invalid|limited|slow)\]\]/.exec(req.prompt)?.[1];
    req.onEvent({ type: "status", message: "[TEST PROVIDER] started" });
    if (directive === "slow") {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 5_000);
        req.signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (req.signal.aborted) return { ok: false, error: { code: "CANCELLED", message: "Execution cancelled", retryable: false } };
    }
    if (directive === "fail") return { ok: false, error: { code: "EXECUTION_ERROR", message: "[TEST PROVIDER] forced failure", retryable: true } };
    if (directive === "limited") return { ok: false, error: { code: "PROVIDER_LIMITED", message: "[TEST PROVIDER] forced limit", retryable: true, retryAfter: new Date(Date.now() + 60_000) } };
    if (directive === "invalid") return { ok: true, output: { nonsense: true }, rawText: '{"nonsense":true}', usage: { costKind: "unavailable" } };
    const output = synthesize(req.jsonSchema, req.prompt);
    return { ok: true, output, rawText: JSON.stringify(output), usage: { costKind: "unavailable", inputTokens: 0, outputTokens: 0 } };
  },
};

function synthesize(schema: Record<string, unknown>, prompt: string): unknown {
  const props = (schema.properties ?? {}) as Record<string, unknown>;
  const T = "[TEST PROVIDER]";
  if ("tasks" in props && "finalDeliverable" in props) {
    const available = [...prompt.matchAll(/^- ([a-z0-9-]+): [^\n]*$/gm)].filter((m) => !m[0].includes("NOT HIRED")).map((m) => m[1]!);
    const a = available[0] ?? "chief-of-staff";
    const b = available[1] ?? a;
    return {
      title: `${T} Synthetic mission`,
      summary: `${T} Deterministic plan for automated tests.`,
      assumptions: [],
      risks: [],
      requiresFounderApproval: /\[\[test:approval\]\]/.test(prompt),
      tasks: [
        { key: "gather", title: `${T} Gather`, description: `${T} gather inputs`, role: a, kind: "research", dependsOn: [], acceptanceCriteria: ["inputs gathered"], priority: 1 },
        { key: "analyze", title: `${T} Analyze`, description: `${T} analyze inputs`, role: b, kind: "analysis", dependsOn: [], acceptanceCriteria: ["analysis done"], priority: 1 },
        { key: "report", title: `${T} Report`, description: `${T} combine`, role: a, kind: "report", dependsOn: ["gather", "analyze"], acceptanceCriteria: ["report written"], priority: 2 },
      ],
      finalDeliverable: `${T} Synthetic report`,
    };
  }
  if ("verdict" in props) {
    return { verdict: "accept", executiveSummary: `${T} Review accepted.`, report: `# ${T} Report\n\nSynthetic.`, rework: [], topRecommendations: [], decisionsNeeded: [] };
  }
  if ("intent" in props) {
    return { intent: "answer", reply: `${T} Synthetic assistant reply.` };
  }
  return {
    status: "completed",
    summary: `${T} Task completed synthetically.`,
    deliverable: `# ${T} Deliverable\n\nSynthetic output; not real work.`,
    findings: [],
    recommendations: [],
    sources: [],
    assumptions: [`${T} synthetic`],
    blockers: [],
    acceptanceCriteria: [],
    proposedActions: [],
  };
}
