import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { memberRole } from "./enums";

const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    preferences: jsonb("preferences").$type<Record<string, unknown>>().notNull().default({}),
    failedLoginCount: integer("failed_login_count").notNull().default(0),
    lockedUntil: ts("locked_until"),
    lastLoginAt: ts("last_login_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("users_email_lower_uq").on(sql`lower(${t.email})`)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** sha256 of the opaque session token; the token itself is never stored. */
    tokenHash: text("token_hash").notNull(),
    csrfToken: text("csrf_token").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [uniqueIndex("sessions_token_hash_uq").on(t.tokenHash), index("sessions_user_idx").on(t.userId)],
);

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    mission: text("mission"),
    vision: text("vision"),
    goals: jsonb("goals").$type<string[]>().notNull().default([]),
    timezone: text("timezone").notNull().default("Asia/Kolkata"),
    /** Global emergency stop: no new executions while engaged. Enforced by api + worker. */
    killSwitchEngaged: boolean("kill_switch_engaged").notNull().default(false),
    killSwitchReason: text("kill_switch_reason"),
    killSwitchAt: ts("kill_switch_at"),
    settings: jsonb("settings").$type<OrgSettings>().notNull().default({}),
    onboardingStep: integer("onboarding_step").notNull().default(1),
    onboardingCompletedAt: ts("onboarding_completed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("organizations_slug_uq").on(t.slug)],
);

export interface OrgSettings {
  defaultAutonomyLevel?: number;
  maxDelegationDepth?: number;
  maxTasksPerMission?: number;
  maxParallelExecutions?: number;
  maxTaskAttempts?: number;
  executionTimeoutSec?: number;
  allowPaidApiFallback?: boolean;
  notifications?: { email?: boolean; inApp?: boolean; digestHour?: number };
}

export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRole("role").notNull().default("member"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("org_members_uq").on(t.organizationId, t.userId), index("org_members_user_idx").on(t.userId)],
);

/** Encrypted credential vault (AES-256-GCM). Plaintext never leaves the api/worker process. */
export const credentials = pgTable(
  "credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // e.g. github_token, vercel_token, anthropic_api_key
    label: text("label").notNull(),
    environment: text("environment").notNull().default("development"), // development | staging | production
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    /** Last 4 characters only, for display. */
    hint: text("hint"),
    createdAt: ts("created_at").notNull().defaultNow(),
    rotatedAt: ts("rotated_at"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("credentials_org_idx").on(t.organizationId)],
);
