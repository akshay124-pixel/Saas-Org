import { and, eq, inArray } from "drizzle-orm";
import { agentExecutions, missions, organizations } from "@hq/database";
import { appendAudit } from "./audit";
import type { HqContext } from "./context";
import { emitEvent, notify } from "./events";
import { setMissionStatus } from "./missions";
import type { MissionStatus } from "../state-machine";

const PAUSABLE: MissionStatus[] = ["DRAFT", "ANALYZING", "PLANNING", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "RETRYING"];

/**
 * Emergency stop. Blocks all new executions (checked by tick, dispatch and worker), requests
 * cancellation of everything in flight, and pauses active missions. Reports operations that
 * cannot be cancelled (none run today: external actions only execute after explicit approval).
 */
export async function engageKillSwitch(ctx: HqContext, orgId: string, userId: string, reason: string, ip?: string | null) {
  const cancelIds: string[] = [];
  let pausedMissions = 0;
  await ctx.db.transaction(async (tx) => {
    await tx.update(organizations).set({ killSwitchEngaged: true, killSwitchReason: reason, killSwitchAt: new Date() }).where(eq(organizations.id, orgId));
    const inflight = await tx
      .update(agentExecutions)
      .set({ cancelRequestedAt: new Date() })
      .where(and(eq(agentExecutions.organizationId, orgId), inArray(agentExecutions.status, ["queued", "running", "waiting_input"])))
      .returning({ id: agentExecutions.id });
    cancelIds.push(...inflight.map((r) => r.id));
    const active = await tx.select().from(missions).where(and(eq(missions.organizationId, orgId), inArray(missions.status, PAUSABLE)));
    for (const m of active) {
      await setMissionStatus(ctx, tx, m, "PAUSED", { resumeStatus: m.status }, "emergency kill switch");
      pausedMissions++;
    }
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "killswitch.engage", metadata: { reason, cancelled: cancelIds.length, pausedMissions }, ip });
    await emitEvent(ctx, tx, { organizationId: orgId, type: "killswitch.engaged", summary: `Emergency stop engaged: ${reason}`, actorType: "user", actorId: userId });
    await notify(ctx, tx, { organizationId: orgId, kind: "killswitch", title: "Emergency stop engaged", body: `${cancelIds.length} execution(s) cancelling, ${pausedMissions} mission(s) paused.`, severity: "critical", link: "/settings" });
  });
  // Mark queued ones cancelled immediately; running ones are killed by their worker.
  await ctx.db
    .update(agentExecutions)
    .set({ status: "cancelled", finishedAt: new Date(), error: { code: "CANCELLED", message: "Kill switch engaged", retryable: false } })
    .where(and(eq(agentExecutions.organizationId, orgId), eq(agentExecutions.status, "queued")));
  for (const id of cancelIds) await ctx.signalCancel(id);
  return { cancellationRequested: cancelIds.length, pausedMissions, nonCancellable: [] as string[] };
}

export async function releaseKillSwitch(ctx: HqContext, orgId: string, userId: string, ip?: string | null) {
  await ctx.db.transaction(async (tx) => {
    await tx.update(organizations).set({ killSwitchEngaged: false, killSwitchReason: null, killSwitchAt: null }).where(eq(organizations.id, orgId));
    await appendAudit(tx, { organizationId: orgId, actorType: "user", actorId: userId, action: "killswitch.release", ip });
    await emitEvent(ctx, tx, { organizationId: orgId, type: "killswitch.released", summary: "Emergency stop released. Paused missions stay paused until resumed.", actorType: "user", actorId: userId });
  });
}
