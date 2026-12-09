import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createDb } from "@hq/database";
import { createInfra } from "@hq/orchestration";
import { loadConfig } from "@hq/shared";
import { buildApp } from "../../apps/api/src/app";
import { createIntegrationDatabase } from "./global-setup";
import { createTestContext } from "./harness";

it("requires a production setup token and admits exactly one founder during concurrent registration", async () => {
  const empty = await createIntegrationDatabase();
  const dbh = createDb(empty.url);
  const h = createTestContext();
  const infra = createInfra(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/1");
  const token = randomBytes(32).toString("hex");
  const config = loadConfig({ NODE_ENV: "production", DATABASE_URL: empty.url,
    HQ_MASTER_KEY: randomBytes(32).toString("base64"), LOG_LEVEL: "fatal", HQ_BOOTSTRAP_TOKEN: token });
  const app = await buildApp({ ctx: { ...h.ctx, db: dbh.db }, config, infra });
  try {
    const state = await app.inject({ method: "GET", url: "/api/auth/state" });
    expect(state.json()).toMatchObject({ bootstrapRequired: true, bootstrapTokenRequired: true });
    const register = (email: string, bootstrapToken?: string) => app.inject({ method: "POST", url: "/api/auth/register",
      payload: { email, name: "Founder", password: "local-fixture-only-123", bootstrapToken } });
    expect((await register("wrong@example.test", "invalid")).statusCode).toBe(403);
    expect((await register("missing@example.test")).statusCode).toBe(403);
    const attempts = await Promise.all([register("one@example.test", token), register("two@example.test", token)]);
    expect(attempts.map(r => r.statusCode).sort()).toEqual([200, 403]);
    expect((await app.inject({ method: "GET", url: "/api/auth/state" })).json().bootstrapRequired).toBe(false);
  } finally {
    await app.close();
    await infra.close();
    await h.dbh.close();
    await dbh.close();
    await empty.cleanup();
  }
});

