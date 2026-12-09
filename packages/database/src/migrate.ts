import { fileURLToPath } from "node:url";
import path from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "./client";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Statements that must exist before drizzle migrations (extensions). */
const PRE = [`CREATE EXTENSION IF NOT EXISTS vector`, `CREATE EXTENSION IF NOT EXISTS pgcrypto`];

/** Idempotent post-migration hardening. */
const POST = [
  // Append-only audit log: reject UPDATE/DELETE/TRUNCATE at the database level.
  `CREATE OR REPLACE FUNCTION hq_audit_logs_immutable() RETURNS trigger AS $$
   BEGIN RAISE EXCEPTION 'audit_logs is append-only'; END; $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs`,
  `CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
   FOR EACH ROW EXECUTE FUNCTION hq_audit_logs_immutable()`,
  `DROP TRIGGER IF EXISTS audit_logs_no_truncate ON audit_logs`,
  `CREATE TRIGGER audit_logs_no_truncate BEFORE TRUNCATE ON audit_logs
   FOR EACH STATEMENT EXECUTE FUNCTION hq_audit_logs_immutable()`,
  // No self-dependencies in task graphs.
  `DO $$ BEGIN
     ALTER TABLE task_dependencies ADD CONSTRAINT task_deps_no_self CHECK (task_id <> depends_on_task_id);
   EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
];

export async function runMigrations(url = process.env.DATABASE_URL) {
  const { db, sql, close } = createDb(url, { max: 1 });
  try {
    for (const s of PRE) await sql.unsafe(s);
    await migrate(db, { migrationsFolder: path.resolve(here, "../migrations") });
    for (const s of POST) await sql.unsafe(s);
  } finally {
    await close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMigrations()
    .then(() => {
      console.log("migrations applied");
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
