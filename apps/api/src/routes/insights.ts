import { and, desc, eq, ilike, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { agents, auditLogs, deployments, events, knowledgeDocuments, missions, notifications, products, providerConfigurations, recommendations, securityFindings, type Database } from "@hq/database";
import { appendAudit, countOf, createMission, verifyAuditChain } from "@hq/orchestration";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

async function rows<T>(db: Database, q: ReturnType<typeof sql>): Promise<T[]> {
  return (await db.execute(q)) as unknown as T[];
}

export async function registerInsightRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  /** Executive dashboard. Every number comes from a query; null means "not connected". */
  app.get("/api/dashboard", async (req) => {
    const a = requireOrg(req);
    const org = a.orgId;
    const [agentsAgg] = await rows<{ total: number; available: number; running: number; queued: number; waiting: number; failed: number; paused: number }>(
      ctx.db,
      sql`select count(*)::int as total,
        count(*) filter (where status = 'available')::int as available,
        count(*) filter (where runtime_state = 'running')::int as running,
        count(*) filter (where runtime_state = 'queued')::int as queued,
        count(*) filter (where runtime_state = 'waiting')::int as waiting,
        count(*) filter (where runtime_state = 'failed')::int as failed,
        count(*) filter (where status = 'paused')::int as paused
      from agents where organization_id = ${org}`,
    );
    const missionAgg = await rows<{ status: string; n: number }>(ctx.db, sql`select status, count(*)::int as n from missions where organization_id = ${org} group by status`);
    const execAgg = await rows<{ day: string; succeeded: number; failed: number }>(
      ctx.db,
      sql`select to_char(date_trunc('day', queued_at at time zone 'UTC'), 'YYYY-MM-DD') as day,
        count(*) filter (where status = 'succeeded')::int as succeeded,
        count(*) filter (where status in ('failed','timed_out'))::int as failed
      from agent_executions where organization_id = ${org} and queued_at > now() - interval '14 days' group by 1 order by 1`,
    );
    const usage = await rows<{ cost_kind: string; cost: string | null; tokens: string | null; runs: number }>(
      ctx.db,
      sql`select cost_kind, sum(cost_usd)::text as cost, sum(coalesce(input_tokens,0) + coalesce(output_tokens,0))::text as tokens, count(*)::int as runs
      from usage_records where organization_id = ${org} and created_at > date_trunc('month', now()) group by cost_kind`,
    );
    const pendingApprovals = await countOf(ctx.db, sql`select count(*)::int as n from approvals where organization_id = ${org} and status = 'pending'`);
    const openFindings = await rows<{ severity: string; n: number }>(ctx.db, sql`select severity, count(*)::int as n from security_findings where organization_id = ${org} and status = 'open' group by severity`);
    const recs = await ctx.db.select().from(recommendations).where(and(eq(recommendations.organizationId, org), eq(recommendations.status, "open"))).orderBy(sql`case priority when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`, desc(recommendations.createdAt)).limit(6);
    const recentEvents = await ctx.db.select().from(events).where(eq(events.organizationId, org)).orderBy(desc(events.id)).limit(20);
    const blocked = await ctx.db.select({ id: missions.id, title: missions.title, error: missions.error, status: missions.status }).from(missions).where(and(eq(missions.organizationId, org), inArray(missions.status, ["BLOCKED", "FAILED"]))).orderBy(desc(missions.updatedAt)).limit(5);
    const active = await ctx.db.select({ id: missions.id, title: missions.title, status: missions.status, updatedAt: missions.updatedAt }).from(missions).where(and(eq(missions.organizationId, org), inArray(missions.status, ["PLANNING", "AWAITING_APPROVAL", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "PAUSED"]))).orderBy(desc(missions.updatedAt)).limit(8);
    const prods = await ctx.db.select({ id: products.id, name: products.name, liveUrl: products.liveUrl, environment: products.environment, onboarding: products.onboarding }).from(products).where(eq(products.organizationId, org));
    const latestDeploys = await rows<{ product_id: string; state: string; environment: string; created_at_provider: string; url: string | null }>(
      ctx.db,
      sql`select distinct on (product_id) product_id, state, environment, created_at_provider, url from deployments where organization_id = ${org} and environment = 'production' order by product_id, created_at_provider desc`,
    );
    const providers = await ctx.db.select({ providerKey: providerConfigurations.providerKey, label: providerConfigurations.label, enabled: providerConfigurations.enabled, health: providerConfigurations.health, limitedUntil: providerConfigurations.limitedUntil, lastHealthCheckAt: providerConfigurations.lastHealthCheckAt }).from(providerConfigurations).where(eq(providerConfigurations.organizationId, org));
    const metrics = await rows<{ metric: string; value: string; source: string; period_end: string }>(
      ctx.db,
      sql`select distinct on (metric) metric, value::text, source, period_end from product_metrics where organization_id = ${org} order by metric, period_end desc`,
    );
    const ghInts = await rows<{ health_detail: { pulls?: unknown[]; workflowRuns?: { conclusion: string | null }[] } | null }>(ctx.db, sql`select health_detail from product_integrations where organization_id = ${org} and kind = 'github' and status = 'connected'`);
    const openPrs = ghInts.length ? ghInts.reduce((s, g) => s + (g.health_detail?.pulls?.length ?? 0), 0) : null;
    const failingCi = ghInts.length ? ghInts.reduce((s, g) => s + (g.health_detail?.workflowRuns?.slice(0, 5).filter((w) => w.conclusion === "failure").length ?? 0), 0) : null;

    return {
      agents: agentsAgg,
      missions: Object.fromEntries(missionAgg.map((m) => [m.status, m.n])),
      activeMissions: active,
      blockedMissions: blocked,
      pendingApprovals,
      executionsByDay: execAgg,
      usageThisMonth: usage.map((u) => ({ costKind: u.cost_kind, costUsd: u.cost ? Number(u.cost) : null, tokens: u.tokens ? Number(u.tokens) : 0, runs: u.runs })),
      securityFindings: Object.fromEntries(openFindings.map((f) => [f.severity, f.n])),
      recommendations: recs,
      recentEvents,
      products: prods.map((p) => {
        const live = (p.environment as { liveCheck?: { status: number; durationMs: number; retrievedAt: string; ok: boolean } }).liveCheck ?? null;
        const dep = latestDeploys.find((d) => d.product_id === p.id) ?? null;
        return { id: p.id, name: p.name, liveUrl: p.liveUrl, liveCheck: live, latestProductionDeploy: dep };
      }),
      engineering: { openPullRequests: openPrs, recentFailingCiRuns: failingCi },
      providers,
      // Business metrics only exist when an analytics/billing integration or manual entry provides them.
      businessMetrics: metrics.map((m) => ({ metric: m.metric, value: Number(m.value), source: m.source, asOf: m.period_end })),
    };
  });

  app.get("/api/activity", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ before: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(200).default(60), type: z.string().optional() }), req.query);
    const conds = [eq(events.organizationId, a.orgId)];
    if (q.before) conds.push(lt(events.id, q.before));
    if (q.type) conds.push(sql`${events.type} like ${q.type + "%"}`);
    return { events: await ctx.db.select().from(events).where(and(...conds)).orderBy(desc(events.id)).limit(q.limit) };
  });

  app.get("/api/audit", async (req) => {
    const a = requireOrg(req, "admin");
    const q = parse(z.object({ before: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), action: z.string().optional() }), req.query);
    const conds = [eq(auditLogs.organizationId, a.orgId)];
    if (q.before) conds.push(lt(auditLogs.id, q.before));
    if (q.action) conds.push(sql`${auditLogs.action} like ${q.action + "%"}`);
    return { entries: await ctx.db.select().from(auditLogs).where(and(...conds)).orderBy(desc(auditLogs.id)).limit(q.limit) };
  });

  app.get("/api/audit/verify", async (req) => {
    requireOrg(req, "admin");
    return verifyAuditChain(ctx.db);
  });

  app.get("/api/notifications", async (req) => {
    const a = requireOrg(req);
    const list = await ctx.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.organizationId, a.orgId), or(isNull(notifications.userId), eq(notifications.userId, a.userId))))
      .orderBy(desc(notifications.createdAt))
      .limit(100);
    return { notifications: list, unread: list.filter((n) => !n.readAt).length };
  });

  app.post("/api/notifications/read", async (req) => {
    const a = requireOrg(req);
    const body = parse(z.object({ ids: z.array(z.uuid()).max(200).optional() }), req.body);
    const conds = [eq(notifications.organizationId, a.orgId), isNull(notifications.readAt)];
    if (body.ids?.length) conds.push(inArray(notifications.id, body.ids));
    await ctx.db.update(notifications).set({ readAt: new Date() }).where(and(...conds));
    return { ok: true };
  });

  /** AI usage: actual billed vs subscription (list-price equivalent, not billed) vs unavailable. */
  app.get("/api/usage", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    const since = sql`now() - make_interval(days => ${q.days})`;
    const by = (col: string) =>
      rows<{ key: string | null; label: string | null; cost_kind: string; cost: string | null; input_tokens: string | null; output_tokens: string | null; runs: number; duration_ms: string | null }>(
        ctx.db,
        sql`select ${sql.raw(col)} as key, ${sql.raw(col === "u.agent_id" ? "a.title" : col === "u.department_id" ? "d.name" : col === "u.mission_id" ? "m.title" : col)} as label,
          u.cost_kind, sum(u.cost_usd)::text as cost, sum(u.input_tokens)::text as input_tokens, sum(u.output_tokens)::text as output_tokens, count(*)::int as runs, sum(u.duration_ms)::text as duration_ms
        from usage_records u
          left join agents a on a.id = u.agent_id
          left join departments d on d.id = u.department_id
          left join missions m on m.id = u.mission_id
        where u.organization_id = ${a.orgId} and u.created_at > ${since}
        group by 1, 2, u.cost_kind order by runs desc limit 100`,
      );
    const daily = await rows<{ day: string; cost_kind: string; cost: string | null; runs: number; tokens: string | null }>(
      ctx.db,
      sql`select to_char(date_trunc('day', created_at), 'YYYY-MM-DD') as day, cost_kind, sum(cost_usd)::text as cost, count(*)::int as runs, sum(coalesce(input_tokens,0)+coalesce(output_tokens,0))::text as tokens
      from usage_records where organization_id = ${a.orgId} and created_at > ${since} group by 1, 2 order by 1`,
    );
    return {
      days: q.days,
      byProvider: await by("u.provider_key"),
      byModel: await by("u.model"),
      byAgent: await by("u.agent_id"),
      byDepartment: await by("u.department_id"),
      byMission: await by("u.mission_id"),
      daily,
    };
  });

  app.get("/api/recommendations", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.string().default("open") }), req.query);
    const list = await ctx.db
      .select({ r: recommendations, agentTitle: agents.title, missionTitle: missions.title })
      .from(recommendations)
      .leftJoin(agents, eq(agents.id, recommendations.agentId))
      .leftJoin(missions, eq(missions.id, recommendations.missionId))
      .where(and(eq(recommendations.organizationId, a.orgId), inArray(recommendations.status, q.status.split(","))))
      .orderBy(desc(recommendations.createdAt))
      .limit(300);
    return { recommendations: list.map((x) => ({ ...x.r, agentTitle: x.agentTitle, missionTitle: x.missionTitle })) };
  });

  app.post("/api/recommendations/:id/convert", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const [r] = await ctx.db.select().from(recommendations).where(and(eq(recommendations.id, id), eq(recommendations.organizationId, a.orgId))).limit(1);
    if (!r) throw new HqError("NOT_FOUND", "Recommendation not found");
    if (r.status === "converted") throw new HqError("CONFLICT", "Already converted");
    const m = await createMission(ctx, {
      organizationId: a.orgId,
      productId: r.productId ?? undefined,
      title: r.title,
      objective: `${r.title}\n\nRationale: ${r.rationale}\n\nSuggested next action: ${r.suggestedNextAction ?? ""}\n\nEvidence: ${r.evidence.map((e) => `${e.claim}${e.source ? ` (${e.source})` : ""}`).join("; ")}`,
      createdByUserId: a.userId,
      source: "recommendation",
    });
    await ctx.db.update(recommendations).set({ status: "converted", convertedMissionId: m.id }).where(eq(recommendations.id, id));
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "recommendation.convert", targetType: "recommendation", targetId: id, metadata: { missionId: m.id }, ip: req.ip });
    return { mission: m };
  });

  app.post("/api/recommendations/:id/status", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ status: z.enum(["open", "accepted", "dismissed"]) }), req.body);
    await ctx.db.update(recommendations).set({ status: body.status }).where(and(eq(recommendations.id, id), eq(recommendations.organizationId, a.orgId)));
    return { ok: true };
  });

  app.get("/api/security-findings", async (req) => {
    const a = requireOrg(req);
    const list = await ctx.db
      .select({ f: securityFindings, productName: products.name, missionTitle: missions.title })
      .from(securityFindings)
      .leftJoin(products, eq(products.id, securityFindings.productId))
      .leftJoin(missions, eq(missions.id, securityFindings.missionId))
      .where(eq(securityFindings.organizationId, a.orgId))
      .orderBy(sql`case ${securityFindings.severity} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`, desc(securityFindings.createdAt))
      .limit(300);
    return { findings: list.map((x) => ({ ...x.f, productName: x.productName, missionTitle: x.missionTitle })) };
  });

  app.post("/api/security-findings/:id/status", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ status: z.enum(["open", "accepted", "fixed", "false_positive"]) }), req.body);
    await ctx.db.update(securityFindings).set({ status: body.status }).where(and(eq(securityFindings.id, id), eq(securityFindings.organizationId, a.orgId)));
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "security_finding.status", targetType: "security_finding", targetId: id, metadata: body, ip: req.ip });
    return { ok: true };
  });

  app.get("/api/deployments", async (req) => {
    const a = requireOrg(req);
    const list = await ctx.db.select({ d: deployments, productName: products.name }).from(deployments).leftJoin(products, eq(products.id, deployments.productId)).where(eq(deployments.organizationId, a.orgId)).orderBy(desc(deployments.createdAtProvider)).limit(100);
    return { deployments: list.map((x) => ({ ...x.d, productName: x.productName })) };
  });

  /** Global search across missions, agents, products and knowledge titles. */
  app.get("/api/search", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ q: z.string().trim().min(1).max(100) }), req.query);
    const like = `%${q.q.replace(/[%_]/g, "")}%`;
    const [ms, ag, ps, ks] = await Promise.all([
      ctx.db.select({ id: missions.id, title: missions.title, status: missions.status }).from(missions).where(and(eq(missions.organizationId, a.orgId), or(ilike(missions.title, like), ilike(missions.objective, like)))).limit(8),
      ctx.db.select({ id: agents.id, title: agents.title, name: agents.name }).from(agents).where(and(eq(agents.organizationId, a.orgId), or(ilike(agents.title, like), ilike(agents.name, like)))).limit(8),
      ctx.db.select({ id: products.id, name: products.name }).from(products).where(and(eq(products.organizationId, a.orgId), ilike(products.name, like))).limit(5),
      ctx.db.select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title, trustLevel: knowledgeDocuments.trustLevel }).from(knowledgeDocuments).where(and(eq(knowledgeDocuments.organizationId, a.orgId), eq(knowledgeDocuments.status, "active"), ilike(knowledgeDocuments.title, like))).limit(8),
    ]);
    return { missions: ms, agents: ag, products: ps, knowledge: ks };
  });
}
