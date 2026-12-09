import { defaultRepeatStrategy, Queue } from "bullmq";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HealthResult } from "@hq/provider-adapters";
import { Redis } from "ioredis";
import { CANCEL_CHANNEL, HqError, QUEUES, realtimeChannel } from "@hq/shared";
import type { QueueBridge, RealtimeMessage } from "./context";

export function isRunnableSchedule(pattern: string, timezone = "UTC"): boolean {
  if (pattern.trim().split(/\s+/).length !== 5) return false;
  try {
    return defaultRepeatStrategy(Date.now(), { pattern, tz: timezone }) !== undefined;
  } catch {
    return false;
  }
}

export function redisConnection(url: string) {
  return new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true, lazyConnect: false });
}

export interface Infra {
  checkCliHealth(providerKey: string, signal: AbortSignal): Promise<HealthResult>;
  queues: QueueBridge;
  publish(orgId: string, msg: RealtimeMessage): Promise<void>;
  signalCancel(executionId: string): Promise<void>;
  close(): Promise<void>;
  raw: { executions: Queue; orchestrator: Queue; deadLetter: Queue; redis: Redis };
}

export function createInfra(redisUrl: string): Infra {
  const redis = redisConnection(redisUrl);
  const opts = { connection: redis.duplicate() };
  const executions = new Queue(QUEUES.agentExecutions, opts);
  const orchestrator = new Queue(QUEUES.orchestrator, opts);
  const deadLetter = new Queue(QUEUES.deadLetter, opts);
  const healthRedis = redis.duplicate({ commandTimeout: 3000, maxRetriesPerRequest: 1 });
  const health = new Queue<{ providerKey: string; deadline: number }, HealthResult>(QUEUES.providerHealth, { connection: healthRedis });
  return {
    async checkCliHealth(providerKey, requestSignal) {
      const id = randomUUID();
      const timeout = 45_000;
      const deadline = Date.now() + timeout;
      const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(timeout)]);
      try {
        signal.throwIfAborted();
        if (healthRedis.status !== "ready") throw new Error("Redis is offline");
        await health.add("check", { providerKey, deadline }, { jobId: id, attempts: 1, removeOnComplete: { age: 60, count: 1000 }, removeOnFail: 100 });
        while (!signal.aborted) {
          const job = await health.getJob(id);
          if (!job || job.failedReason) throw new Error("Health job failed");
          signal.throwIfAborted();
          if (job.returnvalue) return job.returnvalue;
          await delay(250, undefined, { signal });
        }
      } catch {
        if (!signal.aborted) throw new HqError("PROVIDER_UNAVAILABLE", "Worker health check failed. Check Redis connectivity and worker logs, then retry.");
      }
      // Remove waiting work and interrupt a probe already claimed by a worker.
      void health.remove(id).catch(() => {});
      void redis.publish(CANCEL_CHANNEL, id).catch(() => {});
      if (requestSignal.aborted) throw new HqError("CANCELLED", "Provider check cancelled");
      throw new HqError("TIMEOUT", "Provider check timed out. Check that the worker is running and connected to Redis.");
    },
    raw: { executions, orchestrator, deadLetter, redis },
    queues: {
      async enqueueExecution(executionId, delayMs) {
        // Job id = execution id: re-enqueueing an existing job is a no-op (idempotent).
        await executions.add("run", { executionId }, { jobId: executionId, delay: delayMs, attempts: 1, removeOnComplete: 1000, removeOnFail: 5000 });
      },
      async enqueueTick(missionId, delayMs) {
        // No custom jobId: BullMQ silently drops an add whose id still exists (active or retained),
        // which loses wakeups that race with a running tick. Ticks are idempotent and serialized by a
        // per-mission advisory lock, so duplicates are harmless; lost ticks are not.
        await orchestrator.add("tick", { missionId }, { delay: delayMs, attempts: 3, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: 500, removeOnFail: 2000 });
      },
      async deadLetter(payload) {
        await deadLetter.add("dead", payload, { removeOnComplete: false, removeOnFail: false });
      },
    },
    async publish(orgId, msg) {
      await redis.publish(realtimeChannel(orgId), JSON.stringify(msg));
    },
    async signalCancel(executionId) {
      await redis.publish(CANCEL_CHANNEL, executionId);
    },
    async close() {
      await Promise.allSettled([executions.close(), orchestrator.close(), deadLetter.close(), health.close()]);
      healthRedis.disconnect();
      redis.disconnect();
    },
  };
}
