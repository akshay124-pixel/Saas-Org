import { isRunnableSchedule } from "@hq/orchestration";
import { describe, expect, it } from "vitest";
import { routeExecution, type RoutableProvider } from "@hq/agent-runtime";
import { backoffMs, canTransitionMission, canTransitionTask, doomedTasks, readyTasks, validateDag } from "@hq/orchestration";
import { MissionPlan, TaskResult, jsonSchemaFor } from "@hq/shared";

describe("task graph validation", () => {
  it("accepts a valid DAG and returns a topological order", () => {
    const r = validateDag([
      { key: "a", dependsOn: [] },
      { key: "b", dependsOn: ["a"] },
      { key: "c", dependsOn: ["a"] },
      { key: "d", dependsOn: ["b", "c"] },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.order[0]).toBe("a");
      expect(r.order.at(-1)).toBe("d");
      expect(r.depthByKey.d).toBe(2);
    }
  });
  it("rejects cycles", () => {
    const r = validateDag([
      { key: "a", dependsOn: ["c"] },
      { key: "b", dependsOn: ["a"] },
      { key: "c", dependsOn: ["b"] },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/cycle/i);
  });
  it("rejects self-dependencies, unknown deps and duplicates", () => {
    const r = validateDag([
      { key: "a", dependsOn: ["a"] },
      { key: "b", dependsOn: ["zzz"] },
      { key: "b", dependsOn: [] },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBe(3);
  });
  it("enforces size and depth limits (no uncontrolled spawning)", () => {
    expect(validateDag(Array.from({ length: 30 }, (_, i) => ({ key: `t${i}`, dependsOn: [] })), { maxNodes: 24 }).ok).toBe(false);
    const chain = Array.from({ length: 12 }, (_, i) => ({ key: `t${i}`, dependsOn: i ? [`t${i - 1}`] : [] }));
    expect(validateDag(chain, { maxDepth: 8 }).ok).toBe(false);
  });
  it("finds ready and doomed tasks", () => {
    const tasks = [
      { id: "1", status: "completed", dependsOn: [] },
      { id: "2", status: "failed", dependsOn: [] },
      { id: "3", status: "pending", dependsOn: ["1"] },
      { id: "4", status: "pending", dependsOn: ["2"] },
      { id: "5", status: "pending", dependsOn: ["4"] },
    ];
    expect(readyTasks(tasks)).toEqual(["3"]);
    expect(doomedTasks(tasks).sort()).toEqual(["4", "5"]);
  });
});

describe("state machines", () => {
  it("enforces the mission lifecycle", () => {
    expect(canTransitionMission("DRAFT", "PLANNING")).toBe(true);
    expect(canTransitionMission("PLANNING", "AWAITING_APPROVAL")).toBe(true);
    expect(canTransitionMission("AWAITING_APPROVAL", "APPROVED")).toBe(true);
    expect(canTransitionMission("APPROVED", "EXECUTING")).toBe(true);
    expect(canTransitionMission("EXECUTING", "REVIEWING")).toBe(true);
    expect(canTransitionMission("REVIEWING", "COMPLETED")).toBe(true);
    // cannot skip approval or resurrect terminal missions
    expect(canTransitionMission("PLANNING", "EXECUTING")).toBe(false);
    expect(canTransitionMission("AWAITING_APPROVAL", "EXECUTING")).toBe(false);
    expect(canTransitionMission("CANCELLED", "EXECUTING")).toBe(false);
    expect(canTransitionMission("COMPLETED", "EXECUTING")).toBe(false);
  });
  it("enforces task transitions", () => {
    expect(canTransitionTask("pending", "ready")).toBe(true);
    expect(canTransitionTask("pending", "running")).toBe(false);
    expect(canTransitionTask("cancelled", "ready")).toBe(false);
  });
  it("backs off exponentially with a cap", () => {
    const fixed = () => 1; // max jitter
    expect(backoffMs(1, 1000, 60_000, fixed)).toBe(1000);
    expect(backoffMs(3, 1000, 60_000, fixed)).toBe(4000);
    expect(backoffMs(20, 1000, 60_000, fixed)).toBe(60_000);
  });
});

describe("provider routing", () => {
  const caps = { structuredOutput: true, workspaceRead: true, workspaceWrite: true, webAccess: true };
  const p = (over: Partial<RoutableProvider>): RoutableProvider => ({ id: "x", providerKey: "x", mode: "subscription", enabled: true, health: "healthy", limitedUntil: null, priority: 10, capabilities: caps, tierModels: {}, ...over });
  const sub = p({ id: "sub", providerKey: "claude-code", mode: "subscription", tierModels: { strong: "opus" } });
  const api = p({ id: "api", providerKey: "anthropic-api", mode: "api", priority: 1, capabilities: { ...caps, workspaceRead: false, webAccess: false } });

  it("prefers subscription over API", () => {
    const r = routeExecution([api, sub], { tier: "strong", needs: {}, allowPaidApi: true });
    expect(r.ok && r.providerId).toBe("sub");
    expect(r.ok && r.model).toBe("opus");
  });
  it("never falls back to paid API without authorization", () => {
    const limited = { ...sub, limitedUntil: new Date(Date.now() + 60_000) };
    const r = routeExecution([api, limited], { tier: "strong", needs: {}, allowPaidApi: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/rate-limited/);
  });
  it("falls back to authorized API when subscription is limited", () => {
    const limited = { ...sub, limitedUntil: new Date(Date.now() + 60_000) };
    const r = routeExecution([api, limited], { tier: "strong", needs: {}, allowPaidApi: true });
    expect(r.ok && r.providerId).toBe("api");
  });
  it("respects capability needs", () => {
    const r = routeExecution([api], { tier: "standard", needs: { workspaceRead: true }, allowPaidApi: true });
    expect(r.ok).toBe(false);
  });
});

describe("structured output contracts", () => {
  it("produces JSON schemas for providers", () => {
    const s = jsonSchemaFor("task_result") as { type: string; required: string[] };
    expect(s.type).toBe("object");
    expect(s.required).toContain("deliverable");
  });
  it("rejects invalid plans and results", () => {
    expect(MissionPlan.safeParse({ title: "x" }).success).toBe(false);
    expect(TaskResult.safeParse({ status: "done" }).success).toBe(false);
  });
});

describe("schedule validation", () => {
  it("accepts recurring launches in the selected timezone", () => {
    expect(isRunnableSchedule("0 9 * * MON", "Asia/Kolkata")).toBe(true);
  });

  it("rejects malformed fields, out-of-range values and invalid timezones", () => {
    expect(isRunnableSchedule("0 9 * *")).toBe(false);
    expect(isRunnableSchedule("99 9 * * *")).toBe(false);
    expect(isRunnableSchedule("0 9 * * *", "Invalid/Zone")).toBe(false);
  });
});
