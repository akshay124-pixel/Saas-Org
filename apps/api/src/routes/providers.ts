import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { credentials, providerConfigurations } from "@hq/database";
import { appendAudit, checkProviderHealth, effectiveMode, rotateCredential, storeCredential } from "@hq/orchestration";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const TierModels = z.object({ economy: z.string().max(120).optional(), standard: z.string().max(120).optional(), strong: z.string().max(120).optional() });

const Upsert = z.object({
  providerKey: z.string(),
  label: z.string().trim().min(1).max(80).optional(),
  apiKey: z.string().trim().min(8).max(500).optional(),
  baseUrl: z.url().optional(),
  tierModels: TierModels.optional(),
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
});

export async function registerProviderRoutes(app: FastifyInstance, { ctx, infra }: AppDeps) {
  app.get("/api/providers", async (req) => {
    const a = requireOrg(req);
    const rows = await ctx.db.select().from(providerConfigurations).where(eq(providerConfigurations.organizationId, a.orgId)).orderBy(asc(providerConfigurations.priority));
    const creds = await ctx.db.select({ id: credentials.id, hint: credentials.hint, revokedAt: credentials.revokedAt }).from(credentials).where(eq(credentials.organizationId, a.orgId));
    return {
      adapters: [...ctx.providers.values()].map((p) => ({ key: p.key, label: p.label, mode: p.mode, description: p.description, capabilities: p.capabilities })),
      configurations: rows.map((r) => ({
        ...r,
        effectiveMode: effectiveMode(ctx, r),
        credential: r.credentialId ? (creds.find((c) => c.id === r.credentialId && !c.revokedAt) ? { hint: creds.find((c) => c.id === r.credentialId)!.hint } : null) : null,
      })),
    };
  });

  app.post("/api/providers", async (req) => {
    const a = requireOrg(req, "admin");
    const body = parse(Upsert, req.body);
    const adapter = ctx.providers.get(body.providerKey);
    if (!adapter) throw new HqError("BAD_REQUEST", "Unknown provider");
    if (adapter.mode === "test" && !ctx.config.enableTestProvider) throw new HqError("FORBIDDEN", "Test provider is disabled");
    const [existing] = await ctx.db.select().from(providerConfigurations).where(and(eq(providerConfigurations.organizationId, a.orgId), eq(providerConfigurations.providerKey, body.providerKey))).limit(1);
    let credentialId = existing?.credentialId ?? null;
    if (body.apiKey) {
      if (credentialId) await rotateCredential(ctx.db, ctx.vault, a.orgId, credentialId, body.apiKey);
      else credentialId = await storeCredential(ctx.db, ctx.vault, { organizationId: a.orgId, kind: `${body.providerKey}_api_key`, label: `${adapter.label} API key`, secret: body.apiKey });
    }
    const settings = { ...(existing?.settings ?? {}), ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}), ...(body.tierModels ? { tierModels: body.tierModels } : {}) };
    let row;
    if (existing) {
      [row] = await ctx.db
        .update(providerConfigurations)
        .set({ label: body.label ?? existing.label, credentialId, settings, enabled: body.enabled ?? existing.enabled, priority: body.priority ?? existing.priority, health: body.apiKey ? "unknown" : existing.health })
        .where(eq(providerConfigurations.id, existing.id))
        .returning();
    } else {
      [row] = await ctx.db
        .insert(providerConfigurations)
        .values({ organizationId: a.orgId, providerKey: body.providerKey, label: body.label ?? adapter.label, credentialId, settings, enabled: body.enabled ?? true, priority: body.priority ?? (adapter.mode === "api" ? 50 : 30) })
        .returning();
    }
    await appendAudit(ctx.db, {
      organizationId: a.orgId,
      actorType: "user",
      actorId: a.userId,
      action: existing ? "provider.update" : "provider.create",
      targetType: "provider",
      targetId: row!.id,
      metadata: { providerKey: body.providerKey, credentialChanged: Boolean(body.apiKey), enabled: row!.enabled },
      ip: req.ip,
    });
    return { configuration: { ...row!, credentialId: undefined } };
  });

  app.patch("/api/providers/:id", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ enabled: z.boolean().optional(), priority: z.number().int().min(0).max(10_000).optional(), tierModels: TierModels.optional(), label: z.string().max(80).optional() }), req.body);
    const [cur] = await ctx.db.select().from(providerConfigurations).where(and(eq(providerConfigurations.id, id), eq(providerConfigurations.organizationId, a.orgId))).limit(1);
    if (!cur) throw new HqError("NOT_FOUND", "Provider not found");
    const [row] = await ctx.db
      .update(providerConfigurations)
      .set({ enabled: body.enabled, priority: body.priority, label: body.label, settings: body.tierModels ? { ...cur.settings, tierModels: body.tierModels } : undefined })
      .where(eq(providerConfigurations.id, id))
      .returning();
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "provider.update", targetType: "provider", targetId: id, metadata: body, ip: req.ip });
    return { configuration: row };
  });

  app.post("/api/providers/:id/health", async (req, reply) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const [row] = await ctx.db.select().from(providerConfigurations).where(and(eq(providerConfigurations.id, id), eq(providerConfigurations.organizationId, a.orgId))).limit(1);
    if (!row) throw new HqError("NOT_FOUND", "Provider not found");
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    reply.raw.once("close", cancel);
    try {
      if (reply.raw.destroyed) cancel();
      const health = await checkProviderHealth(ctx, ctx.db, row, (key) => infra.checkCliHealth(key, ctrl.signal));
      return { health };
    } finally {
      reply.raw.off("close", cancel);
    }
  });
}
