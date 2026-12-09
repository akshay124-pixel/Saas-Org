import type { FastifyInstance } from "fastify";
import { realtimeChannel } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";

/**
 * Server-Sent Events stream of the organization's realtime events. One Redis subscriber per
 * connection keeps the implementation simple; fine for a founder-scale organization.
 */
export async function registerRealtimeRoutes(app: FastifyInstance, { infra }: AppDeps) {
  app.get("/api/realtime", async (req, reply) => {
    const a = requireOrg(req);
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    reply.raw.write(`event: ready\ndata: {}\n\n`);
    const sub = infra.raw.redis.duplicate();
    const channel = realtimeChannel(a.orgId);
    await sub.subscribe(channel);
    sub.on("message", (_c, msg) => {
      reply.raw.write(`data: ${msg}\n\n`);
    });
    const ping = setInterval(() => reply.raw.write(`: ping\n\n`), 25_000);
    req.raw.on("close", () => {
      clearInterval(ping);
      void sub.quit().catch(() => {});
    });
    return reply.hijack();
  });
}
