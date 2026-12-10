import { and, asc, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { deployments, productIntegrations, products, repositories, securityFindings, type DbOrTx } from "@hq/database";
import {
  analyzeRepository,
  getFile,
  getLanguages,
  getRepo,
  getTree,
  GitHubError,
  inspectLiveSite,
  listBranchProtection,
  listPulls,
  listWorkflowRuns,
  parseRepoRef,
  SafeFetchError,
  syncCheckout,
  vercelDeployments,
  VercelError,
  vercelFindProject,
} from "@hq/integrations";
import { ingestDocument } from "@hq/knowledge";
import { appendAudit, createMission, emitEvent, readCredential, revokeCredential, storeCredential } from "@hq/orchestration";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const ProductBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(4000).nullable().optional(),
  objectives: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  liveUrl: z.url().nullable().optional(),
  stagingUrl: z.url().nullable().optional(),
  deploymentProvider: z.string().max(40).nullable().optional(),
  documentation: z.array(z.object({ title: z.string().max(120), url: z.url() })).max(30).optional(),
  assignedDepartmentKeys: z.array(z.string()).max(20).optional(),
});

/** Initial Start Now missions (Section 24). Created on demand, never auto-executed. */
export const INITIAL_MISSIONS = [
  { key: "A", title: "Complete product audit", objective: "Audit the product's actual codebase, deployed website, architecture, UI/UX, authentication, tenancy, security, performance and deployment configuration. Use only authorized read access: the repository checkout and safe GET requests to public pages. Deliver a prioritized report separating critical, high, medium and low findings, each with evidence (file:line or URL)." },
  { key: "B", title: "Commercial launch readiness", objective: "Determine whether the product is ready for real paying merchants. Evaluate onboarding, store creation, customization, product management, checkout capabilities, subscription management, reliability, support, privacy and required business processes. Separate verified facts from assumptions and list launch blockers." },
  { key: "C", title: "Product roadmap (30/60/90 days)", objective: "Create evidence-backed 30-, 60- and 90-day product roadmaps prioritized by customer value, risk, implementation effort and commercial impact. Base priorities on verified product findings and recorded company knowledge." },
  { key: "D", title: "Market and competitor intelligence", objective: "Research relevant e-commerce platforms and website builders serving Indian merchants. Compare features, pricing and positioning with cited sources (URL + retrieval date) and identify realistic differentiation opportunities." },
  { key: "E", title: "First 100 merchants strategy", objective: "Develop an actionable strategy to acquire the first 100 merchants: target segments, positioning, channels, outreach drafts (not sent), onboarding approach, pricing experiments, budget assumptions and measurable milestones. No external communication is sent." },
  { key: "F", title: "Engineering improvement program", objective: "Convert verified technical findings from prior audits into actionable engineering tasks with acceptance criteria, effort estimates and risk. Propose which to implement first; implementation requires separate approval." },
  { key: "G", title: "Continuous product operations", objective: "Propose the recurring workflows (product health, customer feedback, security, analytics, growth, executive reporting) this organization should run, with schedules, owners, inputs and the integrations each needs. Do not enable anything." },
] as const;

async function setStep(db: DbOrTx, productId: string, step: string, status: string, detail?: string) {
  const [p] = await db.select({ onboarding: products.onboarding }).from(products).where(eq(products.id, productId)).limit(1);
  await db
    .update(products)
    .set({ onboarding: { ...(p?.onboarding ?? {}), [step]: { status, at: new Date().toISOString(), detail } }, updatedAt: new Date() })
    .where(eq(products.id, productId));
}

export async function registerProductRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  async function owned(orgId: string, id: string) {
    const [p] = await ctx.db.select().from(products).where(and(eq(products.id, id), eq(products.organizationId, orgId))).limit(1);
    if (!p) throw new HqError("NOT_FOUND", "Product not found");
    return p;
  }

  app.get("/api/products", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db.select().from(products).where(eq(products.organizationId, a.orgId)).orderBy(asc(products.createdAt));
    const ints = await ctx.db.select().from(productIntegrations).where(eq(productIntegrations.organizationId, a.orgId));
    return { products: rows.map((p) => ({ ...p, integrations: ints.filter((i) => i.productId === p.id).map((i) => ({ kind: i.kind, status: i.status, lastCheckedAt: i.lastCheckedAt, lastError: i.lastError })) })) };
  });

  app.post("/api/products", async (req) => {
    const a = requireOrg(req, "admin");
    const body = parse(ProductBody, req.body);
    const slug = body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "product";
    const [p] = await ctx.db.insert(products).values({ ...body, slug, organizationId: a.orgId }).returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "product.create", targetType: "product", targetId: p!.id, ip: req.ip });
    await emitEvent(ctx, ctx.db, { organizationId: a.orgId, type: "product.registered", summary: `Product registered: ${p!.name}`, subjectType: "product", subjectId: p!.id, actorType: "user", actorId: a.userId });
    return { product: p };
  });

  app.get("/api/products/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const p = await owned(a.orgId, id);
    const ints = await ctx.db.select().from(productIntegrations).where(eq(productIntegrations.productId, id));
    const repos = await ctx.db.select().from(repositories).where(eq(repositories.productId, id));
    const deps = await ctx.db.select().from(deployments).where(eq(deployments.productId, id)).orderBy(desc(deployments.createdAtProvider)).limit(20);
    const findings = await ctx.db.select().from(securityFindings).where(eq(securityFindings.productId, id)).orderBy(desc(securityFindings.createdAt)).limit(50);
    return {
      product: p,
      integrations: ints.map((i) => ({ ...i, credentialId: undefined, hasCredential: Boolean(i.credentialId) })),
      repositories: repos.map((r) => ({ ...r, analysis: r.analysis ? { ...r.analysis, localPath: undefined, hasCheckout: Boolean((r.analysis as { localPath?: string }).localPath) } : null })),
      deployments: deps,
      securityFindings: findings,
      initialMissions: INITIAL_MISSIONS.map((m) => ({ key: m.key, title: m.title })),
    };
  });

  app.patch("/api/products/:id", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    await owned(a.orgId, id);
    const body = parse(ProductBody.partial(), req.body);
    const [p] = await ctx.db.update(products).set({ ...body, updatedAt: new Date() }).where(eq(products.id, id)).returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "product.update", targetType: "product", targetId: id, metadata: { fields: Object.keys(body) }, ip: req.ip });
    return { product: p };
  });

  /* Step 1: verify the live URL with a single passive GET. */
  app.post("/api/products/:id/verify-url", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const p = await owned(a.orgId, id);
    if (!p.liveUrl) throw new HqError("BAD_REQUEST", "Set the product's live URL first");
    try {
      const result = await inspectLiveSite(p.liveUrl);
      await setStep(ctx.db, id, "verify_url", result.ok ? "done" : "warning", `HTTP ${result.status} in ${result.durationMs}ms`);
      const stack = [...p.techStack];
      for (const s of result.techSignals) if (!stack.some((x) => x.name === s.name)) stack.push({ name: s.name, evidence: `${result.finalUrl}: ${s.evidence}` });
      await ctx.db.update(products).set({ techStack: stack, environment: { ...p.environment, liveCheck: result } }).where(eq(products.id, id));
      const missing = Object.entries(result.securityHeaders).filter(([, v]) => !v).map(([k]) => k);
      await ingestDocument(ctx.db, {
        organizationId: a.orgId,
        productId: id,
        namespace: `product:${p.slug}`,
        category: "observation",
        title: `Live site check: ${p.name} (${result.retrievedAt.slice(0, 10)})`,
        content: [
          `# Live site check for ${result.requestedUrl}`,
          `Retrieved ${result.retrievedAt}. Final URL ${result.finalUrl}, HTTP ${result.status}, ${result.durationMs} ms.`,
          `Title: ${result.title ?? "(none)"}`,
          `Viewport meta: ${result.hasViewportMeta ? "present" : "missing"}. HTTPS: ${result.https ? "yes" : "no"}.`,
          `Technology signals: ${result.techSignals.map((s) => `${s.name} (${s.evidence})`).join("; ") || "none detected"}`,
          `Missing security headers: ${missing.join(", ") || "none"}`,
        ].join("\n\n"),
        trustLevel: "verified_fact",
        sourceType: "url",
        sourceUri: result.finalUrl,
        createdByUserId: a.userId,
      }).catch(() => {});
      return { result };
    } catch (e) {
      const msg = e instanceof SafeFetchError ? e.message : `Could not reach the site: ${(e as Error).message}`;
      await setStep(ctx.db, id, "verify_url", "error", msg);
      throw new HqError("BAD_REQUEST", msg);
    }
  });

  /* Step 2–9: connect GitHub with a scoped token; analyze structure deterministically. */
  app.post("/api/products/:id/github", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const p = await owned(a.orgId, id);
    const body = parse(z.object({ repository: z.string().min(3).max(200), token: z.string().min(20).max(300).optional() }), req.body);
    const ref = parseRepoRef(body.repository);
    if (!ref) throw new HqError("BAD_REQUEST", "Use owner/name or a github.com URL");

    const [existingInt] = await ctx.db.select().from(productIntegrations).where(and(eq(productIntegrations.productId, id), eq(productIntegrations.kind, "github"))).limit(1);
    let credentialId = existingInt?.credentialId ?? null;
    const token = body.token ?? (credentialId ? await readCredential(ctx.db, ctx.vault, a.orgId, credentialId) : null);
    if (!token) throw new HqError("BAD_REQUEST", "A GitHub token is required");

    let repo;
    try {
      repo = await getRepo(token, ref.owner, ref.name);
    } catch (e) {
      const status = e instanceof GitHubError ? e.status : 0;
      await setStep(ctx.db, id, "github", "error", (e as Error).message);
      throw new HqError("BAD_REQUEST", status === 404 ? "Repository not found or the token cannot access it" : status === 401 ? "GitHub rejected the token" : `GitHub error: ${(e as Error).message}`);
    }
    if (body.token) {
      if (credentialId) await revokeCredential(ctx.db, a.orgId, credentialId);
      credentialId = await storeCredential(ctx.db, ctx.vault, { organizationId: a.orgId, kind: "github_token", label: `GitHub · ${repo.fullName}`, secret: body.token });
    }
    const writeAccess = Boolean(repo.permissions.push || repo.permissions.admin);
    const values = { organizationId: a.orgId, productId: id, kind: "github", status: "connected" as const, credentialId, config: { repository: repo.fullName, defaultBranch: repo.defaultBranch, private: repo.private, permissions: repo.permissions }, scopes: Object.entries(repo.permissions).filter(([, v]) => v).map(([k]) => k), lastCheckedAt: new Date(), lastError: null };
    if (existingInt) await ctx.db.update(productIntegrations).set(values).where(eq(productIntegrations.id, existingInt.id));
    else await ctx.db.insert(productIntegrations).values(values);

    const [existingRepo] = await ctx.db.select().from(repositories).where(and(eq(repositories.organizationId, a.orgId), eq(repositories.owner, repo.owner), eq(repositories.name, repo.name))).limit(1);
    const repoValues = { productId: id, defaultBranch: repo.defaultBranch, url: repo.htmlUrl, isPrivate: repo.private, protectedBranches: [repo.defaultBranch] };
    const [repoRow] = existingRepo
      ? await ctx.db.update(repositories).set(repoValues).where(eq(repositories.id, existingRepo.id)).returning()
      : await ctx.db.insert(repositories).values({ ...repoValues, organizationId: a.orgId, owner: repo.owner, name: repo.name }).returning();
    await setStep(ctx.db, id, "github", "done", `${repo.fullName} (${repo.private ? "private" : "public"})${writeAccess ? " — token has write access; agents still never push to protected branches" : ""}`);

    // Deterministic analysis (no AI): tree, manifests, languages, docs.
    const tree = await getTree(token, repo.owner, repo.name, repo.defaultBranch);
    const manifestPaths = tree.paths.filter((x) => /(^|\/)package\.json$/.test(x) && !x.includes("node_modules")).slice(0, 8);
    const manifests: Record<string, string> = {};
    for (const mp of manifestPaths) {
      const c = await getFile(token, repo.owner, repo.name, mp, repo.defaultBranch);
      if (c) manifests[mp] = c;
    }
    const analysis = analyzeRepository(tree.paths, manifests);
    const languages = await getLanguages(token, repo.owner, repo.name).catch(() => ({}));
    const protectedOnGitHub = await listBranchProtection(token, repo.owner, repo.name, repo.defaultBranch);
    const readme = await getFile(token, repo.owner, repo.name, "README.md", repo.defaultBranch);

    let checkout: { path: string; commit: string } | null = null;
    let checkoutError: string | null = null;
    try {
      checkout = await syncCheckout({ workspacesDir: ctx.config.workspacesDir, repoId: repoRow!.id, owner: repo.owner, name: repo.name, branch: repo.defaultBranch, token });
    } catch (e) {
      checkoutError = (e as Error).message;
    }
    await ctx.db
      .update(repositories)
      .set({
        lastAnalyzedAt: new Date(),
        analysis: { ...analysis, languages, treeTruncated: tree.truncated, defaultBranchProtected: protectedOnGitHub, localPath: checkout?.path ?? null, commit: checkout?.commit ?? null, checkoutError },
      })
      .where(eq(repositories.id, repoRow!.id));
    const stack = [...p.techStack.filter((s) => !s.evidence.includes(" → ") && !analysis.stack.some((x) => x.name === s.name)), ...analysis.stack];
    await ctx.db.update(products).set({ techStack: stack, updatedAt: new Date() }).where(eq(products.id, id));
    await setStep(ctx.db, id, "analyze_repo", "done", `${analysis.fileCount} files, ${analysis.stack.length} stack signals, ${analysis.testFileCount} test files${checkout ? `, checkout @ ${checkout.commit.slice(0, 7)}` : `, checkout failed: ${checkoutError}`}`);

    for (const f of analysis.committedEnvFiles) {
      await ctx.db.insert(securityFindings).values({ organizationId: a.orgId, productId: id, title: `Environment file committed to repository: ${f}`, severity: "high", category: "secrets", description: "A .env file is tracked in source control and may contain secrets.", evidence: `${repo.fullName}:${f}`, recommendation: "Remove the file from the repository and its history, rotate any secrets it contained, and add it to .gitignore.", source: "scanner" });
    }
    if (protectedOnGitHub === false) {
      await ctx.db.insert(securityFindings).values({ organizationId: a.orgId, productId: id, title: `Default branch "${repo.defaultBranch}" has no branch protection`, severity: "medium", category: "process", description: "Commits can be pushed directly to the production branch without review.", evidence: `GitHub API: branches/${repo.defaultBranch}/protection → 404`, recommendation: "Enable branch protection with required reviews and status checks.", source: "scanner" });
    }
    if (readme) {
      await ingestDocument(ctx.db, { organizationId: a.orgId, productId: id, namespace: `product:${p.slug}`, category: "documentation", title: `${repo.fullName} README`, content: readme, trustLevel: "verified_fact", sourceType: "repository", sourceUri: `${repo.htmlUrl}/blob/${repo.defaultBranch}/README.md`, createdByUserId: a.userId }).catch(() => {});
    }
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "integration.github.connect", targetType: "product", targetId: id, metadata: { repository: repo.fullName, writeAccess }, ip: req.ip });
    await emitEvent(ctx, ctx.db, { organizationId: a.orgId, type: "integration.connected", summary: `GitHub connected: ${repo.fullName}`, subjectType: "product", subjectId: id, actorType: "user", actorId: a.userId });
    return { repository: repo, analysis: { ...analysis, languages }, checkout: checkout ? { commit: checkout.commit } : null, checkoutError, writeAccess };
  });

  /* Vercel: verify token + project, sync recent deployments (read-only). */
  app.post("/api/products/:id/vercel", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const p = await owned(a.orgId, id);
    const body = parse(z.object({ project: z.string().trim().min(1).max(120), teamId: z.string().trim().max(80).nullable().optional().transform((t) => t || null), token: z.string().trim().min(10).max(300).optional() }), req.body);
    const [existing] = await ctx.db.select().from(productIntegrations).where(and(eq(productIntegrations.productId, id), eq(productIntegrations.kind, "vercel"))).limit(1);
    const token = body.token ?? (existing?.credentialId ? await readCredential(ctx.db, ctx.vault, a.orgId, existing.credentialId) : null);
    if (!token) throw new HqError("BAD_REQUEST", "A Vercel token is required");
    // Verify at project level only: GET /v9/projects/{id}?teamId=… proves read access.
    // Account-level /v2/user is not used: team-scoped tokens cannot read it.
    let project, deps;
    try {
      project = await vercelFindProject(token, body.project, body.teamId);
      deps = await vercelDeployments(token, project.id, body.teamId);
    } catch (e) {
      req.log.warn({ ...(e instanceof VercelError ? e.diagnostic : { provider: "vercel", error: (e as Error).name }), productId: id, teamScoped: Boolean(body.teamId), newToken: Boolean(body.token) }, "vercel connect failed");
      await setStep(ctx.db, id, "vercel", "error", (e as Error).message);
      throw new HqError("BAD_REQUEST", `Vercel: ${(e as Error).message}`);
    }
    let credentialId = existing?.credentialId ?? null;
    if (body.token) {
      if (credentialId) await revokeCredential(ctx.db, a.orgId, credentialId);
      credentialId = await storeCredential(ctx.db, ctx.vault, { organizationId: a.orgId, kind: "vercel_token", label: `Vercel · ${project.name}`, secret: body.token });
    }
    const values = { organizationId: a.orgId, productId: id, kind: "vercel", status: "connected" as const, credentialId, config: { projectId: project.id, projectName: project.name, teamId: body.teamId, framework: project.framework, account: project.accountId, link: project.link }, lastCheckedAt: new Date(), lastSyncedAt: new Date(), lastError: null };
    if (existing) await ctx.db.update(productIntegrations).set(values).where(eq(productIntegrations.id, existing.id));
    else await ctx.db.insert(productIntegrations).values(values);
    await ctx.db.delete(deployments).where(eq(deployments.productId, id));
    if (deps.length) {
      await ctx.db.insert(deployments).values(
        deps.map((d) => ({ organizationId: a.orgId, productId: id, provider: "vercel", externalId: d.id, environment: d.target ?? "preview", state: d.state, url: d.url, gitRef: d.gitRef, commitSha: d.commitSha, commitMessage: d.commitMessage, createdAtProvider: d.createdAt })),
      );
    }
    const stack = [...p.techStack];
    if (project.framework && !stack.some((s) => s.name.toLowerCase().includes(project.framework!.toLowerCase()))) stack.push({ name: project.framework, evidence: `Vercel project ${project.name} framework setting` });
    await ctx.db.update(products).set({ techStack: stack, deploymentProvider: "vercel", updatedAt: new Date() }).where(eq(products.id, id));
    await setStep(ctx.db, id, "vercel", "done", `${project.name}: ${deps.length} recent deployments`);
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "integration.vercel.connect", targetType: "product", targetId: id, metadata: { project: project.name }, ip: req.ip });
    return { project, deployments: deps.length };
  });

  /* Refresh PRs, CI runs and deployments from connected integrations. */
  app.post("/api/products/:id/sync", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    await owned(a.orgId, id);
    const ints = await ctx.db.select().from(productIntegrations).where(eq(productIntegrations.productId, id));
    const out: Record<string, unknown> = {};
    for (const i of ints) {
      if (i.status !== "connected" || !i.credentialId) continue;
      const token = await readCredential(ctx.db, ctx.vault, a.orgId, i.credentialId);
      if (!token) continue;
      try {
        if (i.kind === "github") {
          const [owner, name] = String(i.config.repository).split("/") as [string, string];
          out.github = { pulls: await listPulls(token, owner, name), workflowRuns: await listWorkflowRuns(token, owner, name) };
          await ctx.db.update(productIntegrations).set({ lastSyncedAt: new Date(), lastError: null, healthDetail: out.github as Record<string, unknown> }).where(eq(productIntegrations.id, i.id));
        }
        if (i.kind === "vercel") {
          const deps = await vercelDeployments(token, String(i.config.projectId), (i.config.teamId as string | null) ?? null);
          await ctx.db.delete(deployments).where(eq(deployments.productId, id));
          if (deps.length) await ctx.db.insert(deployments).values(deps.map((d) => ({ organizationId: a.orgId, productId: id, provider: "vercel", externalId: d.id, environment: d.target ?? "preview", state: d.state, url: d.url, gitRef: d.gitRef, commitSha: d.commitSha, commitMessage: d.commitMessage, createdAtProvider: d.createdAt })));
          await ctx.db.update(productIntegrations).set({ lastSyncedAt: new Date(), lastError: null }).where(eq(productIntegrations.id, i.id));
          out.vercel = { deployments: deps.length };
        }
      } catch (e) {
        await ctx.db.update(productIntegrations).set({ status: "error", lastError: (e as Error).message, lastCheckedAt: new Date() }).where(eq(productIntegrations.id, i.id));
        out[i.kind] = { error: (e as Error).message };
      }
    }
    return out;
  });

  app.delete("/api/products/:id/integrations/:kind", async (req) => {
    const a = requireOrg(req, "admin");
    const { id, kind } = parse(z.object({ id: z.uuid(), kind: z.string().max(40) }), req.params);
    await owned(a.orgId, id);
    const [i] = await ctx.db.select().from(productIntegrations).where(and(eq(productIntegrations.productId, id), eq(productIntegrations.kind, kind))).limit(1);
    if (!i) throw new HqError("NOT_FOUND", "Integration not found");
    if (i.credentialId) await revokeCredential(ctx.db, a.orgId, i.credentialId);
    await ctx.db.update(productIntegrations).set({ status: "disconnected", credentialId: null, lastCheckedAt: new Date() }).where(eq(productIntegrations.id, i.id));
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: `integration.${kind}.disconnect`, targetType: "product", targetId: id, ip: req.ip });
    return { ok: true };
  });

  /* Launch one of the initial missions (A–G) for this product. */
  app.post("/api/products/:id/missions/:key", async (req) => {
    const a = requireOrg(req, "member");
    const { id, key } = parse(z.object({ id: z.uuid(), key: z.enum(["A", "B", "C", "D", "E", "F", "G"]) }), req.params);
    const p = await owned(a.orgId, id);
    const def = INITIAL_MISSIONS.find((m) => m.key === key)!;
    const mission = await createMission(ctx, { organizationId: a.orgId, productId: id, title: `${def.title} — ${p.name}`, objective: `[Product: ${p.name}] ${def.objective}`, createdByUserId: a.userId, source: "founder" });
    await setStep(ctx.db, id, `mission_${key}`, "launched", mission.id);
    return { mission };
  });
}
