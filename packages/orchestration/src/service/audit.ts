import { desc, eq, sql } from "drizzle-orm";
import { auditLogs, type DbOrTx } from "@hq/database";
import { canonicalJson, redactDeep, sha256 } from "@hq/shared";

export interface AuditEntry {
  organizationId: string | null;
  actorType: "user" | "agent" | "system";
  actorId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

const GENESIS = "0".repeat(64);

function rowHash(prevHash: string, e: AuditEntry & { createdAt: string }): string {
  return sha256(
    prevHash +
      canonicalJson({
        organizationId: e.organizationId,
        actorType: e.actorType,
        actorId: e.actorId ?? null,
        action: e.action,
        targetType: e.targetType ?? null,
        targetId: e.targetId ?? null,
        metadata: e.metadata ?? {},
        createdAt: e.createdAt,
      }),
  );
}

/**
 * Appends a hash-chained audit record. A transaction-scoped advisory lock serializes writers
 * so the chain stays linear. The table itself rejects UPDATE/DELETE (database trigger).
 */
export async function appendAudit(db: DbOrTx, entry: AuditEntry): Promise<void> {
  const exec = async (tx: DbOrTx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('hq_audit_chain'))`);
    const last = await tx.select({ hash: auditLogs.hash }).from(auditLogs).orderBy(desc(auditLogs.id)).limit(1);
    const prevHash = last[0]?.hash ?? GENESIS;
    const createdAt = new Date().toISOString();
    const metadata = redactDeep(entry.metadata ?? {});
    const hash = rowHash(prevHash, { ...entry, metadata, createdAt });
    await tx.insert(auditLogs).values({
      organizationId: entry.organizationId,
      actorType: entry.actorType,
      actorId: entry.actorId ?? null,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      metadata,
      ip: entry.ip ?? null,
      prevHash,
      hash,
      createdAt: new Date(createdAt),
    });
  };
  // Run inside the caller's transaction when given one; otherwise open our own.
  if ("rollback" in db) await exec(db);
  else await (db as any).transaction(exec);
}

/** Recomputes the chain; returns the first broken row id, or null when intact. */
export async function verifyAuditChain(db: DbOrTx, limit = 100_000): Promise<{ ok: boolean; checked: number; brokenAt: number | null }> {
  const rows = await db.select().from(auditLogs).orderBy(auditLogs.id).limit(limit);
  let prev = GENESIS;
  for (const r of rows) {
    const expected = rowHash(prev, {
      organizationId: r.organizationId,
      actorType: r.actorType as AuditEntry["actorType"],
      actorId: r.actorId,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      metadata: r.metadata,
      createdAt: r.createdAt.toISOString(),
    });
    if (r.prevHash !== prev || r.hash !== expected) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, brokenAt: null };
}

export async function auditFor(db: DbOrTx, orgId: string, limit = 100) {
  return db.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId)).orderBy(desc(auditLogs.id)).limit(limit);
}
