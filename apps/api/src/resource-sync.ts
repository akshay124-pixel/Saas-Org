import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { access } from "node:fs/promises";
import path from "node:path";
import { deployments, productIntegrations, products, repositories, type DbOrTx } from "@hq/database";
import { branchCommit, listPulls, listWorkflowRuns, syncCheckout, vercelBuildLog, vercelDeployments, vercelFindProject } from "@hq/integrations";
import { readCredential, type HqContext } from "@hq/orchestration";

export async function fillProductionUrl(tx: DbOrTx, organizationId: string, productId: string, domains: string[], deploys: Awaited<ReturnType<typeof vercelDeployments>>) {
  const alias = domains.find((domain) => /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(domain));
  const url = alias ? `https://${alias}` : deploys.find((d) => d.target === "production" && d.state === "READY")?.url;
  if (url) await tx.update(products).set({ liveUrl: url, updatedAt: new Date() }).where(and(eq(products.organizationId, organizationId), eq(products.id, productId), isNull(products.liveUrl)));
}

export async function refreshIntegration(ctx: HqContext, organizationId: string, integrationId: string, force = false) {
  return ctx.db.transaction(async (tx) => {
    const [i] = await tx.select().from(productIntegrations).where(and(eq(productIntegrations.id, integrationId), eq(productIntegrations.organizationId, organizationId))).for("update").limit(1);
    if (!i?.productId || !i.credentialId || i.status === "disconnected") return;
    if (!force && i.lastCheckedAt && Date.now() - i.lastCheckedAt.getTime() < 15 * 60_000) return;
    const token = await readCredential(tx, ctx.vault, organizationId, i.credentialId);
    if (!token) return;
    const productId = i.productId;
    let detail: Record<string, unknown>;
    try {
      if (i.kind === "github") {
        const [owner, name] = String(i.config.repository).split("/");
        if (!owner || !name) throw new Error("Invalid repository reference");
        const [repo] = await tx.select().from(repositories).where(and(eq(repositories.organizationId, organizationId), eq(repositories.productId, productId), eq(repositories.owner, owner), eq(repositories.name, name))).limit(1);
        if (!repo) throw new Error("Repository registration missing");
        const commit = await branchCommit(token, owner, name, repo.defaultBranch);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("Invalid GitHub commit hash");
        const snapshot = path.resolve(ctx.config.workspacesDir, "snapshots", repo.id, commit);
        if (repo.analysis?.localPath !== snapshot || !await access(path.join(snapshot, ".git", "HEAD")).then(() => true, () => false)) {
          const checkout = await syncCheckout({ workspacesDir: ctx.config.workspacesDir, repoId: repo.id, owner, name, branch: repo.defaultBranch, token });
          await tx.update(repositories).set({ analysis: { ...repo.analysis, localPath: checkout.path, commit: checkout.commit, checkoutError: null } }).where(eq(repositories.id, repo.id));
        }
        detail = { pulls: await listPulls(token, owner, name).catch(() => []), workflowRuns: await listWorkflowRuns(token, owner, name).catch(() => []) };
      } else if (i.kind === "vercel") {
        const team = typeof i.config.teamId === "string" ? i.config.teamId : null;
        const project = await vercelFindProject(token, String(i.config.projectId), team);
        const deps = await vercelDeployments(token, project.id, team);
        const build = deps[0] ? await vercelBuildLog(token, deps[0].id, team) : null;
        await tx.delete(deployments).where(and(eq(deployments.organizationId, organizationId), eq(deployments.productId, productId), eq(deployments.provider, "vercel")));
        if (deps.length) await tx.insert(deployments).values(deps.map((d) => ({ organizationId, productId, provider: "vercel", externalId: d.id, environment: d.target, state: d.state, url: d.url, gitRef: d.gitRef, commitSha: d.commitSha, commitMessage: d.commitMessage, createdAtProvider: d.createdAt })));
        await fillProductionUrl(tx, organizationId, productId, project.domains, deps);
        detail = { deployments: deps.length, build };
      } else return;
    } catch (error) {
      const message = error instanceof Error ? error.message.replaceAll(token, "[REDACTED]") : "Resource sync failed";
      await tx.update(productIntegrations).set({ lastError: message, status: "error", lastCheckedAt: new Date() }).where(eq(productIntegrations.id, i.id));
      return { error: message };
    }
    await tx.update(productIntegrations).set({ status: "connected", healthDetail: detail, lastError: null, lastSyncedAt: new Date(), lastCheckedAt: new Date() }).where(eq(productIntegrations.id, i.id));
    return detail;
  });
}

export async function refreshDueIntegrations(ctx: HqContext) {
  const rows = await ctx.db.select({ id: productIntegrations.id, org: productIntegrations.organizationId }).from(productIntegrations)
    .where(and(inArray(productIntegrations.kind, ["github", "vercel"]), inArray(productIntegrations.status, ["connected", "error"]), sql`credential_id is not null and (last_checked_at is null or last_checked_at < now() - interval '15 minutes')`))
    .orderBy(sql`last_checked_at asc nulls first`).limit(20);
  for (const row of rows) await refreshIntegration(ctx, row.org, row.id);
}
