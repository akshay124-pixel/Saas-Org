import type { Database } from "@hq/database";
import type { Logger, SecretVault } from "@hq/shared";
import type { ProviderAdapter } from "@hq/provider-adapters";

export interface RealtimeMessage {
  type: string;
  summary?: string;
  subjectType?: string | null;
  subjectId?: string | null;
  payload?: Record<string, unknown>;
  at: string;
}

export interface QueueBridge {
  /** Enqueue an execution. Job id = execution id, so double-enqueue is a no-op. */
  enqueueExecution(executionId: string, delayMs?: number): Promise<void>;
  /** Request an orchestrator tick for a mission (deduplicated). */
  enqueueTick(missionId: string, delayMs?: number): Promise<void>;
  /** Record a terminal failure for inspection. */
  deadLetter(payload: Record<string, unknown>): Promise<void>;
}

export interface HqContext {
  db: Database;
  log: Logger;
  vault: SecretVault;
  queues: QueueBridge;
  providers: Map<string, ProviderAdapter>;
  publish(orgId: string, msg: RealtimeMessage): Promise<void>;
  /** Broadcast a cancellation request to whichever worker runs the execution. */
  signalCancel(executionId: string): Promise<void>;
  config: {
    workspacesDir: string;
    enableTestProvider: boolean;
  };
}
