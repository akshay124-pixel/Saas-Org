import { and, eq, sql } from "drizzle-orm";
import { findOrganizationProduct, knowledgeChunks, knowledgeDocuments, type DbOrTx } from "@hq/database";
import { HqError, redact, sha256 } from "@hq/shared";
import { chunkDocument } from "./chunk";
import type { EmbeddingProvider } from "./embeddings";

export type TrustLevel =
  | "authoritative_policy"
  | "approved_decision"
  | "verified_fact"
  | "agent_recommendation"
  | "unverified_observation"
  | "temporary_context";

/** Trust levels agents may write directly. Everything else needs a human. */
export const AGENT_WRITABLE_TRUST: ReadonlySet<TrustLevel> = new Set(["agent_recommendation", "unverified_observation", "temporary_context"]);

export const ROLE_RANK: Record<string, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

export interface IngestInput {
  organizationId: string;
  productId?: string | null;
  namespace?: string;
  category?: string;
  title: string;
  content: string;
  trustLevel: TrustLevel;
  sourceType: string;
  sourceUri?: string | null;
  missionId?: string | null;
  createdByUserId?: string | null;
  createdByAgentId?: string | null;
  minRole?: "viewer" | "member" | "admin" | "owner";
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
  /** When set, the new document supersedes this one (versioning). */
  supersedesId?: string | null;
}

export type IngestResult = { status: "created"; id: string; chunks: number; embedded: boolean } | { status: "duplicate"; id: string };

export async function ingestDocument(db: DbOrTx, input: IngestInput, embedder?: EmbeddingProvider | null): Promise<IngestResult> {
  if (input.createdByAgentId && !input.createdByUserId && !AGENT_WRITABLE_TRUST.has(input.trustLevel)) {
    throw new Error(`Agents cannot write "${input.trustLevel}" knowledge; a human must promote it`);
  }
  if (input.productId && !await findOrganizationProduct(db, input.organizationId, input.productId)) {
    throw new HqError("BAD_REQUEST", "Product not found");
  }
  const content = redact(input.content);
  const namespace = input.namespace ?? "company";
  const contentHash = sha256(content);

  const dup = await db
    .select({ id: knowledgeDocuments.id })
    .from(knowledgeDocuments)
    .where(and(eq(knowledgeDocuments.organizationId, input.organizationId), eq(knowledgeDocuments.namespace, namespace), eq(knowledgeDocuments.contentHash, contentHash), eq(knowledgeDocuments.status, "active")))
    .limit(1);
  if (dup[0]) return { status: "duplicate", id: dup[0].id };

  let version = 1;
  if (input.supersedesId) {
    const prev = await db.select().from(knowledgeDocuments).where(and(eq(knowledgeDocuments.id, input.supersedesId), eq(knowledgeDocuments.organizationId, input.organizationId))).limit(1);
    if (!prev[0]) throw new Error("Superseded document not found");
    version = prev[0].version + 1;
    await db.update(knowledgeDocuments).set({ status: "superseded", updatedAt: new Date() }).where(eq(knowledgeDocuments.id, input.supersedesId));
  }

  const [doc] = await db
    .insert(knowledgeDocuments)
    .values({
      organizationId: input.organizationId,
      productId: input.productId ?? null,
      namespace,
      category: input.category ?? "general",
      title: input.title,
      trustLevel: input.trustLevel,
      sourceType: input.sourceType,
      sourceUri: input.sourceUri ?? null,
      content,
      contentHash,
      version,
      previousVersionId: input.supersedesId ?? null,
      minRole: input.minRole ?? "viewer",
      missionId: input.missionId ?? null,
      createdByUserId: input.createdByUserId ?? null,
      createdByAgentId: input.createdByAgentId ?? null,
      metadata: input.metadata ?? {},
      expiresAt: input.expiresAt ?? null,
      verifiedAt: input.trustLevel === "verified_fact" || input.trustLevel === "authoritative_policy" ? new Date() : null,
    })
    .returning({ id: knowledgeDocuments.id });

  const chunks = chunkDocument(content);
  let vectors: number[][] | null = null;
  if (embedder && chunks.length) {
    try {
      vectors = await embedder.embed(chunks.map((c) => (c.heading ? `${c.heading}\n${c.content}` : c.content)));
    } catch {
      vectors = null; // keyword search still works; embeddings can be backfilled
    }
  }
  if (chunks.length) {
    await db.insert(knowledgeChunks).values(
      chunks.map((c, i) => ({
        organizationId: input.organizationId,
        documentId: doc!.id,
        idx: c.idx,
        heading: c.heading,
        content: c.content,
        tokenEstimate: c.tokenEstimate,
        embedding: vectors?.[i] ?? null,
        embeddingModel: vectors ? embedder!.model : null,
      })),
    );
  }
  return { status: "created", id: doc!.id, chunks: chunks.length, embedded: Boolean(vectors) };
}

export interface SearchInput {
  organizationId: string;
  query: string;
  /** Requesting member role; documents above it are invisible. Agents search as "member". */
  role: string;
  productId?: string | null;
  matchAnyTerm?: boolean;
  namespaces?: string[];
  trustLevels?: TrustLevel[];
  limit?: number;
}

export interface SearchHit {
  documentId: string;
  chunkId: string;
  title: string;
  heading: string | null;
  content: string;
  trustLevel: TrustLevel;
  category: string;
  sourceUri: string | null;
  version: number;
  score: number;
  matchedBy: ("keyword" | "semantic")[];
}

/**
 * Hybrid retrieval: Postgres full-text ranking + pgvector cosine similarity, fused with
 * reciprocal rank fusion. Falls back to keyword-only when no embedder/embeddings exist.
 * Only active, non-expired documents the role may read are returned.
 */
export async function searchKnowledge(db: DbOrTx, input: SearchInput, embedder?: EmbeddingProvider | null): Promise<SearchHit[]> {
  const limit = Math.min(input.limit ?? 8, 50);
  const rank = ROLE_RANK[input.role] ?? 0;
  const allowedRoles = Object.entries(ROLE_RANK)
    .filter(([, r]) => r <= rank)
    .map(([k]) => k);

  const filters = [
    sql`d.organization_id = ${input.organizationId}`,
    sql`d.status = 'active'`,
    sql`(d.expires_at is null or d.expires_at > now())`,
    sql`d.min_role in (${sql.join(allowedRoles.map((r) => sql`${r}`), sql`, `)})`,
  ];
  if (input.productId) filters.push(sql`(d.product_id = ${input.productId} or d.product_id is null)`);
  if (input.productId !== undefined) filters.push(sql`(d.mission_id is null or exists (
    select 1 from missions m where m.id = d.mission_id and m.organization_id = d.organization_id
      and m.product_id is not distinct from ${input.productId}::uuid))`);
  if (input.productId === null) filters.push(sql`d.product_id is null`);
  if (input.namespaces?.length) filters.push(sql`d.namespace in (${sql.join(input.namespaces.map((n) => sql`${n}`), sql`, `)})`);
  if (input.trustLevels?.length) filters.push(sql`d.trust_level in (${sql.join(input.trustLevels.map((t) => sql`${t}`), sql`, `)})`);
  const where = sql.join(filters, sql` and `);

  const terms = input.query.match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 64) ?? [];
  const query = input.matchAnyTerm ? terms.join(" OR ") : input.query;
  const keyword = (await db.execute(sql`
    select c.id as chunk_id, ts_rank_cd(c.tsv, q) as rank
    from knowledge_chunks c join knowledge_documents d on d.id = c.document_id,
         websearch_to_tsquery('english', ${query}) q
    where ${where} and c.tsv @@ q
    order by rank desc limit ${limit * 3}
  `)) as unknown as { chunk_id: string }[];

  let semantic: { chunk_id: string }[] = [];
  if (embedder) {
    try {
      const [vec] = await embedder.embed([input.query]);
      if (vec) {
        const literal = `[${vec.join(",")}]`;
        semantic = (await db.execute(sql`
          select c.id as chunk_id
          from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
          where ${where} and c.embedding is not null
          order by c.embedding <=> ${literal}::vector limit ${limit * 3}
        `)) as unknown as { chunk_id: string }[];
      }
    } catch {
      semantic = [];
    }
  }

  const K = 60;
  const scores = new Map<string, { score: number; by: Set<"keyword" | "semantic"> }>();
  keyword.forEach((r, i) => {
    const s = scores.get(r.chunk_id) ?? { score: 0, by: new Set() };
    s.score += 1 / (K + i + 1);
    s.by.add("keyword");
    scores.set(r.chunk_id, s);
  });
  semantic.forEach((r, i) => {
    const s = scores.get(r.chunk_id) ?? { score: 0, by: new Set() };
    s.score += 1 / (K + i + 1);
    s.by.add("semantic");
    scores.set(r.chunk_id, s);
  });
  const top = [...scores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, limit);
  if (!top.length) return [];

  const ids = top.map(([id]) => id);
  const rows = (await db.execute(sql`
    select c.id as chunk_id, c.document_id, c.heading, c.content, d.title, d.trust_level, d.category, d.source_uri, d.version
    from knowledge_chunks c join knowledge_documents d on d.id = c.document_id
    where c.id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})
  `)) as unknown as Record<string, any>[];
  const byId = new Map(rows.map((r) => [r.chunk_id as string, r]));
  return top
    .map(([id, s]) => {
      const r = byId.get(id);
      if (!r) return null;
      return {
        documentId: r.document_id,
        chunkId: id,
        title: r.title,
        heading: r.heading,
        content: r.content,
        trustLevel: r.trust_level,
        category: r.category,
        sourceUri: r.source_uri,
        version: r.version,
        score: Number(s.score.toFixed(5)),
        matchedBy: [...s.by],
      } satisfies SearchHit;
    })
    .filter((x): x is SearchHit => x !== null);
}
