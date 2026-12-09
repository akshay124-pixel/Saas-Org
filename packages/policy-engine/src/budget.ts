export interface BudgetRule {
  id: string;
  scope: string;
  scopeId: string | null;
  period: "daily" | "monthly" | "total";
  limitUsd: number;
  alertThresholdPct: number;
  hardStop: boolean;
}

export interface BudgetCheckInput {
  budgets: BudgetRule[];
  /** Spend already recorded for each budget id in its current period. */
  spentByBudget: Record<string, number>;
  /** Estimated cost of the action about to run (0 for subscription/unknown). */
  estimatedCostUsd: number;
}

export interface BudgetCheckResult {
  allowed: boolean;
  exceeded: { budgetId: string; spent: number; limit: number }[];
  alerts: { budgetId: string; pct: number }[];
}

/** Pure budget evaluation. A hard-stop budget blocks if spend + estimate would exceed it. */
export function checkBudgets({ budgets, spentByBudget, estimatedCostUsd }: BudgetCheckInput): BudgetCheckResult {
  const exceeded: BudgetCheckResult["exceeded"] = [];
  const alerts: BudgetCheckResult["alerts"] = [];
  for (const b of budgets) {
    const spent = spentByBudget[b.id] ?? 0;
    const projected = spent + Math.max(0, estimatedCostUsd);
    if (b.limitUsd <= 0 || projected > b.limitUsd) {
      if (b.hardStop) exceeded.push({ budgetId: b.id, spent, limit: b.limitUsd });
    }
    const pct = b.limitUsd > 0 ? (projected / b.limitUsd) * 100 : 100;
    if (pct >= b.alertThresholdPct) alerts.push({ budgetId: b.id, pct: Math.round(pct) });
  }
  return { allowed: exceeded.length === 0, exceeded, alerts };
}

export function periodStart(period: BudgetRule["period"], now: Date, timeZone = "UTC"): Date {
  if (period === "total") return new Date(0);
  // Compute the start of the day/month in the org's time zone.
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour12: false })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = period === "daily" ? Number(parts.day) : 1;
  // Offset of the zone at `now`, applied to local midnight.
  const asUtc = Date.UTC(y, m - 1, d);
  const offsetMs = tzOffsetMs(now, timeZone);
  return new Date(asUtc - offsetMs);
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const local = new Date(date.toLocaleString("en-US", { timeZone }));
  const utc = new Date(date.toLocaleString("en-US", { timeZone: "UTC" }));
  return local.getTime() - utc.getTime();
}
