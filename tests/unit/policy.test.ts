import { describe, expect, it } from "vitest";
import { checkBudgets, evaluatePolicy, periodStart, verifyApproval } from "@hq/policy-engine";
import { hashParams } from "@hq/shared";

describe("policy engine", () => {
  it("denies unknown actions (fail closed)", () => {
    expect(evaluatePolicy({ action: "rm.rf", agentAutonomyLevel: 5 }).effect).toBe("deny");
  });

  it("denies everything while the kill switch is engaged", () => {
    const d = evaluatePolicy({ action: "knowledge.read", agentAutonomyLevel: 5, killSwitchEngaged: true });
    expect(d.effect).toBe("deny");
    expect(d.matched).toContain("kill_switch");
  });

  it("denies actions above the agent's autonomy level", () => {
    const d = evaluatePolicy({ action: "repo.write.sandbox", agentAutonomyLevel: 2 });
    expect(d.effect).toBe("deny");
    expect(d.matched).toContain("autonomy_level");
  });

  it("allows level-appropriate internal actions", () => {
    expect(evaluatePolicy({ action: "report.generate", agentAutonomyLevel: 1 }).effect).toBe("allow");
    expect(evaluatePolicy({ action: "tests.run", agentAutonomyLevel: 3 }).effect).toBe("allow");
  });

  it("always requires approval for production deployment, even at level 5", () => {
    expect(evaluatePolicy({ action: "deploy.production", agentAutonomyLevel: 5 }).effect).toBe("require_approval");
  });

  it("org rules and agent overrides cannot loosen catalog approval requirements", () => {
    const d = evaluatePolicy({
      action: "comms.external.send",
      agentAutonomyLevel: 5,
      orgRules: [{ action: "comms.*", effect: "allow" }],
      agentOverrides: [{ action: "comms.external.send", effect: "allow" }],
    });
    expect(d.effect).toBe("require_approval");
  });

  it("org rules can tighten, most specific rule wins", () => {
    const rules = [
      { action: "*", effect: "allow" as const },
      { action: "github.*", effect: "require_approval" as const },
      { action: "github.pr.comment", effect: "deny" as const },
    ];
    expect(evaluatePolicy({ action: "github.pr.create", agentAutonomyLevel: 4, orgRules: rules }).effect).toBe("require_approval");
    expect(evaluatePolicy({ action: "github.pr.comment", agentAutonomyLevel: 4, orgRules: rules }).effect).toBe("deny");
    expect(evaluatePolicy({ action: "report.generate", agentAutonomyLevel: 4, orgRules: rules }).effect).toBe("allow");
  });

  it("protected-branch targets need approval", () => {
    expect(evaluatePolicy({ action: "github.branch.push", agentAutonomyLevel: 4, targetsProtectedBranch: true }).effect).toBe("require_approval");
  });
});

describe("approval binding", () => {
  const params = { branch: "hq/feature", files: ["a.ts", "b.ts"] };
  const base = { status: "approved", actionType: "github.pr.create", paramsHash: hashParams(params), expiresAt: new Date(Date.now() + 60_000), consumedAt: null };

  it("accepts the exact approved action and parameters", () => {
    expect(verifyApproval(base, "github.pr.create", { files: ["a.ts", "b.ts"], branch: "hq/feature" })).toEqual({ ok: true });
  });
  it("rejects materially changed parameters", () => {
    expect(verifyApproval(base, "github.pr.create", { ...params, branch: "main" })).toEqual({ ok: false, reason: "params_changed" });
  });
  it("rejects a different action", () => {
    expect(verifyApproval(base, "deploy.production", params)).toEqual({ ok: false, reason: "action_mismatch" });
  });
  it("rejects expired approvals", () => {
    expect(verifyApproval({ ...base, expiresAt: new Date(Date.now() - 1) }, "github.pr.create", params)).toEqual({ ok: false, reason: "expired" });
  });
  it("rejects consumed approvals (single use)", () => {
    expect(verifyApproval({ ...base, consumedAt: new Date() }, "github.pr.create", params)).toEqual({ ok: false, reason: "consumed" });
  });
  it("rejects pending approvals", () => {
    expect(verifyApproval({ ...base, status: "pending" }, "github.pr.create", params)).toEqual({ ok: false, reason: "not_approved" });
  });
});

describe("budgets", () => {
  const b = { id: "b1", scope: "organization", scopeId: null, period: "monthly" as const, limitUsd: 10, alertThresholdPct: 80, hardStop: true };
  it("allows spend under the limit", () => {
    expect(checkBudgets({ budgets: [b], spentByBudget: { b1: 2 }, estimatedCostUsd: 1 }).allowed).toBe(true);
  });
  it("blocks when projected spend exceeds a hard-stop budget", () => {
    const r = checkBudgets({ budgets: [b], spentByBudget: { b1: 9.5 }, estimatedCostUsd: 1 });
    expect(r.allowed).toBe(false);
    expect(r.exceeded[0]?.budgetId).toBe("b1");
  });
  it("only alerts for soft budgets", () => {
    const r = checkBudgets({ budgets: [{ ...b, hardStop: false }], spentByBudget: { b1: 11 }, estimatedCostUsd: 0 });
    expect(r.allowed).toBe(true);
    expect(r.alerts[0]?.pct).toBeGreaterThanOrEqual(100);
  });
  it("computes period start in the organization's time zone", () => {
    // 2026-03-15 20:00 UTC is 2026-03-16 01:30 in Asia/Kolkata → day starts 2026-03-15 18:30 UTC
    const start = periodStart("daily", new Date("2026-03-15T20:00:00Z"), "Asia/Kolkata");
    expect(start.toISOString()).toBe("2026-03-15T18:30:00.000Z");
  });
});
