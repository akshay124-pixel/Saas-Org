import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { HqContext, Infra } from "@hq/orchestration";
import { isHqError, type AppConfig } from "@hq/shared";
import { checkCsrf, checkOrigin, loadAuth } from "./auth";
import { registerAgentRoutes } from "./routes/agents";
import { registerAuthRoutes } from "./routes/auth";
import { registerInsightRoutes } from "./routes/insights";
import { registerKnowledgeRoutes } from "./routes/knowledge";
import { registerMissionRoutes } from "./routes/missions";
import { registerOrgRoutes } from "./routes/org";
import { registerProductRoutes } from "./routes/products";
import { registerProviderRoutes } from "./routes/providers";
import { registerRealtimeRoutes } from "./routes/realtime";

export interface AppDeps {
  ctx: HqContext;
  infra: Infra;
  config: AppConfig;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.config.NODE_ENV === "test" ? false : { level: deps.config.LOG_LEVEL, redact: ["req.headers.cookie", "req.headers.authorization", "req.headers['x-csrf-token']"] },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute", allowList: deps.config.NODE_ENV === "test" ? () => true : undefined });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("cache-control", reply.getHeader("cache-control") ?? "no-store");
  });

  app.addHook("preHandler", async (req) => {
    if (!req.url.startsWith("/api/")) return;
    checkOrigin(req, deps.config);
    await loadAuth(deps.ctx, req);
    checkCsrf(req, deps.config);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: "BAD_REQUEST", message: "Invalid request", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } });
    }
    if (isHqError(err)) return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: { code: status === 429 ? "RATE_LIMITED" : "BAD_REQUEST", message: err instanceof Error ? err.message : "Bad request" } });
    // Known domain errors thrown as plain Error with a user-facing message.
    if (err instanceof Error && /not found/i.test(err.message)) return reply.status(404).send({ error: { code: "NOT_FOUND", message: err.message } });
    if (err instanceof Error && /^(Invalid mission transition|Cannot |Only |Approval |Mission was modified|Agents cannot|Result )/.test(err.message)) {
      return reply.status(409).send({ error: { code: "CONFLICT", message: err.message } });
    }
    req.log.error(err);
    return reply.status(500).send({ error: { code: "INTERNAL", message: "Internal server error" } });
  });

  app.get("/health", async () => {
    const checks: Record<string, string> = {};
    try {
      await deps.ctx.db.execute("select 1" as never);
      checks.database = "ok";
    } catch {
      checks.database = "down";
    }
    try {
      checks.redis = (await deps.infra.raw.redis.ping()) === "PONG" ? "ok" : "down";
    } catch {
      checks.redis = "down";
    }
    const ok = Object.values(checks).every((v) => v === "ok");
    return { status: ok ? "ok" : "degraded", checks };
  });

  await registerAuthRoutes(app, deps);
  await registerOrgRoutes(app, deps);
  await registerAgentRoutes(app, deps);
  await registerProductRoutes(app, deps);
  await registerProviderRoutes(app, deps);
  await registerMissionRoutes(app, deps);
  await registerKnowledgeRoutes(app, deps);
  await registerInsightRoutes(app, deps);
  await registerRealtimeRoutes(app, deps);
  return app;
}
