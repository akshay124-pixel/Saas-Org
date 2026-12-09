export type MissionStatus =
  | "DRAFT"
  | "ANALYZING"
  | "PLANNING"
  | "AWAITING_APPROVAL"
  | "APPROVED"
  | "EXECUTING"
  | "REVIEWING"
  | "TESTING"
  | "AWAITING_RELEASE_APPROVAL"
  | "COMPLETED"
  | "BLOCKED"
  | "FAILED"
  | "CANCELLED"
  | "PAUSED"
  | "RETRYING"
  | "ROLLED_BACK";

export const TERMINAL_MISSION: ReadonlySet<MissionStatus> = new Set(["COMPLETED", "FAILED", "CANCELLED", "ROLLED_BACK"]);

const ACTIVE: MissionStatus[] = ["ANALYZING", "PLANNING", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "RETRYING"];

/** Allowed mission transitions. Anything else is rejected. */
const MISSION_TRANSITIONS: Record<MissionStatus, MissionStatus[]> = {
  DRAFT: ["ANALYZING", "PLANNING", "CANCELLED"],
  ANALYZING: ["PLANNING", "BLOCKED", "FAILED", "CANCELLED", "PAUSED"],
  PLANNING: ["AWAITING_APPROVAL", "APPROVED", "BLOCKED", "FAILED", "CANCELLED", "PAUSED", "RETRYING"],
  AWAITING_APPROVAL: ["APPROVED", "PLANNING", "CANCELLED", "PAUSED"],
  APPROVED: ["EXECUTING", "CANCELLED", "PAUSED"],
  EXECUTING: ["REVIEWING", "TESTING", "BLOCKED", "FAILED", "CANCELLED", "PAUSED", "RETRYING"],
  REVIEWING: ["EXECUTING", "TESTING", "AWAITING_RELEASE_APPROVAL", "COMPLETED", "BLOCKED", "FAILED", "CANCELLED", "PAUSED"],
  TESTING: ["EXECUTING", "REVIEWING", "AWAITING_RELEASE_APPROVAL", "COMPLETED", "FAILED", "CANCELLED", "PAUSED"],
  AWAITING_RELEASE_APPROVAL: ["COMPLETED", "EXECUTING", "CANCELLED", "ROLLED_BACK"],
  BLOCKED: ["PLANNING", "EXECUTING", "REVIEWING", "CANCELLED", "FAILED", "RETRYING"],
  PAUSED: [...ACTIVE, "AWAITING_APPROVAL", "CANCELLED"],
  RETRYING: ["PLANNING", "EXECUTING", "REVIEWING", "FAILED", "CANCELLED", "PAUSED"],
  FAILED: ["RETRYING"],
  COMPLETED: ["ROLLED_BACK"],
  CANCELLED: [],
  ROLLED_BACK: [],
};

export function canTransitionMission(from: MissionStatus, to: MissionStatus): boolean {
  return MISSION_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertMissionTransition(from: MissionStatus, to: MissionStatus): void {
  if (!canTransitionMission(from, to)) {
    throw new Error(`Invalid mission transition ${from} → ${to}`);
  }
}

export type TaskStatus =
  | "pending"
  | "ready"
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export const TERMINAL_TASK: ReadonlySet<TaskStatus> = new Set(["completed", "failed", "cancelled", "skipped"]);

const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending: ["ready", "cancelled", "skipped", "blocked"],
  ready: ["queued", "cancelled", "blocked", "pending"],
  queued: ["running", "cancelled", "ready", "failed"],
  running: ["completed", "failed", "ready", "waiting_approval", "waiting_input", "blocked", "cancelled"],
  waiting_approval: ["ready", "cancelled", "blocked", "completed"],
  waiting_input: ["completed", "ready", "cancelled", "failed"],
  blocked: ["ready", "pending", "cancelled", "failed"],
  completed: ["ready"], // rework requested by review
  failed: ["ready"], // manual retry
  cancelled: [],
  skipped: [],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Exponential backoff with full jitter, capped. */
export function backoffMs(attempt: number, baseMs = 5_000, capMs = 5 * 60_000, rand = Math.random): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + rand() * (exp / 2));
}
