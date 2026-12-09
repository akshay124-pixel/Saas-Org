import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/src/app";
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
