import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface Sealed {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

function keyFromBase64(b64: string): Buffer {
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("Master key must decode to exactly 32 bytes");
  return key;
}

/**
 * AES-256-GCM vault. Keys are versioned so rotation can re-encrypt rows lazily:
 * pass all known keys keyed by version; new secrets are sealed with `currentVersion`.
 */
export class SecretVault {
  private readonly keys: Map<number, Buffer>;
  constructor(
    keys: Record<number, string>,
    private readonly currentVersion: number,
  ) {
    this.keys = new Map(Object.entries(keys).map(([v, k]) => [Number(v), keyFromBase64(k)]));
    if (!this.keys.has(currentVersion)) throw new Error(`No master key for version ${currentVersion}`);
  }

  seal(plaintext: string, aad?: string): Sealed {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keys.get(this.currentVersion)!, iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return {
      ciphertext: ct.toString("base64"),
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      keyVersion: this.currentVersion,
    };
  }

  open(sealed: Sealed, aad?: string): string {
    const key = this.keys.get(sealed.keyVersion);
    if (!key) throw new Error(`No master key for version ${sealed.keyVersion}`);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
    if (aad) decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(sealed.authTag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8");
  }
}

export const sha256 = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Deterministic JSON (sorted keys) so approval parameter hashes are stable. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export const hashParams = (params: unknown) => sha256(canonicalJson(params));
