import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AGENT_TEMPLATES, DEPARTMENTS } from "@hq/agent-runtime";
import { agentExecutions, agentTemplates, agents, departments, providerConfigurations } from "@hq/database";
import { appendAudit, emitEvent, hireAgent } from "@hq/orchestration";
import { ACTION_CATALOG } from "@hq/policy-engine";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const AgentPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["available", "paused", "disabled"]).optional(),
  autonomyLevel: z.number().int().min(0).max(5).optional(),
  providerConfigId: z.uuid().nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  reasoningTier: z.enum(["economy", "standard", "strong"]).optional(),
  maxConcurrent: z.number().int().min(1).max(8).optional(),
  dailyBudgetUsd: z.number().min(0).max(10_000).nullable().optional(),
  instructions: z.string().min(20).max(20_000).optional(),
  workingMemory: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  toolAllowlist: z.array(z.string()).max(60).optional(),
  operatingSchedule: z.object({ days: z.array(z.number().int().min(0).max(6)).optional(), startHour: z.number().int().min(0).max(23).optional(), endHour: z.number().int().min(0).max(23).optional() }).nullable().optional(),
});

export async function registerAgentRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  app.get("/api/agent-templates", async (req) => {
    requireOrg(req);
    const rows = await ctx.db.select().from(agentTemplates).where(isNull(agentTemplates.organizationId)).orderBy(asc(agentTemplates.departmentKey), asc(agentTemplates.name));
    return { templates: rows, departments: DEPARTMENTS };
  });

  app.get("/api/agents", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db
      .select({ agent: agents, department: departments.name, departmentKey: departments.key })
      .from(agents)
      .leftJoin(departments, eq(departments.id, agents.departmentId))
      .where(eq(agents.organizationId, a.orgId))
      .orderBy(asc(departments.sortOrder), asc(agents.createdAt));
    const stats = (await ctx.db.execute(sql`
      select agent_id,
        count(*)::int as total,
        count(*) filter (where status = 'succeeded')::int as succeeded,
        count(*) filter (where status in ('failed','timed_out'))::int as failed,
        max(coalesce(finished_at, started_at, queued_at)) as last_active,
        avg(extract(epoch from (finished_at - started_at))) filter (where status = 'succeeded') as avg_sec
      from agent_executions where organization_id = ${a.orgId} group by agent_id`)) as unknown as {
      agent_id: string;
      total: number;
      succeeded: number;
      failed: number;
      last_active: string | null;
      avg_sec: string | null;
    }[];
    return {
      agents: rows.map((r) => {
        const s = stats.find((x) => x.agent_id === r.agent.id);
        return {
          ...r.agent,
          department: r.department,
          departmentKey: r.departmentKey,
          stats: {
            executions: s?.total ?? 0,
            succeeded: s?.succeeded ?? 0,
            failed: s?.failed ?? 0,
            successRate: s && s.succeeded + s.failed > 0 ? s.succeeded / (s.succeeded + s.failed) : null,
            lastActiveAt: s?.last_active ?? null,
            avgDurationSec: s?.avg_sec ? Math.round(Number(s.avg_sec)) : null,
          },
        };
      }),
    };
  });

  app.get("/api/agents/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [agent] = await ctx.db.select().from(agents).where(and(eq(agents.id, id), eq(agents.organizationId, a.orgId))).limit(1);
    if (!agent) throw new HqError("NOT_FOUND", "Agent not found");
    const executions = await ctx.db
      .select({
        id: agentExecutions.id,
        purpose: agentExecutions.purpose,
        status: agentExecutions.status,
        providerKey: agentExecutions.providerKey,
        model: agentExecutions.model,
        mode: agentExecutions.mode,
        missionId: agentExecutions.missionId,
        taskId: agentExecutions.taskId,
        queuedAt: agentExecutions.queuedAt,
        startedAt: agentExecutions.startedAt,
        finishedAt: agentExecutions.finishedAt,
        inputTokens: agentExecutions.inputTokens,
        outputTokens: agentExecutions.outputTokens,
        error: agentExecutions.error,
      })
      .from(agentExecutions)
      .where(eq(agentExecutions.agentId, id))
      .orderBy(desc(agentExecutions.queuedAt))
      .limit(50);
    const template = AGENT_TEMPLATES.find((t) => t.key === agent.templateKey);
    return {
      agent,
      template: template ? { summary: template.summary, capabilities: template.capabilities, isCore: template.isCore } : null,
      executions,
      actions: agent.toolAllowlist.map((k) => ACTION_CATALOG[k]).filter(Boolean),
    };
  });

  app.post("/api/agents", async (req) => {
    const a = requireOrg(req, "admin");
    const body = parse(z.object({ templateKeys: z.array(z.string()).min(1).max(60) }), req.body);
    const hired = [];
    for (const key of body.templateKeys) {
      if (!AGENT_TEMPLATES.some((t) => t.key === key)) throw new HqError("BAD_REQUEST", `Unknown role ${key}`);
      const existing = await ctx.db.select({ id: agents.id }).from(agents).where(and(eq(agents.organizationId, a.orgId), eq(agents.templateKey, key))).limit(1);
      if (existing[0]) continue; // one per role by default; duplicates via explicit name later
      hired.push(await ctx.db.transaction((tx) => hireAgent(tx, a.orgId, key)));
    }
    for (const h of hired) {
      await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "agent.hire", targetType: "agent", targetId: h.id, metadata: { role: h.templateKey }, ip: req.ip });
      await emitEvent(ctx, ctx.db, { organizationId: a.orgId, type: "agent.hired", summary: `${h.title} joined the organization`, subjectType: "agent", subjectId: h.id, actorType: "user", actorId: a.userId });
    }
    return { hired };
  });

  app.patch("/api/agents/:id", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(AgentPatch, req.body);
    const [cur] = await ctx.db.select().from(agents).where(and(eq(agents.id, id), eq(agents.organizationId, a.orgId))).limit(1);
    if (!cur) throw new HqError("NOT_FOUND", "Agent not found");
    // Raising autonomy into external/production levels is an owner-only decision.
    if (body.autonomyLevel !== undefined && body.autonomyLevel > cur.autonomyLevel && body.autonomyLevel >= 4 && a.role !== "owner") {
      throw new HqError("FORBIDDEN", "Only the owner can grant autonomy level 4 or 5");
    }
    if (body.toolAllowlist) {
      const unknown = body.toolAllowlist.filter((t) => !ACTION_CATALOG[t]);
      if (unknown.length) throw new HqError("BAD_REQUEST", `Unknown actions: ${unknown.join(", ")}`);
    }
    if (body.providerConfigId) {
      const [p] = await ctx.db.select({ id: providerConfigurations.id }).from(providerConfigurations).where(and(eq(providerConfigurations.id, body.providerConfigId), eq(providerConfigurations.organizationId, a.orgId))).limit(1);
      if (!p) throw new HqError("BAD_REQUEST", "Provider not found");
    }
    const [row] = await ctx.db
      .update(agents)
      .set({ ...body, dailyBudgetUsd: body.dailyBudgetUsd !== undefined ? (body.dailyBudgetUsd === null ? null : String(body.dailyBudgetUsd)) : undefined, updatedAt: new Date() })
      .where(eq(agents.id, id))
      .returning();
    await appendAudit(ctx.db, {
      organizationId: a.orgId,
      actorType: "user",
      actorId: a.userId,
      action: body.autonomyLevel !== undefined && body.autonomyLevel !== cur.autonomyLevel ? "agent.autonomy_change" : "agent.update",
      targetType: "agent",
      targetId: id,
      metadata: { changes: Object.keys(body), from: { autonomyLevel: cur.autonomyLevel, status: cur.status }, to: { autonomyLevel: body.autonomyLevel, status: body.status } },
      ip: req.ip,
    });
    return { agent: row };
  });

  app.get("/api/org-chart", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db
      .select({ id: agents.id, name: agents.name, title: agents.title, status: agents.status, runtimeState: agents.runtimeState, reportsTo: agents.reportsToAgentId, department: departments.name, departmentKey: departments.key, autonomyLevel: agents.autonomyLevel })
      .from(agents)
      .leftJoin(departments, eq(departments.id, agents.departmentId))
      .where(eq(agents.organizationId, a.orgId));
    return { nodes: rows, edges: rows.filter((r) => r.reportsTo).map((r) => ({ source: r.reportsTo!, target: r.id })) };
  });
}
