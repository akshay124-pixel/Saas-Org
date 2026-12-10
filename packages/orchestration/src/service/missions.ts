import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { buildPlanningPrompt, buildReviewPrompt, buildSystemPrompt, buildTaskPrompt, getTemplate, type ReasoningTier, type UntrustedBlock } from "@hq/agent-runtime";
import {
  agentExecutions,
  agents,
  conversations,
  departments,
  deployments,
  productIntegrations,
  products,
  missions,
  organizations,
  findOrganizationProduct,
  repositories,
  taskAssignments,
  taskDependencies,
  tasks,
  type DbOrTx,
} from "@hq/database";
import { searchKnowledge } from "@hq/knowledge";
import { DEFAULT_ORG_LIMITS, HqError, type OutputSchemaKey } from "@hq/shared";
import type { ToolGrants } from "@hq/provider-adapters";
import { doomedTasks } from "../dag";
import { canTransitionMission, TERMINAL_MISSION, TERMINAL_TASK, type MissionStatus } from "../state-machine";
import { appendAudit } from "./audit";
import { evaluateBudgetsFor } from "./budgets";
import type { HqContext } from "./context";
import { emitEvent, notify } from "./events";
import { routeFor } from "./providers";

export type Mission = typeof missions.$inferSelect;

/**
 * Monotonic dispatch number for idempotency keys. Derived from executions already created,
 * inside the mission's advisory-locked tick, so retries, resumes and provider-limit requeues
 * always get a fresh key while duplicate dispatch within one tick remains impossible.
 */
async function nextDispatchNo(tx: DbOrTx, by: { taskId?: string; missionId?: string; purpose?: string }): Promise<number> {
  const q = by.taskId
    ? sql`select count(*)::int as n from agent_executions where task_id = ${by.taskId}`
    : sql`select count(*)::int as n from agent_executions where mission_id = ${by.missionId!} and purpose = ${by.purpose!}`;
  return (await countOf(tx, q)) + 1;
}

/** Runs a `select count(*)::int as n` query and returns n. */
export async function countOf(tx: DbOrTx, query: ReturnType<typeof sql>): Promise<number> {
  const rows = (await tx.execute(query)) as unknown as { n: number }[];
  return Number(rows[0]?.n ?? 0);
}
export type Task = typeof tasks.$inferSelect;
export type Agent = typeof agents.$inferSelect;

/* ------------------------------------------------------------------ */
/* Creation & transitions                                              */
/* ------------------------------------------------------------------ */

export async function createMission(
  ctx: HqContext,
  input: { organizationId: string; objective: string; title?: string; productId?: string | null; createdByUserId?: string | null; source?: string; budgetUsd?: number | null; priority?: number },
): Promise<Mission> {
  const mission = await ctx.db.transaction(async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, input.organizationId)).limit(1);
    if (!org) throw new Error("Organization not found");
    // undefined = resolve from the text; null = the founder explicitly chose organization-wide.
    const productId = input.productId === undefined
      ? await resolveMissionProduct(tx, input.organizationId, `${input.title ?? ""}\n${input.objective}`)
      : input.productId;
    if (productId && !await findOrganizationProduct(tx, input.organizationId, productId)) {
      throw new HqError("BAD_REQUEST", "Product not found");
    }
    const [m] = await tx
      .insert(missions)
      .values({
        organizationId: input.organizationId,
        objective: input.objective.trim(),
        title: input.title?.trim() || input.objective.trim().slice(0, 80),
        productId,
        createdByUserId: input.createdByUserId ?? null,
        source: input.source ?? "founder",
        budgetUsd: input.budgetUsd != null ? String(input.budgetUsd) : null,
        priority: input.priority ?? 2,
        maxDelegationDepth: org.settings.maxDelegationDepth ?? DEFAULT_ORG_LIMITS.maxDelegationDepth,
      })
      .returning();
    await tx.insert(conversations).values({ organizationId: input.organizationId, kind: "mission", title: m!.title, missionId: m!.id });
    await appendAudit(tx, {
      organizationId: input.organizationId,
      actorType: input.createdByUserId ? "user" : "system",
      actorId: input.createdByUserId ?? null,
      action: "mission.create",
      targetType: "mission",
      targetId: m!.id,
      metadata: { objective: input.objective.slice(0, 500), source: input.source ?? "founder" },
    });
    await emitEvent(ctx, tx, { organizationId: input.organizationId, type: "mission.created", summary: `Mission created: ${m!.title}`, subjectType: "mission", subjectId: m!.id });
    return m!;
  });
  await ctx.queues.enqueueTick(mission.id);
  return mission;
}

export async function setMissionStatus(ctx: HqContext, tx: DbOrTx, m: Mission, to: MissionStatus, extra: Partial<typeof missions.$inferInsert> = {}, reason?: string): Promise<Mission> {
  const from = m.status as MissionStatus;
  if (from === to) return m;
  if (!canTransitionMission(from, to)) throw new Error(`Invalid mission transition ${from} → ${to}`);
  const now = new Date();
  const [updated] = await tx
    .update(missions)
    .set({
      ...extra,
      status: to,
      version: m.version + 1,
      updatedAt: now,
      startedAt: to === "EXECUTING" && !m.startedAt ? now : (extra.startedAt ?? m.startedAt),
      completedAt: TERMINAL_MISSION.has(to) ? now : null,
    })
    .where(and(eq(missions.id, m.id), eq(missions.version, m.version)))
    .returning();
  if (!updated) throw new Error("Mission was modified concurrently; retry");
  await emitEvent(ctx, tx, {
    organizationId: m.organizationId,
    type: "mission.status",
    summary: `${m.title}: ${from} → ${to}${reason ? ` (${reason})` : ""}`,
    subjectType: "mission",
    subjectId: m.id,
    payload: { from, to, reason },
  });
  return updated;
}

/* ------------------------------------------------------------------ */
/* Tick: the deterministic driver of the mission state machine         */
/* ------------------------------------------------------------------ */

export async function tickMission(ctx: HqContext, missionId: string): Promise<void> {
  const toEnqueue: string[] = [];
  let retickInMs: number | null = null;

  await ctx.db.transaction(async (tx) => {
    const lockRows = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${missionId})) as locked`)) as unknown as { locked: boolean }[];
    if (!lockRows[0]?.locked) {
      retickInMs = 1_000;
      return;
    }
    let [m] = await tx.select().from(missions).where(eq(missions.id, missionId)).limit(1);
    if (!m) return;
    if (!m.productId) {
      // Older launch paths sometimes omitted the FK. Use only explicit same-tenant
      // evidence: the saved launch ID or the structured product prefix.
      const label = /^\[Product: ([^\]]+)\]/i.exec(m.objective)?.[1] ?? null;
      const candidates = await tx.select({ id: products.id }).from(products).where(and(eq(products.organizationId, m.organizationId),
        sql`(${products.name} = ${label} or exists (select 1 from jsonb_each(${products.onboarding}) s
          where s.key like 'mission_%' and s.value->>'detail' = ${m.id}))`)).limit(2);
      if (candidates.length === 1) {
        const [linked] = await tx.update(missions).set({ productId: candidates[0]!.id }).where(and(eq(missions.id, m.id), isNull(missions.productId))).returning();
        if (linked) m = linked;
      }
    }
    const status = m.status as MissionStatus;
    if (TERMINAL_MISSION.has(status) || status === "PAUSED" || status === "AWAITING_APPROVAL" || status === "AWAITING_RELEASE_APPROVAL") return;

    const [org] = await tx.select().from(organizations).where(eq(organizations.id, m.organizationId)).limit(1);
    if (!org || org.killSwitchEngaged) return;

    if (status === "BLOCKED") {
      if (m.resumeStatus === "EXECUTING" && m.error?.startsWith("Waiting for ")) {
        const due = await countOf(tx, sql`select count(*)::int as n from tasks where mission_id = ${m.id} and status = 'ready' and (next_attempt_at is null or next_attempt_at <= now())`);
        if (!due) return;
        m = await setMissionStatus(ctx, tx, m, "EXECUTING", { resumeStatus: null, error: null });
      } else if (m.productId && m.error?.endsWith("task(s) failed or blocked")) {
        const product = await productContext(tx, m.organizationId, m.productId);
        if (!product || !await readableSnapshot(ctx, product)) return;
        // Older executions could silently lose the requested read grant. Retry
        // only recorded access blockers once, leaving completed work intact.
        const revived = await tx.execute(sql`
          update tasks t set status = 'ready', last_error = null, next_attempt_at = null,
            input = t.input || '{"retriedSourceAccess":true}'::jsonb, updated_at = now()
          where t.mission_id = ${m.id} and t.status = 'blocked' and not (t.input ? 'retriedSourceAccess')
            and t.last_error ~* '(repository|source code|checkout|workspace)'
            and t.last_error ~* '(access|permission|unavailable|missing|read)'
            and exists (select 1 from agents a where a.id = t.assigned_agent_id and a.organization_id = ${m.organizationId} and a.tool_allowlist ? 'repo.read')
            and not exists (select 1 from agent_executions e where e.task_id = t.id and e.status in ('queued','running','waiting_input'))
            and (select e.input->>'resourceProtocol' is null from agent_executions e where e.task_id = t.id order by e.queued_at desc limit 1)
          returning t.id`) as unknown as { id: string }[];
        if (!revived.length) return;
        await tx.update(tasks).set({ status: "pending", lastError: null }).where(and(eq(tasks.missionId, m.id), eq(tasks.status, "blocked"), eq(tasks.lastError, "A dependency failed or was cancelled")));
        m = await setMissionStatus(ctx, tx, m, "EXECUTING", { error: null }, "repository access restored");
      } else return;
    }
    if (status === "DRAFT" || status === "RETRYING") {
      m = await setMissionStatus(ctx, tx, m, "PLANNING");
    }
    if (m.status === "PLANNING") {
      if (!m.plan || !(m.plan as { tasks?: unknown }).tasks) {
        const r = await ensurePlanningExecution(ctx, tx, m);
        if (r.executionId) toEnqueue.push(r.executionId);
        if (r.retryInMs) retickInMs = r.retryInMs;
      }
      return;
    }
    if (m.status === "APPROVED") m = await setMissionStatus(ctx, tx, m, "EXECUTING");
    if (m.status === "EXECUTING") {
      const r = await advanceExecution(ctx, tx, m, org);
      toEnqueue.push(...r.enqueue);
      retickInMs = r.retickInMs;
      return;
    }
    if (m.status === "REVIEWING") {
      const r = await ensureReviewExecution(ctx, tx, m);
      if (r.executionId) toEnqueue.push(r.executionId);
      if (r.retryInMs) retickInMs = r.retryInMs;
    }
  });

  // Enqueue only after commit so workers never see uncommitted rows.
  for (const id of toEnqueue) await ctx.queues.enqueueExecution(id);
  if (retickInMs !== null) await ctx.queues.enqueueTick(missionId, retickInMs);
}

async function activeExecution(tx: DbOrTx, missionId: string, purpose: string) {
  const [e] = await tx
    .select()
    .from(agentExecutions)
    .where(and(eq(agentExecutions.missionId, missionId), eq(agentExecutions.purpose, purpose), inArray(agentExecutions.status, ["queued", "running", "waiting_input"])))
    .limit(1);
  return e ?? null;
}

async function findAgentByTemplate(tx: DbOrTx, orgId: string, templateKey: string): Promise<Agent | null> {
  const [a] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.organizationId, orgId), eq(agents.templateKey, templateKey), eq(agents.status, "available")))
    .orderBy(agents.createdAt)
    .limit(1);
  return a ?? null;
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

async function ensurePlanningExecution(ctx: HqContext, tx: DbOrTx, m: Mission): Promise<{ executionId?: string; retryInMs?: number }> {
  if (await activeExecution(tx, m.id, "planning")) return {};
  const planMeta = (m.plan ?? {}) as { planningAttempts?: number; revisionNote?: string };
  const attempts = planMeta.planningAttempts ?? 0;
  if (attempts >= 3) {
    await setMissionStatus(ctx, tx, m, "FAILED", { error: "Planning failed after 3 attempts" }, "planning failed");
    await notify(ctx, tx, { organizationId: m.organizationId, kind: "mission.failed", title: `Mission failed to plan: ${m.title}`, link: `/missions/${m.id}`, severity: "high" });
    return {};
  }
  const cos = await findAgentByTemplate(tx, m.organizationId, "chief-of-staff");
  if (!cos) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "No available Chief of Staff agent to plan the mission" }, "no planner");
    return {};
  }
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, m.organizationId)).limit(1);
  const roster = await tx
    .select({ key: agents.templateKey, title: agents.title, status: agents.status, dept: departments.name })
    .from(agents)
    .leftJoin(departments, eq(departments.id, agents.departmentId))
    .where(eq(agents.organizationId, m.organizationId));
  const product = await productContext(tx, m.organizationId, m.productId);
  if (m.productId && (!product || !await departmentCanAccess(tx, cos, product.product))) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "Product unavailable to the planning department" });
    return {};
  }
  const knowledge = cos.toolAllowlist.includes("knowledge.read") ? await knowledgeBlocks(tx, m, m.objective) : [];
  const prompt = buildPlanningPrompt({
    objective: m.objective,
    roster: dedupeRoster(roster).map((r) => ({
      key: r.key,
      title: r.title,
      department: r.dept ?? "",
      capabilities: getTemplate(r.key)?.capabilities ?? [],
      available: r.status === "available",
    })),
    product: product?.ctx ?? null,
    knowledge,
    maxTasks: org?.settings.maxTasksPerMission ?? DEFAULT_ORG_LIMITS.maxTasksPerMission,
    revisionNote: planMeta.revisionNote ?? null,
  });
  return createExecution(ctx, tx, {
    mission: m,
    agent: cos,
    purpose: "planning",
    idempotencyKey: `${m.id}:planning:${await nextDispatchNo(tx, { missionId: m.id, purpose: "planning" })}`,
    schemaKey: "mission_plan",
    prompt,
    tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
    tier: "strong",
    taskId: null,
    attempt: attempts + 1,
  });
}

function dedupeRoster<T extends { key: string; status: string }>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const r of rows) {
    const prev = byKey.get(r.key);
    if (!prev || (prev.status !== "available" && r.status === "available")) byKey.set(r.key, r);
  }
  return [...byKey.values()];
}

/* ------------------------------------------------------------------ */
/* Execution phase                                                     */
/* ------------------------------------------------------------------ */

async function advanceExecution(ctx: HqContext, tx: DbOrTx, m: Mission, org: typeof organizations.$inferSelect): Promise<{ enqueue: string[]; retickInMs: number | null }> {
  const enqueue: string[] = [];
  let retickInMs: number | null = null;
  const now = new Date();

  const ts = await tx.select().from(tasks).where(eq(tasks.missionId, m.id));
  const deps = ts.length ? await tx.select().from(taskDependencies).where(inArray(taskDependencies.taskId, ts.map((t) => t.id))) : [];
  const depsOf = (id: string) => deps.filter((d) => d.taskId === id).map((d) => d.dependsOnTaskId);
  const lite = () => ts.map((t) => ({ id: t.id, status: t.status, dependsOn: depsOf(t.id) }));

  // Pending tasks whose dependencies failed can never run.
  for (const id of doomedTasks(lite())) {
    await tx.update(tasks).set({ status: "blocked", lastError: "A dependency failed or was cancelled", updatedAt: now }).where(eq(tasks.id, id));
    const t = ts.find((x) => x.id === id)!;
    t.status = "blocked";
  }
  // Promote pending → ready when dependencies are complete.
  const status = new Map(ts.map((t) => [t.id, t.status]));
  for (const t of ts) {
    if (t.status === "pending" && depsOf(t.id).every((d) => status.get(d) === "completed" || status.get(d) === "skipped")) {
      await tx.update(tasks).set({ status: "ready", updatedAt: now }).where(eq(tasks.id, t.id));
      t.status = "ready";
    }
  }

  // Dispatch ready tasks within org-wide parallelism.
  const maxParallel = org.settings.maxParallelExecutions ?? DEFAULT_ORG_LIMITS.maxParallelExecutions;
  const inFlight = await countOf(tx, sql`select count(*)::int as n from agent_executions where organization_id = ${m.organizationId} and status in ('queued','running')`);
  let capacity = Math.max(0, maxParallel - inFlight);
  const ready = ts.filter((t) => t.status === "ready").sort((a, b) => a.priority - b.priority || a.createdAt.getTime() - b.createdAt.getTime());
  for (const t of ready) {
    if (t.nextAttemptAt && t.nextAttemptAt > now) {
      const wait = t.nextAttemptAt.getTime() - now.getTime();
      retickInMs = retickInMs === null ? wait : Math.min(retickInMs, wait);
      continue;
    }
    if (capacity <= 0) {
      retickInMs = retickInMs ?? 15_000;
      break;
    }
    const r = await dispatchTask(ctx, tx, m, t, depsOf(t.id), ts);
    if (r.executionId) {
      enqueue.push(r.executionId);
      capacity--;
    }
    if (r.blockedMission) return { enqueue, retickInMs: null };
    if (r.retryInMs) retickInMs = retickInMs === null ? r.retryInMs : Math.min(retickInMs, r.retryInMs);
  }

  // Resource waits have no running execution. Persist the reason and let the
  // scheduler recheck when the earliest backoff expires.
  const waiting = await tx.select({ status: tasks.status, reason: tasks.lastError }).from(tasks).where(eq(tasks.missionId, m.id));
  const runnable = waiting.filter((t) => !["pending", "completed", "skipped", "blocked", "failed", "cancelled"].includes(t.status));
  if (runnable.length && runnable.every((t) => t.status === "ready" && t.reason?.startsWith("Waiting for "))) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { resumeStatus: "EXECUTING", error: runnable[0]!.reason });
    return { enqueue, retickInMs };
  }

  // Phase completion.
  const fresh = await tx.select({ id: tasks.id, status: tasks.status, title: tasks.title, lastError: tasks.lastError }).from(tasks).where(eq(tasks.missionId, m.id));
  const active = fresh.filter((t) => ["pending", "ready", "queued", "running", "waiting_input", "waiting_approval"].includes(t.status));
  if (active.length === 0 && fresh.length > 0) {
    const stuck = fresh.filter((t) => t.status === "failed" || t.status === "blocked");
    if (stuck.length) {
      await setMissionStatus(ctx, tx, m, "BLOCKED", { error: `${stuck.length} task(s) failed or blocked` }, "tasks failed or blocked");
      await notify(ctx, tx, {
        organizationId: m.organizationId,
        kind: "mission.blocked",
        title: `Mission blocked: ${m.title}`,
        body: stuck.map((t) => `• ${t.title}: ${t.lastError ?? t.status}`).join("\n").slice(0, 1000),
        link: `/missions/${m.id}`,
        severity: "high",
      });
    } else {
      const next = await setMissionStatus(ctx, tx, m, "REVIEWING");
      const r = await ensureReviewExecution(ctx, tx, next);
      if (r.executionId) enqueue.push(r.executionId);
      if (r.retryInMs) retickInMs = r.retryInMs;
    }
  }
  return { enqueue, retickInMs };
}

async function dispatchTask(
  ctx: HqContext,
  tx: DbOrTx,
  m: Mission,
  t: Task,
  depIds: string[],
  allTasks: Task[],
): Promise<{ executionId?: string; retryInMs?: number; blockedMission?: boolean }> {
  if (t.depth > m.maxDelegationDepth) {
    await tx.update(tasks).set({ status: "blocked", lastError: `Delegation depth ${t.depth} exceeds limit ${m.maxDelegationDepth}`, updatedAt: new Date() }).where(eq(tasks.id, t.id));
    return {};
  }
  let agent: Agent | null = null;
  if (t.assignedAgentId) {
    const [a] = await tx.select().from(agents).where(and(eq(agents.id, t.assignedAgentId), eq(agents.organizationId, m.organizationId))).limit(1);
    agent = a && a.status === "available" ? a : null;
  }
  if (!agent && t.requiredRole) agent = await findAgentByTemplate(tx, m.organizationId, t.requiredRole);
  if (!agent) {
    await tx.update(tasks).set({ status: "blocked", lastError: `No available agent for role "${t.requiredRole}"`, updatedAt: new Date() }).where(eq(tasks.id, t.id));
    return {};
  }
  if (t.assignedAgentId !== agent.id) {
    await tx.update(tasks).set({ assignedAgentId: agent.id }).where(eq(tasks.id, t.id));
    await tx.insert(taskAssignments).values({ taskId: t.id, agentId: agent.id, reason: "role match" });
  }
  // Per-agent concurrency.
  const agentBusy = await countOf(tx, sql`select count(*)::int as n from agent_executions where agent_id = ${agent.id} and status in ('queued','running')`);
  if (agentBusy >= agent.maxConcurrent) return { retryInMs: 10_000 };

  // Budget gate (billed spend only; subscription executions estimate 0).
  const budget = await evaluateBudgetsFor(tx, { organizationId: m.organizationId, missionId: m.id, agentId: agent.id, estimatedCostUsd: 0 });
  if (!budget.allowed) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "Budget limit reached" }, "budget exceeded");
    await notify(ctx, tx, { organizationId: m.organizationId, kind: "budget.exceeded", title: `Budget limit reached — ${m.title} paused`, link: `/finance`, severity: "high" });
    return { blockedMission: true };
  }

  const product = await productContext(tx, m.organizationId, m.productId);
  if (m.productId && (!product || !await departmentCanAccess(tx, agent, product.product))) {
    await tx.update(tasks).set({ status: "blocked", lastError: "Product unavailable to the assigned department", updatedAt: new Date() }).where(eq(tasks.id, t.id));
    return {};
  }
  const upstream: UntrustedBlock[] = allTasks
    .filter((x) => depIds.includes(x.id) && x.status === "completed")
    .map((x) => ({
      label: x.title,
      source: `task:${x.planKey}`,
      content: summarizeOutput(x.output),
    }));
  const knowledge = agent.toolAllowlist.includes("knowledge.read") ? await knowledgeBlocks(tx, m, `${t.title} ${t.description}`.slice(0, 300)) : [];
  let vercelSnapshot: string | undefined;
  if (product && agent.toolAllowlist.includes("integration.read")) {
    const vercel = product.integrations.find((i) => i.kind === "vercel" && i.status === "connected");
    if (vercel) {
      const recent = await tx.select({ id: deployments.externalId, state: deployments.state, target: deployments.environment, url: deployments.url, commit: deployments.commitSha, syncedAt: deployments.syncedAt }).from(deployments)
        .where(and(eq(deployments.organizationId, m.organizationId), eq(deployments.productId, product.product.id), eq(deployments.provider, "vercel"))).orderBy(desc(deployments.createdAtProvider)).limit(5);
      vercelSnapshot = JSON.stringify({ projectId: vercel.config.projectId, project: vercel.config.projectName, framework: vercel.config.framework, deployments: recent, build: vercel.healthDetail?.build });
      knowledge.push({ label: "Vercel deployment snapshot", source: `vercel:${vercel.config.projectId}`, content: vercelSnapshot });
    }
  }
  const tools = toolGrantsFor(t, agent, product);
  if (agent.toolAllowlist.includes("repo.read") && product?.integrations.some((i) => i.kind === "github") && (!product.localPath || await readableSnapshot(ctx, product) !== product.localPath)) {
    await deferTask(tx, t.id, "Waiting for a readable repository snapshot on the worker");
    return { retryInMs: 60_000 };
  }
  if (tools.webAccess && agent.toolAllowlist.includes("knowledge.read")) {
    const cached = await tx.execute(sql`
      select id, left(content, 8000) as content from knowledge_documents
      where organization_id = ${m.organizationId} and product_id is not distinct from ${m.productId}::uuid
        and category = 'web-research' and metadata->>'query' = ${researchQuery(t)}
        and status = 'active' and min_role in ('viewer','member') and expires_at > now()
      order by created_at desc limit 1`) as unknown as { id: string; content: string }[];
    if (cached[0]) {
      tools.webAccess = false;
      knowledge.push({ label: "Cached web research with sources", source: `knowledge:${cached[0].id}`, content: cached[0].content });
    }
  }
  const prompt = buildTaskPrompt({
    missionTitle: m.title,
    missionObjective: m.objective,
    task: { title: t.title, description: t.description, kind: t.kind, acceptanceCriteria: t.acceptanceCriteria },
    product: product?.ctx ?? null,
    workspaceNote: tools.workspaceRead && product?.localPath ? `The repository tools provide a read-only checkout of ${product.ctx.repository}. Cite files as path:line.` : null,
    reviewFeedback: (t.input as { reviewFeedback?: string }).reviewFeedback ?? null,
    upstream,
    knowledge,
  });
  const attempt = t.attempt + 1;
  const r = await createExecution(ctx, tx, {
    mission: m,
    agent,
    purpose: "task",
    idempotencyKey: `${t.id}:task:${await nextDispatchNo(tx, { taskId: t.id })}`,
    schemaKey: "task_result",
    prompt,
    tools,
    tier: (agent.reasoningTier as ReasoningTier) ?? "standard",
    taskId: t.id,
    attempt,
    cwd: tools.workspaceRead ? (product?.localPath ?? null) : null,
    extraInput: {
      vercelSnapshot,
      resourceProtocol: 1,
      ...(tools.workspaceRead && product?.repo ? { repositoryId: product.repo.id, baseCommit: product.repo.analysis?.commit } : {}),
      resources: { productId: m.productId, memory: knowledge.filter((block) => !block.source.startsWith("vercel:")).length, vercel: knowledge.some((block) => block.source.startsWith("vercel:")), web: tools.webAccess, commit: tools.workspaceRead ? product?.repo?.analysis?.commit : null },
    },
  });
  if (r.executionId) {
    await tx.update(tasks).set({ status: "queued", lastError: null, attempt, updatedAt: new Date(), startedAt: t.startedAt ?? new Date() }).where(eq(tasks.id, t.id));
  }
  if (r.retryInMs && !r.executionId) await deferTask(tx, t.id, "Waiting for an eligible provider with the required resource access", r.retryInMs);
  return r;
}

async function deferTask(tx: DbOrTx, taskId: string, reason: string, delay = 60_000) {
  await tx.update(tasks).set({ lastError: reason, nextAttemptAt: new Date(Date.now() + delay), updatedAt: new Date() }).where(eq(tasks.id, taskId));
}

export async function departmentCanAccess(tx: DbOrTx, agent: Agent, product: typeof products.$inferSelect) {
  if (agent.organizationId !== product.organizationId) return false;
  if (!product.assignedDepartmentKeys.length) return true;
  if (!agent.departmentId) return false;
  const [department] = await tx.select({ key: departments.key }).from(departments).where(and(eq(departments.id, agent.departmentId), eq(departments.organizationId, product.organizationId))).limit(1);
  return Boolean(department && product.assignedDepartmentKeys.includes(department.key));
}

export async function readableSnapshot(ctx: HqContext, product: NonNullable<Awaited<ReturnType<typeof productContext>>>, pinnedCommit = product.repo?.analysis?.commit) {
  if (!product.repo || typeof pinnedCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pinnedCommit)) return null;
  const snapshot = path.resolve(ctx.config.workspacesDir, "snapshots", product.repo.id, pinnedCommit);
  try {
    if (await realpath(snapshot) !== snapshot) return null;
    await access(path.join(snapshot, ".git", "HEAD"));
    return snapshot;
  } catch {
    return null;
  }
}

export function summarizeOutput(output: unknown, max = 12_000): string {
  if (!output || typeof output !== "object") return "(no output)";
  const o = output as { summary?: string; deliverable?: string; findings?: unknown[]; recommendations?: unknown[]; sources?: unknown[] };
  const parts = [`Summary: ${o.summary ?? ""}`, o.deliverable ?? ""];
  if (o.sources?.length) parts.push(`Sources: ${JSON.stringify(o.sources).slice(0, 2000)}`);
  const s = parts.join("\n\n");
  return s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s;
}

export function researchQuery(task: Pick<Task, "title" | "description" | "acceptanceCriteria">) {
  return [task.title, task.description, ...task.acceptanceCriteria].join(" ").toLowerCase().replace(/\s+/g, " ").trim();
}

function toolGrantsFor(t: Task, agent: Agent, product: Awaited<ReturnType<typeof productContext>>): ToolGrants {
  const allowed = new Set(agent.toolAllowlist);
  const canWeb = allowed.has("web.read") || allowed.has("research.web");
  const canRepo = allowed.has("repo.read") && Boolean(product?.localPath);
  return {
    workspaceRead: canRepo,
    // Writing requires the isolated worktree flow (engineering workflow); never for analysis.
    workspaceWrite: false,
    runCommands: [],
    webAccess: canWeb && t.kind === "research" && (!canRepo || /\b(competitor|market|industry|external|public web|pricing benchmark)\b/i.test(`${t.title} ${t.description}`)),
  };
}

/* ------------------------------------------------------------------ */
/* Review                                                              */
/* ------------------------------------------------------------------ */

async function ensureReviewExecution(ctx: HqContext, tx: DbOrTx, m: Mission): Promise<{ executionId?: string; retryInMs?: number }> {
  if (await activeExecution(tx, m.id, "review")) return {};
  const plan = (m.plan ?? {}) as { finalDeliverable?: string; reviewRound?: number; reviewAttempts?: number };
  const round = (plan.reviewRound ?? 0) + 1;
  const reviewAttempts = plan.reviewAttempts ?? 0;
  if (reviewAttempts >= 3) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "Review failed after 3 attempts" }, "review failed");
    return {};
  }
  const reviewer = (await findAgentByTemplate(tx, m.organizationId, "chief-of-staff")) ?? (await findAgentByTemplate(tx, m.organizationId, "cto"));
  if (!reviewer) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "No reviewer agent available" }, "no reviewer");
    return {};
  }
  const product = await productContext(tx, m.organizationId, m.productId);
  if (m.productId && (!product || !await departmentCanAccess(tx, reviewer, product.product))) {
    await setMissionStatus(ctx, tx, m, "BLOCKED", { error: "Product unavailable to the review department" });
    return {};
  }
  const ts = await tx.select().from(tasks).where(eq(tasks.missionId, m.id)).orderBy(tasks.createdAt);
  const agentRows = await tx.select({ id: agents.id, title: agents.title }).from(agents).where(eq(agents.organizationId, m.organizationId));
  const prompt = buildReviewPrompt({
    missionTitle: m.title,
    objective: m.objective,
    finalDeliverable: plan.finalDeliverable ?? "A consolidated report",
    round,
    maxRounds: DEFAULT_ORG_LIMITS.maxReviewRounds,
    results: ts.map((t) => ({
      key: t.planKey,
      title: t.title,
      role: agentRows.find((a) => a.id === t.assignedAgentId)?.title ?? t.requiredRole ?? "",
      status: t.status,
      acceptanceCriteria: t.acceptanceCriteria,
      output: summarizeOutput(t.output, 8_000),
    })),
  });
  return createExecution(ctx, tx, {
    mission: m,
    agent: reviewer,
    purpose: "review",
    idempotencyKey: `${m.id}:review:${await nextDispatchNo(tx, { missionId: m.id, purpose: "review" })}`,
    schemaKey: "mission_review",
    prompt,
    tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
    tier: "strong",
    taskId: null,
    attempt: reviewAttempts + 1,
  });
}

/* ------------------------------------------------------------------ */
/* Execution creation                                                  */
/* ------------------------------------------------------------------ */

export interface CreateExecutionInput {
  mission: Mission | null;
  organizationId?: string;
  agent: Agent;
  purpose: "planning" | "task" | "review" | "assistant";
  idempotencyKey: string;
  schemaKey: OutputSchemaKey;
  prompt: string;
  tools: ToolGrants;
  tier: ReasoningTier;
  taskId: string | null;
  attempt: number;
  cwd?: string | null;
  extraInput?: Record<string, unknown>;
}

export async function createExecution(ctx: HqContext, tx: DbOrTx, i: CreateExecutionInput): Promise<{ executionId?: string; retryInMs?: number }> {
  const orgId = i.mission?.organizationId ?? i.organizationId!;
  const existing = await tx.select({ id: agentExecutions.id, status: agentExecutions.status }).from(agentExecutions).where(eq(agentExecutions.idempotencyKey, i.idempotencyKey)).limit(1);
  if (existing[0]) return ["queued", "running"].includes(existing[0].status) ? {} : {};

  const route = await routeFor(ctx, tx, orgId, {
    tier: i.tier,
    needs: { workspaceRead: i.tools.workspaceRead, workspaceWrite: i.tools.workspaceWrite, webAccess: i.tools.webAccess },
    pinnedProviderId: i.agent.providerConfigId,
    pinnedModel: i.agent.model,
  });
  if (!route.ok) {
    if (i.mission) {
      await emitEvent(ctx, tx, { organizationId: orgId, type: "execution.unroutable", summary: `Waiting for an execution provider: ${route.reason}`, subjectType: "mission", subjectId: i.mission.id });
      await notifyOnce(ctx, tx, orgId, "provider.unavailable", `Work is waiting for an AI provider`, route.reason);
    }
    return { retryInMs: 5 * 60_000 };
  }

  const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
  const [dept] = i.agent.departmentId ? await tx.select({ name: departments.name }).from(departments).where(eq(departments.id, i.agent.departmentId)).limit(1) : [];
  const systemPrompt = buildSystemPrompt(
    {
      name: org!.name,
      mission: org!.mission,
      vision: org!.vision,
      goals: org!.goals,
      timezone: org!.timezone,
      today: new Intl.DateTimeFormat("en-CA", { timeZone: org!.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
    },
    {
      name: i.agent.name,
      title: i.agent.title,
      department: dept?.name ?? "",
      instructions: i.agent.instructions,
      autonomyLevel: i.agent.autonomyLevel,
      allowedActions: i.agent.toolAllowlist,
      workingMemory: i.agent.workingMemory,
    },
  );
  const timeoutSec = org!.settings.executionTimeoutSec ?? DEFAULT_ORG_LIMITS.executionTimeoutSec;
  const tools: ToolGrants = {
    ...i.tools,
    // Degrade grants the chosen provider cannot honour; the agent is told what it has.
    workspaceRead: i.tools.workspaceRead && (ctx.providers.get(route.providerKey)?.capabilities.workspaceRead ?? false),
    webAccess: i.tools.webAccess && (ctx.providers.get(route.providerKey)?.capabilities.webAccess ?? false),
  };
  const accessNote = `\n\n## Your access in this execution\n- Repository/workspace read: ${tools.workspaceRead ? "yes" : "no"}\n- Web (search + GET public pages): ${tools.webAccess ? "yes" : "no"}\n- File writes: no. ${tools.workspaceRead ? "Use the authorized list_files and read_file tools to inspect tracked files and cite numbered lines. Use local repository tools for source questions." : "No repository access."}\nIf the task needs access you do not have, report it as a blocker instead of guessing.`;

  const [row] = await tx
    .insert(agentExecutions)
    .values({
      organizationId: orgId,
      agentId: i.agent.id,
      missionId: i.mission?.id ?? null,
      taskId: i.taskId,
      purpose: i.purpose,
      idempotencyKey: i.idempotencyKey,
      providerKey: route.providerKey,
      model: route.model,
      mode: route.mode,
      status: "queued",
      attempt: i.attempt,
      timeoutSec,
      workspacePath: tools.workspaceRead ? (i.cwd ?? null) : null,
      input: {
        providerConfigId: route.providerId,
        routeReason: route.reason,
        schemaKey: i.schemaKey,
        systemPrompt,
        prompt: i.prompt + accessNote,
        tools,
        ...i.extraInput,
      },
    })
    .returning({ id: agentExecutions.id });
  await tx.update(agents).set({ runtimeState: "queued", updatedAt: new Date() }).where(and(eq(agents.id, i.agent.id), eq(agents.runtimeState, "idle")));
  await emitEvent(ctx, tx, {
    organizationId: orgId,
    type: "execution.queued",
    summary: `${i.agent.title} queued for ${i.purpose}${i.mission ? ` · ${i.mission.title}` : ""} via ${route.providerKey}`,
    subjectType: "execution",
    subjectId: row!.id,
    actorType: "agent",
    actorId: i.agent.id,
    payload: { missionId: i.mission?.id, taskId: i.taskId, provider: route.providerKey, mode: route.mode },
  });
  return { executionId: row!.id };
}

async function notifyOnce(ctx: HqContext, tx: DbOrTx, orgId: string, kind: string, title: string, body: string) {
  const recent = (await tx.execute(
    sql`select 1 from notifications where organization_id = ${orgId} and kind = ${kind} and created_at > now() - interval '1 hour' limit 1`,
  )) as unknown as unknown[];
  if (recent.length) return;
  await notify(ctx, tx, { organizationId: orgId, kind, title, body, link: "/settings/providers", severity: "medium" });
}

/* ------------------------------------------------------------------ */
/* Context helpers                                                     */
/* ------------------------------------------------------------------ */

const PRODUCT_WORK = /\b(repo(sitory)?|source(\s+code)?|codebase|github|vercel|deploy(s|ed|ment|ments)?|build(\s+logs?)?|commits?|ci\/cd|pipeline|pull requests?|branch(es)?|production|staging|releases?|rollback|live\s+(site|url|app)|frontend|backend|bugs?)\b/i;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Resolve which registered product a new mission concerns, using only same-tenant data.
 * Returns null for organization-wide work; throws PRODUCT_REQUIRED when product work is ambiguous,
 * so a product-specific mission is never created without its product.
 */
export async function resolveMissionProduct(tx: DbOrTx, organizationId: string, text: string): Promise<string | null> {
  const rows = await tx.select({ id: products.id, name: products.name, slug: products.slug, liveUrl: products.liveUrl }).from(products).where(eq(products.organizationId, organizationId));
  if (!rows.length) return null;
  const label = /^\[Product: ([^\]]+)\]/im.exec(text)?.[1]?.trim();
  if (label) {
    const exact = rows.filter((p) => p.name === label);
    if (exact.length !== 1) throw productRequired(rows, "Select the product for this mission");
    return exact[0]!.id;
  }
  const links = await tx.select({ productId: productIntegrations.productId, kind: productIntegrations.kind, config: productIntegrations.config }).from(productIntegrations)
    .where(and(eq(productIntegrations.organizationId, organizationId), inArray(productIntegrations.kind, ["github", "vercel"])));
  const matched = rows.filter((p) => {
    const aliases = [p.name, p.slug];
    try { if (p.liveUrl) aliases.push(new URL(p.liveUrl).hostname.replace(/^www\./, "")); } catch { /* invalid stored URL: ignore */ }
    for (const l of links.filter((x) => x.productId === p.id)) {
      const repo = l.kind === "github" ? String(l.config.repository ?? "") : "";
      aliases.push(repo, repo.split("/")[1] ?? "", l.kind === "vercel" ? String(l.config.projectName ?? "") : "");
    }
    return aliases.some((a) => a && a.length >= 3 && new RegExp(`(^|[^\\w.-])${escapeRe(a)}($|[^\\w-])`, "i").test(text));
  });
  if (matched.length === 1) return matched[0]!.id;
  if (matched.length > 1) throw productRequired(matched, "This mission mentions several products. Select one.");
  if (!PRODUCT_WORK.test(text)) return null;
  if (rows.length === 1) return rows[0]!.id;
  throw productRequired(rows, "This mission concerns a product. Select which one.");
}

function productRequired(candidates: { id: string; name: string }[], message: string) {
  return new HqError("BAD_REQUEST", message, { reason: "PRODUCT_REQUIRED", candidates: candidates.map(({ id, name }) => ({ id, name })) });
}

export async function productContext(tx: DbOrTx, organizationId: string, productId: string | null) {
  if (!productId) return null;
  const p = await findOrganizationProduct(tx, organizationId, productId);
  if (!p) return null;
  const integrations = await tx.select().from(productIntegrations).where(and(eq(productIntegrations.organizationId, organizationId), eq(productIntegrations.productId, productId), inArray(productIntegrations.status, ["connected", "error"])));
  const github = integrations.find((i) => i.kind === "github" && i.status === "connected");
  const [owner, name] = String(github?.config.repository ?? "").split("/");
  const [repo] = owner && name ? await tx.select().from(repositories).where(and(eq(repositories.organizationId, organizationId), eq(repositories.productId, productId), eq(repositories.owner, owner), eq(repositories.name, name))).limit(1) : [];
  const localPath = typeof repo?.analysis?.localPath === "string" ? repo.analysis.localPath : null;
  return {
    product: p, integrations, repo: repo ?? null, localPath,
    ctx: {
      name: p.name,
      description: p.description,
      liveUrl: p.liveUrl,
      repository: repo ? `${repo.owner}/${repo.name}` : null,
      techStack: p.techStack.map((s) => s.name),
      objectives: p.objectives,
    },
  };
}

async function knowledgeBlocks(tx: DbOrTx, m: Mission, query: string): Promise<UntrustedBlock[]> {
  const hits = await searchKnowledge(tx, { organizationId: m.organizationId, query, matchAnyTerm: true, role: "member", productId: m.productId, limit: 5 });
  const blocks = hits.map((h) => ({ label: h.title, source: h.sourceUri ?? `knowledge:${h.documentId}`, content: h.content }));
  const prior = await tx.execute(sql`
    select a.id, a.title, left(a.content, 4000) as content from artifacts a
    join missions m on m.id = a.mission_id and m.organization_id = a.organization_id
    where m.organization_id = ${m.organizationId} and m.product_id is not distinct from ${m.productId}::uuid
      and m.id <> ${m.id} and m.status = 'COMPLETED' and a.content is not null and a.kind in ('report','findings','test_report','document')
    order by (a.task_id is null and a.kind = 'report') desc, a.created_at desc limit 3`) as unknown as { id: string; title: string; content: string }[];
  return [...blocks, ...prior.map((a) => ({ label: a.title, source: `artifact:${a.id}`, content: a.content }))];
}

/* ------------------------------------------------------------------ */
/* Founder controls                                                    */
/* ------------------------------------------------------------------ */

export async function pauseMission(ctx: HqContext, missionId: string, orgId: string, userId: string) {
  const cancelIds: string[] = [];
  await ctx.db.transaction(async (tx) => {
    const [m] = await tx.select().from(missions).where(and(eq(missions.id, missionId), eq(missions.organizationId, orgId))).limit(1);
    if (!m) throw new Error("Mission not found");
    await setMissionStatus(ctx, tx, m, "PAUSED", { resumeStatus: m.status }, "paused by founder");
    const running = await tx
      .update(agentExecutions)
      .set({ cancelRequestedAt: new Date() })
      .where(and(eq(agentExecutions.missionId, missionId), inArray(agentExecutions.status, ["queued", "running"])))
      .returning({ id: agentExecutions.id });
    cancelIds.push(...running.map((r) => r.id));
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "mission.pause", targetType: "mission", targetId: missionId });
  });
  for (const id of cancelIds) await ctx.signalCancel(id);
}

export async function resumeMission(ctx: HqContext, missionId: string, orgId: string, userId: string) {
  await ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${missionId}))`);
    const [m] = await tx.select().from(missions).where(and(eq(missions.id, missionId), eq(missions.organizationId, orgId))).limit(1);
    if (!m) throw new Error("Mission not found");
    if (m.status !== "PAUSED" && m.status !== "BLOCKED") throw new Error(`Cannot resume a ${m.status} mission`);
    const target = (m.status === "PAUSED" ? (m.resumeStatus as MissionStatus | null) : null) ?? (m.plan && (m.plan as { tasks?: unknown }).tasks ? "EXECUTING" : "PLANNING");
    const to: MissionStatus = target === "AWAITING_APPROVAL" ? "AWAITING_APPROVAL" : canTransitionMission(m.status as MissionStatus, target) ? target : "EXECUTING";
    // Tasks interrupted by pause/kill switch return to the ready pool.
    await tx
      .update(tasks)
      .set({ status: "ready", nextAttemptAt: null, updatedAt: new Date() })
      .where(and(eq(tasks.missionId, missionId), inArray(tasks.status, ["queued", "running"]), sql`not exists (select 1 from agent_executions e where e.task_id = ${tasks.id} and e.status in ('queued','running','waiting_input'))`));
    await setMissionStatus(ctx, tx, m, to, { resumeStatus: null, error: null }, "resumed by founder");
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "mission.resume", targetType: "mission", targetId: missionId });
  });
  await ctx.queues.enqueueTick(missionId);
}

export async function cancelMission(ctx: HqContext, missionId: string, orgId: string, userId: string, reason?: string) {
  const cancelIds: string[] = [];
  await ctx.db.transaction(async (tx) => {
    const [m] = await tx.select().from(missions).where(and(eq(missions.id, missionId), eq(missions.organizationId, orgId))).limit(1);
    if (!m) throw new Error("Mission not found");
    await setMissionStatus(ctx, tx, m, "CANCELLED", { error: reason ?? "Cancelled by founder" }, "cancelled by founder");
    await tx
      .update(tasks)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(and(eq(tasks.missionId, missionId), inArray(tasks.status, ["pending", "ready", "queued", "running", "waiting_input", "waiting_approval", "blocked"])));
    const running = await tx
      .update(agentExecutions)
      .set({ cancelRequestedAt: new Date() })
      .where(and(eq(agentExecutions.missionId, missionId), inArray(agentExecutions.status, ["queued", "running", "waiting_input"])))
      .returning({ id: agentExecutions.id });
    cancelIds.push(...running.map((r) => r.id));
    await tx.execute(sql`update approvals set status = 'revoked', decision_note = 'mission cancelled' where mission_id = ${missionId} and status = 'pending'`);
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "mission.cancel", targetType: "mission", targetId: missionId, metadata: { reason } });
  });
  for (const id of cancelIds) await ctx.signalCancel(id);
}

/** Founder-initiated retry of a failed/blocked task. Resets attempts and unblocks dependents. */
export async function retryTask(ctx: HqContext, taskId: string, orgId: string, userId: string) {
  let missionId = "";
  await ctx.db.transaction(async (tx) => {
    const [t] = await tx.select().from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.organizationId, orgId))).limit(1);
    if (!t) throw new Error("Task not found");
    if (!["failed", "blocked", "cancelled"].includes(t.status)) throw new Error(`Cannot retry a ${t.status} task`);
    missionId = t.missionId;
    await tx.update(tasks).set({ status: "ready", attempt: 0, lastError: null, nextAttemptAt: null, updatedAt: new Date() }).where(eq(tasks.id, taskId));
    // Dependents that were blocked only because of this task go back to pending.
    await tx.execute(sql`
      update tasks set status = 'pending', last_error = null, updated_at = now()
      where mission_id = ${t.missionId} and status = 'blocked' and last_error = 'A dependency failed or was cancelled'`);
    const [m] = await tx.select().from(missions).where(eq(missions.id, t.missionId)).limit(1);
    if (m && (m.status === "BLOCKED" || m.status === "FAILED")) {
      const mid = m.status === "FAILED" ? await setMissionStatus(ctx, tx, m, "RETRYING") : m;
      await setMissionStatus(ctx, tx, mid, "EXECUTING", { error: null }, "task retried by founder");
    }
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "task.retry", targetType: "task", targetId: taskId });
  });
  await ctx.queues.enqueueTick(missionId);
}

/** Missions whose ready tasks are waiting on time-based backoff or capacity. */
export async function missionsNeedingTick(db: DbOrTx): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: missions.id })
    .from(missions)
    .leftJoin(tasks, eq(tasks.missionId, missions.id))
    .where(
      or(
        and(eq(missions.status, "EXECUTING"), eq(tasks.status, "ready"), or(isNull(tasks.nextAttemptAt), lte(tasks.nextAttemptAt, new Date()))),
        inArray(missions.status, ["DRAFT", "PLANNING", "APPROVED", "REVIEWING", "RETRYING"]),
      ),
    )
    .limit(200);
  // Safety net against lost wakeups: an executing mission with nothing queued or running must be
  // re-evaluated (e.g. a dependent task still pending after its dependencies completed).
  const quiescent = (await db.execute(sql`
    select m.id from missions m
    where (m.status = 'EXECUTING' or (m.status = 'BLOCKED' and (
        (m.resume_status = 'EXECUTING' and m.error like 'Waiting for %' and exists (select 1 from tasks t where t.mission_id=m.id and t.status='ready' and t.next_attempt_at <= now()))
        or (m.error like '%task(s) failed or blocked' and exists (select 1 from tasks t where t.mission_id=m.id and t.status='blocked' and not (t.input ? 'retriedSourceAccess') and t.last_error ~* '(repository|checkout|source code|workspace)'))
      )))
      and not exists (select 1 from agent_executions e where e.mission_id = m.id and e.status in ('queued','running','waiting_input'))
    limit 200`)) as unknown as { id: string }[];
  return [...new Set([...rows.map((r) => r.id), ...quiescent.map((r) => r.id)])];
}

export { TERMINAL_TASK };
