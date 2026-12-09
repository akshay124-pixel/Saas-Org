import { hashParams } from "@hq/shared";
import { getAction, type Risk } from "./catalog";

export type Effect = "allow" | "deny" | "require_approval";

export interface OrgPolicyRule {
  action: string; // exact key or prefix wildcard "deploy.*" or "*"
  effect: Effect;
  minAutonomyLevel?: number;
}

export interface PolicyContext {
  action: string;
  agentAutonomyLevel: number;
  /** Per-agent explicit overrides (agent_permissions). */
  agentOverrides?: { action: string; effect: Effect }[];
  /** Organization policy rules, most specific match wins. */
  orgRules?: OrgPolicyRule[];
  killSwitchEngaged?: boolean;
  /** Protected-branch writes are always denied without a level-5 approval. */
  targetsProtectedBranch?: boolean;
}

export interface PolicyDecision {
  effect: Effect;
  reason: string;
  risk: Risk;
  matched: string[];
}

const RANK: Record<Effect, number> = { allow: 0, require_approval: 1, deny: 2 };
const stricter = (a: Effect, b: Effect): Effect => (RANK[a] >= RANK[b] ? a : b);

function matches(pattern: string, action: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return action.startsWith(pattern.slice(0, -1));
  return pattern === action;
}

function specificity(pattern: string): number {
  if (pattern === "*") return 0;
  if (pattern.endsWith(".*")) return pattern.length;
  return 1000 + pattern.length;
}

/**
 * Deterministic policy evaluation. Rules:
 *  1. Kill switch denies everything.
 *  2. Unknown actions are denied (fail closed).
 *  3. Agent autonomy below the action's minimum level → deny.
 *  4. Catalog `requiresApproval` cannot be loosened by org rules or overrides.
 *  5. Org rules and agent overrides can only make the decision stricter, except
 *     that an explicit agent override of "allow" cannot bypass rules 1–4.
 */
export function evaluatePolicy(ctx: PolicyContext): PolicyDecision {
  const matched: string[] = [];
  const def = getAction(ctx.action);

  if (ctx.killSwitchEngaged) {
    return { effect: "deny", reason: "Emergency kill switch is engaged", risk: def?.risk ?? "high", matched: ["kill_switch"] };
  }
  if (!def) {
    return { effect: "deny", reason: `Unknown action "${ctx.action}" (fail closed)`, risk: "high", matched: ["unknown_action"] };
  }
  if (ctx.agentAutonomyLevel < def.minLevel) {
    return {
      effect: "deny",
      reason: `Requires autonomy level ${def.minLevel}; agent has ${ctx.agentAutonomyLevel}`,
      risk: def.risk,
      matched: ["autonomy_level"],
    };
  }

  let effect: Effect = def.requiresApproval ? "require_approval" : "allow";
  let reason = def.requiresApproval ? "Action always requires founder approval" : "Permitted by autonomy level";
  matched.push(`catalog:${def.key}`);

  if (ctx.targetsProtectedBranch) {
    effect = stricter(effect, "require_approval");
    reason = "Targets a protected branch";
    matched.push("protected_branch");
  }

  // Most specific org rule wins among org rules; then combine strictly.
  const orgRule = (ctx.orgRules ?? [])
    .filter((r) => matches(r.action, ctx.action))
    .sort((x, y) => specificity(y.action) - specificity(x.action))[0];
  if (orgRule) {
    matched.push(`org:${orgRule.action}`);
    if (orgRule.minAutonomyLevel !== undefined && ctx.agentAutonomyLevel < orgRule.minAutonomyLevel) {
      return { effect: "deny", reason: `Organization policy requires autonomy level ${orgRule.minAutonomyLevel}`, risk: def.risk, matched };
    }
    const next = stricter(effect, orgRule.effect);
    if (next !== effect) reason = `Organization policy (${orgRule.action})`;
    effect = next;
  }

  const override = ctx.agentOverrides?.find((o) => o.action === ctx.action);
  if (override) {
    matched.push(`agent_override:${override.effect}`);
    const next = stricter(effect, override.effect);
    if (next !== effect) reason = "Agent-specific restriction";
    effect = next;
  }

  return { effect, reason, risk: def.risk, matched };
}

/* ------------------------------------------------------------------ */
/* Approval binding                                                    */
/* ------------------------------------------------------------------ */

export interface ApprovalRecord {
  status: string;
  actionType: string;
  paramsHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
}

export type ApprovalCheck =
  | { ok: true }
  | { ok: false; reason: "not_approved" | "expired" | "consumed" | "action_mismatch" | "params_changed" };

/** An approval authorizes exactly one action with exactly the approved parameters. */
export function verifyApproval(approval: ApprovalRecord, actionType: string, params: unknown, now = new Date()): ApprovalCheck {
  if (approval.actionType !== actionType) return { ok: false, reason: "action_mismatch" };
  if (approval.consumedAt || approval.status === "consumed") return { ok: false, reason: "consumed" };
  if (approval.status !== "approved") return { ok: false, reason: "not_approved" };
  if (approval.expiresAt.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
  if (approval.paramsHash !== hashParams(params)) return { ok: false, reason: "params_changed" };
  return { ok: true };
}
