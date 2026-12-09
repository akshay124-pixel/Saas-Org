import { and, desc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { knowledgeChunks, knowledgeDocuments } from "@hq/database";
import { ingestDocument, ROLE_RANK, searchKnowledge, type TrustLevel } from "@hq/knowledge";
import { appendAudit } from "@hq/orchestration";
import { HqError } from "@hq/shared";
import type { AppDeps } from "../app";
import { requireOrg } from "../auth";
import { IdParam, parse } from "../util";

const TRUST = ["authoritative_policy", "approved_decision", "verified_fact", "agent_recommendation", "unverified_observation", "temporary_context"] as const;
const HUMAN_ONLY: TrustLevel[] = ["authoritative_policy", "approved_decision"];

const DocBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(500_000),
  trustLevel: z.enum(TRUST),
  category: z.string().max(40).default("general"),
  namespace: z.string().max(120).default("company"),
  productId: z.uuid().nullable().optional(),
  sourceUri: z.string().max(500).nullable().optional(),
  minRole: z.enum(["viewer", "member", "admin", "owner"]).default("viewer"),
  expiresAt: z.iso.datetime().nullable().optional(),
});

export async function registerKnowledgeRoutes(app: FastifyInstance, { ctx }: AppDeps) {
  app.get("/api/knowledge", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ namespace: z.string().optional(), trust: z.string().optional(), status: z.string().default("active") }), req.query);
    const allowed = Object.entries(ROLE_RANK).filter(([, r]) => r <= (ROLE_RANK[a.role] ?? 0)).map(([k]) => k);
    const conds = [eq(knowledgeDocuments.organizationId, a.orgId), inArray(knowledgeDocuments.minRole, allowed), eq(knowledgeDocuments.status, q.status)];
    if (q.namespace) conds.push(eq(knowledgeDocuments.namespace, q.namespace));
    if (q.trust) conds.push(inArray(knowledgeDocuments.trustLevel, q.trust.split(",") as TrustLevel[]));
    const rows = await ctx.db
      .select({
        id: knowledgeDocuments.id,
        title: knowledgeDocuments.title,
        namespace: knowledgeDocuments.namespace,
        category: knowledgeDocuments.category,
        trustLevel: knowledgeDocuments.trustLevel,
        sourceType: knowledgeDocuments.sourceType,
        sourceUri: knowledgeDocuments.sourceUri,
        version: knowledgeDocuments.version,
        status: knowledgeDocuments.status,
        createdAt: knowledgeDocuments.createdAt,
        updatedAt: knowledgeDocuments.updatedAt,
        verifiedAt: knowledgeDocuments.verifiedAt,
        expiresAt: knowledgeDocuments.expiresAt,
        createdByAgentId: knowledgeDocuments.createdByAgentId,
      })
      .from(knowledgeDocuments)
      .where(and(...conds))
      .orderBy(desc(knowledgeDocuments.updatedAt))
      .limit(500);
    return { documents: rows };
  });

  app.get("/api/knowledge/search", async (req) => {
    const a = requireOrg(req);
    const q = parse(z.object({ q: z.string().trim().min(2).max(300), productId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(30).default(10) }), req.query);
    const hits = await searchKnowledge(ctx.db, { organizationId: a.orgId, query: q.q, role: a.role, productId: q.productId, limit: q.limit });
    return { hits, mode: "keyword" as const };
  });

  app.get("/api/knowledge/:id", async (req) => {
    const a = requireOrg(req);
    const { id } = parse(IdParam, req.params);
    const [d] = await ctx.db.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, id), eq(knowledgeDocuments.organizationId, a.orgId))).limit(1);
    if (!d || (ROLE_RANK[d.minRole] ?? 0) > (ROLE_RANK[a.role] ?? 0)) throw new HqError("NOT_FOUND", "Document not found");
    // Version history: walk previousVersionId links.
    const versions: { id: string; version: number; createdAt: Date; status: string }[] = [];
    let prev = d.previousVersionId;
    for (let i = 0; prev && i < 50; i++) {
      const [p] = await ctx.db.select({ id: knowledgeDocuments.id, version: knowledgeDocuments.version, createdAt: knowledgeDocuments.createdAt, status: knowledgeDocuments.status, prev: knowledgeDocuments.previousVersionId }).from(knowledgeDocuments).where(eq(knowledgeDocuments.id, prev)).limit(1);
      if (!p) break;
      versions.push(p);
      prev = p.prev;
    }
    const [{ n }] = [{ n: (await ctx.db.select({ id: knowledgeChunks.id }).from(knowledgeChunks).where(eq(knowledgeChunks.documentId, id))).length }];
    return { document: d, versions, chunkCount: n };
  });

  app.post("/api/knowledge", async (req) => {
    const a = requireOrg(req, "member");
    const body = parse(DocBody, req.body);
    if (HUMAN_ONLY.includes(body.trustLevel) && a.role !== "owner" && a.role !== "admin") throw new HqError("FORBIDDEN", "Only admins can record policies and approved decisions");
    const r = await ingestDocument(ctx.db, { ...body, organizationId: a.orgId, sourceType: "manual", createdByUserId: a.userId, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null });
    if (r.status === "duplicate") throw new HqError("CONFLICT", "An identical active document already exists", { id: r.id });
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "knowledge.create", targetType: "knowledge", targetId: r.id, metadata: { trustLevel: body.trustLevel, title: body.title }, ip: req.ip });
    return r;
  });

  /** New version of a document (old version is kept, marked superseded). */
  app.put("/api/knowledge/:id", async (req) => {
    const a = requireOrg(req, "member");
    const { id } = parse(IdParam, req.params);
    const body = parse(DocBody, req.body);
    const [cur] = await ctx.db.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, id), eq(knowledgeDocuments.organizationId, a.orgId))).limit(1);
    if (!cur || cur.status !== "active") throw new HqError("NOT_FOUND", "Active document not found");
    if ((HUMAN_ONLY.includes(body.trustLevel) || HUMAN_ONLY.includes(cur.trustLevel)) && a.role !== "owner" && a.role !== "admin") throw new HqError("FORBIDDEN", "Only admins can change policies and approved decisions");
    const r = await ctx.db.transaction((tx) =>
      ingestDocument(tx, { ...body, organizationId: a.orgId, sourceType: cur.sourceType, createdByUserId: a.userId, supersedesId: id, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null }),
    );
    if (r.status === "duplicate") throw new HqError("CONFLICT", "No changes");
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "knowledge.version", targetType: "knowledge", targetId: r.id, metadata: { previous: id, trustLevel: body.trustLevel }, ip: req.ip });
    return r;
  });

  /** Promote an agent recommendation / observation to verified or approved knowledge. */
  app.post("/api/knowledge/:id/promote", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    const body = parse(z.object({ trustLevel: z.enum(["verified_fact", "approved_decision", "authoritative_policy"]) }), req.body);
    const [row] = await ctx.db
      .update(knowledgeDocuments)
      .set({ trustLevel: body.trustLevel, verifiedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(knowledgeDocuments.id, id), eq(knowledgeDocuments.organizationId, a.orgId), eq(knowledgeDocuments.status, "active")))
      .returning();
    if (!row) throw new HqError("NOT_FOUND", "Document not found");
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "knowledge.promote", targetType: "knowledge", targetId: id, metadata: { to: body.trustLevel }, ip: req.ip });
    return { document: row };
  });

  app.post("/api/knowledge/:id/archive", async (req) => {
    const a = requireOrg(req, "admin");
    const { id } = parse(IdParam, req.params);
    await ctx.db.update(knowledgeDocuments).set({ status: "expired", updatedAt: new Date() }).where(and(eq(knowledgeDocuments.id, id), eq(knowledgeDocuments.organizationId, a.orgId)));
    await appendAudit(ctx.db, { organizationId: a.orgId, actorType: "user", actorId: a.userId, action: "knowledge.archive", targetType: "knowledge", targetId: id, ip: req.ip });
    return { ok: true };
  });
}
