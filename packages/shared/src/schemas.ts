import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Mission planning (Chief of Staff)                                   */
/* ------------------------------------------------------------------ */

export const QaTestFile = z.string().max(400).regex(/^[\w./-]+\.(?:js|cjs|mjs)$/)
  .refine(file => file.split("/").every(part => part && part !== "." && part !== ".." && !part.startsWith("-")), "Expected a relative Node test path");

export const TaskKind = z.enum(["research", "analysis", "planning", "design", "implementation", "review", "test", "report"]);

export const PlannedTask = z.object({
  key: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "kebab-case key")
    .describe("Unique kebab-case key within this plan"),
  title: z.string().min(3).max(140),
  description: z.string().min(10).max(4000).describe("Precise instructions for the assigned agent"),
  role: z.string().describe("Agent template key from the provided roster"),
  kind: TaskKind,
  dependsOn: z.array(z.string()).max(8).describe("Keys of tasks that must complete first"),
  acceptanceCriteria: z.array(z.string().min(3)).min(1).max(8),
  priority: z.number().int().min(0).max(3).describe("0 critical .. 3 low"),
});

export const MissionPlan = z.object({
  title: z.string().min(3).max(120).describe("Short mission title"),
  summary: z.string().min(10).max(2000).describe("What the organization will do and why"),
  assumptions: z.array(z.string()).max(10),
  risks: z.array(z.string()).max(10),
  requiresFounderApproval: z.boolean().describe("True if scope, cost or risk warrants founder approval before execution"),
  approvalReason: z.string().max(500).optional(),
  tasks: z.array(PlannedTask).min(1).max(24),
  finalDeliverable: z.string().min(5).max(500).describe("What the founder receives at the end"),
});
export type MissionPlan = z.infer<typeof MissionPlan>;

/* ------------------------------------------------------------------ */
/* Task results (every agent)                                          */
/* ------------------------------------------------------------------ */

export const Severity = z.enum(["info", "low", "medium", "high", "critical"]);

export const Finding = z.object({
  title: z.string().min(3).max(200),
  severity: Severity,
  category: z.string().max(60).describe("e.g. security, performance, ux, architecture, business"),
  description: z.string().max(3000),
  evidence: z.string().max(2000).describe("Concrete evidence: file paths with line numbers, URLs, command output. Say 'none' if unverified."),
  recommendation: z.string().max(2000),
});

export const Recommendation = z.object({
  title: z.string().min(3).max(200),
  category: z.enum(["product", "engineering", "security", "growth", "operations", "finance", "design"]),
  rationale: z.string().max(3000),
  evidence: z.array(z.object({ claim: z.string(), source: z.string().optional() })).max(10),
  expectedBenefit: z.string().max(1000),
  effort: z.enum(["S", "M", "L", "XL"]),
  confidence: z.enum(["low", "medium", "high"]),
  risks: z.string().max(1000),
  suggestedNextAction: z.string().max(1000),
  priority: z.enum(["critical", "high", "medium", "low"]),
});

export const Source = z.object({
  ref: z.string().describe("URL or repository path"),
  title: z.string().optional(),
  retrievedAt: z.string().optional().describe("ISO date the source was read"),
  quality: z.enum(["primary", "secondary", "unverified"]).optional(),
});

export const ProposedAction = z.object({
  actionType: z.string().describe("Policy action key, e.g. github.pr.create, deploy.production, comms.external.send"),
  description: z.string().max(1000),
  params: z.record(z.string(), z.unknown()),
  reason: z.string().max(1000),
  riskLevel: z.enum(["low", "medium", "high", "critical"]),
  rollbackPlan: z.string().max(1000).optional(),
});

export const TaskResult = z.object({
  status: z.enum(["completed", "blocked", "needs_input", "failed"]),
  summary: z.string().min(5).max(2000).describe("Executive summary of what was done and found"),
  deliverable: z.string().max(60000).describe("The full deliverable in Markdown"),
  findings: z.array(Finding).max(40),
  recommendations: z.array(Recommendation).max(20),
  sources: z.array(Source).max(60),
  assumptions: z.array(z.string()).max(20),
  blockers: z.array(z.string()).max(10),
  acceptanceCriteria: z
    .array(z.object({ criterion: z.string(), met: z.boolean(), evidence: z.string() }))
    .max(10)
    .describe("Self-assessment against each acceptance criterion; independent review verifies"),
  patch: z.string().max(100000).optional().describe("For repository implementation tasks only: a git unified diff against the provided checkout, with context lines. Omit when no patch is proposed."),
  proposedActions: z.array(ProposedAction).max(10).describe("Actions that need policy evaluation; never performed directly"),
});
export type TaskResult = z.infer<typeof TaskResult>;

/* ------------------------------------------------------------------ */
/* Mission review & executive synthesis (Chief of Staff)               */
/* ------------------------------------------------------------------ */

export const MissionReview = z.object({
  verdict: z.enum(["accept", "rework"]),
  executiveSummary: z.string().min(10).max(4000),
  report: z.string().max(60000).describe("Consolidated founder-facing report in Markdown"),
  rework: z
    .array(z.object({ taskKey: z.string(), feedback: z.string().max(2000) }))
    .max(6)
    .describe("Only when verdict is rework: tasks to redo with specific feedback"),
  topRecommendations: z.array(Recommendation).max(10),
  decisionsNeeded: z.array(z.string()).max(10),
});
export type MissionReview = z.infer<typeof MissionReview>;

/* ------------------------------------------------------------------ */
/* CEO assistant intent classification                                 */
/* ------------------------------------------------------------------ */

export const AssistantReply = z.object({
  intent: z.enum(["answer", "create_mission", "clarify"]),
  reply: z.string().max(6000).describe("Markdown reply to the founder"),
  missionTitle: z.string().max(120).optional(),
  missionObjective: z.string().max(4000).optional(),
});
export type AssistantReply = z.infer<typeof AssistantReply>;

export const OUTPUT_SCHEMAS = {
  mission_plan: MissionPlan,
  task_result: TaskResult,
  mission_review: MissionReview,
  assistant_reply: AssistantReply,
} as const;
export type OutputSchemaKey = keyof typeof OUTPUT_SCHEMAS;

/** JSON Schema for provider-side structured output enforcement. */
export function jsonSchemaFor(key: OutputSchemaKey): Record<string, unknown> {
  const schema = z.toJSONSchema(OUTPUT_SCHEMAS[key], { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
