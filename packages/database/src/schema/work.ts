import {
  bigserial,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { costKind, executionMode, executionStatus, missionStatus, taskStatus } from "./enums";
import { organizations, users } from "./identity";
import { agents, departments, products, projects } from "./organization";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const missions = pgTable(
  "missions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    /** The founder's original instruction, verbatim. */
    objective: text("objective").notNull(),
    status: missionStatus("status").notNull().default("DRAFT"),
    /** Status before PAUSED / BLOCKED so resume can restore it. */
    resumeStatus: missionStatus("resume_status"),
    priority: integer("priority").notNull().default(2), // 0 critical .. 3 low
    source: text("source").notNull().default("founder"), // founder | schedule | workflow | recommendation | system
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    plannerAgentId: uuid("planner_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** Validated plan produced by the Chief of Staff. */
    plan: jsonb("plan").$type<Record<string, unknown>>(),
    summary: text("summary"),
    /** Final consolidated report (structured). */
    report: jsonb("report").$type<Record<string, unknown>>(),
    budgetUsd: numeric("budget_usd", { precision: 12, scale: 4 }),
    spentUsd: numeric("spent_usd", { precision: 12, scale: 4 }).notNull().default("0"),
    maxDelegationDepth: integer("max_delegation_depth").notNull().default(2),
    deadlineAt: ts("deadline_at"),
    error: text("error"),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
  },
  (t) => [index("missions_org_status_idx").on(t.organizationId, t.status), index("missions_org_created_idx").on(t.organizationId, t.createdAt)],
);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id")
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    parentTaskId: uuid("parent_task_id").references((): AnyPgColumn => tasks.id, { onDelete: "cascade" }),
    /** Stable key within the mission plan (used for dependency wiring). */
    planKey: text("plan_key").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    kind: text("kind").notNull().default("analysis"), // research | analysis | planning | design | implementation | review | test | report
    status: taskStatus("status").notNull().default("pending"),
    priority: integer("priority").notNull().default(2),
    requiredRole: text("required_role"), // agent template key
    assignedAgentId: uuid("assigned_agent_id").references(() => agents.id, { onDelete: "set null" }),
    depth: integer("depth").notNull().default(0),
    attempt: integer("attempt").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    acceptanceCriteria: jsonb("acceptance_criteria").$type<string[]>().notNull().default([]),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb("output").$type<Record<string, unknown>>(),
    resultSummary: text("result_summary"),
    lastError: text("last_error"),
    nextAttemptAt: ts("next_attempt_at"),
    deadlineAt: ts("deadline_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
  },
  (t) => [
    index("tasks_mission_idx").on(t.missionId),
    index("tasks_org_status_idx").on(t.organizationId, t.status),
    index("tasks_agent_idx").on(t.assignedAgentId),
    uniqueIndex("tasks_mission_plan_key_uq").on(t.missionId, t.planKey),
  ],
);

export const taskDependencies = pgTable(
  "task_dependencies",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    dependsOnTaskId: uuid("depends_on_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.dependsOnTaskId] }), index("task_deps_on_idx").on(t.dependsOnTaskId)],
);

export const taskAssignments = pgTable(
  "task_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    reason: text("reason"),
    assignedAt: ts("assigned_at").notNull().defaultNow(),
    unassignedAt: ts("unassigned_at"),
  },
  (t) => [index("task_assignments_task_idx").on(t.taskId)],
);

export const agentExecutions = pgTable(
  "agent_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull().default("task"), // task | planning | review | report | assistant
    /** `${taskId}:${attempt}` etc. Guarantees one execution per logical attempt. */
    idempotencyKey: text("idempotency_key").notNull(),
    providerKey: text("provider_key").notNull(),
    model: text("model"),
    mode: executionMode("mode").notNull(),
    status: executionStatus("status").notNull().default("queued"),
    attempt: integer("attempt").notNull().default(1),
    input: jsonb("input").$type<Record<string, unknown>>().notNull(),
    output: jsonb("output").$type<Record<string, unknown>>(),
    rawOutput: text("raw_output"),
    error: jsonb("error").$type<{ code: string; message: string; retryable: boolean }>(),
    externalSessionId: text("external_session_id"),
    workerId: text("worker_id"),
    traceId: text("trace_id"),
    workspacePath: text("workspace_path"),
    timeoutSec: integer("timeout_sec").notNull().default(900),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    costKind: costKind("cost_kind").notNull().default("unavailable"),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    queuedAt: ts("queued_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    heartbeatAt: ts("heartbeat_at"),
    finishedAt: ts("finished_at"),
    cancelRequestedAt: ts("cancel_requested_at"),
  },
  (t) => [
    uniqueIndex("agent_exec_idem_uq").on(t.idempotencyKey),
    index("agent_exec_org_status_idx").on(t.organizationId, t.status),
    index("agent_exec_agent_idx").on(t.agentId, t.queuedAt),
    index("agent_exec_mission_idx").on(t.missionId),
  ],
);

/** Observable execution stream: tool calls, text, status changes. Never hidden reasoning. */
export const executionEvents = pgTable(
  "execution_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    executionId: uuid("execution_id")
      .notNull()
      .references(() => agentExecutions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(), // status | text | tool_use | tool_result | usage | error | log
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("exec_events_seq_uq").on(t.executionId, t.seq)],
);

export const toolExecutions = pgTable(
  "tool_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "cascade" }),
    tool: text("tool").notNull(),
    input: jsonb("input").$type<Record<string, unknown>>(),
    outputSummary: text("output_summary"),
    policyDecision: text("policy_decision").notNull(), // allow | deny | require_approval
    status: text("status").notNull(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("tool_exec_exec_idx").on(t.executionId)],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    kind: text("kind").notNull(), // report | plan | findings | diff | test_report | document | data
    title: text("title").notNull(),
    mimeType: text("mime_type").notNull().default("text/markdown"),
    content: text("content"),
    storageUri: text("storage_uri"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    sha256: text("sha256").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("artifacts_mission_idx").on(t.missionId), index("artifacts_org_idx").on(t.organizationId, t.createdAt)],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // mission | department | project | direct | decision | assistant
    title: text("title").notNull(),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "cascade" }),
    departmentId: uuid("department_id").references(() => departments.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastMessageAt: ts("last_message_at"),
  },
  (t) => [index("conversations_org_idx").on(t.organizationId, t.kind), uniqueIndex("conversations_mission_uq").on(t.missionId)],
);

export const agentMessages = pgTable(
  "agent_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderType: text("sender_type").notNull(), // agent | user | system
    senderAgentId: uuid("sender_agent_id").references(() => agents.id, { onDelete: "set null" }),
    senderUserId: uuid("sender_user_id").references(() => users.id, { onDelete: "set null" }),
    recipientAgentId: uuid("recipient_agent_id").references(() => agents.id, { onDelete: "set null" }),
    kind: text("kind").notNull().default("message"), // message | clarification | blocker | review_request | handoff | escalation | summary | recommendation | decision_request
    body: text("body").notNull(),
    /** Agent messages must reference the execution that produced them. */
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    artifactIds: jsonb("artifact_ids").$type<string[]>().notNull().default([]),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("agent_messages_conv_idx").on(t.conversationId, t.createdAt)],
);

export const workflowDefinitions = pgTable(
  "workflow_definitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    version: integer("version").notNull().default(1),
    status: text("status").notNull().default("draft"), // draft | published | archived
    graph: jsonb("graph").$type<{ nodes: unknown[]; edges: unknown[] }>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    publishedAt: ts("published_at"),
  },
  (t) => [uniqueIndex("workflow_def_key_version_uq").on(t.organizationId, t.key, t.version)],
);

export const workflowRuns = pgTable("workflow_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  workflowDefinitionId: uuid("workflow_definition_id")
    .notNull()
    .references(() => workflowDefinitions.id, { onDelete: "cascade" }),
  missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
  status: text("status").notNull().default("running"),
  trigger: jsonb("trigger").$type<Record<string, unknown>>().notNull().default({}),
  error: text("error"),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
});

export const workflowSteps = pgTable("workflow_steps", {
  id: uuid("id").primaryKey().defaultRandom(),
  workflowRunId: uuid("workflow_run_id")
    .notNull()
    .references(() => workflowRuns.id, { onDelete: "cascade" }),
  nodeId: text("node_id").notNull(),
  status: text("status").notNull(),
  output: jsonb("output").$type<Record<string, unknown>>(),
  error: text("error"),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
});
