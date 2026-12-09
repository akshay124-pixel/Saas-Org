import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { organizations, users } from "@hq/database";
import { appendAudit } from "@hq/orchestration";
import { HqError, safeEqual } from "@hq/shared";
import type { AppDeps } from "../app";
import { createSession, destroySession, hashPassword, requireAuth, userCount, verifyPassword } from "../auth";
import { parse } from "../util";

const Register = z.object({
  bootstrapToken: z.string().max(256).optional(),
  name: z.string().trim().min(1).max(120),
  email: z.email().max(254),
  password: z.string().min(12, "Use at least 12 characters").max(256),
});
const Login = z.object({ email: z.email(), password: z.string().min(1).max(256) });

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export async function registerAuthRoutes(app: FastifyInstance, { ctx, config }: AppDeps) {
  const strict = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  const tokenRequired = config.NODE_ENV === "production" || Boolean(config.HQ_BOOTSTRAP_TOKEN);
  app.get("/api/auth/state", async (req) => {
    const bootstrapRequired = (await userCount(ctx)) === 0;
    if (!req.auth) return { bootstrapRequired, bootstrapTokenRequired: bootstrapRequired && tokenRequired, user: null };
    const [org] = req.auth.orgId ? await ctx.db.select().from(organizations).where(eq(organizations.id, req.auth.orgId)).limit(1) : [];
    return {
      bootstrapRequired,
      user: { id: req.auth.userId, email: req.auth.email, name: req.auth.name, role: req.auth.role },
      csrfToken: req.auth.csrfToken,
      organization: org ? { id: org.id, name: org.name, slug: org.slug, onboardingStep: org.onboardingStep, onboardingCompletedAt: org.onboardingCompletedAt, killSwitchEngaged: org.killSwitchEngaged, timezone: org.timezone } : null,
    };
  });

  /** Founder bootstrap: only the very first account can self-register. */
  app.post("/api/auth/register", strict, async (req, reply) => {
    const body = parse(Register, req.body);
    if (tokenRequired && (!config.HQ_BOOTSTRAP_TOKEN || !body.bootstrapToken || !safeEqual(config.HQ_BOOTSTRAP_TOKEN, body.bootstrapToken))) {
      throw new HqError("FORBIDDEN", "Founder setup requires the VPS bootstrap token.");
    }
    const u = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq_founder_bootstrap'))`);
      const [existing] = await tx.select({ id: users.id }).from(users).limit(1);
      if (existing) throw new HqError("FORBIDDEN", "Registration is closed. Ask an administrator for an invitation.");
      const [founder] = await tx.insert(users)
        .values({ email: body.email.toLowerCase(), name: body.name, passwordHash: await hashPassword(body.password) }).returning();
      await appendAudit(tx, { organizationId: null, actorType: "user", actorId: founder!.id, action: "auth.register", ip: req.ip });
      return founder!;
    });
    const csrfToken = await createSession(ctx, config, u!.id, req, reply);
    return { user: { id: u!.id, email: u!.email, name: u!.name }, csrfToken };
  });

  app.post("/api/auth/login", strict, async (req, reply) => {
    const body = parse(Login, req.body);
    const [u] = await ctx.db.select().from(users).where(sql`lower(${users.email}) = ${body.email.toLowerCase()}`).limit(1);
    const generic = new HqError("UNAUTHENTICATED", "Invalid email or password");
    if (!u) {
      await verifyPassword("$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$ZmFrZWhhc2hmYWtlaGFzaA", body.password); // equalize timing
      throw generic;
    }
    if (u.lockedUntil && u.lockedUntil > new Date()) throw new HqError("RATE_LIMITED", "Account temporarily locked after repeated failures. Try again later.");
    if (!(await verifyPassword(u.passwordHash, body.password))) {
      const failed = u.failedLoginCount + 1;
      await ctx.db
        .update(users)
        .set({ failedLoginCount: failed >= MAX_FAILED ? 0 : failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null })
        .where(eq(users.id, u.id));
      await appendAudit(ctx.db, { organizationId: null, actorType: "user", actorId: u.id, action: "auth.login_failed", ip: req.ip });
      throw generic;
    }
    await ctx.db.update(users).set({ failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, u.id));
    await appendAudit(ctx.db, { organizationId: null, actorType: "user", actorId: u.id, action: "auth.login", ip: req.ip });
    const csrfToken = await createSession(ctx, config, u.id, req, reply);
    return { user: { id: u.id, email: u.email, name: u.name }, csrfToken };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    requireAuth(req);
    await destroySession(ctx, req, reply);
    return { ok: true };
  });
}
