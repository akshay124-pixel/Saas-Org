import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { checkBudgets, periodStart, type BudgetCheckResult, type BudgetRule } from "@hq/policy-engine";
import { agents, budgets, missions, organizations, usageRecords, type DbOrTx } from "@hq/database";

/**
 * Budget enforcement counts only billed spend (cost_kind actual/estimated). Subscription
 * usage has no marginal cost and is reported separately; it is never silently converted.
 */
export async function evaluateBudgetsFor(
  db: DbOrTx,
  input: { organizationId: string; missionId?: string | null; agentId?: string | null; estimatedCostUsd: number },
): Promise<BudgetCheckResult & { rules: BudgetRule[] }> {
  const [org] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, input.organizationId)).limit(1);
  const tz = org?.timezone ?? "UTC";
  const rows = await db.select().from(budgets).where(and(eq(budgets.organizationId, input.organizationId), eq(budgets.enabled, true)));

  let departmentId: string | null = null;
  if (input.agentId) {
    const [a] = await db.select({ departmentId: agents.departmentId }).from(agents).where(eq(agents.id, input.agentId)).limit(1);
    departmentId = a?.departmentId ?? null;
  }
  const relevant = rows.filter(
    (b) =>
      b.scope === "organization" ||
      (b.scope === "mission" && b.scopeId === input.missionId) ||
      (b.scope === "agent" && b.scopeId === input.agentId) ||
      (b.scope === "department" && departmentId && b.scopeId === departmentId),
  );
  const rules: BudgetRule[] = relevant.map((b) => ({
    id: b.id,
    scope: b.scope,
    scopeId: b.scopeId,
    period: b.period as BudgetRule["period"],
    limitUsd: Number(b.limitUsd),
    alertThresholdPct: b.alertThresholdPct,
    hardStop: b.hardStop,
  }));

  // Mission-level budget column acts as an implicit "total" hard-stop budget.
  if (input.missionId) {
    const [m] = await db.select({ budgetUsd: missions.budgetUsd }).from(missions).where(eq(missions.id, input.missionId)).limit(1);
    if (m?.budgetUsd) rules.push({ id: `mission:${input.missionId}`, scope: "mission", scopeId: input.missionId, period: "total", limitUsd: Number(m.budgetUsd), alertThresholdPct: 80, hardStop: true });
  }

  const now = new Date();
  const spentByBudget: Record<string, number> = {};
  for (const r of rules) {
    const since = periodStart(r.period, now, tz);
    const conds = [eq(usageRecords.organizationId, input.organizationId), gte(usageRecords.createdAt, since), inArray(usageRecords.costKind, ["actual", "estimated"])];
    if (r.scope === "mission" && r.scopeId) conds.push(eq(usageRecords.missionId, r.scopeId));
    if (r.scope === "agent" && r.scopeId) conds.push(eq(usageRecords.agentId, r.scopeId));
    if (r.scope === "department" && r.scopeId) conds.push(eq(usageRecords.departmentId, r.scopeId));
    const [row] = await db
      .select({ total: sql<string>`coalesce(sum(${usageRecords.costUsd}), 0)` })
      .from(usageRecords)
      .where(and(...conds));
    spentByBudget[r.id] = Number(row?.total ?? 0);
  }
  return { ...checkBudgets({ budgets: rules, spentByBudget, estimatedCostUsd: input.estimatedCostUsd }), rules };
}
