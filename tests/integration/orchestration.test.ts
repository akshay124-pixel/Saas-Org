import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentExecutions,
  agentMessages,
  approvals,
  artifacts,
  budgets,
  knowledgeDocuments,
  missions,
  notifications,
  organizations,
  productIntegrations,
  products,
  providerConfigurations,
  tasks,
  taskDependencies,
  usageRecords,
} from "@hq/database";
import { ingestDocument } from "@hq/knowledge";
import {
  appendAudit,
  cancelMission,
  tickMission,
  createMission,
  decideApproval,
  engageKillSwitch,
  productContext,
  releaseKillSwitch,
  resumeMission,
  retryTask,
  verifyAuditChain,
} from "@hq/orchestration";
import { createTestContext, seedOrg } from "./harness";

const h = createTestContext();
const { ctx } = h;
let orgId = "";
let userId = "";

async function mission(id: string) {
  const [m] = await ctx.db.select().from(missions).where(eq(missions.id, id));
  return m!;
}
async function missionTasks(id: string) {
  return ctx.db.select().from(tasks).where(eq(tasks.missionId, id));
}

beforeAll(async () => {
  const s = await seedOrg(ctx);
  orgId = s.org.id;
  userId = s.user.id;
});
afterAll(async () => {
  await h.dbh.close();
});

describe("mission lifecycle (real engine, deterministic provider)", () => {
  it("plans, executes a task graph in dependency order, reviews and completes", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Audit the product and report findings.", createdByUserId: userId });
    expect(m.status).toBe("DRAFT");
    await h.drain();

    const done = await mission(m.id);
    expect(done.status).toBe("COMPLETED");
    expect(done.summary).toContain("[TEST PROVIDER]");

    const ts = await missionTasks(m.id);
    expect(ts).toHaveLength(3);
    expect(ts.every((t) => t.status === "completed")).toBe(true);
    // The report task depends on gather + analyze and must start after both completed.
    const report = ts.find((t) => t.planKey === "report")!;
    const deps = ts.filter((t) => t.planKey !== "report");
    for (const d of deps) expect(d.completedAt!.getTime()).toBeLessThanOrEqual(report.startedAt!.getTime());

    const execs = await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.missionId, m.id));
    expect(execs.map((e) => e.purpose).sort()).toEqual(["planning", "review", "task", "task", "task"]);
    expect(execs.every((e) => e.status === "succeeded" && e.mode === "test")).toBe(true);

    const arts = await ctx.db.select().from(artifacts).where(eq(artifacts.missionId, m.id));
    expect(arts.map((a) => a.kind).sort()).toEqual(["plan", "report", "report", "report", "report"]);

    // Every agent message is tied to a real execution.
    const msgs = await ctx.db.select().from(agentMessages).where(and(eq(agentMessages.organizationId, orgId), eq(agentMessages.senderType, "agent")));
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs.every((x) => x.executionId)).toBe(true);

    const usage = await ctx.db.select().from(usageRecords).where(eq(usageRecords.missionId, m.id));
    expect(usage).toHaveLength(5);

    // The final report is stored in the Company Brain as an agent recommendation (not authoritative).
    const [doc] = await ctx.db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.missionId, m.id));
    expect(doc?.trustLevel).toBe("agent_recommendation");
  });

  it("stops at AWAITING_APPROVAL and only executes after the founder approves", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Implement a change [[test:approval]]", createdByUserId: userId });
    await h.drain();
    expect((await mission(m.id)).status).toBe("AWAITING_APPROVAL");
    expect((await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.missionId, m.id), eq(agentExecutions.purpose, "task")))).length).toBe(0);

    const [ap] = await ctx.db.select().from(approvals).where(eq(approvals.missionId, m.id));
    expect(ap?.status).toBe("pending");
    expect(ap?.actionType).toBe("mission.execute");

    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    await h.drain();
    expect((await mission(m.id)).status).toBe("COMPLETED");
    const [after] = await ctx.db.select().from(approvals).where(eq(approvals.id, ap!.id));
    expect(after?.status).toBe("consumed");
    // A consumed approval cannot be reused or revoked.
    await expect(decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" })).rejects.toThrow();
  });

  it("re-plans when the founder requests changes, and rejects expired approvals", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Plan something [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const [ap] = await ctx.db.select().from(approvals).where(eq(approvals.missionId, m.id));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "request_changes", note: "Fewer tasks" });
    await h.drain();
    const after = await mission(m.id);
    expect(after.status).toBe("AWAITING_APPROVAL"); // re-planned, needs approval again
    const pending = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    expect(pending).toHaveLength(1);

    await ctx.db.update(approvals).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(approvals.id, pending[0]!.id));
    await expect(decideApproval(ctx, { organizationId: orgId, approvalId: pending[0]!.id, userId, decision: "approve" })).rejects.toThrow(/expired/);
    expect((await mission(m.id)).status).toBe("AWAITING_APPROVAL");
    await cancelMission(ctx, m.id, orgId, userId);
  });

  it("retries failing tasks with backoff, dead-letters after max attempts, blocks dependents, and recovers on founder retry", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate for edits [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const gather = (await missionTasks(m.id)).find((t) => t.planKey === "gather")!;
    await ctx.db.update(tasks).set({ description: "This always fails [[test:fail]]" }).where(eq(tasks.id, gather.id));
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });

    for (let i = 0; i < 5; i++) {
      await h.drain();
      // Skip the real backoff delay.
      await ctx.db.update(tasks).set({ nextAttemptAt: null }).where(eq(tasks.id, gather.id));
      h.releaseDelayed();
    }
    await h.drain();
    const ts = await missionTasks(m.id);
    const g = ts.find((t) => t.planKey === "gather")!;
    expect(g.status).toBe("failed");
    expect(g.attempt).toBe(3);
    expect(ts.find((t) => t.planKey === "report")!.status).toBe("blocked");
    expect((await mission(m.id)).status).toBe("BLOCKED");
    expect(h.deadLetters.some((d) => d.taskId === gather.id)).toBe(true);
    const failedRuns = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.taskId, gather.id), eq(agentExecutions.status, "failed")));
    expect(failedRuns).toHaveLength(3); // exactly max attempts — no endless retry loop

    // Founder fixes the cause and retries.
    await ctx.db.update(tasks).set({ description: "Gather inputs" }).where(eq(tasks.id, gather.id));
    await retryTask(ctx, gather.id, orgId, userId);
    await h.drain();
    expect((await mission(m.id)).status).toBe("COMPLETED");
  });

  it("treats schema-invalid model output as a retryable failure, never as success", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const t = (await missionTasks(m.id)).find((x) => x.planKey === "analyze")!;
    await ctx.db.update(tasks).set({ description: "returns garbage [[test:invalid]]", maxAttempts: 1 }).where(eq(tasks.id, t.id));
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    await h.drain();
    const [e] = await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.taskId, t.id));
    expect(e?.status).toBe("failed");
    expect(e?.error?.code).toBe("INVALID_OUTPUT");
    expect((await missionTasks(m.id)).find((x) => x.id === t.id)!.status).toBe("failed");
    await cancelMission(ctx, m.id, orgId, userId);
  });

  it("pauses work when the provider hits its usage limit without consuming attempts or switching to paid API", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const t = (await missionTasks(m.id)).find((x) => x.planKey === "gather")!;
    await ctx.db.update(tasks).set({ description: "limit [[test:limited]]" }).where(eq(tasks.id, t.id));
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    await h.drain();

    const [p] = await ctx.db.select().from(providerConfigurations).where(and(eq(providerConfigurations.organizationId, orgId), eq(providerConfigurations.providerKey, "test")));
    expect(p?.health).toBe("limited");
    expect(p?.limitedUntil!.getTime()).toBeGreaterThan(Date.now());
    const task = (await missionTasks(m.id)).find((x) => x.id === t.id)!;
    expect(task.status).toBe("ready");
    expect(task.attempt).toBe(0);
    const n = await ctx.db.select().from(notifications).where(and(eq(notifications.organizationId, orgId), eq(notifications.kind, "provider.issue")));
    expect(n.length).toBeGreaterThan(0);
    // No other provider is enabled and paid fallback is off → nothing else runs.
    const queued = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.missionId, m.id), eq(agentExecutions.status, "queued")));
    expect(queued).toHaveLength(0);

    // When the limit resets, the same task resumes with a fresh execution and the mission completes.
    await ctx.db.update(providerConfigurations).set({ health: "healthy", limitedUntil: null }).where(eq(providerConfigurations.id, p!.id));
    await ctx.db.update(tasks).set({ description: "Gather inputs", nextAttemptAt: null }).where(eq(tasks.id, t.id));
    h.releaseDelayed();
    await h.drain();
    expect((await mission(m.id)).status).toBe("COMPLETED");
    const runs = await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.taskId, t.id));
    expect(runs.map((r) => r.status).sort()).toEqual(["failed", "succeeded"]);
  });

  it("cancels a running execution when the mission is cancelled", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    for (const t of await missionTasks(m.id)) await ctx.db.update(tasks).set({ description: "slow [[test:slow]]" }).where(eq(tasks.id, t.id));
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    // Advance only the tick so executions get queued.
    while (h.tickQueue.length) {
      const { tickMission } = await import("@hq/orchestration");
      await tickMission(ctx, h.tickQueue.shift()!);
    }
    const run = h.startNextExecution();
    await new Promise((r) => setTimeout(r, 300));
    await cancelMission(ctx, m.id, orgId, userId, "test");
    await run.done;
    const [e] = await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.id, run.id));
    expect(e?.status).toBe("cancelled");
    expect((await mission(m.id)).status).toBe("CANCELLED");
    expect((await missionTasks(m.id)).every((t) => t.status === "cancelled")).toBe(true);
    h.executionQueue.length = 0;
    await h.drain();
  });

  it("blocks dispatch when a hard-stop budget is exhausted", async () => {
    const [b] = await ctx.db.insert(budgets).values({ organizationId: orgId, scope: "organization", period: "monthly", limitUsd: "0", hardStop: true }).returning();
    const m = await createMission(ctx, { organizationId: orgId, objective: "Anything", createdByUserId: userId });
    await h.drain();
    const after = await mission(m.id);
    expect(after.status).toBe("BLOCKED");
    expect(after.error).toMatch(/Budget/);
    expect((await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.missionId, m.id), eq(agentExecutions.purpose, "task")))).length).toBe(0);
    await ctx.db.delete(budgets).where(eq(budgets.id, b!.id));
    await cancelMission(ctx, m.id, orgId, userId);
  });

  it("emergency kill switch pauses missions and prevents new execution until resumed", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    const r = await engageKillSwitch(ctx, orgId, userId, "test stop");
    expect(r.pausedMissions).toBeGreaterThan(0);
    await h.drain();
    expect((await mission(m.id)).status).toBe("PAUSED");
    expect((await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.missionId, m.id), eq(agentExecutions.status, "succeeded"), eq(agentExecutions.purpose, "task")))).length).toBe(0);
    const [org] = await ctx.db.select().from(organizations).where(eq(organizations.id, orgId));
    expect(org?.killSwitchEngaged).toBe(true);

    await releaseKillSwitch(ctx, orgId, userId);
    expect((await mission(m.id)).status).toBe("PAUSED"); // release does not auto-resume
    await resumeMission(ctx, m.id, orgId, userId);
    await h.drain();
    expect((await mission(m.id)).status).toBe("COMPLETED");
  });
});

describe("recovery from lost wakeups", () => {
  it("propagates a blocked source task and preserves completed tasks across duplicate ticks", async () => {
    const m = await createMission(ctx, { organizationId: orgId, objective: "Verify the registered source checkout." });
    await ctx.db.update(missions).set({ status: "EXECUTING" }).where(eq(missions.id, m.id));
    const [blocked, dependent] = await ctx.db.insert(tasks).values([
      { organizationId: orgId, missionId: m.id, planKey: "read", title: "Read source", description: "Read source", status: "blocked", lastError: "Missing repository access" },
      { organizationId: orgId, missionId: m.id, planKey: "report", title: "Report", description: "Report", status: "pending" },
      { organizationId: orgId, missionId: m.id, planKey: "done", title: "Prior work", description: "Prior work", status: "completed" },
    ]).returning();
    await ctx.db.insert(taskDependencies).values({ taskId: dependent!.id, dependsOnTaskId: blocked!.id });
    await Promise.all([tickMission(ctx, m.id), tickMission(ctx, m.id)]);
    expect((await mission(m.id)).status).toBe("BLOCKED");
    expect((await missionTasks(m.id)).find((t) => t.planKey === "done")?.status).toBe("completed");
    expect((await missionTasks(m.id)).find((t) => t.planKey === "report")?.status).toBe("blocked");
    expect(await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.missionId, m.id))).toHaveLength(0);
  });

  it("the maintenance sweep finds an executing mission whose next task was never promoted", async () => {
    const { missionsNeedingTick, tickMission } = await import("@hq/orchestration");
    const m = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const [ap] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap!.id, userId, decision: "approve" });
    await h.drain();
    expect((await mission(m.id)).status).toBe("COMPLETED");

    // Recreate the live failure: deps complete, dependent still pending, no tick queued.
    const m2 = await createMission(ctx, { organizationId: orgId, objective: "Gate [[test:approval]]", createdByUserId: userId });
    await h.drain();
    const [ap2] = await ctx.db.select().from(approvals).where(and(eq(approvals.missionId, m2.id), eq(approvals.status, "pending")));
    await decideApproval(ctx, { organizationId: orgId, approvalId: ap2!.id, userId, decision: "approve" });
    while (h.tickQueue.length) await tickMission(ctx, h.tickQueue.shift()!);
    while (h.executionQueue.length) {
      const run = h.startNextExecution();
      await run.done;
    }
    h.tickQueue.length = 0; // drop the wakeups, as the racy dedupe did
    const report = (await missionTasks(m2.id)).find((t) => t.planKey === "report")!;
    expect(report.status).toBe("pending");
    expect(await missionsNeedingTick(ctx.db)).toContain(m2.id);
    for (const id of await missionsNeedingTick(ctx.db)) await tickMission(ctx, id);
    await h.drain();
    expect((await mission(m2.id)).status).toBe("COMPLETED");
  });
});

describe("organization structure", () => {
  it("core team forms one connected reporting tree regardless of hiring order", async () => {
    const { agents: agentsT } = await import("@hq/database");
    const { hireAgent } = await import("@hq/orchestration");
    const rows = await ctx.db.select().from(agentsT).where(eq(agentsT.organizationId, orgId));
    const roots = rows.filter((r) => !r.reportsToAgentId);
    expect(roots.map((r) => r.templateKey)).toEqual(["chief-of-staff"]);
    const byKey = new Map(rows.map((r) => [r.templateKey, r]));
    expect(byKey.get("backend-engineer")!.reportsToAgentId).toBe(byKey.get("cto")!.id); // EM not hired → CTO
    // Hiring the Engineering Manager later re-parents the engineers under them.
    const em = await ctx.db.transaction((tx) => hireAgent(tx, orgId, "engineering-manager"));
    const [be] = await ctx.db.select().from(agentsT).where(eq(agentsT.id, byKey.get("backend-engineer")!.id));
    expect(be!.reportsToAgentId).toBe(em.id);
  });
});

describe("governance invariants", () => {
  it("isolates product context and mission creation across organizations", async () => {
    const other = await seedOrg(ctx, "Separate organization");
    const [product] = await ctx.db.insert(products).values({ organizationId: other.org.id, name: "Private", slug: "private" }).returning();
    const productId = product!.id;
    expect(await productContext(ctx.db, orgId, productId)).toBeNull();
    expect((await productContext(ctx.db, other.org.id, productId))?.product.id).toBe(productId);
    await expect(createMission(ctx, { organizationId: orgId, objective: "Scheduled review", productId, source: "schedule" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("links product missions created without a productId (chat, recommendation, auto-detect UI) and keeps the link through execution", async () => {
    const s = await seedOrg(ctx, "Product resolution");
    const org = s.org.id;
    const [web] = await ctx.db.insert(products).values({ organizationId: org, name: "Zephyr", slug: "zephyr", liveUrl: "https://zephyr-shop.example" }).returning();
    await ctx.db.insert(productIntegrations).values({ organizationId: org, productId: web!.id, kind: "vercel", status: "connected", config: { projectId: "prj_test", projectName: "zephyr-web" } });
    // One product + clearly product work, no name mentioned: selected automatically.
    const m = await createMission(ctx, { organizationId: org, objective: "Report the latest Vercel deployment status and commit." });
    expect(m.productId).toBe(web!.id);
    await h.drain();
    const execs = await ctx.db.select().from(agentExecutions).where(and(eq(agentExecutions.missionId, m.id), eq(agentExecutions.purpose, "task")));
    expect(execs.length).toBeGreaterThan(0);
    for (const e of execs) expect((e.input as { resources?: { productId?: string; vercel?: boolean } }).resources).toMatchObject({ productId: web!.id, vercel: true });
    // Generic org-wide work stays unlinked.
    expect((await createMission(ctx, { organizationId: org, objective: "Draft a hiring plan for next quarter." })).productId).toBeNull();

    const [api] = await ctx.db.insert(products).values({ organizationId: org, name: "Ledger API", slug: "ledger-api" }).returning();
    await ctx.db.insert(productIntegrations).values({ organizationId: org, productId: api!.id, kind: "github", status: "connected", config: { repository: "acme/ledger-service" } });
    // Several products and nothing identifies one: refuse rather than create an unlinked product mission.
    await expect(createMission(ctx, { organizationId: org, objective: "Fix the failing production build." }))
      .rejects.toMatchObject({ code: "BAD_REQUEST", details: { reason: "PRODUCT_REQUIRED", candidates: expect.arrayContaining([{ id: web!.id, name: "Zephyr" }, { id: api!.id, name: "Ledger API" }]) } });
    // Resolved from context: repo name, live URL host, product name, legacy prefix.
    expect((await createMission(ctx, { organizationId: org, objective: "Review open bugs in acme/ledger-service." })).productId).toBe(api!.id);
    expect((await createMission(ctx, { organizationId: org, objective: "Why is zephyr-shop.example slow?" })).productId).toBe(web!.id);
    expect((await createMission(ctx, { organizationId: org, title: "Ledger API rollback plan", objective: "Prepare a rollback plan." })).productId).toBe(api!.id);
    expect((await createMission(ctx, { organizationId: org, objective: "[Product: Zephyr] Audit the checkout." })).productId).toBe(web!.id);
    // Both named: ambiguous. Explicit organization-wide choice is respected.
    await expect(createMission(ctx, { organizationId: org, objective: "Compare Zephyr and Ledger API deploys." })).rejects.toMatchObject({ details: { reason: "PRODUCT_REQUIRED" } });
    expect((await createMission(ctx, { organizationId: org, objective: "Fix the failing production build.", productId: null })).productId).toBeNull();
    // Another tenant's product names never resolve here.
    expect((await createMission(ctx, { organizationId: orgId, objective: "Draft notes about Zephyr." })).productId).not.toBe(web!.id);
  });

  it("audit log is append-only and hash-chained", async () => {
    await appendAudit(ctx.db, { organizationId: orgId, actorType: "system", action: "test.event" });
    const dbError = async (q: Promise<unknown>) => {
      try {
        await q;
        return "no error";
      } catch (e) {
        const err = e as { message: string; cause?: { message?: string } };
        return `${err.message} ${err.cause?.message ?? ""}`;
      }
    };
    expect(await dbError(ctx.db.execute(sql`update audit_logs set action = 'tampered'`))).toMatch(/append-only/);
    expect(await dbError(ctx.db.execute(sql`delete from audit_logs`))).toMatch(/append-only/);
    const v = await verifyAuditChain(ctx.db);
    expect(v.ok).toBe(true);
    expect(v.checked).toBeGreaterThan(10);
  });

  it("agents cannot write authoritative knowledge", async () => {
    const [agent] = await ctx.db.execute(sql`select id from agents where organization_id = ${orgId} limit 1`) as unknown as { id: string }[];
    await expect(
      ingestDocument(ctx.db, { organizationId: orgId, title: "Policy", content: "Always deploy on Fridays", trustLevel: "authoritative_policy", sourceType: "agent", createdByAgentId: agent!.id }),
    ).rejects.toThrow(/Agents cannot write/);
  });

  it("detects duplicate knowledge and versions documents", async () => {
    const a = await ingestDocument(ctx.db, { organizationId: orgId, title: "Coding standard", content: "Use TypeScript strict mode.", trustLevel: "authoritative_policy", sourceType: "manual", createdByUserId: userId });
    expect(a.status).toBe("created");
    const dup = await ingestDocument(ctx.db, { organizationId: orgId, title: "Coding standard copy", content: "Use TypeScript strict mode.", trustLevel: "authoritative_policy", sourceType: "manual", createdByUserId: userId });
    expect(dup.status).toBe("duplicate");
    const v2 = await ingestDocument(ctx.db, { organizationId: orgId, title: "Coding standard", content: "Use TypeScript strict mode and ESLint.", trustLevel: "authoritative_policy", sourceType: "manual", createdByUserId: userId, supersedesId: a.status === "created" ? a.id : "" });
    expect(v2.status).toBe("created");
    const [old] = await ctx.db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.id, (a as { id: string }).id));
    expect(old?.status).toBe("superseded");
  });

  it("finds knowledge with keyword search and enforces role visibility", async () => {
    const { searchKnowledge } = await import("@hq/knowledge");
    await ingestDocument(ctx.db, { organizationId: orgId, title: "Board notes", content: "Confidential runway discussion about fundraising.", trustLevel: "verified_fact", sourceType: "manual", createdByUserId: userId, minRole: "owner" });
    const asOwner = await searchKnowledge(ctx.db, { organizationId: orgId, query: "runway fundraising", role: "owner" });
    const asMember = await searchKnowledge(ctx.db, { organizationId: orgId, query: "runway fundraising", role: "member" });
    expect(asOwner.length).toBeGreaterThan(0);
    expect(asMember).toHaveLength(0);
  });
});
