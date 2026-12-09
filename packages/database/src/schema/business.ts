import { index, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./identity";
import { products } from "./organization";
import { missions } from "./work";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const customers = pgTable("customers", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  externalRef: text("external_ref"),
  segment: text("segment"),
  status: text("status").notNull().default("active"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const leads = pgTable(
  "leads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    company: text("company"),
    segment: text("segment"),
    source: text("source").notNull(), // research | inbound | referral | manual
    sourceUrl: text("source_url"),
    score: integer("score"),
    stage: text("stage").notNull().default("identified"), // identified | qualified | contacted | engaged | trial | converted | lost
    consentStatus: text("consent_status").notNull().default("unknown"), // unknown | opted_in | opted_out
    notes: text("notes"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("leads_org_stage_idx").on(t.organizationId, t.stage)],
);

export const campaigns = pgTable("campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  channel: text("channel").notNull(),
  status: text("status").notNull().default("draft"), // draft | awaiting_approval | approved | live | completed
  brief: text("brief"),
  budgetUsd: numeric("budget_usd", { precision: 12, scale: 2 }),
  missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const growthExperiments = pgTable("growth_experiments", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  hypothesis: text("hypothesis").notNull(),
  targetAudience: text("target_audience"),
  expectedImpact: text("expected_impact"),
  effort: text("effort"),
  budgetUsd: numeric("budget_usd", { precision: 12, scale: 2 }),
  successMetric: text("success_metric").notNull(),
  measurementPeriodDays: integer("measurement_period_days"),
  risks: text("risks"),
  requiresApproval: text("requires_approval"),
  status: text("status").notNull().default("proposed"), // proposed | approved | running | concluded | rejected
  outcome: text("outcome"),
  missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Only real, sourced metrics. `source` must name the integration or manual entry. */
export const productMetrics = pgTable(
  "product_metrics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(), // merchant_signups | active_stores | mrr_inr | ...
    value: numeric("value", { precision: 18, scale: 4 }).notNull(),
    unit: text("unit"),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    source: text("source").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("product_metrics_idx").on(t.productId, t.metric, t.periodStart)],
);
