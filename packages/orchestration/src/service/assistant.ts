import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { buildAssistantPrompt } from "@hq/agent-runtime";
import { agentMessages, agents, approvals, conversations, missions, organizations, products, type DbOrTx } from "@hq/database";
import type { HqContext } from "./context";
import { countOf, createExecution } from "./missions";

/** Factual snapshot of the organization, built from the database (no model involvement). */
export async function orgSnapshot(db: DbOrTx, orgId: string): Promise<string> {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
  const ms = await db.select({ title: missions.title, status: missions.status, summary: missions.summary }).from(missions).where(eq(missions.organizationId, orgId)).orderBy(desc(missions.updatedAt)).limit(10);
  const ag = await db.select({ title: agents.title, status: agents.status, rt: agents.runtimeState }).from(agents).where(eq(agents.organizationId, orgId));
  const ps = await db.select({ name: products.name, liveUrl: products.liveUrl, status: products.status }).from(products).where(eq(products.organizationId, orgId));
  const pending = await countOf(db, sql`select count(*)::int as n from approvals where organization_id = ${orgId} and status = 'pending'`);
  return [
    `Organization: ${org?.name} (time zone ${org?.timezone}); kill switch ${org?.killSwitchEngaged ? "ENGAGED" : "off"}`,
    `Products: ${ps.map((p) => `${p.name} [${p.status}] ${p.liveUrl ?? ""}`).join("; ") || "none registered"}`,
    `Agents (${ag.length}): ${ag.map((a) => `${a.title} (${a.status}/${a.rt})`).join(", ") || "none"}`,
    `Pending approvals: ${pending}`,
    `Recent missions:\n${ms.map((m) => `- [${m.status}] ${m.title}${m.summary ? ` — ${m.summary.slice(0, 200)}` : ""}`).join("\n") || "- none"}`,
  ].join("\n");
}

export async function getOrCreateAssistantConversation(db: DbOrTx, orgId: string) {
  const [c] = await db.select().from(conversations).where(and(eq(conversations.organizationId, orgId), eq(conversations.kind, "assistant"))).orderBy(desc(conversations.createdAt)).limit(1);
  if (c) return c;
  const [created] = await db.insert(conversations).values({ organizationId: orgId, kind: "assistant", title: "CEO Assistant" }).returning();
  return created!;
}

/** Founder message → Chief of Staff execution (purpose "assistant"). Returns the execution id. */
export async function askAssistant(ctx: HqContext, orgId: string, userId: string, text: string): Promise<{ executionId?: string; conversationId: string; error?: string }> {
  let executionId: string | undefined;
  let conversationId = "";
  let error: string | undefined;
  await ctx.db.transaction(async (tx) => {
    const conv = await getOrCreateAssistantConversation(tx, orgId);
    conversationId = conv.id;
    await tx.insert(agentMessages).values({ organizationId: orgId, conversationId: conv.id, senderType: "user", senderUserId: userId, kind: "message", body: text });
    const [cos] = await tx.select().from(agents).where(and(eq(agents.organizationId, orgId), eq(agents.templateKey, "chief-of-staff"), inArray(agents.status, ["available"]))).limit(1);
    if (!cos) {
      error = "Hire a Chief of Staff agent first.";
      return;
    }
    const history = (
      await tx.select({ senderType: agentMessages.senderType, body: agentMessages.body }).from(agentMessages).where(eq(agentMessages.conversationId, conv.id)).orderBy(desc(agentMessages.createdAt)).limit(11)
    )
      .reverse()
      .slice(0, -1)
      .map((m) => ({ role: (m.senderType === "user" ? "founder" : "assistant") as "founder" | "assistant", text: m.body.slice(0, 1500) }));
    const prompt = buildAssistantPrompt({ question: text, orgSnapshot: await orgSnapshot(tx, orgId), history });
    const r = await createExecution(ctx, tx, {
      mission: null,
      organizationId: orgId,
      agent: cos,
      purpose: "assistant",
      idempotencyKey: `assistant:${conv.id}:${Date.now()}`,
      schemaKey: "assistant_reply",
      prompt,
      tools: { workspaceRead: false, workspaceWrite: false, runCommands: [], webAccess: false },
      tier: "standard",
      taskId: null,
      attempt: 1,
      extraInput: { assistantConversationId: conv.id },
    });
    executionId = r.executionId;
    if (!executionId) error = "No execution provider is available right now. Configure one in Settings → Providers.";
  });
  if (executionId) await ctx.queues.enqueueExecution(executionId);
  return { executionId, conversationId, error };
}

export { approvals };
