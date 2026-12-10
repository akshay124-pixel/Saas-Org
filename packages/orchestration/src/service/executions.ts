import { and, eq, lt, sql } from "drizzle-orm";
import {
  agentExecutions,
  agentMessages,
  agents,
  artifacts,
  conversations,
  executionEvents,
  missions,
  organizations,
  providerConfigurations,
  recommendations,
  securityFindings,
  taskDependencies,
  tasks,
  toolExecutions,
  usageRecords,
  type DbOrTx,
} from "@hq/database";
import { ingestDocument } from "@hq/knowledge";
import { evaluatePolicy } from "@hq/policy-engine";
import type { ExecutionResult, NormalizedError, ProviderEvent, ToolGrants } from "@hq/provider-adapters";
import { MissionPlan, MissionReview, OUTPUT_SCHEMAS, TaskResult, jsonSchemaFor, redact, redactDeep, sha256, type OutputSchemaKey } from "@hq/shared";
import { validateDag } from "../dag";
import { backoffMs } from "../state-machine";
import { createApprovalRequest } from "./approvals";
import { appendAudit } from "./audit";
import type { HqContext } from "./context";
import { emitEvent, notify } from "./events";
import { departmentCanAccess, productContext, readableSnapshot, researchQuery, setMissionStatus, type Mission } from "./missions";
import { adapterSettings } from "./providers";

type Execution = typeof agentExecutions.$inferSelect;

interface ExecInput {
  providerConfigId: string;
  schemaKey: OutputSchemaKey;
  systemPrompt: string;
  prompt: string;
  tools: ToolGrants;
  assistantConversationId?: string;
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Runs one execution. Idempotent: claims the row atomically (queued → running) so duplicate
 * deliveries are no-ops. Cancellation arrives via AbortSignal (pub/sub) and DB polling.
 */
export async function runExecution(ctx: HqContext, executionId: string, workerId: string, externalSignal?: AbortSignal): Promise<void> {
  const [claimed] = await ctx.db
    .update(agentExecutions)
    .set({ status: "running", workerId, startedAt: new Date(), heartbeatAt: new Date() })
    .where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.status, "queued")))
    .returning();
  if (!claimed) return;
  const exec = claimed;
  const input = exec.input as unknown as ExecInput;

  const [org] = await ctx.db.select().from(organizations).where(eq(organizations.id, exec.organizationId)).limit(1);
  if (!org || org.killSwitchEngaged || exec.cancelRequestedAt) {
    await finishFailure(ctx, exec, { code: "CANCELLED", message: org?.killSwitchEngaged ? "Kill switch engaged" : "Cancelled before start", retryable: false });
    return;
  }
  await ctx.db.update(agents).set({ runtimeState: "running", updatedAt: new Date() }).where(eq(agents.id, exec.agentId));
  if (exec.taskId) await ctx.db.update(tasks).set({ status: "running", updatedAt: new Date() }).where(eq(tasks.id, exec.taskId));
  await emitEvent(ctx, ctx.db, { organizationId: exec.organizationId, type: "execution.started", summary: `Execution started (${exec.providerKey})`, subjectType: "execution", subjectId: exec.id, actorType: "agent", actorId: exec.agentId, payload: { missionId: exec.missionId, taskId: exec.taskId } });

  // Manual provider: park for the founder.
  if (exec.providerKey === "manual") {
    await ctx.db.update(agentExecutions).set({ status: "waiting_input" }).where(eq(agentExecutions.id, exec.id));
    if (exec.taskId) await ctx.db.update(tasks).set({ status: "waiting_input", updatedAt: new Date() }).where(eq(tasks.id, exec.taskId));
    await ctx.db.update(agents).set({ runtimeState: "waiting" }).where(eq(agents.id, exec.agentId));
    await notify(ctx, ctx.db, { organizationId: exec.organizationId, kind: "execution.manual", title: "Manual execution needs you", body: "Run the prompt in your own AI tool and paste the JSON result.", link: `/activity/${exec.id}`, severity: "medium" });
    return;
  }

  const adapter = ctx.providers.get(exec.providerKey);
  const [providerRow] = await ctx.db.select().from(providerConfigurations).where(eq(providerConfigurations.id, input.providerConfigId)).limit(1);
  if (!adapter || !providerRow || !providerRow.enabled) {
    await finishFailure(ctx, exec, { code: "PROVIDER_UNAVAILABLE", message: `Provider ${exec.providerKey} is not available`, retryable: true });
    return;
  }

  const ctrl = new AbortController();
  externalSignal?.addEventListener("abort", () => ctrl.abort(), { once: true });
  let seq = 0;
  let pending = Promise.resolve();
  const record = (type: string, payload: Record<string, unknown>) => {
    const n = ++seq;
    const safe = redactDeep(payload);
    pending = pending
      .then(async () => {
        await ctx.db.insert(executionEvents).values({ executionId: exec.id, seq: n, type, payload: safe });
        await ctx.publish(exec.organizationId, { type: "execution.event", subjectType: "execution", subjectId: exec.id, payload: { seq: n, type, ...safe }, at: new Date().toISOString() });
      })
      .catch(() => {});
  };
  const onEvent = (ev: ProviderEvent) => {
    const { type, ...rest } = ev;
    record(type, rest as Record<string, unknown>);
    if (ev.type === "tool_use") {
      void ctx.db
        .insert(toolExecutions)
        .values({ organizationId: exec.organizationId, executionId: exec.id, tool: ev.tool, input: redactDeep(ev.input), policyDecision: "allow", status: "started" })
        .catch(() => {});
    }
  };

  // Heartbeat + DB-side cancellation polling (covers missed pub/sub messages).
  const heartbeat = setInterval(async () => {
    try {
      const [row] = await ctx.db
        .update(agentExecutions)
        .set({ heartbeatAt: new Date() })
        .where(eq(agentExecutions.id, exec.id))
        .returning({ cancel: agentExecutions.cancelRequestedAt });
      const [o] = await ctx.db.select({ kill: organizations.killSwitchEngaged }).from(organizations).where(eq(organizations.id, exec.organizationId)).limit(1);
      if (row?.cancel || o?.kill) ctrl.abort();
    } catch {
      /* transient DB error; next beat retries */
    }
  }, 10_000);

  let result: ExecutionResult;
  try {
    record("status", { message: `Running on ${adapter.label}${exec.model ? ` (${exec.model})` : ""} — ${exec.mode} execution` });
    if (exec.missionId) {
      const [m] = await ctx.db.select().from(missions).where(and(eq(missions.id, exec.missionId), eq(missions.organizationId, exec.organizationId))).limit(1);
      const product = m ? await productContext(ctx.db, exec.organizationId, m.productId) : null;
      const [agent] = await ctx.db.select().from(agents).where(and(eq(agents.id, exec.agentId), eq(agents.organizationId, exec.organizationId))).limit(1);
      const resources = exec.input.resources as { memory?: number; vercel?: boolean; productId?: string | null } | undefined;
      if (!m || !agent || (m.productId && (!product || !await departmentCanAccess(ctx.db, agent, product.product))) ||
        (resources && resources.productId !== m.productId) ||
        (resources?.memory && !agent.toolAllowlist.includes("knowledge.read")) ||
        (resources?.vercel && (!agent.toolAllowlist.includes("integration.read") || !product?.integrations.some((i) => i.kind === "vercel" && i.status === "connected"))) ||
        (input.tools.webAccess && !agent.toolAllowlist.some((g) => g === "research.web" || g === "web.read"))) {
        throw new Error("The product resource grant has changed since dispatch");
      }
      if (input.tools.workspaceRead) {
        const snapshot = product ? await readableSnapshot(ctx, product, exec.input.baseCommit ?? product.repo?.analysis?.commit) : null;
        if (!snapshot || snapshot !== exec.workspacePath || !agent.toolAllowlist.includes("repo.read")) throw new Error("Repository authorization or pinned snapshot is no longer available");
      }
    }
    result = await adapter.execute(
      {
        executionId: exec.id,
        systemPrompt: input.systemPrompt,
        prompt: input.prompt,
        jsonSchema: jsonSchemaFor(input.schemaKey),
        model: exec.model,
        cwd: exec.workspacePath,
        vercelSnapshot: typeof exec.input.vercelSnapshot === "string" ? exec.input.vercelSnapshot : undefined,
        tools: input.tools,
        timeoutSec: exec.timeoutSec,
        signal: ctrl.signal,
        onEvent,
      },
      await adapterSettings(ctx, ctx.db, providerRow),
    );
  } catch (e) {
    result = { ok: false, error: { code: "EXECUTION_ERROR", message: (e as Error).message, retryable: true } };
  } finally {
    clearInterval(heartbeat);
  }
  await pending;

  if (result.usage) await recordUsage(ctx, exec, result.usage);
  if (!result.ok) {
    record("error", { code: result.error.code, message: result.error.message });
    ctx.log.error({ executionId: exec.id, purpose: exec.purpose, provider: exec.providerKey, code: result.error.code, retryable: result.error.retryable, detail: redact(result.error.message) }, "provider execution failed");
    await pending;
    await finishFailure(ctx, exec, result.error, result.rawText);
    return;
  }

  const schema = OUTPUT_SCHEMAS[input.schemaKey];
  const parsed = schema.safeParse(result.output);
  if (!parsed.success) {
    const message = `Output failed schema validation: ${parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ")}`;
    record("error", { code: "INVALID_OUTPUT", message });
    await pending;
    await finishFailure(ctx, exec, { code: "INVALID_OUTPUT", message, retryable: true }, result.rawText);
    return;
  }
  await finishSuccess(ctx, exec, parsed.data as Record<string, unknown>, result.rawText, result.externalSessionId);
}

async function recordUsage(ctx: HqContext, exec: Execution, u: NonNullable<Extract<ExecutionResult, { ok: true }>["usage"]>) {
  const [agent] = await ctx.db.select({ departmentId: agents.departmentId }).from(agents).where(eq(agents.id, exec.agentId)).limit(1);
  let productId: string | null = null;
  if (exec.missionId) {
    const [m] = await ctx.db.select({ productId: missions.productId }).from(missions).where(eq(missions.id, exec.missionId)).limit(1);
    productId = m?.productId ?? null;
  }
  // CLI subscription runs report a list-price equivalent; it is stored but never billed.
  const costKind = exec.mode === "subscription" ? "subscription" : u.costKind;
  await ctx.db.insert(usageRecords).values({
    organizationId: exec.organizationId,
    executionId: exec.id,
    providerKey: exec.providerKey,
    model: exec.model,
    mode: exec.mode,
    agentId: exec.agentId,
    departmentId: agent?.departmentId ?? null,
    productId,
    missionId: exec.missionId,
    taskId: exec.taskId,
    inputTokens: u.inputTokens ?? null,
    outputTokens: u.outputTokens ?? null,
    durationMs: u.durationMs ?? null,
    costUsd: u.costUsd != null ? String(u.costUsd) : null,
    costKind,
  });
  await ctx.db
    .update(agentExecutions)
    .set({ inputTokens: u.inputTokens ?? null, outputTokens: u.outputTokens ?? null, costUsd: u.costUsd != null ? String(u.costUsd) : null, costKind, toolCallCount: u.toolCalls ?? 0 })
    .where(eq(agentExecutions.id, exec.id));
  if (exec.missionId && (costKind === "actual" || costKind === "estimated") && u.costUsd) {
    await ctx.db.execute(sql`update missions set spent_usd = spent_usd + ${u.costUsd} where id = ${exec.missionId}`);
  }
}

async function refreshAgentRuntime(tx: DbOrTx, agentId: string) {
  await tx.execute(sql`
    update agents set runtime_state = (
      case
        when exists (select 1 from agent_executions where agent_id = ${agentId} and status = 'running') then 'running'
        when exists (select 1 from agent_executions where agent_id = ${agentId} and status = 'waiting_input') then 'waiting'
        when exists (select 1 from agent_executions where agent_id = ${agentId} and status = 'queued') then 'queued'
        else 'idle' end
    )::agent_runtime_state, updated_at = now() where id = ${agentId}`);
}

/* ------------------------------------------------------------------ */
/* Success                                                             */
/* ------------------------------------------------------------------ */

export async function finishSuccess(ctx: HqContext, exec: Execution, output: Record<string, unknown>, rawText?: string, sessionId?: string) {
  const missionId = exec.missionId;
  await ctx.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(agentExecutions).where(eq(agentExecutions.id, exec.id)).for("update").limit(1);
    if (!cur || !["running", "waiting_input"].includes(cur.status)) return; // already finalized/cancelled
    await tx
      .update(agentExecutions)
      .set({ status: "succeeded", output: redactDeep(output), rawOutput: rawText ? redact(rawText).slice(0, 200_000) : null, externalSessionId: sessionId ?? null, finishedAt: new Date() })
      .where(eq(agentExecutions.id, exec.id));
    await refreshAgentRuntime(tx, exec.agentId);
    await emitEvent(ctx, tx, { organizationId: exec.organizationId, type: "execution.succeeded", summary: `Execution succeeded (${exec.purpose})`, subjectType: "execution", subjectId: exec.id, actorType: "agent", actorId: exec.agentId, payload: { missionId: exec.missionId, taskId: exec.taskId } });

    if (exec.purpose === "planning" && exec.missionId) await applyPlan(ctx, tx, exec, MissionPlan.parse(output));
    else if (exec.purpose === "task" && exec.taskId) await applyTaskResult(ctx, tx, exec, TaskResult.parse(output));
    else if (exec.purpose === "review" && exec.missionId) await applyReview(ctx, tx, exec, MissionReview.parse(output));
    else if (exec.purpose === "assistant") await applyAssistant(ctx, tx, exec, output);
  });
  await clearStaleProviderLimit(ctx.db, exec);
  if (missionId) await ctx.queues.enqueueTick(missionId);
}

/**
 * A successful inference proves the provider is usable now: clear any persisted limit/cooldown
 * (stale or from a false positive). Genuine limits are re-recorded by the next rejected request.
 */
export async function clearStaleProviderLimit(db: DbOrTx, exec: Pick<Execution, "input">) {
  const providerConfigId = (exec.input as unknown as Partial<ExecInput>).providerConfigId;
  if (!providerConfigId) return;
  await db
    .update(providerConfigurations)
    .set({ health: "healthy", limitedUntil: null })
    .where(and(eq(providerConfigurations.id, providerConfigId), sql`(${providerConfigurations.health} in ('limited', 'unknown') or ${providerConfigurations.limitedUntil} is not null)`))
    .catch(() => {});
}

async function convId(tx: DbOrTx, missionId: string) {
  const [c] = await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.missionId, missionId)).limit(1);
  return c?.id ?? null;
}

async function postMessage(tx: DbOrTx, exec: Execution, conversationId: string | null, kind: string, body: string, artifactIds: string[] = []) {
  if (!conversationId) return;
  await tx.insert(agentMessages).values({
    organizationId: exec.organizationId,
    conversationId,
    senderType: "agent",
    senderAgentId: exec.agentId,
    kind,
    body: redact(body).slice(0, 20_000),
    executionId: exec.id,
    taskId: exec.taskId,
    artifactIds,
  });
  await tx.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, conversationId));
}

async function saveArtifact(tx: DbOrTx, exec: Execution, kind: string, title: string, content: string, metadata: Record<string, unknown> = {}) {
  const body = redact(content);
  const [a] = await tx
    .insert(artifacts)
    .values({
      organizationId: exec.organizationId,
      missionId: exec.missionId,
      taskId: exec.taskId,
      executionId: exec.id,
      createdByAgentId: exec.agentId,
      kind,
      title,
      mimeType: kind === "diff" ? "text/x-diff" : "text/markdown",
      content: body,
      sizeBytes: Buffer.byteLength(body),
      sha256: sha256(body),
      metadata,
    })
    .returning({ id: artifacts.id });
  return a!.id;
}

async function applyPlan(ctx: HqContext, tx: DbOrTx, exec: Execution, plan: MissionPlan) {
  const [m] = await tx.select().from(missions).where(eq(missions.id, exec.missionId!)).limit(1);
  if (!m || m.status !== "PLANNING") return;
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, m.organizationId)).limit(1);
  const meta = (m.plan ?? {}) as { planningAttempts?: number };

  // Deterministic validation: graph shape, limits and that every role is actually hired.
  const dag = validateDag(plan.tasks.map((t) => ({ key: t.key, dependsOn: t.dependsOn })), { maxNodes: org?.settings.maxTasksPerMission ?? 24 });
  const hired = new Set((await tx.select({ key: agents.templateKey }).from(agents).where(and(eq(agents.organizationId, m.organizationId), eq(agents.status, "available")))).map((r) => r.key));
  const roleErrors = plan.tasks.filter((t) => !hired.has(t.role)).map((t) => `Task "${t.key}" assigned to unavailable role "${t.role}"`);
  const errors = [...(dag.ok ? [] : dag.errors), ...roleErrors];
  if (errors.length) {
    await tx
      .update(missions)
      .set({ plan: { planningAttempts: (meta.planningAttempts ?? 0) + 1, revisionNote: `The previous plan was rejected by validation: ${errors.join("; ")}` } })
      .where(eq(missions.id, m.id));
    await emitEvent(ctx, tx, { organizationId: m.organizationId, type: "mission.plan_rejected", summary: `Plan rejected by validation: ${errors[0]}`, subjectType: "mission", subjectId: m.id, payload: { errors } });
    return;
  }
  const depth = dag.ok ? dag.depthByKey : {};
  const inserted = await tx
    .insert(tasks)
    .values(
      plan.tasks.map((t) => ({
        organizationId: m.organizationId,
        missionId: m.id,
        planKey: t.key,
        title: t.title,
        description: t.description,
        kind: t.kind,
        requiredRole: t.role,
        priority: t.priority,
        acceptanceCriteria: t.acceptanceCriteria,
        depth: 1, // delegation depth: Chief of Staff (0) → assigned agent (1)
        input: { dependencyDepth: depth[t.key] ?? 0 },
        maxAttempts: org?.settings.maxTaskAttempts ?? 3,
        status: t.dependsOn.length ? ("pending" as const) : ("ready" as const),
      })),
    )
    .returning({ id: tasks.id, planKey: tasks.planKey });
  const idByKey = new Map(inserted.map((r) => [r.planKey, r.id]));
  const depRows = plan.tasks.flatMap((t) => [...new Set(t.dependsOn)].map((d) => ({ taskId: idByKey.get(t.key)!, dependsOnTaskId: idByKey.get(d)! })));
  if (depRows.length) await tx.insert(taskDependencies).values(depRows);

  const artifactId = await saveArtifact(tx, exec, "plan", `Mission plan: ${plan.title}`, renderPlan(plan));
  await postMessage(tx, exec, await convId(tx, m.id), "summary", `Plan ready: ${plan.summary}\n\n${plan.tasks.length} tasks · deliverable: ${plan.finalDeliverable}`, [artifactId]);

  const updated = { ...m, plan: { ...plan, planningAttempts: (meta.planningAttempts ?? 0) + 1 }, title: m.source === "founder" && m.title === m.objective.slice(0, 80) ? plan.title : m.title };
  await tx.update(missions).set({ plan: updated.plan, title: updated.title, summary: plan.summary }).where(eq(missions.id, m.id));
  const fresh = { ...m, ...updated } as Mission;

  if (plan.requiresFounderApproval) {
    const next = await setMissionStatus(ctx, tx, fresh, "AWAITING_APPROVAL", {}, "plan requires founder approval");
    await createApprovalRequest(ctx, tx, {
      organizationId: m.organizationId,
      missionId: m.id,
      requestedByAgentId: exec.agentId,
      actionType: "mission.execute",
      actionParams: { missionId: m.id, tasks: plan.tasks.map((t) => ({ key: t.key, role: t.role, kind: t.kind })) },
      title: `Approve plan: ${plan.title}`,
      reason: plan.approvalReason ?? "The Chief of Staff flagged this plan for founder approval.",
      expectedBenefit: plan.finalDeliverable,
      riskLevel: "medium",
      affectedResources: [],
      alternatives: ["Request changes to the plan", "Reject and cancel the mission"],
      evidence: [{ label: "Plan artifact", ref: `artifact:${artifactId}` }],
      rollbackPlan: "Execution can be paused or cancelled at any time; no external actions run without separate approval.",
    });
    void next;
  } else {
    await setMissionStatus(ctx, tx, fresh, "APPROVED", {}, "plan within autonomous scope");
  }
}

function renderPlan(p: MissionPlan): string {
  return [
    `# ${p.title}`,
    p.summary,
    `**Deliverable:** ${p.finalDeliverable}`,
    p.assumptions.length ? `## Assumptions\n${p.assumptions.map((a) => `- ${a}`).join("\n")}` : "",
    p.risks.length ? `## Risks\n${p.risks.map((a) => `- ${a}`).join("\n")}` : "",
    `## Tasks`,
    ...p.tasks.map(
      (t) => `### ${t.key} — ${t.title}\n- Role: ${t.role} · Kind: ${t.kind} · Priority: P${t.priority}\n- Depends on: ${t.dependsOn.join(", ") || "none"}\n\n${t.description}\n\nAcceptance criteria:\n${t.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function applyTaskResult(ctx: HqContext, tx: DbOrTx, exec: Execution, r: TaskResult) {
  const [t] = await tx.select().from(tasks).where(eq(tasks.id, exec.taskId!)).limit(1);
  if (!t || ["cancelled", "completed"].includes(t.status)) return;
  const [agent] = await tx.select().from(agents).where(eq(agents.id, exec.agentId)).limit(1);
  const [m] = await tx.select().from(missions).where(eq(missions.id, t.missionId)).limit(1);
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, t.organizationId)).limit(1);

  const artifactId = await saveArtifact(tx, exec, "report", t.title, r.deliverable || r.summary, { status: r.status, sources: r.sources });
  if (m && r.status === "completed" && t.kind === "research" && (exec.input.tools as ToolGrants)?.webAccess && r.sources.some((s) => /^https?:/.test(s.ref))) {
    await ingestDocument(tx, { organizationId: m.organizationId, productId: m.productId, namespace: `research:${exec.id}`, category: "web-research", title: t.title,
      content: `${r.deliverable}\n\nSources: ${JSON.stringify(r.sources)}`, trustLevel: "unverified_observation", sourceType: "research", sourceUri: `artifact:${artifactId}`,
      createdByAgentId: exec.agentId, missionId: m.id, metadata: { query: researchQuery(t) }, expiresAt: new Date(Date.now() + 86400_000) });
  }
  if (m && r.status === "completed") {
    await ingestDocument(tx, {
      organizationId: m.organizationId, productId: m.productId, missionId: m.id, namespace: `mission:${m.id}`,
      category: "task-result", title: t.title, content: [r.summary, r.deliverable, JSON.stringify(r.findings), JSON.stringify(r.sources)].join("\n\n"),
      trustLevel: "agent_recommendation", sourceType: "task", sourceUri: `artifact:${artifactId}`, createdByAgentId: exec.agentId,
    });
  }
  const artifactIds = [artifactId];
  const { baseCommit, repositoryId } = exec.input;
  if (t.kind === "implementation" && exec.workspacePath && r.patch?.startsWith("diff --git ") &&
      typeof baseCommit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) &&
      typeof repositoryId === "string" && redact(r.patch) === r.patch) {
    artifactIds.push(await saveArtifact(tx, exec, "diff", "Proposed patch: " + t.title,
      r.patch.endsWith("\n") ? r.patch : r.patch + "\n", { baseCommit, repositoryId, productId: m?.productId }));
  }
  const isBlocked = r.status === "blocked" || r.status === "needs_input";
  await postMessage(
    tx,
    exec,
    await convId(tx, t.missionId),
    isBlocked ? "blocker" : r.status === "failed" ? "escalation" : "summary",
    isBlocked ? `Blocked on "${t.title}": ${r.summary}\n${r.blockers.map((b) => `• ${b}`).join("\n")}` : `${t.title}: ${r.summary}`,
    artifactIds,
  );

  for (const f of r.findings) {
    if (/secur|auth|vuln|xss|csrf|injection|secret|tenant/i.test(`${f.category} ${f.title}`)) {
      await tx.insert(securityFindings).values({
        organizationId: t.organizationId,
        productId: m?.productId ?? null,
        missionId: t.missionId,
        title: f.title,
        severity: f.severity,
        category: f.category,
        description: f.description,
        evidence: f.evidence,
        recommendation: f.recommendation,
        source: "agent",
      });
    }
  }
  for (const rec of r.recommendations) {
    await tx.insert(recommendations).values({
      organizationId: t.organizationId,
      productId: m?.productId ?? null,
      missionId: t.missionId,
      executionId: exec.id,
      agentId: exec.agentId,
      category: rec.category,
      title: rec.title,
      rationale: rec.rationale,
      evidence: rec.evidence,
      expectedBenefit: rec.expectedBenefit,
      effort: rec.effort,
      confidence: rec.confidence,
      risks: rec.risks,
      suggestedNextAction: rec.suggestedNextAction,
      priority: rec.priority,
    });
  }
  // Proposed actions are never executed by the agent: policy decides, the founder approves.
  for (const pa of r.proposedActions) {
    const decision = evaluatePolicy({ action: pa.actionType, agentAutonomyLevel: agent?.autonomyLevel ?? 0, killSwitchEngaged: org?.killSwitchEngaged });
    await tx.insert(toolExecutions).values({
      organizationId: t.organizationId,
      executionId: exec.id,
      tool: `proposed:${pa.actionType}`,
      input: redactDeep(pa.params),
      outputSummary: `${decision.effect}: ${decision.reason}`,
      policyDecision: decision.effect,
      status: "proposed",
    });
    const escalatable = decision.matched.includes("autonomy_level") || decision.effect === "require_approval";
    if (escalatable || decision.effect === "allow") {
      await createApprovalRequest(ctx, tx, {
        organizationId: t.organizationId,
        missionId: t.missionId,
        taskId: t.id,
        requestedByAgentId: exec.agentId,
        actionType: pa.actionType,
        actionParams: pa.params,
        title: pa.description.slice(0, 140),
        reason: pa.reason + (decision.effect === "deny" ? ` (exceeds agent autonomy: ${decision.reason})` : ""),
        riskLevel: pa.riskLevel,
        affectedResources: [],
        alternatives: [],
        evidence: [{ label: "Task deliverable", ref: `artifact:${artifactId}` }],
        rollbackPlan: pa.rollbackPlan ?? null,
      });
    }
  }

  const now = new Date();
  const unmet = r.acceptanceCriteria.filter((c) => !c.met);
  if (r.status === "completed") {
    await tx.update(tasks).set({ status: "completed", output: redactDeep(r) as Record<string, unknown>, resultSummary: r.summary, completedAt: now, updatedAt: now, lastError: unmet.length ? `Self-reported unmet criteria: ${unmet.map((u) => u.criterion).join("; ")}` : null }).where(eq(tasks.id, t.id));
  } else if (isBlocked) {
    await tx.update(tasks).set({ status: "blocked", output: redactDeep(r) as Record<string, unknown>, resultSummary: r.summary, lastError: r.blockers.join("; ") || r.summary, updatedAt: now }).where(eq(tasks.id, t.id));
    await notify(ctx, tx, { organizationId: t.organizationId, kind: "task.blocked", title: `Blocked: ${t.title}`, body: r.blockers.join("\n") || r.summary, link: `/missions/${t.missionId}`, severity: "medium" });
  } else {
    await tx.update(tasks).set({ status: "failed", output: redactDeep(r) as Record<string, unknown>, resultSummary: r.summary, lastError: r.summary, updatedAt: now }).where(eq(tasks.id, t.id));
  }
}

async function applyReview(ctx: HqContext, tx: DbOrTx, exec: Execution, review: MissionReview) {
  const [m] = await tx.select().from(missions).where(eq(missions.id, exec.missionId!)).limit(1);
  if (!m || m.status !== "REVIEWING") return;
  const plan = (m.plan ?? {}) as Record<string, unknown> & { reviewRound?: number };
  const round = (plan.reviewRound ?? 0) + 1;
  const maxRounds = 2;
  const ts = await tx.select().from(tasks).where(eq(tasks.missionId, m.id));
  const reworkable = review.rework.filter((r) => ts.some((t) => t.planKey === r.taskKey));

  if (review.verdict === "rework" && round < maxRounds && reworkable.length) {
    for (const r of reworkable) {
      const t = ts.find((x) => x.planKey === r.taskKey)!;
      await tx
        .update(tasks)
        .set({ status: "ready", attempt: 0, input: { ...t.input, reviewFeedback: r.feedback, reviewRound: round }, updatedAt: new Date() })
        .where(eq(tasks.id, t.id));
    }
    await tx.update(missions).set({ plan: { ...plan, reviewRound: round } }).where(eq(missions.id, m.id));
    await postMessage(tx, exec, await convId(tx, m.id), "review_request", `Review round ${round}: rework requested on ${reworkable.map((r) => r.taskKey).join(", ")}.\n\n${review.executiveSummary}`);
    await setMissionStatus(ctx, tx, { ...m, plan: { ...plan, reviewRound: round } } as Mission, "EXECUTING", {}, `review round ${round} requested rework`);
    return;
  }

  const artifactId = await saveArtifact(tx, exec, "report", `Final report: ${m.title}`, review.report);
  for (const rec of review.topRecommendations) {
    await tx.insert(recommendations).values({
      organizationId: m.organizationId,
      productId: m.productId,
      missionId: m.id,
      executionId: exec.id,
      agentId: exec.agentId,
      category: rec.category,
      title: rec.title,
      rationale: rec.rationale,
      evidence: rec.evidence,
      expectedBenefit: rec.expectedBenefit,
      effort: rec.effort,
      confidence: rec.confidence,
      risks: rec.risks,
      suggestedNextAction: rec.suggestedNextAction,
      priority: rec.priority,
    });
  }
  await ingestDocument(tx, {
    organizationId: m.organizationId,
    productId: m.productId,
    namespace: `mission:${m.id}`,
    category: "mission-report",
    title: `Mission report: ${m.title}`,
    content: `${review.executiveSummary}\n\n${review.report}`,
    trustLevel: "agent_recommendation",
    sourceType: "mission",
    sourceUri: `/missions/${m.id}`,
    missionId: m.id,
    createdByAgentId: exec.agentId,
  }).catch(() => {});
  await postMessage(tx, exec, await convId(tx, m.id), "summary", review.executiveSummary, [artifactId]);
  await setMissionStatus(ctx, tx, m, "COMPLETED", { summary: review.executiveSummary, report: { ...review, artifactId }, plan: { ...plan, reviewRound: round } }, "accepted by review");
  await notify(ctx, tx, {
    organizationId: m.organizationId,
    kind: "mission.completed",
    title: `Mission complete: ${m.title}`,
    body: review.executiveSummary.slice(0, 500) + (review.decisionsNeeded.length ? `\n\nDecisions needed: ${review.decisionsNeeded.length}` : ""),
    link: `/missions/${m.id}`,
    severity: "info",
  });
}

async function applyAssistant(ctx: HqContext, tx: DbOrTx, exec: Execution, output: Record<string, unknown>) {
  const conversationId = (exec.input as unknown as ExecInput).assistantConversationId;
  if (!conversationId) return;
  await tx.insert(agentMessages).values({
    organizationId: exec.organizationId,
    conversationId,
    senderType: "agent",
    senderAgentId: exec.agentId,
    kind: output.intent === "create_mission" ? "recommendation" : "message",
    body: String(output.reply ?? ""),
    executionId: exec.id,
  });
  await tx.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, conversationId));
  await ctx.publish(exec.organizationId, { type: "assistant.reply", subjectType: "conversation", subjectId: conversationId, payload: { executionId: exec.id }, at: new Date().toISOString() });
}

/* ------------------------------------------------------------------ */
/* Failure                                                             */
/* ------------------------------------------------------------------ */

/** Matches the planning/review attempt limit in missions.ts. */
const MAX_MISSION_STEP_ATTEMPTS = 3;

export async function finishFailure(ctx: HqContext, exec: Execution, err: NormalizedError, rawText?: string) {
  const status = err.code === "CANCELLED" ? "cancelled" : err.code === "TIMEOUT" ? "timed_out" : "failed";
  let deadLetter: Record<string, unknown> | null = null;
  await ctx.db.transaction(async (tx) => {
    const [cur] = await tx.select().from(agentExecutions).where(eq(agentExecutions.id, exec.id)).for("update").limit(1);
    if (!cur || !["running", "queued", "waiting_input"].includes(cur.status)) return;
    await tx
      .update(agentExecutions)
      .set({ status, error: { code: err.code, message: redact(err.message).slice(0, 2000), retryable: err.retryable }, rawOutput: rawText ? redact(rawText).slice(0, 50_000) : null, finishedAt: new Date() })
      .where(eq(agentExecutions.id, exec.id));
    await refreshAgentRuntime(tx, exec.agentId);
    await emitEvent(ctx, tx, { organizationId: exec.organizationId, type: `execution.${status}`, summary: `Execution ${status}: ${err.message.slice(0, 200)}`, subjectType: "execution", subjectId: exec.id, actorType: "agent", actorId: exec.agentId, payload: { code: err.code, missionId: exec.missionId, taskId: exec.taskId } });

    const input = exec.input as unknown as ExecInput;
    // INVALID_REQUEST: this provider rejects the request shape (e.g. its structured-output schema). Retrying it
    // cannot succeed, so it is taken out of routing and the work falls back to another eligible provider.
    const providerIssue = err.code === "PROVIDER_LIMITED" || err.code === "PROVIDER_UNAUTHENTICATED" || err.code === "PROVIDER_UNAVAILABLE" || err.code === "INVALID_REQUEST";
    if (err.code === "INVALID_REQUEST") {
      await tx
        .update(providerConfigurations)
        .set({ health: "unavailable", healthDetail: { reason: `Provider rejected the request: ${redact(err.message).slice(0, 500)}`, code: err.code, at: new Date().toISOString() } })
        .where(eq(providerConfigurations.id, input.providerConfigId));
      await notify(ctx, tx, { organizationId: exec.organizationId, kind: "provider.issue", title: `${exec.providerKey} rejected a request — routing to other providers`, link: "/settings/providers", severity: "high" });
    }
    if (err.code === "PROVIDER_LIMITED" || err.code === "PROVIDER_UNAUTHENTICATED") {
      const until = err.code === "PROVIDER_LIMITED" ? (err.retryAfter ?? new Date(Date.now() + 30 * 60_000)) : null;
      await tx
        .update(providerConfigurations)
        .set({ health: err.code === "PROVIDER_LIMITED" ? "limited" : "unauthenticated", limitedUntil: until, healthDetail: { reason: err.message, at: new Date().toISOString() } })
        .where(eq(providerConfigurations.id, input.providerConfigId));
      await notify(ctx, tx, {
        organizationId: exec.organizationId,
        kind: "provider.issue",
        title: err.code === "PROVIDER_LIMITED" ? `${exec.providerKey} usage limit reached — work queued${until ? ` until ${until.toISOString()}` : ""}` : `${exec.providerKey} needs re-authentication`,
        link: "/settings/providers",
        severity: "high",
      });
    }

    if (exec.purpose === "task" && exec.taskId) {
      const [t] = await tx.select().from(tasks).where(eq(tasks.id, exec.taskId)).limit(1);
      if (!t || ["cancelled", "completed"].includes(t.status)) return;
      if (err.code === "CANCELLED") {
        // Paused/killed work returns to the pool; cancelled missions already cancelled tasks.
        await tx.update(tasks).set({ status: "ready", attempt: Math.max(0, t.attempt - 1), updatedAt: new Date() }).where(eq(tasks.id, t.id));
      } else if (providerIssue) {
        // Provider problems do not consume the task's attempts.
        await tx
          .update(tasks)
          .set({ status: "ready", attempt: Math.max(0, t.attempt - 1), nextAttemptAt: err.retryAfter ?? new Date(Date.now() + backoffMs(t.attempt)), lastError: err.message, updatedAt: new Date() })
          .where(eq(tasks.id, t.id));
      } else if (err.retryable && t.attempt < t.maxAttempts) {
        await tx
          .update(tasks)
          .set({ status: "ready", nextAttemptAt: new Date(Date.now() + backoffMs(t.attempt)), lastError: `Attempt ${t.attempt} failed: ${err.message}`.slice(0, 2000), updatedAt: new Date() })
          .where(eq(tasks.id, t.id));
      } else {
        await tx.update(tasks).set({ status: "failed", lastError: err.message.slice(0, 2000), updatedAt: new Date() }).where(eq(tasks.id, t.id));
        deadLetter = { kind: "task", taskId: t.id, executionId: exec.id, missionId: t.missionId, code: err.code, message: err.message, attempts: t.attempt };
      }
    } else if ((exec.purpose === "planning" || exec.purpose === "review") && exec.missionId) {
      const [m] = await tx.select().from(missions).where(eq(missions.id, exec.missionId)).limit(1);
      if (m && err.code !== "CANCELLED" && !providerIssue) {
        const plan = (m.plan ?? {}) as Record<string, unknown>;
        const key = exec.purpose === "planning" ? "planningAttempts" : "reviewAttempts";
        // Non-retryable failures (e.g. the provider rejected the request) exhaust the attempt budget immediately.
        const attempts = err.retryable ? Number(plan[key] ?? 0) + 1 : MAX_MISSION_STEP_ATTEMPTS;
        await tx.update(missions).set({ plan: { ...plan, [key]: attempts } }).where(eq(missions.id, m.id));
      }
    }
  });
  if (deadLetter) await ctx.queues.deadLetter(deadLetter).catch(() => {});
  if (exec.missionId) {
    const delay = err.code === "PROVIDER_LIMITED" && err.retryAfter ? Math.max(1_000, err.retryAfter.getTime() - Date.now()) : 2_000;
    await ctx.queues.enqueueTick(exec.missionId, delay);
  }
}

/* ------------------------------------------------------------------ */
/* Manual completion & crash recovery                                  */
/* ------------------------------------------------------------------ */

export async function completeManualExecution(ctx: HqContext, orgId: string, executionId: string, userId: string, rawJson: string) {
  const [exec] = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.organizationId, orgId))).limit(1);
  if (!exec) throw new Error("Execution not found");
  if (exec.status !== "waiting_input") throw new Error(`Execution is ${exec.status}, not waiting for input`);
  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch {
    throw new Error("Result is not valid JSON");
  }
  const key = (exec.input as unknown as ExecInput).schemaKey;
  const parsed = OUTPUT_SCHEMAS[key].safeParse(data);
  if (!parsed.success) throw new Error(`Result does not match the ${key} schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  await appendAudit(ctx.db, { organizationId: orgId, actorType: "user", actorId: userId, action: "execution.manual_complete", targetType: "execution", targetId: executionId });
  await ctx.db.insert(usageRecords).values({ organizationId: orgId, executionId, providerKey: "manual", mode: "manual", agentId: exec.agentId, missionId: exec.missionId, taskId: exec.taskId, costKind: "unavailable" });
  await finishSuccess(ctx, exec, parsed.data as Record<string, unknown>, rawJson);
}

/** Executions whose worker stopped heartbeating are failed (retryable) so work resumes. */
export async function recoverStaleExecutions(ctx: HqContext, staleAfterMs = 90_000): Promise<number> {
  const cutoff = new Date(Date.now() - staleAfterMs);
  const stale = await ctx.db
    .select()
    .from(agentExecutions)
    .where(and(eq(agentExecutions.status, "running"), lt(agentExecutions.heartbeatAt, cutoff)))
    .limit(100);
  for (const e of stale) {
    await finishFailure(ctx, e, { code: "EXECUTION_ERROR", message: "Worker stopped responding (heartbeat lost); retrying", retryable: true });
  }
  return stale.length;
}

/** Queued executions not picked up (e.g. Redis was down when enqueued) are re-enqueued. */
export async function requeueOrphans(ctx: HqContext, olderThanMs = 120_000): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs);
  const rows = await ctx.db
    .select({ id: agentExecutions.id })
    .from(agentExecutions)
    .where(and(eq(agentExecutions.status, "queued"), lt(agentExecutions.queuedAt, cutoff)))
    .limit(200);
  for (const r of rows) await ctx.queues.enqueueExecution(r.id);
  return rows.length;
}
