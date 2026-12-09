import { inject } from "vitest";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDb, providerConfigurations, users } from "@hq/database";
import { createOrganization, hireCoreTeam, runExecution, syncAgentTemplates, tickMission, type HqContext } from "@hq/orchestration";
import { providerRegistry } from "@hq/provider-adapters";
import { SecretVault, createLogger } from "@hq/shared";

export const TEST_URL = inject("testDatabaseUrl");

/**
 * Test context with a step-wise in-memory queue driver. Everything else is real:
 * Postgres, the orchestration engine, policy engine and (deterministic) provider adapter.
 */
export function createTestContext() {
  const dbh = createDb(TEST_URL, { max: 5 });
  const vault = new SecretVault({ 1: randomBytes(32).toString("base64") }, 1);
  const executionQueue: string[] = [];
  const tickQueue: string[] = [];
  const delayedTicks: string[] = [];
  const deadLetters: Record<string, unknown>[] = [];
  const published: { orgId: string; type: string }[] = [];
  const running = new Map<string, AbortController>();
  const ctx: HqContext = {
    db: dbh.db,
    log: createLogger("test", "silent"),
    vault,
    providers: providerRegistry({ enableTestProvider: true }),
    queues: {
      async enqueueExecution(id) {
        if (!executionQueue.includes(id)) executionQueue.push(id);
      },
      async enqueueTick(id, delayMs) {
        (delayMs && delayMs > 2_000 ? delayedTicks : tickQueue).push(id);
      },
      async deadLetter(p) {
        deadLetters.push(p);
      },
    },
    publish: async (orgId, msg) => {
      published.push({ orgId, type: msg.type });
    },
    signalCancel: async (id) => {
      running.get(id)?.abort();
    },
    config: { workspacesDir: path.join(os.tmpdir(), "hq-test-workspaces"), enableTestProvider: true },
  };

  /** Runs queued ticks and executions until nothing immediate remains. */
  async function drain(maxSteps = 300) {
    for (let i = 0; i < maxSteps; i++) {
      const tick = tickQueue.shift();
      if (tick) {
        await tickMission(ctx, tick);
        continue;
      }
      const exec = executionQueue.shift();
      if (exec) {
        const ctrl = new AbortController();
        running.set(exec, ctrl);
        await runExecution(ctx, exec, "test-worker", ctrl.signal);
        running.delete(exec);
        continue;
      }
      return i;
    }
    throw new Error("drain did not settle (possible infinite loop)");
  }

  /** Start one queued execution without awaiting it (for cancellation tests). */
  function startNextExecution() {
    const exec = executionQueue.shift();
    if (!exec) throw new Error("no queued execution");
    const ctrl = new AbortController();
    running.set(exec, ctrl);
    const done = runExecution(ctx, exec, "test-worker", ctrl.signal).finally(() => running.delete(exec));
    return { id: exec, done };
  }

  function releaseDelayed() {
    tickQueue.push(...delayedTicks.splice(0));
  }

  return { ctx, dbh, drain, startNextExecution, releaseDelayed, executionQueue, tickQueue, deadLetters, published };
}

let counter = 0;
/** Creates a founder, an organization, the core team and an enabled test provider. */
export async function seedOrg(ctx: HqContext, name = "Test Org") {
  await syncAgentTemplates(ctx.db);
  const [u] = await ctx.db
    .insert(users)
    .values({ email: `founder${Date.now()}${counter++}@example.test`, name: "Founder", passwordHash: "x" })
    .returning();
  const org = await ctx.db.transaction((tx) => createOrganization(tx, { name, ownerUserId: u!.id }));
  await ctx.db.transaction((tx) => hireCoreTeam(tx, org.id));
  // Real CLIs are disabled in tests; only the deterministic provider runs.
  await ctx.db.update(providerConfigurations).set({ enabled: false }).where(eq(providerConfigurations.organizationId, org.id));
  await ctx.db.insert(providerConfigurations).values({ organizationId: org.id, providerKey: "test", label: "Test", priority: 1, health: "healthy" });
  return { org, user: u! };
}
