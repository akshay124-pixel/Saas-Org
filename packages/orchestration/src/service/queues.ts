import { defaultRepeatStrategy, Queue } from "bullmq";
import { Redis } from "ioredis";
import { CANCEL_CHANNEL, QUEUES, realtimeChannel } from "@hq/shared";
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
  return {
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
      await Promise.allSettled([executions.close(), orchestrator.close(), deadLetter.close()]);
      redis.disconnect();
    },
  };
}
