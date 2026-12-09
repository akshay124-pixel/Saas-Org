import { bigserial, boolean, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { approvalStatus, riskLevel } from "./enums";
import { organizations, users } from "./identity";
import { agents } from "./organization";
import { missions, tasks } from "./work";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    requestedByAgentId: uuid("requested_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    actionType: text("action_type").notNull(),
    /** Exact parameters the approval covers. Any material change requires re-approval. */
    actionParams: jsonb("action_params").$type<Record<string, unknown>>().notNull(),
    paramsHash: text("params_hash").notNull(),
    title: text("title").notNull(),
    reason: text("reason").notNull(),
    expectedBenefit: text("expected_benefit"),
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 12, scale: 4 }),
    riskLevel: riskLevel("risk_level").notNull().default("medium"),
    affectedResources: jsonb("affected_resources").$type<string[]>().notNull().default([]),
    alternatives: jsonb("alternatives").$type<string[]>().notNull().default([]),
    evidence: jsonb("evidence").$type<{ label: string; ref?: string }[]>().notNull().default([]),
    rollbackPlan: text("rollback_plan"),
    status: approvalStatus("status").notNull().default("pending"),
    decidedByUserId: uuid("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
    decidedAt: ts("decided_at"),
    decisionNote: text("decision_note"),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("approvals_org_status_idx").on(t.organizationId, t.status), index("approvals_mission_idx").on(t.missionId)],
);

/** Organization-configurable policy overrides on top of the built-in action catalog. */
export const policies = pgTable(
  "policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    rules: jsonb("rules").$type<PolicyRule[]>().notNull().default([]),
    enabled: boolean("enabled").notNull().default(true),
    version: integer("version").notNull().default(1),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("policies_org_key_uq").on(t.organizationId, t.key)],
);

export interface PolicyRule {
  action: string; // exact action or prefix with "*", e.g. "deploy.*"
  effect: "allow" | "deny" | "require_approval";
  minAutonomyLevel?: number;
  note?: string;
}

export const decisions = pgTable(
  "decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    approvalId: uuid("approval_id").references(() => approvals.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    decision: text("decision").notNull(),
    rationale: text("rationale"),
    decidedByUserId: uuid("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("decisions_org_idx").on(t.organizationId, t.createdAt)],
);

/**
 * Append-only, hash-chained audit log. A database trigger (see migrations/custom) rejects
 * UPDATE and DELETE; each row's hash covers the previous row's hash for tamper evidence.
 */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: uuid("organization_id"),
    actorType: text("actor_type").notNull(), // user | agent | system
    actorId: text("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ip: text("ip"),
    prevHash: text("prev_hash").notNull(),
    hash: text("hash").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("audit_org_created_idx").on(t.organizationId, t.createdAt), index("audit_action_idx").on(t.action)],
);
