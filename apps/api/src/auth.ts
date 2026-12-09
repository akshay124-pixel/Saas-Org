import { hash, verify } from "@node-rs/argon2";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { organizationMembers, sessions, users } from "@hq/database";
import { HqError, randomToken, safeEqual, sha256, type AppConfig } from "@hq/shared";
import type { HqContext } from "@hq/orchestration";

export const SESSION_COOKIE = "hq_session";
export type Role = "owner" | "admin" | "member" | "viewer";
const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export interface AuthState {
  userId: string;
  email: string;
  name: string;
  sessionId: string;
  csrfToken: string;
  orgId: string | null;
  role: Role | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthState;
  }
}

// OWASP-recommended Argon2id parameters.
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
export const hashPassword = (pw: string) => hash(pw, ARGON);
export const verifyPassword = (h: string, pw: string) => verify(h, pw).catch(() => false);

export async function createSession(ctx: HqContext, config: AppConfig, userId: string, req: FastifyRequest, reply: FastifyReply) {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  await ctx.db.insert(sessions).values({
    userId,
    tokenHash: sha256(token),
    csrfToken,
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300),
    expiresAt: new Date(Date.now() + config.SESSION_TTL_HOURS * 3_600_000),
  });
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.COOKIE_SECURE,
    path: "/",
    maxAge: config.SESSION_TTL_HOURS * 3600,
  });
  return csrfToken;
}

export async function destroySession(ctx: HqContext, req: FastifyRequest, reply: FastifyReply) {
  if (req.auth) await ctx.db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, req.auth.sessionId));
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

/** Resolves the session cookie into req.auth. Does not reject; guards do. */
export async function loadAuth(ctx: HqContext, req: FastifyRequest): Promise<void> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return;
  const now = new Date();
  const [row] = await ctx.db
    .select({ s: sessions, u: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
    .limit(1);
  if (!row) return;
  const memberships = await ctx.db.select().from(organizationMembers).where(eq(organizationMembers.userId, row.u.id));
  const requested = req.headers["x-hq-org"];
  const m = memberships.find((x) => x.organizationId === requested) ?? memberships[0];
  req.auth = {
    userId: row.u.id,
    email: row.u.email,
    name: row.u.name,
    sessionId: row.s.id,
    csrfToken: row.s.csrfToken,
    orgId: m?.organizationId ?? null,
    role: (m?.role as Role) ?? null,
  };
  // Sliding activity timestamp (throttled to once a minute).
  if (now.getTime() - row.s.lastSeenAt.getTime() > 60_000) {
    await ctx.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.s.id));
  }
}

/** CSRF: mutating requests need the session's token in a header and a matching Origin. */
export function checkCsrf(req: FastifyRequest, _config: AppConfig) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if (!req.auth) return; // unauthenticated mutations (login/register) are origin-checked only
  const header = String(req.headers["x-csrf-token"] ?? "");
  if (!header || !safeEqual(header, req.auth.csrfToken)) throw new HqError("FORBIDDEN", "Invalid CSRF token");
}

export function checkOrigin(req: FastifyRequest, config: AppConfig) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.origin;
  if (!origin) return; // non-browser clients (tests, curl) — cookies still required
  const allowed = new Set([config.APP_ORIGIN, `http://${req.headers.host}`, `https://${req.headers.host}`]);
  if (!allowed.has(origin)) throw new HqError("FORBIDDEN", "Cross-origin request rejected");
}

export function requireAuth(req: FastifyRequest): AuthState {
  if (!req.auth) throw new HqError("UNAUTHENTICATED", "Sign in required");
  return req.auth;
}

/** Requires an organization membership with at least `min` role. Returns org + user ids. */
export function requireOrg(req: FastifyRequest, min: Role = "viewer"): AuthState & { orgId: string; role: Role } {
  const a = requireAuth(req);
  if (!a.orgId || !a.role) throw new HqError("FORBIDDEN", "No organization; complete onboarding first");
  if (ROLE_RANK[a.role] < ROLE_RANK[min]) throw new HqError("FORBIDDEN", `Requires ${min} role`);
  return a as AuthState & { orgId: string; role: Role };
}

export async function userCount(ctx: HqContext): Promise<number> {
  const rows = (await ctx.db.execute(sql`select count(*)::int as n from users`)) as unknown as { n: number }[];
  return Number(rows[0]?.n ?? 0);
}
