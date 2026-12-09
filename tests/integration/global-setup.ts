import { randomUUID } from "node:crypto";
import postgres from "postgres";
import type { TestProject } from "vitest/node";
import { runMigrations } from "@hq/database";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}

export async function createIntegrationDatabase() {
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://hq:hq_dev_password@127.0.0.1:5433/start_now_hq";
  const name = "hq_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.TEST_DATABASE_URL ?? adminUrl);
  url.pathname = "/" + name;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  async function cleanup() {
    try {
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  }
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  try {
    await runMigrations(url.href);

  } catch (error) {
    await cleanup();
    throw error;
  }
  return { url: url.href, cleanup };
}

export default async function setup(project: TestProject) {
  const database = await createIntegrationDatabase();
  project.provide("testDatabaseUrl", database.url);
  return database.cleanup;
}
