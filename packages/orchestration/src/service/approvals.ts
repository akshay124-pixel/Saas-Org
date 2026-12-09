import { and, eq, lt, sql } from "drizzle-orm";
import { approvals, decisions, missions, type DbOrTx } from "@hq/database";
import { getAction, verifyApproval } from "@hq/policy-engine";
import { hashParams, redactDeep } from "@hq/shared";
import { appendAudit } from "./audit";
import type { HqContext } from "./context";
import { emitEvent, notify } from "./events";
import { setMissionStatus, type Mission } from "./missions";

export interface ApprovalRequestInput {
  organizationId: string;
  missionId?: string | null;
  taskId?: string | null;
  requestedByAgentId?: string | null;
  actionType: string;
  actionParams: Record<string, unknown>;
  title: string;
  reason: string;
  expectedBenefit?: string | null;
  estimatedCostUsd?: number | null;
  riskLevel: "low" | "medium" | "high" | "critical";
  affectedResources: string[];
  alternatives: string[];
  evidence: { label: string; ref?: string }[];
  rollbackPlan?: string | null;
  expiresInHours?: number;
}

export async function createApprovalRequest(ctx: HqContext, tx: DbOrTx, i: ApprovalRequestInput): Promise<string> {
  const params = redactDeep(i.actionParams);
  const paramsHash = hashParams(params);
  // De-duplicate identical pending requests.
  const [dup] = await tx
    .select({ id: approvals.id })
    .from(approvals)
    .where(and(eq(approvals.organizationId, i.organizationId), eq(approvals.actionType, i.actionType), eq(approvals.paramsHash, paramsHash), eq(approvals.status, "pending")))
    .limit(1);
  if (dup) return dup.id;
  const def = getAction(i.actionType);
  const [row] = await tx
    .insert(approvals)
    .values({
      organizationId: i.organizationId,
      missionId: i.missionId ?? null,
      taskId: i.taskId ?? null,
      requestedByAgentId: i.requestedByAgentId ?? null,
      actionType: i.actionType,
      actionParams: params,
      paramsHash,
      title: i.title,
      reason: i.reason,
      expectedBenefit: i.expectedBenefit ?? null,
      estimatedCostUsd: i.estimatedCostUsd != null ? String(i.estimatedCostUsd) : null,
      riskLevel: def && rank(def.risk) > rank(i.riskLevel) ? def.risk : i.riskLevel,
      affectedResources: i.affectedResources,
      alternatives: i.alternatives,
      evidence: i.evidence,
      rollbackPlan: i.rollbackPlan ?? null,
      expiresAt: new Date(Date.now() + (i.expiresInHours ?? 72) * 3_600_000),
    })
    .returning({ id: approvals.id });
  await emitEvent(ctx, tx, { organizationId: i.organizationId, type: "approval.requested", summary: `Approval requested: ${i.title}`, subjectType: "approval", subjectId: row!.id, actorType: i.requestedByAgentId ? "agent" : "system", actorId: i.requestedByAgentId ?? null });
  await notify(ctx, tx, { organizationId: i.organizationId, kind: "approval.requested", title: `Approval needed: ${i.title}`, body: i.reason.slice(0, 400), link: `/approvals?id=${row!.id}`, severity: i.riskLevel === "critical" || i.riskLevel === "high" ? "high" : "medium" });
  return row!.id;
}

const rank = (r: string) => ({ low: 0, medium: 1, high: 2, critical: 3 })[r] ?? 1;

export type Decision = "approve" | "reject" | "request_changes" | "defer" | "revoke";

export async function decideApproval(ctx: HqContext, input: { organizationId: string; approvalId: string; userId: string; decision: Decision; note?: string; ip?: string | null }) {
  let tickMission: string | null = null;
  await ctx.db.transaction(async (tx) => {
    const [a] = await tx.select().from(approvals).where(and(eq(approvals.id, input.approvalId), eq(approvals.organizationId, input.organizationId))).for("update").limit(1);
    if (!a) throw new Error("Approval not found");
    const now = new Date();
    if (input.decision === "revoke") {
      if (a.status !== "approved") throw new Error("Only approved, unconsumed approvals can be revoked");
      if (a.consumedAt) throw new Error("This approval was already used; the action cannot be revoked here");
    } else {
      if (!["pending", "deferred"].includes(a.status)) throw new Error(`Approval is already ${a.status}`);
      if (a.expiresAt <= now) {
        await tx.update(approvals).set({ status: "expired" }).where(eq(approvals.id, a.id));
        throw new Error("Approval request has expired");
      }
    }
    const status = { approve: "approved", reject: "rejected", request_changes: "changes_requested", defer: "deferred", revoke: "revoked" }[input.decision] as typeof a.status;
    await tx.update(approvals).set({ status, decidedByUserId: input.userId, decidedAt: now, decisionNote: input.note ?? null }).where(eq(approvals.id, a.id));
    await appendAudit(tx, {
      organizationId: input.organizationId,
      actorType: "user",
      actorId: input.userId,
      action: `approval.${input.decision}`,
      targetType: "approval",
      targetId: a.id,
      metadata: { actionType: a.actionType, paramsHash: a.paramsHash, note: input.note },
      ip: input.ip,
    });
    if (input.decision === "approve" || input.decision === "reject") {
      await tx.insert(decisions).values({
        organizationId: input.organizationId,
        missionId: a.missionId,
        approvalId: a.id,
        title: a.title,
        decision: input.decision === "approve" ? "Approved" : "Rejected",
        rationale: input.note ?? null,
        decidedByUserId: input.userId,
      });
    }
    await emitEvent(ctx, tx, { organizationId: input.organizationId, type: "approval.decided", summary: `${a.title}: ${status}`, subjectType: "approval", subjectId: a.id, actorType: "user", actorId: input.userId, payload: { status } });

    // Mission plan approvals drive the mission state machine.
    if (a.actionType === "mission.execute" && a.missionId) {
      const [m] = await tx.select().from(missions).where(eq(missions.id, a.missionId)).limit(1);
      if (m && m.status === "AWAITING_APPROVAL") {
        if (input.decision === "approve") {
          const check = verifyApproval({ ...a, status: "approved" }, "mission.execute", a.actionParams);
          if (!check.ok) throw new Error(`Approval cannot be applied: ${check.reason}`);
          await tx.update(approvals).set({ status: "consumed", consumedAt: now }).where(eq(approvals.id, a.id));
          await setMissionStatus(ctx, tx, m, "APPROVED", {}, "plan approved by founder");
          tickMission = m.id;
        } else if (input.decision === "reject") {
          await setMissionStatus(ctx, tx, m, "CANCELLED", { error: `Plan rejected: ${input.note ?? ""}` }, "plan rejected by founder");
        } else if (input.decision === "request_changes") {
          // Re-plan with the founder's feedback; the old tasks are discarded.
          await tx.execute(sql`delete from tasks where mission_id = ${m.id}`);
          await tx.update(missions).set({ plan: { planningAttempts: 0, revisionNote: input.note ?? "The founder requested changes." } }).where(eq(missions.id, m.id));
          await setMissionStatus(ctx, tx, { ...m, plan: null } as Mission, "PLANNING", {}, "founder requested plan changes");
          tickMission = m.id;
        }
      }
    }
  });
  if (tickMission) await ctx.queues.enqueueTick(tickMission);
}

/** Marks overdue pending approvals expired. A renewed request is needed afterwards. */
export async function expireApprovals(ctx: HqContext): Promise<number> {
  const rows = await ctx.db
    .update(approvals)
    .set({ status: "expired" })
    .where(and(sql`${approvals.status} in ('pending','deferred')`, lt(approvals.expiresAt, new Date())))
    .returning({ id: approvals.id, organizationId: approvals.organizationId, title: approvals.title });
  for (const r of rows) {
    await emitEvent(ctx, ctx.db, { organizationId: r.organizationId, type: "approval.expired", summary: `Approval expired: ${r.title}`, subjectType: "approval", subjectId: r.id });
  }
  return rows.length;
}
