import type { ReasoningTier } from "./templates";

export interface RoutableProvider {
  id: string;
  providerKey: string;
  mode: "subscription" | "api" | "local" | "manual" | "test";
  enabled: boolean;
  health: string;
  limitedUntil: Date | null;
  priority: number;
  capabilities: { structuredOutput: boolean; workspaceRead: boolean; workspaceWrite: boolean; webAccess: boolean };
  tierModels: Partial<Record<ReasoningTier, string>>;
}

export interface RouteRequest {
  tier: ReasoningTier;
  needs: { workspaceRead?: boolean; workspaceWrite?: boolean; webAccess?: boolean };
  /** Agent-pinned provider config, if any. */
  pinnedProviderId?: string | null;
  pinnedModel?: string | null;
  /** Paid API fallback must be explicitly authorized by org settings. */
  allowPaidApi: boolean;
  now?: Date;
}

export type RouteResult =
  | { ok: true; providerId: string; providerKey: string; model: string | null; mode: RoutableProvider["mode"]; reason: string }
  | { ok: false; reason: string };

const MODE_RANK: Record<RoutableProvider["mode"], number> = { subscription: 0, local: 1, api: 2, manual: 3, test: 4 };

/**
 * Picks a provider for an execution. Order: pinned provider (if usable) → subscription →
 * local → API (only when authorized) → manual. Never silently falls back to paid API.
 */
export function routeExecution(providers: RoutableProvider[], req: RouteRequest): RouteResult {
  const now = req.now ?? new Date();
  const usable = (p: RoutableProvider) =>
    p.enabled &&
    (p.health === "healthy" || p.health === "unknown") &&
    !(p.limitedUntil && p.limitedUntil > now) &&
    p.capabilities.structuredOutput &&
    (!req.needs.workspaceRead || p.capabilities.workspaceRead) &&
    (!req.needs.workspaceWrite || p.capabilities.workspaceWrite) &&
    (!req.needs.webAccess || p.capabilities.webAccess || p.mode === "manual");

  if (req.pinnedProviderId) {
    const p = providers.find((x) => x.id === req.pinnedProviderId);
    if (p && usable(p) && (p.mode !== "api" || req.allowPaidApi)) {
      return { ok: true, providerId: p.id, providerKey: p.providerKey, model: req.pinnedModel ?? p.tierModels[req.tier] ?? null, mode: p.mode, reason: "pinned provider" };
    }
  }
  const candidates = providers
    .filter(usable)
    .filter((p) => p.mode !== "api" || req.allowPaidApi)
    .sort((a, b) => MODE_RANK[a.mode] - MODE_RANK[b.mode] || a.priority - b.priority);
  const chosen = candidates[0];
  if (!chosen) {
    const limited = providers.some((p) => p.enabled && p.limitedUntil && p.limitedUntil > now);
    return {
      ok: false,
      reason: limited
        ? "All suitable providers are rate-limited; work is paused until limits reset"
        : "No enabled, healthy provider supports this task" + (req.allowPaidApi ? "" : " (paid API fallback is not authorized)"),
    };
  }
  return {
    ok: true,
    providerId: chosen.id,
    providerKey: chosen.providerKey,
    model: chosen.tierModels[req.tier] ?? null,
    mode: chosen.mode,
    reason: `${chosen.mode} provider by priority`,
  };
}
