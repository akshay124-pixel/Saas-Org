export type Risk = "low" | "medium" | "high" | "critical";

export interface ActionDefinition {
  key: string;
  description: string;
  /** Minimum agent autonomy level for the action to be considered at all. */
  minLevel: number;
  /** Always requires explicit founder approval, regardless of autonomy level. */
  requiresApproval: boolean;
  risk: Risk;
  /** Whether a started instance can be cancelled/rolled back by the system. */
  cancellable: boolean;
}

const a = (key: string, description: string, minLevel: number, requiresApproval: boolean, risk: Risk, cancellable = true): ActionDefinition => ({
  key,
  description,
  minLevel,
  requiresApproval,
  risk,
  cancellable,
});

/**
 * Built-in action catalog. Unknown actions are DENIED by default (fail closed).
 * Organizations may tighten (never loosen past `requiresApproval: true`) via policies.
 */
export const ACTION_CATALOG: Record<string, ActionDefinition> = Object.fromEntries(
  [
    // Level 0 — observation
    a("knowledge.read", "Read authorized company knowledge", 0, false, "low"),
    a("repo.read", "Read an authorized repository", 0, false, "low"),
    a("web.read", "Read public web pages (safe GET only)", 0, false, "low"),
    a("integration.read", "Read data from a connected integration", 0, false, "low"),
    // Level 1 — research & recommendations
    a("report.generate", "Generate an internal report", 1, false, "low"),
    a("research.web", "Perform approved web research", 1, false, "low"),
    a("recommendation.create", "Record a recommendation", 1, false, "low"),
    a("knowledge.propose", "Propose a knowledge entry (pending review)", 1, false, "low"),
    // Level 2 — internal planning
    a("task.create", "Create internal tasks", 2, false, "low"),
    a("task.delegate", "Delegate a task to another agent", 2, false, "low"),
    a("mission.plan", "Plan a mission", 2, false, "low"),
    a("mission.execute", "Execute an approved mission plan", 2, false, "medium"),
    // Level 3 — sandboxed execution
    a("repo.branch.create", "Create an isolated development branch/worktree", 3, false, "low"),
    a("repo.write.sandbox", "Modify files inside an isolated worktree", 3, false, "medium"),
    a("tests.run", "Run tests inside the sandbox", 3, false, "low"),
    a("staging.artifact.prepare", "Prepare staging artifacts", 3, false, "medium"),
    // Level 4 — approved external actions
    a("github.branch.push", "Push a non-protected branch to GitHub", 4, false, "medium"),
    a("github.pr.create", "Open a GitHub pull request", 4, false, "medium"),
    a("github.pr.comment", "Comment on a GitHub pull request", 4, false, "low"),
    a("deploy.preview", "Trigger a preview/staging deployment", 4, false, "medium"),
    a("comms.external.send", "Send a communication to a customer or third party", 4, true, "high", false),
    a("marketing.publish", "Publish a marketing campaign", 4, true, "high", false),
    a("integration.connect", "Connect a new third-party integration", 4, true, "medium"),
    a("permission.escalate", "Escalate an agent's permissions", 4, true, "high"),
    a("data.sensitive.access", "Access sensitive or customer data", 4, true, "high"),
    a("architecture.migrate", "Major architectural migration", 4, true, "high"),
    a("pricing.change", "Change product pricing", 4, true, "high", false),
    a("finance.transaction", "Execute a financial transaction", 4, true, "critical", false),
    a("purchase.service", "Purchase a service or subscription", 4, true, "high", false),
    a("legal.commit", "Make a legal or contractual commitment", 4, true, "critical", false),
    a("budget.increase", "Increase a budget limit", 2, true, "medium"),
    // Level 5 — restricted production operations
    a("github.merge.protected", "Merge into a protected/production branch", 5, true, "high"),
    a("deploy.production", "Deploy to production", 5, true, "critical"),
    a("db.production.write", "Modify the production database", 5, true, "critical", false),
    a("resource.destroy", "Destructive operation on any resource", 5, true, "critical", false),
  ].map((d) => [d.key, d]),
);

export function getAction(key: string): ActionDefinition | undefined {
  return ACTION_CATALOG[key];
}
