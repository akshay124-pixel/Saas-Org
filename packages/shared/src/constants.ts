export const QUEUES = {
  providerHealth: "hq-provider-health",
  /** Agent task executions. Job id = execution id (idempotent enqueue). */
  agentExecutions: "hq-agent-executions",
  /** Orchestrator ticks: advance a mission's state machine. Job id = mission id + version. */
  orchestrator: "hq-orchestrator",
  /** Terminal failures, kept for inspection. */
  deadLetter: "hq-dead-letter",
  /** Scheduled (cron) launches. */
  schedules: "hq-schedules",
  /** Integration syncs (GitHub/Vercel/uptime). */
  integrations: "hq-integrations",
} as const;

/** Redis pub/sub channel for realtime fan-out to SSE clients. */
export const realtimeChannel = (orgId: string) => `hq:rt:${orgId}`;
/** Redis pub/sub channel for cancellation signals to workers. */
export const CANCEL_CHANNEL = "hq:cancel";

export const AUTONOMY_LEVELS = [
  { level: 0, name: "Observe", description: "Read-only observation." },
  { level: 1, name: "Advise", description: "Research and recommendations." },
  { level: 2, name: "Plan", description: "Internal planning and task creation." },
  { level: 3, name: "Build", description: "Sandboxed execution and development." },
  { level: 4, name: "Act", description: "Approved external actions." },
  { level: 5, name: "Operate", description: "Restricted production operations." },
] as const;

export const DEFAULT_ORG_LIMITS = {
  maxDelegationDepth: 2,
  maxTasksPerMission: 24,
  maxParallelExecutions: 3,
  maxTaskAttempts: 3,
  executionTimeoutSec: 900,
  maxReviewRounds: 2,
} as const;
