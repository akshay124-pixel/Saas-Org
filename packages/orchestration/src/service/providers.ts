import { eq, sql } from "drizzle-orm";
import { routeExecution, type ReasoningTier, type RoutableProvider, type RouteResult } from "@hq/agent-runtime";
import { organizations, providerConfigurations, type DbOrTx } from "@hq/database";
import type { HealthResult, ProviderSettingsInput } from "@hq/provider-adapters";
import type { HqContext } from "./context";
import { readCredential } from "./credentials";

export type ProviderRow = typeof providerConfigurations.$inferSelect;

/** Effective execution mode: CLI providers logged in with an API key are API-billed. */
export function effectiveMode(ctx: Pick<HqContext, "providers">, row: ProviderRow): RoutableProvider["mode"] {
  const adapter = ctx.providers.get(row.providerKey);
  const detected = (row.healthDetail as { effectiveMode?: string } | null)?.effectiveMode;
  if (detected === "subscription" || detected === "api" || detected === "local" || detected === "manual" || detected === "test") return detected;
  return adapter?.mode ?? "manual";
}

export async function routableProviders(ctx: Pick<HqContext, "providers">, db: DbOrTx, orgId: string): Promise<RoutableProvider[]> {
  const rows = await db.select().from(providerConfigurations).where(eq(providerConfigurations.organizationId, orgId));
  return rows
    .filter((r) => ctx.providers.has(r.providerKey))
    .map((r) => {
      const a = ctx.providers.get(r.providerKey)!;
      return {
        id: r.id,
        providerKey: r.providerKey,
        mode: effectiveMode(ctx, r),
        enabled: r.enabled,
        health: r.health,
        limitedUntil: r.limitedUntil,
        priority: r.priority,
        capabilities: a.capabilities,
        tierModels: r.settings.tierModels ?? {},
      };
    });
}

export async function routeFor(
  ctx: Pick<HqContext, "providers">,
  db: DbOrTx,
  orgId: string,
  req: { tier: ReasoningTier; needs: { workspaceRead?: boolean; workspaceWrite?: boolean; webAccess?: boolean }; pinnedProviderId?: string | null; pinnedModel?: string | null },
): Promise<RouteResult> {
  const [org] = await db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  const providers = await routableProviders(ctx, db, orgId);
  // Prefer a route that satisfies all needs; degrade web/workspace needs rather than failing,
  // because the agent can then report missing access as a blocker instead of hallucinating.
  const full = routeExecution(providers, { ...req, allowPaidApi: Boolean(org?.settings.allowPaidApiFallback) });
  if (full.ok) return full;
  return routeExecution(providers, { ...req, needs: {}, allowPaidApi: Boolean(org?.settings.allowPaidApiFallback) });
}

export async function adapterSettings(ctx: Pick<HqContext, "vault">, db: DbOrTx, row: ProviderRow): Promise<ProviderSettingsInput> {
  const s: ProviderSettingsInput = { baseUrl: row.settings.baseUrl };
  if (row.credentialId) s.apiKey = (await readCredential(db, ctx.vault, row.organizationId, row.credentialId)) ?? undefined;
  return s;
}

/** Runs a real health check and persists the result. */
export async function checkProviderHealth(ctx: Pick<HqContext, "providers" | "vault">, db: DbOrTx, row: ProviderRow, checkCli: (key: string) => Promise<HealthResult>) {
  const adapter = ctx.providers.get(row.providerKey);
  if (!adapter) throw new Error(`Unknown provider ${row.providerKey}`);
  const result = adapter.mode === "subscription"
    ? await checkCli(row.providerKey)
    : await adapter.healthCheck(await adapterSettings(ctx, db, row));
  await db
    .update(providerConfigurations)
    .set({
      health: result.status,
      healthDetail: result.detail,
      lastHealthCheckAt: new Date(),
      settings: result.models?.length ? sql`jsonb_set(${providerConfigurations.settings}, '{models}', ${JSON.stringify(result.models)}::jsonb)` : undefined,
      limitedUntil: result.status === "healthy" ? null : undefined,
    })
    .where(eq(providerConfigurations.id, row.id));
  return result;
}
