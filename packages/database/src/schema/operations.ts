import { bigserial, boolean, index, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { costKind, executionMode, severity } from "./enums";
import { organizations, users } from "./identity";
import { agents, departments, products } from "./organization";
import { agentExecutions, missions, tasks } from "./work";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const usageRecords = pgTable(
  "usage_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
    providerKey: text("provider_key").notNull(),
    model: text("model"),
    mode: executionMode("mode").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    departmentId: uuid("department_id").references(() => departments.id, { onDelete: "set null" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    durationMs: integer("duration_ms"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    costKind: costKind("cost_kind").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("usage_org_created_idx").on(t.organizationId, t.createdAt), index("usage_mission_idx").on(t.missionId)],
);

export const budgets = pgTable(
  "budgets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(), // organization | department | agent | product | mission | provider
    scopeId: text("scope_id"),
    period: text("period").notNull(), // daily | monthly | total
    limitUsd: numeric("limit_usd", { precision: 12, scale: 4 }).notNull(),
    alertThresholdPct: integer("alert_threshold_pct").notNull().default(80),
    hardStop: boolean("hard_stop").notNull().default(true),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("budgets_org_idx").on(t.organizationId)],
);

export const schedules = pgTable(
  "schedules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    cron: text("cron").notNull(),
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    enabled: boolean("enabled").notNull().default(false),
    productId: uuid("product_id").references(() => products.id, { onDelete: "cascade" }),
    /** What to launch: a mission objective template (+ options). */
    target: jsonb("target").$type<{ kind: "mission"; title: string; objective: string; budgetUsd?: number; requireApproval?: boolean }>().notNull(),
    concurrencyPolicy: text("concurrency_policy").notNull().default("skip"), // skip | queue
    lastRunAt: ts("last_run_at"),
    lastStatus: text("last_status"),
    lastMissionId: uuid("last_mission_id"),
    nextRunAt: ts("next_run_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("schedules_org_idx").on(t.organizationId)],
);

/** Domain event stream; also fans out to realtime clients. */
export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    actorType: text("actor_type").notNull().default("system"),
    actorId: text("actor_id"),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("events_org_created_idx").on(t.organizationId, t.createdAt), index("events_subject_idx").on(t.subjectType, t.subjectId)],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    severity: severity("severity").notNull().default("info"),
    title: text("title").notNull(),
    body: text("body"),
    link: text("link"),
    readAt: ts("read_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("notifications_org_user_idx").on(t.organizationId, t.userId, t.createdAt)],
);

export const incidents = pgTable("incidents", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  severity: severity("severity").notNull(),
  status: text("status").notNull().default("open"), // open | investigating | mitigated | resolved
  source: text("source").notNull(), // uptime | sentry | ci | manual | agent
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
  openedAt: ts("opened_at").notNull().defaultNow(),
  resolvedAt: ts("resolved_at"),
});

export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(), // vercel
    externalId: text("external_id").notNull(),
    environment: text("environment").notNull(), // production | preview | staging
    state: text("state").notNull(),
    url: text("url"),
    gitRef: text("git_ref"),
    commitSha: text("commit_sha"),
    commitMessage: text("commit_message"),
    createdAtProvider: ts("created_at_provider"),
    syncedAt: ts("synced_at").notNull().defaultNow(),
  },
  (t) => [index("deployments_product_idx").on(t.productId, t.createdAtProvider)],
);

export const testRuns = pgTable("test_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
  executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
  request: jsonb("request").$type<{ file: string; repositoryId: string; baseCommit: string; patchId?: string }>(),
  startedAt: ts("started_at"),
  error: text("error"),
  source: text("source").notNull(), // ci | sandbox
  command: text("command"),
  status: text("status").notNull(), // passed | failed | error
  passed: integer("passed"),
  failed: integer("failed"),
  skipped: integer("skipped"),
  logArtifactId: uuid("log_artifact_id"),
  externalUrl: text("external_url"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const securityFindings = pgTable(
  "security_findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    severity: severity("severity").notNull(),
    category: text("category").notNull(),
    description: text("description").notNull(),
    evidence: text("evidence"),
    recommendation: text("recommendation"),
    status: text("status").notNull().default("open"), // open | accepted | fixed | false_positive
    source: text("source").notNull(), // agent | scanner | manual
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("sec_findings_org_idx").on(t.organizationId, t.status)],
);

/** Evidence-backed recommendations produced by agents; convertible into missions. */
export const recommendations = pgTable(
  "recommendations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    executionId: uuid("execution_id").references(() => agentExecutions.id, { onDelete: "set null" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    category: text("category").notNull(), // product | engineering | security | growth | operations | finance
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    evidence: jsonb("evidence").$type<{ claim: string; source?: string }[]>().notNull().default([]),
    expectedBenefit: text("expected_benefit"),
    effort: text("effort"), // S | M | L | XL
    confidence: text("confidence"), // low | medium | high
    risks: text("risks"),
    suggestedNextAction: text("suggested_next_action"),
    priority: text("priority").notNull().default("medium"), // critical | high | medium | low
    status: text("status").notNull().default("open"), // open | accepted | dismissed | converted
    convertedMissionId: uuid("converted_mission_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("recs_org_status_idx").on(t.organizationId, t.status)],
);
