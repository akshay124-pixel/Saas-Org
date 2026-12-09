import { startProviderHealthWorker } from "./provider-health";
import os from "node:os";
import { Worker } from "bullmq";
import { createRuntime, runExecution, tickMission } from "@hq/orchestration";
import { CANCEL_CHANNEL, QUEUES } from "@hq/shared";

/**
 * Worker process: runs agent executions and mission orchestration ticks.
 * Horizontally scalable — run more processes for more throughput. Each execution is claimed
 * atomically in Postgres, so duplicate queue deliveries cannot double-run work.
 */
const { ctx, infra, config, close } = createRuntime("worker");
const workerId = `${os.hostname()}:${process.pid}`;
const running = new Map<string, AbortController>();

// Cancellation fan-in: any process can publish an execution id to cancel it.
const sub = infra.raw.redis.duplicate();
await sub.subscribe(CANCEL_CHANNEL);
sub.on("message", (_channel, executionId) => {
  const ctrl = running.get(executionId);
  if (ctrl) {
    ctx.log.info({ executionId }, "cancellation requested");
    ctrl.abort();
  }
});

const executions = new Worker(
  QUEUES.agentExecutions,
  async (job) => {
    const executionId = String(job.data.executionId);
    const ctrl = new AbortController();
    running.set(executionId, ctrl);
    try {
      ctx.log.info({ executionId }, "execution start");
      await runExecution(ctx, executionId, workerId, ctrl.signal);
      ctx.log.info({ executionId }, "execution end");
    } finally {
      running.delete(executionId);
    }
  },
  {
    connection: infra.raw.redis.duplicate(),
    concurrency: config.WORKER_CONCURRENCY,
    // CLI executions can run for many minutes; BullMQ renews the lock automatically.
    lockDuration: 120_000,
    stalledInterval: 60_000,
    maxStalledCount: 1,
  },
);

const ticks = new Worker(
  QUEUES.orchestrator,
  async (job) => {
    await tickMission(ctx, String(job.data.missionId));
  },
  { connection: infra.raw.redis.duplicate(), concurrency: 4 },
);

const health = startProviderHealthWorker(ctx.providers, infra.raw.redis.duplicate(), running);

for (const w of [executions, ticks, health]) {
  w.on("failed", (job, err) => ctx.log.error({ queue: w.name, jobId: job?.id, err: err.message }, "job failed"));
  w.on("error", (err) => ctx.log.error({ queue: w.name, err: err.message }, "worker error"));
}

ctx.log.info({ workerId, concurrency: config.WORKER_CONCURRENCY, providers: [...ctx.providers.keys()] }, "worker ready");

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  ctx.log.info({ signal, inFlight: running.size }, "shutting down");
  // Stop taking new jobs; give running executions a grace period, then cancel them.
  const grace = setTimeout(() => {
    for (const c of running.values()) c.abort();
  }, 30_000);
  await Promise.allSettled([executions.close(), ticks.close(), health.close()]);
  clearTimeout(grace);
  await sub.quit().catch(() => {});
  await close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
