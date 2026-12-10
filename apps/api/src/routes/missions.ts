import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  agentExecutions,
  agentMessages,
  agents,
  approvals,
  artifacts,
  conversations,
  executionEvents,
  missions,
  organizations,
  testRuns,
  taskDependencies,
  tasks,
} from "@hq/database";
import {
  appendAudit,
  askAssistant,
  cancelMission,
  completeManualExecution,
  createMission,
  decideApproval,
  getOrCreateAssistantConversation,
  pauseMission,
  productContext,
  resumeMission,
  retryTask,
} from "@hq/orchestration";
import { HqError, QaTestFile, jsonSchemaFor, latestAssistantError, type OutputSchemaKey } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const CreateMission = z.object({
  objective: z.string().trim().min(10, "Describe the mission in at least a sentence").max(4000),
  title: z.string().trim().max(120).optional(),
  productId: z.uuid().nullable().optional(),
  budgetUsd: z.number().min(0).max(10_000).nullable().optional(),
  priority: z.number().int().min(0).max(3).optional(),
});

const MISSION_STATUSES = ["DRAFT", "ANALYZING", "PLANNING", "AWAITING_APPROVAL", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "AWAITING_RELEASE_APPROVAL", "COMPLETED", "BLOCKED", "FAILED", "CANCELLED", "PAUSED", "RETRYING", "ROLLED_BACK"] as const;

export async function registerMissionRoutes(app: FastifyInstance, { ctx, config }: AppDeps) {
  /* ------------------------------- Missions ------------------------------ */
  app.get("/api/missions", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.string().optional(), productId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), req.query);
    const statuses = q.status?.split(",").filter((s): s is (typeof MISSION_STATUSES)[number] => (MISSION_STATUSES as readonly string[]).includes(s));
    const conds = [eq(missions.organizationId, a.orgId)];
    if (statuses?.length) conds.push(inArray(missions.status, statuses));
    if (q.productId) conds.push(eq(missions.productId, q.productId));
    const rows = await ctx.db.select().from(missions).where(and(...conds)).orderBy(desc(missions.updatedAt)).limit(q.limit);
    const counts = rows.length
      ? ((await ctx.db.execute(sql`
          select mission_id, count(*)::int as total,
            count(*) filter (where status = 'completed')::int as completed,
            count(*) filter (where status in ('running','queued'))::int as running,
            count(*) filter (where status in ('failed','blocked'))::int as problems
          from tasks where mission_id in (${sql.join(rows.map((r) => sql`${r.id}::uuid`), sql`, `)}) group by mission_id`)) as unknown as { mission_id: string; total: number; completed: number; running: number; problems: number }[])
      : [];
    return {
      missions: rows.map((m) => ({ ...m, plan: undefined, report: undefined, progress: counts.find((c) => c.mission_id === m.id) ?? { total: 0, completed: 0, running: 0, problems: 0 } })),
    };
  });

  app.post("/api/missions/:id/qa", async (req) => {
    const a = requireOrg(req, "owner");
    if (!config.HQ_QA_ENABLED) throw new HqError("BAD_REQUEST", "Sandbox QA is disabled on this host");
    const { id } = parse(IdParam, req.params);
    const { file, patchId } = parse(z.object({ file: QaTestFile, patchId: z.uuid().optional() }), req.body);
    return ctx.db.transaction(async tx => {
      const [m] = await tx.select().from(missions).where(and(eq(missions.id, id), eq(missions.organizationId, a.orgId))).for("update");
      if (!m) throw new HqError("NOT_FOUND", "Mission not found");
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, a.orgId));
      if (org?.killSwitchEngaged || ["CANCELLED", "PAUSED"].includes(m.status)) throw new HqError("CONFLICT", "Mission is stopped");
      const product = await productContext(tx, a.orgId, m.productId);
      const [patch] = patchId ? await tx.select().from(artifacts).where(and(eq(artifacts.id, patchId), eq(artifacts.missionId, id),
        eq(artifacts.organizationId, a.orgId), eq(artifacts.kind, "diff"))) : [];
      if (patchId && (!patch || patch.metadata.repositoryId !== product?.repo?.id || patch.metadata.productId !== m.productId)) {
        throw new HqError("NOT_FOUND", "Mission patch not found");
      }
      const commit = patch ? patch.metadata.baseCommit : product?.repo?.analysis?.commit;
      if (!product?.repo || !product.localPath || typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
        throw new HqError("BAD_REQUEST", "Refresh the product checkout to capture its commit");
      }
      const [pending] = await tx.select({ id: testRuns.id }).from(testRuns)
        .where(and(eq(testRuns.missionId, id), inArray(testRuns.status, ["queued", "running"]))).limit(1);
      if (pending) throw new HqError("CONFLICT", "This mission already has a pending test run");
      const [run] = await tx.insert(testRuns).values({ organizationId: a.orgId, productId: m.productId, missionId: id,
        request: { file, patchId, repositoryId: product.repo.id, baseCommit: commit }, command: "node --test ./" + file,
        status: "queued", source: "sandbox" }).returning({ id: testRuns.id });
      await appendAudit(tx, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "qa.request",
        targetType: "test_run", targetId: run!.id, metadata: { missionId: id, commit, patchId: patchId ?? null } });
      return { id: run!.id };
    });
  });

  app.post("/api/missions", async (req) => {
    const a = requireOrg(req, "member");
    const body = parse(CreateMission, req.body);
    const m = await createMission(ctx, { organizationId: a.orgId, objective: body.objective, title: body.title, productId: body.productId ?? null, createdByUserId: a.userId, budgetUsd: body.budgetUsd ?? null, priority: body.priority });
    return { mission: m };
  });

  app.get("/api/missions/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [m] = await ctx.db.select().from(missions).where(and(eq(missions.id, id), eq(missions.organizationId, a.orgId))).limit(1);
    if (!m) throw new HqError("NOT_FOUND", "Mission not found");
    const ts = await ctx.db.select().from(tasks).where(eq(tasks.missionId, id)).orderBy(asc(tasks.createdAt));
    const deps = ts.length ? await ctx.db.select().from(taskDependencies).where(inArray(taskDependencies.taskId, ts.map((t) => t.id))) : [];
    const execs = await ctx.db
      .select({
        id: agentExecutions.id,
        agentId: agentExecutions.agentId,
        taskId: agentExecutions.taskId,
        resources: sql`${agentExecutions.input}->'resources'`,
        purpose: agentExecutions.purpose,
        status: agentExecutions.status,
        providerKey: agentExecutions.providerKey,
        model: agentExecutions.model,
        mode: agentExecutions.mode,
        attempt: agentExecutions.attempt,
        queuedAt: agentExecutions.queuedAt,
        startedAt: agentExecutions.startedAt,
        finishedAt: agentExecutions.finishedAt,
        inputTokens: agentExecutions.inputTokens,
        outputTokens: agentExecutions.outputTokens,
        costUsd: agentExecutions.costUsd,
        costKind: agentExecutions.costKind,
        error: agentExecutions.error,
      })
      .from(agentExecutions)
      .where(eq(agentExecutions.missionId, id))
      .orderBy(desc(agentExecutions.queuedAt));
    const aps = await ctx.db.select().from(approvals).where(eq(approvals.missionId, id)).orderBy(desc(approvals.createdAt));
    const arts = await ctx.db
      .select({ id: artifacts.id, kind: artifacts.kind, title: artifacts.title, taskId: artifacts.taskId, executionId: artifacts.executionId, createdAt: artifacts.createdAt, sizeBytes: artifacts.sizeBytes, createdByAgentId: artifacts.createdByAgentId })
      .from(artifacts)
      .where(eq(artifacts.missionId, id))
      .orderBy(desc(artifacts.createdAt));
    const [conv] = await ctx.db.select({ id: conversations.id }).from(conversations).where(eq(conversations.missionId, id)).limit(1);
    const msgs = conv ? await ctx.db.select().from(agentMessages).where(eq(agentMessages.conversationId, conv.id)).orderBy(asc(agentMessages.createdAt)).limit(500) : [];
    const team = await ctx.db.select({ id: agents.id, name: agents.name, title: agents.title, templateKey: agents.templateKey, runtimeState: agents.runtimeState }).from(agents).where(eq(agents.organizationId, a.orgId));
    return {
      mission: m,
      qaEnabled: config.HQ_QA_ENABLED,
      testRuns: await ctx.db.select({ id: testRuns.id, status: testRuns.status, command: testRuns.command, error: testRuns.error })
        .from(testRuns).where(and(eq(testRuns.missionId, id), eq(testRuns.organizationId, a.orgId))).orderBy(desc(testRuns.createdAt)).limit(20),
      tasks: ts.map((t) => ({ ...t, dependsOn: deps.filter((d) => d.taskId === t.id).map((d) => d.dependsOnTaskId) })),
      executions: execs,
      approvals: aps,
      artifacts: arts,
      conversationId: conv?.id ?? null,
      messages: msgs,
      agents: team,
    };
  });

  app.post("/api/missions/:id/pause", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    await pauseMission(ctx, id, a.orgId, a.userId);
    return { ok: true };
  });
  app.post("/api/missions/:id/resume", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    await resumeMission(ctx, id, a.orgId, a.userId);
    return { ok: true };
  });
  app.post("/api/missions/:id/cancel", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ reason: z.string().max(500).optional() }), req.body);
    await cancelMission(ctx, id, a.orgId, a.userId, body.reason);
    return { ok: true };
  });
  app.post("/api/missions/:id/message", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ body: z.string().trim().min(1).max(5000) }), req.body);
    const [conv] = await ctx.db.select().from(conversations).where(and(eq(conversations.missionId, id), eq(conversations.organizationId, a.orgId))).limit(1);
    if (!conv) throw new HqError("NOT_FOUND", "Mission conversation not found");
    const [msg] = await ctx.db.insert(agentMessages).values({ organizationId: a.orgId, conversationId: conv.id, senderType: "user", senderUserId: a.userId, kind: "message", body: body.body }).returning();
    await ctx.publish(a.orgId, { type: "message.created", subjectType: "mission", subjectId: id, at: new Date().toISOString() });
    return { message: msg };
  });

  /* --------------------------------- Tasks ------------------------------- */
  app.get("/api/tasks", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.string().optional(), agentId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }), req.query);
    const conds = [eq(tasks.organizationId, a.orgId)];
    if (q.agentId) conds.push(eq(tasks.assignedAgentId, q.agentId));
    if (q.status) conds.push(inArray(tasks.status, q.status.split(",") as never[]));
    const rows = await ctx.db
      .select({ task: tasks, missionTitle: missions.title, missionStatus: missions.status })
      .from(tasks)
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .where(and(...conds))
      .orderBy(desc(tasks.updatedAt))
      .limit(q.limit);
    return { tasks: rows.map((r) => ({ ...r.task, output: undefined, missionTitle: r.missionTitle, missionStatus: r.missionStatus })) };
  });

  app.get("/api/tasks/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [t] = await ctx.db.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.organizationId, a.orgId))).limit(1);
    if (!t) throw new HqError("NOT_FOUND", "Task not found");
    return { task: t };
  });

  app.post("/api/tasks/:id/retry", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    await retryTask(ctx, id, a.orgId, a.userId);
    return { ok: true };
  });

  /* ------------------------------ Executions ----------------------------- */
  app.get("/api/executions", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.string().optional(), agentId: z.uuid().optional(), missionId: z.uuid().optional(), before: z.iso.datetime().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
    const conds = [eq(agentExecutions.organizationId, a.orgId)];
    if (q.missionId) conds.push(eq(agentExecutions.missionId, q.missionId));
    if (q.status) conds.push(inArray(agentExecutions.status, q.status.split(",") as never[]));
    if (q.agentId) conds.push(eq(agentExecutions.agentId, q.agentId));
    if (q.before) conds.push(lt(agentExecutions.queuedAt, new Date(q.before)));
    const rows = await ctx.db
      .select({
        id: agentExecutions.id,
        agentId: agentExecutions.agentId,
        agentTitle: agents.title,
        missionId: agentExecutions.missionId,
        missionTitle: missions.title,
        taskId: agentExecutions.taskId,
        taskTitle: tasks.title,
        purpose: agentExecutions.purpose,
        status: agentExecutions.status,
        providerKey: agentExecutions.providerKey,
        model: agentExecutions.model,
        mode: agentExecutions.mode,
        queuedAt: agentExecutions.queuedAt,
        startedAt: agentExecutions.startedAt,
        finishedAt: agentExecutions.finishedAt,
        heartbeatAt: agentExecutions.heartbeatAt,
        toolCallCount: agentExecutions.toolCallCount,
        inputTokens: agentExecutions.inputTokens,
        outputTokens: agentExecutions.outputTokens,
        costUsd: agentExecutions.costUsd,
        costKind: agentExecutions.costKind,
        error: agentExecutions.error,
      })
      .from(agentExecutions)
      .innerJoin(agents, eq(agents.id, agentExecutions.agentId))
      .leftJoin(missions, eq(missions.id, agentExecutions.missionId))
      .leftJoin(tasks, eq(tasks.id, agentExecutions.taskId))
      .where(and(...conds))
      .orderBy(desc(agentExecutions.queuedAt))
      .limit(q.limit);
    return { executions: rows };
  });

  app.get("/api/executions/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [e] = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.id, id), eq(agentExecutions.organizationId, a.orgId))).limit(1);
    if (!e) throw new HqError("NOT_FOUND", "Execution not found");
    const evs = await ctx.db.select().from(executionEvents).where(eq(executionEvents.executionId, id)).orderBy(asc(executionEvents.seq)).limit(2000);
    const [agent] = await ctx.db.select({ id: agents.id, title: agents.title, name: agents.name }).from(agents).where(eq(agents.id, e.agentId)).limit(1);
    const input = e.input as { schemaKey?: string; routeReason?: string; tools?: unknown };
    return {
      // Prompts are shown only to admins; everyone sees observable actions and results.
      execution: { ...e, input: a.role === "owner" || a.role === "admin" ? e.input : { schemaKey: input.schemaKey, routeReason: input.routeReason, tools: input.tools } },
      events: evs,
      agent,
    };
  });

  app.post("/api/executions/:id/cancel", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const [e] = await ctx.db
      .update(agentExecutions)
      .set({ cancelRequestedAt: new Date() })
      .where(and(eq(agentExecutions.id, id), eq(agentExecutions.organizationId, a.orgId), inArray(agentExecutions.status, ["queued", "running", "waiting_input"])))
      .returning();
    if (!e) throw new HqError("CONFLICT", "Execution is not running");
    if (e.status === "queued" || e.status === "waiting_input") {
      await ctx.db.update(agentExecutions).set({ status: "cancelled", finishedAt: new Date(), error: { code: "CANCELLED", message: "Cancelled by founder", retryable: false } }).where(eq(agentExecutions.id, id));
      if (e.taskId) await ctx.db.update(tasks).set({ status: "ready", updatedAt: new Date() }).where(and(eq(tasks.id, e.taskId), inArray(tasks.status, ["queued", "waiting_input"])));
    }
    await ctx.signalCancel(id);
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "execution.cancel", targetType: "execution", targetId: id, ip: req.ip });
    return { ok: true };
  });

  app.get("/api/executions/:id/manual", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const [e] = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.id, id), eq(agentExecutions.organizationId, a.orgId))).limit(1);
    if (!e) throw new HqError("NOT_FOUND", "Execution not found");
    const input = e.input as { systemPrompt: string; prompt: string; schemaKey: OutputSchemaKey };
    return { systemPrompt: input.systemPrompt, prompt: input.prompt, schema: jsonSchemaFor(input.schemaKey), status: e.status };
  });

  app.post("/api/executions/:id/manual", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ result: z.string().min(2).max(500_000) }), req.body);
    await completeManualExecution(ctx, a.orgId, id, a.userId, body.result);
    return { ok: true };
  });

  /* ------------------------------- Approvals ----------------------------- */
  app.get("/api/approvals", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ status: z.string().optional() }), req.query);
    const conds = [eq(approvals.organizationId, a.orgId)];
    if (q.status) conds.push(inArray(approvals.status, q.status.split(",") as never[]));
    const rows = await ctx.db
      .select({ approval: approvals, agentTitle: agents.title, missionTitle: missions.title })
      .from(approvals)
      .leftJoin(agents, eq(agents.id, approvals.requestedByAgentId))
      .leftJoin(missions, eq(missions.id, approvals.missionId))
      .where(and(...conds))
      .orderBy(desc(approvals.createdAt))
      .limit(200);
    return { approvals: rows.map((r) => ({ ...r.approval, agentTitle: r.agentTitle, missionTitle: r.missionTitle })) };
  });

  app.post("/api/approvals/:id/decide", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ decision: z.enum(["approve", "reject", "request_changes", "defer", "revoke"]), note: z.string().trim().max(2000).optional() }), req.body);
    if (body.decision === "request_changes" && !body.note) throw new HqError("BAD_REQUEST", "Describe the changes you want");
    await decideApproval(ctx, { organizationId: a.orgId, approvalId: id, userId: a.userId, decision: body.decision, note: body.note, ip: req.ip });
    return { ok: true };
  });

  /* ------------------------------- Artifacts ----------------------------- */
  app.get("/api/artifacts", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db
      .select({ id: artifacts.id, kind: artifacts.kind, title: artifacts.title, missionId: artifacts.missionId, missionTitle: missions.title, createdAt: artifacts.createdAt, sizeBytes: artifacts.sizeBytes, agentTitle: agents.title })
      .from(artifacts)
      .leftJoin(missions, eq(missions.id, artifacts.missionId))
      .leftJoin(agents, eq(agents.id, artifacts.createdByAgentId))
      .where(eq(artifacts.organizationId, a.orgId))
      .orderBy(desc(artifacts.createdAt))
      .limit(200);
    return { artifacts: rows };
  });

  app.get("/api/artifacts/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [art] = await ctx.db.select().from(artifacts).where(and(eq(artifacts.id, id), eq(artifacts.organizationId, a.orgId))).limit(1);
    if (!art) throw new HqError("NOT_FOUND", "Artifact not found");
    return { artifact: art };
  });

  /* ------------------------------- Assistant ----------------------------- */
  app.get("/api/assistant", async (req) => {
    const a = requireOrg(req);
    const conv = await getOrCreateAssistantConversation(ctx.db, a.orgId);
    const msgs = await ctx.db.select().from(agentMessages).where(eq(agentMessages.conversationId, conv.id)).orderBy(desc(agentMessages.createdAt)).limit(100);
    const pending = await ctx.db
      .select({ id: agentExecutions.id, status: agentExecutions.status })
      .from(agentExecutions)
      .where(and(eq(agentExecutions.organizationId, a.orgId), eq(agentExecutions.purpose, "assistant"), inArray(agentExecutions.status, ["queued", "running"])));
    // Most recent assistant requests in this conversation, newest first; only the latest decides lastError.
    const recent = await ctx.db
      .select({ status: agentExecutions.status, error: agentExecutions.error, queuedAt: agentExecutions.queuedAt })
      .from(agentExecutions)
      .where(and(eq(agentExecutions.organizationId, a.orgId), eq(agentExecutions.purpose, "assistant"), sql`${agentExecutions.input}->>'assistantConversationId' = ${conv.id}`))
      .orderBy(desc(agentExecutions.queuedAt), desc(agentExecutions.id))
      .limit(1);
    const outputs = await ctx.db
      .select({ id: agentExecutions.id, output: agentExecutions.output })
      .from(agentExecutions)
      .where(inArray(agentExecutions.id, msgs.map((m) => m.executionId).filter((x): x is string => Boolean(x)).concat("00000000-0000-0000-0000-000000000000")));
    return {
      conversationId: conv.id,
      messages: msgs.reverse().map((m) => {
        const out = outputs.find((o) => o.id === m.executionId)?.output as { intent?: string; missionTitle?: string; missionObjective?: string } | undefined;
        return { ...m, proposal: out?.intent === "create_mission" ? { title: out.missionTitle, objective: out.missionObjective } : null };
      }),
      pending: pending.length > 0,
      lastError: latestAssistantError(recent),
    };
  });

  app.post("/api/assistant", async (req) => {
    const a = requireOrg(req, "member");
    const body = parse(z.object({ message: z.string().trim().min(1).max(4000) }), req.body);
    const r = await askAssistant(ctx, a.orgId, a.userId, body.message);
    if (r.error) throw new HqError("PROVIDER_UNAVAILABLE", r.error);
    return r;
  });

  /* ----------------------------- Conversations --------------------------- */
  app.get("/api/conversations", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db
      .select({ c: conversations, missionStatus: missions.status })
      .from(conversations)
      .leftJoin(missions, eq(missions.id, conversations.missionId))
      .where(eq(conversations.organizationId, a.orgId))
      .orderBy(desc(sql`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`))
      .limit(200);
    return { conversations: rows.map((r) => ({ ...r.c, missionStatus: r.missionStatus })) };
  });

  app.get("/api/conversations/:id/messages", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [c] = await ctx.db.select().from(conversations).where(and(eq(conversations.id, id), eq(conversations.organizationId, a.orgId))).limit(1);
    if (!c) throw new HqError("NOT_FOUND", "Conversation not found");
    const msgs = await ctx.db.select().from(agentMessages).where(eq(agentMessages.conversationId, id)).orderBy(asc(agentMessages.createdAt)).limit(1000);
    return { conversation: c, messages: msgs };
  });
}
