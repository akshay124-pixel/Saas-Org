import { organizations, runMigrations } from "@hq/database";
import { createRuntime, relinkReportingLines, syncAgentTemplates } from "@hq/orchestration";
import { refreshDueIntegrations } from "./resource-sync";
import { buildApp } from "./app";

const runtime = createRuntime("api");
if (process.env.HQ_MIGRATE_ON_START !== "false") await runMigrations(runtime.config.DATABASE_URL);
await syncAgentTemplates(runtime.ctx.db);
// Keep reporting lines consistent with the current template hierarchy (idempotent).
for (const o of await runtime.ctx.db.select({ id: organizations.id }).from(organizations)) await relinkReportingLines(runtime.ctx.db, o.id);
const app = await buildApp(runtime);
await app.listen({ host: runtime.config.API_HOST, port: runtime.config.API_PORT });

let sync: Promise<void> | null = null;
function refresh() {
  sync ??= refreshDueIntegrations(runtime.ctx).catch((err) => runtime.ctx.log.error({ err }, "resource sync failed")).finally(() => { sync = null; });
}
const timer = setInterval(refresh, 60_000);
refresh();

async function shutdown() {
  clearInterval(timer);
  await sync;
  await app.close();
  await runtime.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
