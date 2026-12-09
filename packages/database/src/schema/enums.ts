import { pgEnum } from "drizzle-orm/pg-core";

export const memberRole = pgEnum("member_role", ["owner", "admin", "member", "viewer"]);

/** Configured state of an agent. Runtime state (queued/running/...) is derived from executions. */
export const agentStatus = pgEnum("agent_status", ["available", "paused", "disabled"]);

export const agentRuntimeState = pgEnum("agent_runtime_state", [
  "idle",
  "queued",
  "running",
  "waiting",
  "blocked",
  "failed",
]);

export const missionStatus = pgEnum("mission_status", [
  "DRAFT",
  "ANALYZING",
  "PLANNING",
  "AWAITING_APPROVAL",
  "APPROVED",
  "EXECUTING",
  "REVIEWING",
  "TESTING",
  "AWAITING_RELEASE_APPROVAL",
  "COMPLETED",
  "BLOCKED",
  "FAILED",
  "CANCELLED",
  "PAUSED",
  "RETRYING",
  "ROLLED_BACK",
]);

export const taskStatus = pgEnum("task_status", [
  "pending", // waiting on dependencies
  "ready", // dependencies satisfied, not yet dispatched
  "queued", // dispatched to the queue
  "running",
  "waiting_approval",
  "waiting_input", // manual provider / clarification
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "skipped",
]);

export const executionStatus = pgEnum("execution_status", [
  "queued",
  "running",
  "waiting_input",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
]);

/** How an execution is paid for. Never silently switch between these. */
export const executionMode = pgEnum("execution_mode", ["subscription", "api", "local", "manual", "test"]);

export const costKind = pgEnum("cost_kind", ["actual", "estimated", "subscription", "unavailable"]);

export const approvalStatus = pgEnum("approval_status", [
  "pending",
  "approved",
  "rejected",
  "changes_requested",
  "deferred",
  "revoked",
  "expired",
  "consumed",
]);

export const riskLevel = pgEnum("risk_level", ["low", "medium", "high", "critical"]);

export const integrationStatus = pgEnum("integration_status", [
  "not_configured",
  "pending",
  "connected",
  "error",
  "disconnected",
]);

export const providerHealth = pgEnum("provider_health", [
  "unknown",
  "healthy",
  "unauthenticated",
  "unavailable",
  "limited",
]);

export const trustLevel = pgEnum("trust_level", [
  "authoritative_policy",
  "approved_decision",
  "verified_fact",
  "agent_recommendation",
  "unverified_observation",
  "temporary_context",
]);

export const severity = pgEnum("severity", ["info", "low", "medium", "high", "critical"]);
