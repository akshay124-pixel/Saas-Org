import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { agents, budgets, departments, findOrganizationProduct, organizations, policies, schedules } from "@hq/database";
import { appendAudit, createMission, createOrganization, emitEvent, engageKillSwitch, isRunnableSchedule, releaseKillSwitch } from "@hq/orchestration";
import { ACTION_CATALOG, evaluatePolicy } from "@hq/policy-engine";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireAuth, requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const tz = z.string().refine((v) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, "Unknown time zone");

const OrgPatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  mission: z.string().max(2000).nullable().optional(),
  vision: z.string().max(2000).nullable().optional(),
  goals: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  timezone: tz.optional(),
  onboardingStep: z.number().int().min(1).max(12).optional(),
  settings: z
    .object({
      defaultAutonomyLevel: z.number().int().min(0).max(5),
      maxDelegationDepth: z.number().int().min(1).max(4),
      maxTasksPerMission: z.number().int().min(1).max(40),
      maxParallelExecutions: z.number().int().min(1).max(16),
      maxTaskAttempts: z.number().int().min(1).max(5),
      executionTimeoutSec: z.number().int().min(60).max(7200),
      allowPaidApiFallback: z.boolean(),
      notifications: z.object({ email: z.boolean().optional(), inApp: z.boolean().optional(), digestHour: z.number().int().min(0).max(23).optional() }),
    })
    .partial()
    .optional(),
});

const PolicyRules = z.object({
  rules: z.array(z.object({ action: z.string().min(1).max(80), effect: z.enum(["allow", "deny", "require_approval"]), minAutonomyLevel: z.number().int().min(0).max(5).optional(), note: z.string().max(300).optional() })).max(100),
});

const BudgetBody = z.object({
  scope: z.enum(["organization", "department", "agent", "product", "mission", "provider"]),
  scopeId: z.string().max(80).nullable().optional(),
  period: z.enum(["daily", "monthly", "total"]),
  limitUsd: z.number().min(0).max(1_000_000),
  alertThresholdPct: z.number().int().min(1).max(100).default(80),
  hardStop: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

const SchedulePatch = z.object({
  enabled: z.boolean().optional(),
  cron: z
    .string()
    .regex(/^(\S+\s+){4}\S+$/, "Use a 5-field cron expression")
    .optional(),
  timezone: tz.optional(),
  productId: z.uuid().nullable().optional(),
  budgetUsd: z.number().min(0).max(10_000).nullable().optional(),
});

export async function registerOrgRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  app.post("/api/org", async (req) => {
    const a = requireAuth(req);
    if (a.orgId) throw new HqError("CONFLICT", "You already belong to an organization");
    const body = parse(z.object({ name: z.string().trim().min(1).max(120), timezone: tz.default("Asia/Kolkata") }), req.body);
    const org = await ctx.db.transaction((tx) => createOrganization(tx, { name: body.name, ownerUserId: a.userId, timezone: body.timezone }));
    return { organization: org };
  });

  app.get("/api/org", async (req) => {
    const a = requireOrg(req);
    const [org] = await ctx.db.select().from(organizations).where(eq(organizations.id, a.orgId)).limit(1);
    return { organization: org, role: a.role };
  });

  app.patch("/api/org", async (req) => {
    const a = requireOrg(req, "admin");
    const body = parse(OrgPatch, req.body);
    const [cur] = await ctx.db.select().from(organizations).where(eq(organizations.id, a.orgId)).limit(1);
    if (body.settings?.allowPaidApiFallback && a.role !== "owner") throw new HqError("FORBIDDEN", "Only the owner can authorize paid API fallback");
    const [org] = await ctx.db
      .update(organizations)
      .set({
        name: body.name,
        mission: body.mission,
        vision: body.vision,
        goals: body.goals,
        timezone: body.timezone,
        onboardingStep: body.onboardingStep !== undefined ? Math.max(cur!.onboardingStep, body.onboardingStep) : undefined,
        settings: body.settings ? { ...cur!.settings, ...body.settings } : undefined,
      })
      .where(eq(organizations.id, a.orgId))
      .returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "organization.update", metadata: { fields: Object.keys(body), settings: body.settings }, ip: req.ip });
    return { organization: org };
  });

  app.post("/api/org/onboarding/complete", async (req) => {
    const a = requireOrg(req, "admin");
    await ctx.db.update(organizations).set({ onboardingCompletedAt: new Date(), onboardingStep: 12 }).where(eq(organizations.id, a.orgId));
    await emitEvent(ctx, ctx.db, { organizationId: a.orgId, type: "organization.onboarded", summary: "Founder onboarding completed", actorType: "user", actorId: a.userId });
    return { ok: true };
  });

  app.get("/api/departments", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db.select().from(departments).where(eq(departments.organizationId, a.orgId)).orderBy(asc(departments.sortOrder));
    const counts = (await ctx.db.execute(sql`
      select department_id, count(*)::int as agents,
             count(*) filter (where runtime_state = 'running')::int as running
      from agents where organization_id = ${a.orgId} group by department_id`)) as unknown as { department_id: string; agents: number; running: number }[];
    const perf = (await ctx.db.execute(sql`
      select a.department_id,
             count(*) filter (where e.status = 'succeeded')::int as succeeded,
             count(*) filter (where e.status in ('failed','timed_out'))::int as failed
      from agent_executions e join agents a on a.id = e.agent_id
      where e.organization_id = ${a.orgId} and e.queued_at > now() - interval '30 days'
      group by a.department_id`)) as unknown as { department_id: string; succeeded: number; failed: number }[];
    return {
      departments: rows.map((d) => ({
        ...d,
        agentCount: counts.find((c) => c.department_id === d.id)?.agents ?? 0,
        running: counts.find((c) => c.department_id === d.id)?.running ?? 0,
        succeeded30d: perf.find((p) => p.department_id === d.id)?.succeeded ?? 0,
        failed30d: perf.find((p) => p.department_id === d.id)?.failed ?? 0,
      })),
    };
  });

  /* ---------------------------- Kill switch ---------------------------- */
  app.post("/api/killswitch", async (req) => {
    const a = requireOrg(req, "owner");
    const body = parse(z.object({ engage: z.boolean(), reason: z.string().trim().min(3).max(500).optional() }), req.body);
    if (body.engage) return { engaged: true, ...(await engageKillSwitch(ctx, a.orgId, a.userId, body.reason ?? "Engaged by founder", req.ip)) };
    await releaseKillSwitch(ctx, a.orgId, a.userId, req.ip);
    return { engaged: false };
  });

  /* ------------------------------ Policies ----------------------------- */
  app.get("/api/policy/catalog", async (req) => {
    requireOrg(req);
    return { actions: Object.values(ACTION_CATALOG) };
  });

  app.get("/api/policies", async (req) => {
    const a = requireOrg(req);
    const [p] = await ctx.db.select().from(policies).where(and(eq(policies.organizationId, a.orgId), eq(policies.key, "org-rules"))).limit(1);
    return { rules: p?.rules ?? [], version: p?.version ?? 0 };
  });

  app.put("/api/policies", async (req) => {
    const a = requireOrg(req, "owner");
    const body = parse(PolicyRules, req.body);
    // Org rules may only tighten: an "allow" rule cannot override catalog approval requirements
    // (enforced in evaluatePolicy), so accepting it here is safe.
    const [existing] = await ctx.db.select().from(policies).where(and(eq(policies.organizationId, a.orgId), eq(policies.key, "org-rules"))).limit(1);
    if (existing) await ctx.db.update(policies).set({ rules: body.rules, version: existing.version + 1, updatedAt: new Date() }).where(eq(policies.id, existing.id));
    else await ctx.db.insert(policies).values({ organizationId: a.orgId, key: "org-rules", name: "Organization rules", rules: body.rules });
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "policy.update", metadata: { rules: body.rules.length }, ip: req.ip });
    return { ok: true };
  });

  app.post("/api/policy/evaluate", async (req) => {
    const a = requireOrg(req);
    const body = parse(z.object({ action: z.string(), agentId: z.uuid() }), req.body);
    const [agent] = await ctx.db.select().from(agents).where(and(eq(agents.id, body.agentId), eq(agents.organizationId, a.orgId))).limit(1);
    if (!agent) throw new HqError("NOT_FOUND", "Agent not found");
    const [org] = await ctx.db.select().from(organizations).where(eq(organizations.id, a.orgId)).limit(1);
    const [p] = await ctx.db.select().from(policies).where(and(eq(policies.organizationId, a.orgId), eq(policies.key, "org-rules"))).limit(1);
    return evaluatePolicy({ action: body.action, agentAutonomyLevel: agent.autonomyLevel, orgRules: p?.rules ?? [], killSwitchEngaged: org?.killSwitchEngaged });
  });

  /* ------------------------------- Budgets ----------------------------- */
  app.get("/api/budgets", async (req) => {
    const a = requireOrg(req);
    return { budgets: await ctx.db.select().from(budgets).where(eq(budgets.organizationId, a.orgId)) };
  });
  app.post("/api/budgets", async (req) => {
    const a = requireOrg(req, "owner");
    const b = parse(BudgetBody, req.body);
    const [row] = await ctx.db.insert(budgets).values({ ...b, scopeId: b.scopeId ?? null, limitUsd: String(b.limitUsd), organizationId: a.orgId }).returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "budget.create", targetType: "budget", targetId: row!.id, metadata: b, ip: req.ip });
    return { budget: row };
  });
  app.patch("/api/budgets/:id", async (req) => {
    const a = requireOrg(req, "owner");
    const { id } = parse(IdParam, req.params);
    const b = parse(BudgetBody.partial(), req.body);
    const [row] = await ctx.db
      .update(budgets)
      .set({ ...b, limitUsd: b.limitUsd !== undefined ? String(b.limitUsd) : undefined })
      .where(and(eq(budgets.id, id), eq(budgets.organizationId, a.orgId)))
      .returning();
    if (!row) throw new HqError("NOT_FOUND", "Budget not found");
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "budget.update", targetType: "budget", targetId: id, metadata: b, ip: req.ip });
    return { budget: row };
  });
  app.delete("/api/budgets/:id", async (req) => {
    const a = requireOrg(req, "owner");
    const { id } = parse(IdParam, req.params);
    await ctx.db.delete(budgets).where(and(eq(budgets.id, id), eq(budgets.organizationId, a.orgId)));
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "budget.delete", targetType: "budget", targetId: id, ip: req.ip });
    return { ok: true };
  });

  /* ------------------------------ Schedules ---------------------------- */
  app.get("/api/schedules", async (req) => {
    const a = requireOrg(req);
    return { schedules: await ctx.db.select().from(schedules).where(eq(schedules.organizationId, a.orgId)).orderBy(asc(schedules.name)) };
  });
  app.patch("/api/schedules/:id", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(SchedulePatch, req.body);
    const [cur] = await ctx.db.select().from(schedules).where(and(eq(schedules.id, id), eq(schedules.organizationId, a.orgId))).limit(1);
    if (!cur) throw new HqError("NOT_FOUND", "Schedule not found");
    if ((body.cron !== undefined || body.timezone !== undefined || body.enabled === true) && !isRunnableSchedule(body.cron ?? cur.cron, body.timezone ?? cur.timezone)) {
      throw new HqError("BAD_REQUEST", "Schedule must have a valid upcoming run");
    }
    if (body.productId && !await findOrganizationProduct(ctx.db, a.orgId, body.productId)) {
      throw new HqError("BAD_REQUEST", "Product not found");
    }
    const [row] = await ctx.db
      .update(schedules)
      .set({
        enabled: body.enabled,
        cron: body.cron,
        timezone: body.timezone,
        productId: body.productId,
        target: body.budgetUsd !== undefined ? { ...cur.target, budgetUsd: body.budgetUsd ?? undefined } : undefined,
      })
      .where(eq(schedules.id, id))
      .returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "schedule.update", targetType: "schedule", targetId: id, metadata: body, ip: req.ip });
    return { schedule: row };
  });
  app.post("/api/schedules/:id/run", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const [s] = await ctx.db.select().from(schedules).where(and(eq(schedules.id, id), eq(schedules.organizationId, a.orgId))).limit(1);
    if (!s) throw new HqError("NOT_FOUND", "Schedule not found");
    const m = await createMission(ctx, { organizationId: a.orgId, objective: s.target.objective, title: `${s.target.title} — manual run`, productId: s.productId, source: "schedule", createdByUserId: a.userId, budgetUsd: s.target.budgetUsd ?? null });
    await ctx.db.update(schedules).set({ lastRunAt: new Date(), lastStatus: "launched (manual)", lastMissionId: m.id }).where(eq(schedules.id, id));
    return { mission: m };
  });
}
