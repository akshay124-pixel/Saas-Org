import { and, eq, isNull } from "drizzle-orm";
import { credentials, type DbOrTx } from "@hq/database";
import type { SecretVault } from "@hq/shared";

/** AAD binds ciphertext to its org + kind so rows cannot be swapped between tenants. */
const aad = (orgId: string, kind: string) => `${orgId}:${kind}`;

export async function storeCredential(
  db: DbOrTx,
  vault: SecretVault,
  input: { organizationId: string; kind: string; label: string; secret: string; environment?: string },
): Promise<string> {
  const sealed = vault.seal(input.secret, aad(input.organizationId, input.kind));
  const [row] = await db
    .insert(credentials)
    .values({
      organizationId: input.organizationId,
      kind: input.kind,
      label: input.label,
      environment: input.environment ?? "development",
      ciphertext: sealed.ciphertext,
      iv: sealed.iv,
      authTag: sealed.authTag,
      keyVersion: sealed.keyVersion,
      hint: input.secret.length > 8 ? `…${input.secret.slice(-4)}` : null,
    })
    .returning({ id: credentials.id });
  return row!.id;
}

export async function rotateCredential(db: DbOrTx, vault: SecretVault, orgId: string, id: string, secret: string): Promise<void> {
  const [row] = await db.select().from(credentials).where(and(eq(credentials.id, id), eq(credentials.organizationId, orgId))).limit(1);
  if (!row) throw new Error("Credential not found");
  const sealed = vault.seal(secret, aad(orgId, row.kind));
  await db
    .update(credentials)
    .set({ ciphertext: sealed.ciphertext, iv: sealed.iv, authTag: sealed.authTag, keyVersion: sealed.keyVersion, rotatedAt: new Date(), hint: secret.length > 8 ? `…${secret.slice(-4)}` : null })
    .where(eq(credentials.id, id));
}

/** Decrypts a credential for server-side use only. Never return the result to clients. */
export async function readCredential(db: DbOrTx, vault: SecretVault, orgId: string, id: string): Promise<string | null> {
  const [row] = await db
    .select()
    .from(credentials)
    .where(and(eq(credentials.id, id), eq(credentials.organizationId, orgId), isNull(credentials.revokedAt)))
    .limit(1);
  if (!row) return null;
  const plain = vault.open({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, keyVersion: row.keyVersion }, aad(orgId, row.kind));
  await db.update(credentials).set({ lastUsedAt: new Date() }).where(eq(credentials.id, id));
  return plain;
}

export async function revokeCredential(db: DbOrTx, orgId: string, id: string): Promise<void> {
  await db.update(credentials).set({ revokedAt: new Date() }).where(and(eq(credentials.id, id), eq(credentials.organizationId, orgId)));
}
