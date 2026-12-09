import { and, eq, isNull } from "drizzle-orm";
import { AGENT_TEMPLATES, CORE_AGENT_KEYS, DEPARTMENTS, getTemplate } from "@hq/agent-runtime";
import {
  agentCapabilities,
  agentTemplates,
  agents,
  budgets,
  departments,
  organizationMembers,
  organizations,
  providerConfigurations,
  schedules,
  type DbOrTx,
} from "@hq/database";
import { DEFAULT_ORG_LIMITS } from "@hq/shared";
import { appendAudit } from "./audit";

/** Upserts the global (organization-less) role templates from code. Idempotent. */
export async function syncAgentTemplates(db: DbOrTx): Promise<number> {
  for (const t of AGENT_TEMPLATES) {
    const [existing] = await db.select({ id: agentTemplates.id }).from(agentTemplates).where(and(isNull(agentTemplates.organizationId), eq(agentTemplates.key, t.key))).limit(1);
    const values = {
      name: t.name,
      departmentKey: t.departmentKey,
      summary: t.summary,
      responsibilities: t.responsibilities,
      capabilities: t.capabilities,
      defaultTools: t.defaultTools,
      defaultAutonomyLevel: t.defaultAutonomyLevel,
      reasoningTier: t.reasoningTier,
      reportsToKey: t.reportsToKey,
      instructions: t.instructions,
      isCore: t.isCore,
      updatedAt: new Date(),
    };
    if (existing) await db.update(agentTemplates).set(values).where(eq(agentTemplates.id, existing.id));
    else await db.insert(agentTemplates).values({ key: t.key, ...values });
  }
  return AGENT_TEMPLATES.length;
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "org";

/** Creates an organization owned by the founder with departments and default configuration. */
export async function createOrganization(db: DbOrTx, input: { name: string; ownerUserId: string; timezone?: string }) {
  const base = slugify(input.name);
  let slug = base;
  for (let i = 2; ; i++) {
    const [taken] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, slug)).limit(1);
    if (!taken) break;
    slug = `${base}-${i}`;
  }
  const [org] = await db
    .insert(organizations)
    .values({
      name: input.name,
      slug,
      timezone: input.timezone ?? "Asia/Kolkata",
      settings: {
        defaultAutonomyLevel: 1,
        maxDelegationDepth: DEFAULT_ORG_LIMITS.maxDelegationDepth,
        maxTasksPerMission: DEFAULT_ORG_LIMITS.maxTasksPerMission,
        maxParallelExecutions: DEFAULT_ORG_LIMITS.maxParallelExecutions,
        maxTaskAttempts: DEFAULT_ORG_LIMITS.maxTaskAttempts,
        executionTimeoutSec: DEFAULT_ORG_LIMITS.executionTimeoutSec,
        allowPaidApiFallback: false,
        notifications: { inApp: true, email: false },
      },
    })
    .returning();
  await db.insert(organizationMembers).values({ organizationId: org!.id, userId: input.ownerUserId, role: "owner" });
  await db.insert(departments).values(DEPARTMENTS.map((d) => ({ organizationId: org!.id, key: d.key, name: d.name, description: d.description, sortOrder: d.sortOrder })));

  // Default execution providers: subscription CLIs first, manual always available.
  await db.insert(providerConfigurations).values([
    { organizationId: org!.id, providerKey: "claude-code", label: "Claude Code (subscription)", priority: 10, settings: { tierModels: { economy: "haiku", standard: "sonnet", strong: "opus" } } },
    { organizationId: org!.id, providerKey: "codex", label: "Codex CLI (subscription)", priority: 20, settings: {} },
    { organizationId: org!.id, providerKey: "manual", label: "Manual (human-assisted)", priority: 1000, enabled: false, settings: {} },
  ]);

  // Safety default: any API-billed spend is capped until the founder raises it.
  await db.insert(budgets).values({ organizationId: org!.id, scope: "organization", period: "monthly", limitUsd: "25", alertThresholdPct: 80, hardStop: true });

  // Recurring workflows are created disabled; the founder enables them explicitly.
  await db.insert(schedules).values(DEFAULT_SCHEDULES.map((s) => ({ ...s, organizationId: org!.id, timezone: input.timezone ?? "Asia/Kolkata", enabled: false })));

  await appendAudit(db, { organizationId: org!.id, actorType: "user", actorId: input.ownerUserId, action: "organization.create", targetType: "organization", targetId: org!.id, metadata: { name: input.name } });
  return org!;
}

const DEFAULT_SCHEDULES = [
  { key: "daily-briefing", name: "Daily CEO briefing", cron: "0 9 * * *", description: "Summarize what completed, what is running, blockers, approvals and recommended next actions.", target: { kind: "mission" as const, title: "Daily CEO briefing", objective: "Prepare today's CEO briefing from the organization's recorded activity: completed work, running work, blockers, pending approvals, AI usage, risks and the top 3 recommended next actions. Use only recorded data; do not invent metrics." } },
  { key: "weekly-competitors", name: "Weekly competitor intelligence", cron: "0 10 * * 1", description: "Research competitor changes with sources.", target: { kind: "mission" as const, title: "Weekly competitor intelligence", objective: "Research notable changes this week among e-commerce SaaS and website-builder competitors relevant to Indian merchants. Cite every claim with a URL and retrieval date; separate facts from assumptions." } },
  { key: "weekly-tech-debt", name: "Weekly technical debt review", cron: "0 11 * * 3", description: "Review the connected repository for technical debt.", target: { kind: "mission" as const, title: "Weekly technical debt review", objective: "Review the connected product repository for technical debt, missing tests and risky dependencies. Cite file paths. Produce a prioritized list." } },
  { key: "weekly-growth", name: "Weekly business growth review", cron: "0 12 * * 5", description: "Review growth experiments and acquisition.", target: { kind: "mission" as const, title: "Weekly growth review", objective: "Review this week's growth experiments, leads and acquisition activity recorded in HQ and recommend next experiments. Do not fabricate metrics; state when data is unavailable." } },
];

/**
 * Reporting lines follow the template hierarchy, resolved to the nearest *hired* ancestor:
 * e.g. a Backend Engineer reports to the Engineering Manager if hired, otherwise the CTO,
 * otherwise the Chief of Staff. Recomputed on every hire so hiring order never matters.
 */
export async function relinkReportingLines(db: DbOrTx, orgId: string): Promise<number> {
  const rows = await db.select({ id: agents.id, templateKey: agents.templateKey, reportsTo: agents.reportsToAgentId, createdAt: agents.createdAt }).from(agents).where(eq(agents.organizationId, orgId)).orderBy(agents.createdAt);
  const firstByKey = new Map<string, string>();
  for (const r of rows) if (!firstByKey.has(r.templateKey)) firstByKey.set(r.templateKey, r.id);
  let changed = 0;
  for (const r of rows) {
    let key = getTemplate(r.templateKey)?.reportsToKey ?? null;
    let manager: string | null = null;
    for (let hops = 0; key && hops < 10; hops++) {
      const id = firstByKey.get(key);
      if (id && id !== r.id) {
        manager = id;
        break;
      }
      key = getTemplate(key)?.reportsToKey ?? null;
    }
    if (manager !== r.reportsTo) {
      await db.update(agents).set({ reportsToAgentId: manager }).where(eq(agents.id, r.id));
      changed++;
    }
  }
  return changed;
}

/** Hires an agent from a template into an organization. */
export async function hireAgent(db: DbOrTx, orgId: string, templateKey: string, overrides: { name?: string; autonomyLevel?: number } = {}) {
  const t = getTemplate(templateKey);
  if (!t) throw new Error(`Unknown role template ${templateKey}`);
  const [dept] = await db.select().from(departments).where(and(eq(departments.organizationId, orgId), eq(departments.key, t.departmentKey))).limit(1);
  const existing = await db.select({ name: agents.name }).from(agents).where(and(eq(agents.organizationId, orgId), eq(agents.templateKey, templateKey)));
  const name = overrides.name ?? (existing.length ? `${t.name} ${existing.length + 1}` : t.name);
  const [a] = await db
    .insert(agents)
    .values({
      organizationId: orgId,
      templateKey: t.key,
      name,
      title: t.name,
      departmentId: dept?.id ?? null,
      autonomyLevel: Math.min(overrides.autonomyLevel ?? t.defaultAutonomyLevel, 5),
      reasoningTier: t.reasoningTier,
      responsibilities: t.responsibilities,
      toolAllowlist: t.defaultTools,
      instructions: t.instructions,
    })
    .returning();
  if (t.capabilities.length) await db.insert(agentCapabilities).values(t.capabilities.map((c) => ({ agentId: a!.id, capability: c }))).onConflictDoNothing();
  await relinkReportingLines(db, orgId);
  if (dept && !dept.headAgentId && (!t.reportsToKey || getTemplate(t.reportsToKey)?.departmentKey !== t.departmentKey)) {
    await db.update(departments).set({ headAgentId: a!.id }).where(eq(departments.id, dept.id));
  }
  return a!;
}

export async function hireCoreTeam(db: DbOrTx, orgId: string, keys: string[] = CORE_AGENT_KEYS) {
  // Hire managers before reports so reporting lines resolve.
  const order = [...keys].sort((x, y) => depthOf(x) - depthOf(y));
  const hired = [];
  for (const k of order) hired.push(await hireAgent(db, orgId, k));
  return hired;
}

function depthOf(key: string): number {
  let d = 0;
  let t = getTemplate(key);
  while (t?.reportsToKey && d < 10) {
    d++;
    t = getTemplate(t.reportsToKey);
  }
  return d;
}
