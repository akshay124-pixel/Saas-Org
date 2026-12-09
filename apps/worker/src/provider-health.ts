import { Worker, type ConnectionOptions } from "bullmq";
import type { HqContext } from "@hq/orchestration";
import { QUEUES } from "@hq/shared";

export function startProviderHealthWorker(providers: HqContext["providers"], connection: ConnectionOptions, running: Map<string, AbortController>) {
  return new Worker(
    QUEUES.providerHealth,
    async (job) => {
      const adapter = providers.get(job.data.providerKey);
      const remaining = job.data.deadline - Date.now();
      if (adapter?.mode !== "subscription" || !Number.isSafeInteger(remaining) || remaining <= 0) throw new Error("Invalid or expired CLI health check");
      const ctrl = new AbortController();
      running.set(job.id!, ctrl);
      try {
        const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(Math.min(remaining, 45_000))]);
        const result = await adapter.healthCheck({}, signal);
        signal.throwIfAborted();
        return result;
      } finally {
        running.delete(job.id!);
      }
    },
    { connection, concurrency: 2 },
  );
}
