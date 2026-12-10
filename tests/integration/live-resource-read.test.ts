import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { deployments, agentExecutions, artifacts, executionEvents, missions, productIntegrations, products, providerConfigurations, repositories, tasks } from "@hq/database";
import { refreshIntegration } from "../../apps/api/src/resource-sync";
import { storeCredential, runExecution, tickMission } from "@hq/orchestration";
import { createTestContext, seedOrg } from "./harness";

const provider = process.env.HQ_VERIFY_PROVIDER ?? "codex";

// Explicit opt-in: uses the host's subscription, an isolated DB, and a clone of tracked files.
it.skipIf(process.env.HQ_VERIFY_REAL_AGENT !== "1")("reads a tracked source line and reuses the resulting report in another mission", async () => {
  const h = createTestContext();
  const { ctx } = h;
  const root = await mkdtemp(path.join(os.tmpdir(), "hq-real-read-"));
  ctx.config.workspacesDir = root;
  try {
    const { org } = await seedOrg(ctx);
    await ctx.db.update(providerConfigurations).set({ enabled: false }).where(eq(providerConfigurations.organizationId, org.id));
    await ctx.db.update(providerConfigurations).set({ enabled: true, health: "healthy" }).where(and(eq(providerConfigurations.organizationId, org.id), eq(providerConfigurations.providerKey, provider)));
    const [product] = await ctx.db.insert(products).values({ organizationId: org.id, name: "HQ verification", slug: "hq" }).returning();
    const productId = product!.id;
    const [repo] = await ctx.db.insert(repositories).values({ organizationId: org.id, productId, owner: "local", name: "hq", url: "local" }).returning();
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const parent = path.join(root, "snapshots", repo!.id);
    const snapshot = path.join(parent, commit);
    await mkdir(parent, { recursive: true });
    execFileSync("git", ["clone", "--quiet", "--no-local", "--depth", "1", process.cwd(), snapshot]);
    await ctx.db.update(repositories).set({ analysis: { localPath: snapshot, commit } }).where(eq(repositories.id, repo!.id));
    await ctx.db.insert(productIntegrations).values({ organizationId: org.id, productId, kind: "github", status: "connected", config: { repository: "local/hq" } });
    // Optional live Vercel leg uses the production sync service and a scoped
    // project credential, never a fabricated deployment or provider response.
    let deploymentId: string | undefined;
    if (process.env.VERCEL_PROJECT_ID || process.env.VERCEL_TOKEN) {
      const { VERCEL_TOKEN: token, VERCEL_PROJECT_ID: projectId, VERCEL_ORG_ID: teamId } = process.env;
      if (!token || !projectId) throw new Error("Both VERCEL_TOKEN and VERCEL_PROJECT_ID are required");
      const credentialId = await storeCredential(ctx.db, ctx.vault, { organizationId: org.id, kind: "vercel_token", label: "Live verification", secret: token });
      const [integration] = await ctx.db.insert(productIntegrations).values({ organizationId: org.id, productId, kind: "vercel", status: "connected", credentialId, config: { projectId, teamId } }).returning();
      const sync = await refreshIntegration(ctx, org.id, integration!.id, true);
      expect(sync?.error).toBeUndefined();
      const [deployment] = await ctx.db.select().from(deployments).where(eq(deployments.productId, productId)).orderBy(desc(deployments.createdAtProvider)).limit(1);
      if (!deployment) throw new Error("No deployments returned by Vercel");
      deploymentId = deployment.externalId;
    }
    const source = "packages/orchestration/src/dag.ts";
    const line = (await readFile(path.join(snapshot, source), "utf8")).split(/\r?\n/).findIndex((v) => v.startsWith("export function doomedTasks(")) + 1;
    expect(line).toBeGreaterThan(0);
    async function run(title: string, objective: string) {
      const [m] = await ctx.db.insert(missions).values({ organizationId: org.id, productId, title, objective, status: "EXECUTING" }).returning();
      const [t] = await ctx.db.insert(tasks).values({ organizationId: org.id, missionId: m!.id, planKey: "verify", title, description: objective, status: "ready", requiredRole: "cto" }).returning();
      await tickMission(ctx, m!.id);
      const id = h.executionQueue.shift();
      if (!id) throw new Error("Task was not dispatched");
      await runExecution(ctx, id, "live-resource-verification");
      const [exec] = await ctx.db.select().from(agentExecutions).where(eq(agentExecutions.id, id));
      expect(exec?.providerKey).toBe(provider);
      expect(exec?.status, exec?.error?.message).toBe("succeeded");
      const [result] = await ctx.db.select().from(tasks).where(eq(tasks.id, t!.id));
      if (result?.status !== "completed") console.info({ grant: exec?.input.tools, resources: exec?.input.resources, events: (await ctx.db.select().from(executionEvents).where(eq(executionEvents.executionId, id))).map((e) => e.type) });
      expect(result?.status, result?.lastError ?? undefined).toBe("completed");
      console.info(JSON.stringify({ mission: m!.id, execution: id, commit, deliverable: result?.output?.deliverable }));
      return { missionId: m!.id, execution: id, text: JSON.stringify(result?.output) };
    }
    const first = await run("Read DAG source", `Read ${source} with a filesystem tool. Cite the exact declaration line of doomedTasks as path:line. Summarize what it returns.`);
    expect(first.text).toContain(`${source}:${line}`);
    const events = await ctx.db.select().from(executionEvents).where(eq(executionEvents.executionId, first.execution));
    expect(events.some((e) => e.type === "tool_use" && JSON.stringify(e.payload).includes("dag.ts"))).toBe(true);
    await tickMission(ctx, first.missionId);
    const review = h.executionQueue.shift();
    if (!review) throw new Error("Review was not dispatched");
    await runExecution(ctx, review, "live-resource-verification");
    const [m] = await ctx.db.select().from(missions).where(eq(missions.id, first.missionId));
    expect(m?.status).toBe("COMPLETED");
    const reports = await ctx.db.select().from(artifacts).where(eq(artifacts.missionId, first.missionId));
    const finalReport = reports.find((a) => a.kind === "report" && !a.taskId)!;
    const next = await run("Retrieve previous mission report", "Use the previous mission's final report in company knowledge. Cite its exact artifact:UUID and summarize its finding.");
    expect(next.text).toContain(`artifact:${finalReport.id}`);
    if (deploymentId) {
      const deploy = await run("Verify Vercel", "Call vercel_deployment_info and cite the latest deployment ID, status and commit. Describe build log availability.");
      const events = await ctx.db.select().from(executionEvents).where(eq(executionEvents.executionId, deploy.execution));
      expect(events.some((e) => e.type === "tool_use" && e.payload.tool === "vercel_deployment_info")).toBe(true);
      expect(deploy.text).toContain(deploymentId);
    }
  } finally {
    await h.dbh.close();
    await rm(root, { recursive: true, force: true });
  }
}, 480_000);
