import { sql } from "drizzle-orm";
import {
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { trustLevel } from "./enums";
import { organizations, users } from "./identity";
import { agents, products } from "./organization";
import { missions } from "./work";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/** Embedding dimensionality. Embedding providers are asked for this exact size. */
export const EMBEDDING_DIMENSIONS = 1536;

export const knowledgeDocuments = pgTable(
  "knowledge_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "cascade" }),
    /** Logical namespace, e.g. "company", "product:start-now", "mission:<id>". */
    namespace: text("namespace").notNull().default("company"),
    category: text("category").notNull().default("general"), // policy | decision | architecture | research | roadmap | feedback | runbook | lesson | general
    title: text("title").notNull(),
    trustLevel: trustLevel("trust_level").notNull(),
    sourceType: text("source_type").notNull(), // manual | upload | url | repository | mission | agent
    sourceUri: text("source_uri"),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    version: integer("version").notNull().default(1),
    previousVersionId: uuid("previous_version_id").references((): AnyPgColumn => knowledgeDocuments.id, { onDelete: "set null" }),
    status: text("status").notNull().default("active"), // active | superseded | expired | pending_review
    /** Minimum org role required to read. */
    minRole: text("min_role").notNull().default("viewer"),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    expiresAt: ts("expires_at"),
    verifiedAt: ts("verified_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("kdocs_org_ns_idx").on(t.organizationId, t.namespace, t.status),
    uniqueIndex("kdocs_active_hash_uq").on(t.organizationId, t.namespace, t.contentHash).where(sql`status = 'active'`),
  ],
);

export const knowledgeChunks = pgTable(
  "knowledge_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    content: text("content").notNull(),
    heading: text("heading"),
    tokenEstimate: integer("token_estimate").notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(sql`to_tsvector('english', coalesce(heading,'') || ' ' || content)`),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }),
    embeddingModel: text("embedding_model"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("kchunks_doc_idx").on(t.documentId),
    index("kchunks_tsv_idx").using("gin", t.tsv),
    index("kchunks_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);
