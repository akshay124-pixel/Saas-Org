import { Queue, Worker } from "bullmq";
import { and, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { missions, providerConfigurations, schedules } from "@hq/database";
import { createMission, createRuntime, emitEvent, expireApprovals, isRunnableSchedule, missionsNeedingTick, recoverStaleExecutions, requeueOrphans } from "@hq/orchestration";
import { QUEUES } from "@hq/shared";

/**
 * Scheduler process (run exactly one):
 *  - Mirrors enabled rows of `schedules` into BullMQ job schedulers (persisted in Redis,
 *    survive restarts) and launches missions when they fire.
 *  - Runs maintenance sweeps: crashed-worker recovery, orphaned queue items, approval expiry,
 *    provider limit resets, and missions waiting on backoff.
 */
const { ctx, infra, close } = createRuntime("scheduler");
const scheduleQueue = new Queue(QUEUES.schedules, { connection: infra.raw.redis.duplicate() });
const ACTIVE = ["DRAFT", "ANALYZING", "PLANNING", "AWAITING_APPROVAL", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "RETRYING", "PAUSED", "BLOCKED"] as const;

async function syncSchedules() {
  const rows = await ctx.db.select().from(schedules);
  const existing = await scheduleQueue.getJobSchedulers(0, -1);
  const wanted = new Set<string>();
  for (const s of rows) {
    const id = `schedule:${s.id}`;
    if (!s.enabled) continue;
    if (!isRunnableSchedule(s.cron, s.timezone)) {
      const lastStatus = "invalid schedule";
      if (s.nextRunAt || s.lastStatus !== lastStatus) {
        await ctx.db.update(schedules).set({ lastStatus, nextRunAt: null })
          .where(and(eq(schedules.id, s.id), eq(schedules.cron, s.cron), eq(schedules.timezone, s.timezone)));
      }
      continue;
    }
    wanted.add(id);
    await scheduleQueue.upsertJobScheduler(id, { pattern: s.cron, tz: s.timezone }, { name: "fire", data: { scheduleId: s.id } });
    const sched = existing.find((e) => e.key === id || e.id === id);
    const next = sched?.next ? new Date(sched.next) : null;
    if (next && next.getTime() !== s.nextRunAt?.getTime()) await ctx.db.update(schedules).set({ nextRunAt: next }).where(eq(schedules.id, s.id));
  }
  for (const e of existing) {
    const key = e.key ?? e.id;
    if (key && !wanted.has(key)) await scheduleQueue.removeJobScheduler(key);
  }
  for (const s of rows) if (!s.enabled && s.nextRunAt) await ctx.db.update(schedules).set({ nextRunAt: null }).where(eq(schedules.id, s.id));
}

const fireWorker = new Worker(
  QUEUES.schedules,
  async (job) => {
    const [s] = await ctx.db.select().from(schedules).where(eq(schedules.id, String(job.data.scheduleId))).limit(1);
    if (!s || !s.enabled || !isRunnableSchedule(s.cron, s.timezone)) return;
    // Concurrency policy "skip": do not launch while the previous run is still active.
    if (s.concurrencyPolicy === "skip" && s.lastMissionId) {
      const [prev] = await ctx.db.select({ status: missions.status }).from(missions).where(and(eq(missions.id, s.lastMissionId), inArray(missions.status, [...ACTIVE]))).limit(1);
      if (prev) {
        await ctx.db.update(schedules).set({ lastRunAt: new Date(), lastStatus: `skipped: previous run ${prev.status}` }).where(eq(schedules.id, s.id));
        await emitEvent(ctx, ctx.db, { organizationId: s.organizationId, type: "schedule.skipped", summary: `${s.name} skipped — previous run still ${prev.status}`, subjectType: "schedule", subjectId: s.id });
        return;
      }
    }
    const m = await createMission(ctx, {
      organizationId: s.organizationId,
      objective: s.target.objective,
      title: `${s.target.title} — ${new Date().toISOString().slice(0, 10)}`,
      productId: s.productId,
      source: "schedule",
      budgetUsd: s.target.budgetUsd ?? null,
    });
    await ctx.db.update(schedules).set({ lastRunAt: new Date(), lastStatus: "launched", lastMissionId: m.id }).where(eq(schedules.id, s.id));
  },
  { connection: infra.raw.redis.duplicate(), concurrency: 2 },
);
fireWorker.on("failed", (job, err) => ctx.log.error({ jobId: job?.id, err: err.message }, "schedule fire failed"));

async function maintenance() {
  try {
    const stale = await recoverStaleExecutions(ctx);
    const orphans = await requeueOrphans(ctx);
    const expired = await expireApprovals(ctx);
    // Provider limits that have reset become routable again (health re-verified on use).
    await ctx.db
      .update(providerConfigurations)
      .set({ health: "unknown", limitedUntil: null })
      .where(and(eq(providerConfigurations.health, "limited"), isNotNull(providerConfigurations.limitedUntil), lt(providerConfigurations.limitedUntil, new Date())));
    for (const id of await missionsNeedingTick(ctx.db)) await ctx.queues.enqueueTick(id);
    await syncSchedules();
    if (stale || orphans || expired) ctx.log.info({ stale, orphans, expired }, "maintenance sweep");
  } catch (e) {
    ctx.log.error({ err: (e as Error).message }, "maintenance failed");
  }
}

await maintenance();
const timer = setInterval(maintenance, 30_000);
ctx.log.info("scheduler ready");

async function shutdown() {
  clearInterval(timer);
  await Promise.allSettled([fireWorker.close(), scheduleQueue.close()]);
  await close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
