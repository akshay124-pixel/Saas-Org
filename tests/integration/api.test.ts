import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fillProductionUrl } from "../../apps/api/src/resource-sync";
import { buildApp } from "../../apps/api/src/app";
import { startProviderHealthWorker } from "../../apps/worker/src/provider-health";
import { providerRegistry } from "@hq/provider-adapters";
import { hashPassword } from "../../apps/api/src/auth";
import { credentials, organizationMembers, users } from "@hq/database";
import { createInfra, createOrganization, hireCoreTeam } from "@hq/orchestration";
import { loadConfig } from "@hq/shared";
import { createTestContext, TEST_URL } from "./harness";

const h = createTestContext();
const infra = createInfra(process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/1");
const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: TEST_URL,
  REDIS_URL: "redis://127.0.0.1:6380/1",
  HQ_MASTER_KEY: randomBytes(32).toString("base64"),
  APP_ORIGIN: "http://localhost:3000",
} as NodeJS.ProcessEnv);
let app: FastifyInstance;

interface Session {
  cookie: string;
  csrf: string;
}

async function login(email: string, password: string): Promise<Session> {
  const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
  expect(res.statusCode).toBe(200);
  const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
  return { cookie, csrf: res.json().csrfToken };
}

const as = (s: Session, extra: Record<string, string> = {}) => ({ cookie: s.cookie, "x-csrf-token": s.csrf, ...extra });

let founder: Session;
let other: Session;
const founderEmail = `founder-${Date.now()}@example.test`;
const PASSWORD = "correct horse battery staple";

beforeAll(async () => {
  app = await buildApp({ ctx: { ...h.ctx, queues: { enqueueExecution: async () => {}, enqueueTick: async () => {}, deadLetter: async () => {} } }, infra, config });
  // The integration DB already has users from other suites; create the founder directly.
  const [u] = await h.ctx.db.insert(users).values({ email: founderEmail, name: "Founder", passwordHash: await hashPassword(PASSWORD) }).returning();
  const org = await h.ctx.db.transaction((tx) => createOrganization(tx, { name: "Start Now", ownerUserId: u!.id }));
  await h.ctx.db.transaction((tx) => hireCoreTeam(tx, org.id));
  founder = await login(founderEmail, PASSWORD);

  const otherEmail = `other-${Date.now()}@example.test`;
  const [o] = await h.ctx.db.insert(users).values({ email: otherEmail, name: "Other", passwordHash: await hashPassword(PASSWORD) }).returning();
  await h.ctx.db.transaction((tx) => createOrganization(tx, { name: "Other Co", ownerUserId: o!.id }));
  other = await login(otherEmail, PASSWORD);
});

afterAll(async () => {
  await app.close();
  await infra.close();
  await h.dbh.close();
});

it("persists the product URL and scopes Vercel alias backfill to the registered product", async () => {
  const created = await app.inject({ method: "POST", url: "/api/products", headers: as(founder), payload: { name: "URL verification" } });
  expect(created.statusCode).toBe(200);
  const { product } = created.json();
  const url = `/api/products/${product.id}`;
  await fillProductionUrl(h.ctx.db, product.organizationId, product.id, ["hq.example.test"], []);
  expect((await app.inject({ url, headers: as(founder) })).json().product.liveUrl).toBe("https://hq.example.test");
  const updated = await app.inject({ method: "PATCH", url, headers: as(founder), payload: { liveUrl: "https://custom.example.test" } });
  expect(updated.statusCode).toBe(200);
  await fillProductionUrl(h.ctx.db, product.organizationId, product.id, ["other.example.test"], []);
  expect((await app.inject({ url, headers: as(founder) })).json().product.liveUrl).toBe("https://custom.example.test");
  expect((await app.inject({ url, headers: as(other) })).statusCode).toBe(404);
});

describe("worker-only CLI health checks", () => {
  it.each(["codex", "claude-code"])("routes %s through Redis and persists the worker result", async (key) => {
    const providers = providerRegistry({});
    const adapter = providers.get(key)!;
    // A deliberately absent worker executable exercises the real adapter without a live account.
    const missingBinary = "/missing-worker-cli/health-regression";
    providers.set(key, { ...adapter, healthCheck: (_, signal) => adapter.healthCheck({ binaryPath: missingBinary }, signal) });
    const apiAdapter = h.ctx.providers.get(key)!;
    h.ctx.providers.set(key, { ...apiAdapter, healthCheck: () => { throw new Error("API attempted local CLI execution"); } });
    const connection = infra.raw.redis.duplicate();
    const worker = startProviderHealthWorker(providers, connection, new Map());
    try {
      await worker.waitUntilReady();
      const list = () => app.inject({ url: "/api/providers", headers: as(founder) });
      const { id } = (await list()).json().configurations.find((p: { providerKey: string }) => p.providerKey === key);
      const url = `/api/providers/${id}/health`;
      expect((await app.inject({ method: "POST", url, headers: as(other) })).statusCode).toBe(404);
      const res = await app.inject({ method: "POST", url, headers: as(founder) });
      expect(res.statusCode).toBe(200);
      expect(res.json().health).toMatchObject({ status: "unavailable", detail: { reason: expect.stringMatching(/worker/i) } });
      const saved = (await list()).json().configurations.find((p: { id: string }) => p.id === id);
      expect(saved).toMatchObject({ health: "unavailable", healthDetail: res.json().health.detail, lastHealthCheckAt: expect.any(String) });
    } finally {
      h.ctx.providers.set(key, apiAdapter);
      await worker.close();
      connection.disconnect();
    }
  });
});

// Build the worker image and set HQ_TEST_WORKER_IMAGE to exercise the actual Docker entrypoint.
it.skipIf(!process.env.HQ_TEST_WORKER_IMAGE)("checks an isolated Docker worker with installed, signed-out CLIs", async () => {
  const docker = promisify(execFile);
  const inside = (url: string) => {
    const target = new URL(url);
    if (["127.0.0.1", "localhost"].includes(target.hostname)) target.hostname = "host.docker.internal";
    return target.href;
  };
  const { stdout } = await docker("docker", [
    "run", "--rm", "-d", "--add-host=host.docker.internal:host-gateway",
    "-e", "DATABASE_URL", "-e", "REDIS_URL", "-e", "HQ_MASTER_KEY", process.env.HQ_TEST_WORKER_IMAGE!,
  ], { env: { ...process.env, DATABASE_URL: inside(TEST_URL), REDIS_URL: inside(process.env.TEST_REDIS_URL ?? config.REDIS_URL), HQ_MASTER_KEY: config.HQ_MASTER_KEY } });
  const container = stdout.trim();
  try {
    await docker("docker", ["exec", container, "bwrap", "--version"]);
    for (const key of ["codex", "claude-code"]) {
      const rows = (await app.inject({ url: "/api/providers", headers: as(founder) })).json().configurations;
      const { id } = rows.find((p: { providerKey: string }) => p.providerKey === key);
      const res = await app.inject({ method: "POST", url: "/api/providers/" + id + "/health", headers: as(founder) });
      expect(res.statusCode).toBe(200);
      expect(res.json().health.status).toBe("unauthenticated");
    }
  } finally {
    await docker("docker", ["stop", container]);
  }
});

describe("authentication & sessions", () => {
  it("closes self-registration once any user exists", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name: "X", email: "x@example.test", password: "a-long-password-123" } });
    expect(res.statusCode).toBe(403);
  });

  it("rejects unauthenticated API access", async () => {
    expect((await app.inject({ method: "GET", url: "/api/missions" })).statusCode).toBe(401);
  });

  it("requires the CSRF token on mutations", async () => {
    const res = await app.inject({ method: "POST", url: "/api/missions", headers: { cookie: founder.cookie }, payload: { objective: "Do something useful for the business" } });
    expect(res.statusCode).toBe(403);
  });

  it("rejects cross-origin mutations", async () => {
    const res = await app.inject({ method: "POST", url: "/api/missions", headers: as(founder, { origin: "https://evil.example" }), payload: { objective: "Do something useful for the business" } });
    expect(res.statusCode).toBe(403);
  });

  it("links missions from chat and the manual form to the product they concern", async () => {
    const mk = async (name: string) => (await app.inject({ method: "POST", url: "/api/products", headers: as(founder), payload: { name } })).json().product.id as string;
    const orion = await mk("Orion Board");
    await mk("Vega Notes");
    const launch = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/missions", headers: as(founder), payload });
    // Chat "Create this mission" and the form's auto-detect omit productId.
    const chat = await launch({ title: "Orion Board deploy check", objective: "Report the latest deployment status and commit." });
    expect(chat.statusCode).toBe(200);
    expect(chat.json().mission.productId).toBe(orion);
    const ambiguous = await launch({ objective: "Fix the failing Vercel production build." });
    expect(ambiguous.statusCode).toBe(400);
    expect(ambiguous.json().error.details).toMatchObject({ reason: "PRODUCT_REQUIRED", candidates: expect.arrayContaining([{ id: orion, name: "Orion Board" }]) });
    // The founder picks a product, or explicitly picks organization-wide.
    expect((await launch({ objective: "Fix the failing Vercel production build.", productId: orion })).json().mission.productId).toBe(orion);
    expect((await launch({ objective: "Fix the failing Vercel production build.", productId: null })).json().mission.productId).toBeNull();
    const list = (await app.inject({ method: "GET", url: `/api/missions?productId=${orion}`, headers: as(founder) })).json().missions as { id: string }[];
    expect(list.map((m) => m.id)).toContain(chat.json().mission.id);
  });

  it("locks the account after repeated failed logins", async () => {
    const email = `lock-${Date.now()}@example.test`;
    await h.ctx.db.insert(users).values({ email, name: "L", passwordHash: await hashPassword(PASSWORD) });
    for (let i = 0; i < 5; i++) expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: "wrong-password!!" } })).statusCode).toBe(401);
    const locked = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
    expect(locked.statusCode).toBe(429);
  });

  it("invalidates the session on logout", async () => {
    const s = await login(founderEmail, PASSWORD);
    expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: as(s) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/missions", headers: { cookie: s.cookie } })).statusCode).toBe(401);
  });
});

describe("tenant isolation & authorization", () => {
  let missionId = "";

  it("creates a mission for the founder's organization", async () => {
    const res = await app.inject({ method: "POST", url: "/api/missions", headers: as(founder), payload: { objective: "Audit Start Now and identify the top ten improvements." } });
    expect(res.statusCode).toBe(200);
    missionId = res.json().mission.id;
  });

  it("hides one organization's data from another", async () => {
    expect((await app.inject({ method: "GET", url: `/api/missions/${missionId}`, headers: { cookie: other.cookie } })).statusCode).toBe(404);
    const list = await app.inject({ method: "GET", url: "/api/missions", headers: { cookie: other.cookie } });
    expect(list.json().missions.some((m: { id: string }) => m.id === missionId)).toBe(false);
    expect((await app.inject({ method: "POST", url: `/api/missions/${missionId}/cancel`, headers: as(other), payload: {} })).statusCode).toBe(404);
  });

  it("enforces roles: viewers cannot create missions or decide approvals", async () => {
    const email = `viewer-${Date.now()}@example.test`;
    const [v] = await h.ctx.db.insert(users).values({ email, name: "Viewer", passwordHash: await hashPassword(PASSWORD) }).returning();
    const [m] = await h.ctx.db.select().from(organizationMembers).innerJoin(users, eq(users.id, organizationMembers.userId)).where(eq(users.email, founderEmail));
    await h.ctx.db.insert(organizationMembers).values({ organizationId: m!.organization_members.organizationId, userId: v!.id, role: "viewer" });
    const s = await login(email, PASSWORD);
    expect((await app.inject({ method: "GET", url: "/api/missions", headers: { cookie: s.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/missions", headers: as(s), payload: { objective: "Viewers should not be able to do this" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/killswitch", headers: as(s), payload: { engage: true } })).statusCode).toBe(403);
  });

  it("validates input", async () => {
    const res = await app.inject({ method: "POST", url: "/api/missions", headers: as(founder), payload: { objective: "x" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.issues[0].path).toBe("objective");
  });
});

describe("credential protection", () => {
  it("stores provider API keys encrypted and never returns them", async () => {
    const secret = "sk-ant-api03-THISISATESTKEYNOTREAL0123456789";
    const res = await app.inject({ method: "POST", url: "/api/providers", headers: as(founder), payload: { providerKey: "anthropic-api", apiKey: secret, tierModels: { standard: "configured-model" } } });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(secret);
    const list = await app.inject({ method: "GET", url: "/api/providers", headers: { cookie: founder.cookie } });
    expect(list.body).not.toContain(secret);
    expect(list.body).toContain("…6789");
    const rows = await h.ctx.db.select().from(credentials);
    expect(rows.every((r) => !r.ciphertext.includes("THISISATESTKEY"))).toBe(true);
  });

  it("dashboard reports only real data (no fabricated business metrics)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/dashboard", headers: { cookie: founder.cookie } });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.businessMetrics).toEqual([]);
    expect(d.engineering.openPullRequests).toBeNull(); // not connected → null, not 0
    expect(d.agents.total).toBe(8);
  });
});
