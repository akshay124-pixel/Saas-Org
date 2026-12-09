import {
  boolean,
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
import { agentRuntimeState, agentStatus, integrationStatus, providerHealth } from "./enums";
import { credentials, organizations } from "./identity";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const departments = pgTable(
  "departments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    headAgentId: uuid("head_agent_id"),
    parentDepartmentId: uuid("parent_department_id").references((): AnyPgColumn => departments.id),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("departments_org_key_uq").on(t.organizationId, t.key)],
);

/** Role templates. Seeded from packages/agent-runtime; organizations may add custom ones. */
export const agentTemplates = pgTable(
  "agent_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    departmentKey: text("department_key").notNull(),
    summary: text("summary").notNull(),
    responsibilities: jsonb("responsibilities").$type<string[]>().notNull().default([]),
    capabilities: jsonb("capabilities").$type<string[]>().notNull().default([]),
    defaultTools: jsonb("default_tools").$type<string[]>().notNull().default([]),
    defaultAutonomyLevel: integer("default_autonomy_level").notNull().default(1),
    reasoningTier: text("reasoning_tier").notNull().default("standard"), // economy | standard | strong
    reportsToKey: text("reports_to_key"),
    instructions: text("instructions").notNull(),
    isCore: boolean("is_core").notNull().default(false),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("agent_templates_org_key_uq").on(t.organizationId, t.key)],
);

export const providerConfigurations = pgTable(
  "provider_configurations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    providerKey: text("provider_key").notNull(), // claude-code | codex | anthropic-api | openai-api | gemini-api | ollama | manual
    label: text("label").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    credentialId: uuid("credential_id").references(() => credentials.id, { onDelete: "set null" }),
    /** Non-secret settings: configured model list, default model per tier, base URL, concurrency. */
    settings: jsonb("settings").$type<ProviderSettings>().notNull().default({}),
    priority: integer("priority").notNull().default(100),
    health: providerHealth("health").notNull().default("unknown"),
    healthDetail: jsonb("health_detail").$type<Record<string, unknown>>(),
    lastHealthCheckAt: ts("last_health_check_at"),
    limitedUntil: ts("limited_until"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("provider_cfg_org_key_uq").on(t.organizationId, t.providerKey)],
);

export interface ProviderSettings {
  models?: string[];
  tierModels?: Partial<Record<"economy" | "standard" | "strong", string>>;
  baseUrl?: string;
  maxConcurrency?: number;
  timeoutSec?: number;
}

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    templateKey: text("template_key").notNull(),
    name: text("name").notNull(),
    title: text("title").notNull(),
    departmentId: uuid("department_id").references(() => departments.id, { onDelete: "set null" }),
    reportsToAgentId: uuid("reports_to_agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),
    status: agentStatus("status").notNull().default("available"),
    runtimeState: agentRuntimeState("runtime_state").notNull().default("idle"),
    autonomyLevel: integer("autonomy_level").notNull().default(1),
    providerConfigId: uuid("provider_config_id").references(() => providerConfigurations.id, { onDelete: "set null" }),
    model: text("model"),
    reasoningTier: text("reasoning_tier").notNull().default("standard"),
    responsibilities: jsonb("responsibilities").$type<string[]>().notNull().default([]),
    toolAllowlist: jsonb("tool_allowlist").$type<string[]>().notNull().default([]),
    instructions: text("instructions").notNull(),
    /** Operator-curated working memory; agents propose additions, never silently edit. */
    workingMemory: jsonb("working_memory").$type<string[]>().notNull().default([]),
    maxConcurrent: integer("max_concurrent").notNull().default(1),
    dailyBudgetUsd: numeric("daily_budget_usd", { precision: 12, scale: 4 }),
    operatingSchedule: jsonb("operating_schedule").$type<{ days?: number[]; startHour?: number; endHour?: number }>(),
    escalationPolicy: jsonb("escalation_policy").$type<{ escalateTo?: string; afterFailures?: number }>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("agents_org_idx").on(t.organizationId),
    uniqueIndex("agents_org_template_name_uq").on(t.organizationId, t.templateKey, t.name),
  ],
);

export const agentCapabilities = pgTable(
  "agent_capabilities",
  {
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    capability: text("capability").notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.capability] }), index("agent_caps_cap_idx").on(t.capability)],
);

/** Explicit per-agent overrides on top of the autonomy level. */
export const agentPermissions = pgTable(
  "agent_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    effect: text("effect").notNull(), // allow | deny | require_approval
    scope: jsonb("scope").$type<Record<string, unknown>>(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("agent_perm_uq").on(t.agentId, t.action)],
);

export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    providerKey: text("provider_key").notNull(),
    externalSessionId: text("external_session_id").notNull(),
    missionId: uuid("mission_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at").notNull().defaultNow(),
  },
  (t) => [index("agent_sessions_agent_idx").on(t.agentId)],
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    objectives: jsonb("objectives").$type<string[]>().notNull().default([]),
    liveUrl: text("live_url"),
    stagingUrl: text("staging_url"),
    techStack: jsonb("tech_stack").$type<{ name: string; evidence: string }[]>().notNull().default([]),
    deploymentProvider: text("deployment_provider"),
    documentation: jsonb("documentation").$type<{ title: string; url: string }[]>().notNull().default([]),
    environment: jsonb("environment").$type<Record<string, unknown>>().notNull().default({}),
    assignedDepartmentKeys: jsonb("assigned_department_keys").$type<string[]>().notNull().default([]),
    /** Onboarding workflow step results: { [stepKey]: { status, at, evidence } } */
    onboarding: jsonb("onboarding").$type<Record<string, { status: string; at?: string; detail?: string }>>().notNull().default({}),
    status: text("status").notNull().default("registered"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("products_org_slug_uq").on(t.organizationId, t.slug)],
);

export const productIntegrations = pgTable(
  "product_integrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // github | vercel | sentry | posthog | webhook | ...
    status: integrationStatus("status").notNull().default("not_configured"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    credentialId: uuid("credential_id").references(() => credentials.id, { onDelete: "set null" }),
    lastCheckedAt: ts("last_checked_at"),
    lastSyncedAt: ts("last_synced_at"),
    lastError: text("last_error"),
    healthDetail: jsonb("health_detail").$type<Record<string, unknown>>(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("product_integrations_uq").on(t.organizationId, t.productId, t.kind)],
);

export const repositories = pgTable(
  "repositories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("github"),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    url: text("url").notNull(),
    isPrivate: boolean("is_private"),
    /** Branches agents may never write to. Default branch is always protected. */
    protectedBranches: jsonb("protected_branches").$type<string[]>().notNull().default([]),
    lastAnalyzedAt: ts("last_analyzed_at"),
    analysis: jsonb("analysis").$type<Record<string, unknown>>(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("repositories_org_full_uq").on(t.organizationId, t.provider, t.owner, t.name)],
);

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  description: text("description"),
  status: text("status").notNull().default("active"),
  createdAt: ts("created_at").notNull().defaultNow(),
});
