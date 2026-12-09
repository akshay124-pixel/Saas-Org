import dns from "node:dns";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/** True for addresses that must never be reachable from server-side fetches (SSRF). */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number) as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast/reserved
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === "::" || v === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v.startsWith("ff");
  }
  return true;
}

/**
 * Validates at connect time (inside the dispatcher's DNS lookup), so DNS rebinding between a
 * check and the connection is not possible.
 */
const guardedAgent = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, "", 4);
        const list = Array.isArray(addresses) ? addresses : [{ address: addresses as unknown as string, family: 4 }];
        const bad = list.find((a) => isPrivateAddress(a.address));
        if (bad || !list.length) return callback(new Error(`Blocked address for ${hostname}`), "", 4);
        const first = list[0]!;
        if ((options as { all?: boolean }).all) (callback as unknown as (e: null, a: typeof list) => void)(null, list);
        else callback(null, first.address, first.family);
      });
    },
  },
  headersTimeout: 15_000,
  bodyTimeout: 15_000,
});

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  headers: Record<string, string>;
  body: string;
  durationMs: number;
  redirects: string[];
  truncated: boolean;
}

export class SafeFetchError extends Error {}

/** Read-only GET with SSRF protection, manual redirect validation and size/time limits. */
export async function safeGet(rawUrl: string, opts: { maxBytes?: number; maxRedirects?: number; timeoutMs?: number; userAgent?: string } = {}): Promise<SafeFetchResult> {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const started = Date.now();
  const redirects: string[] = [];
  let url = validateUrl(rawUrl);
  for (let hop = 0; hop <= (opts.maxRedirects ?? 4); hop++) {
    const res = await undiciFetch(url, {
      method: "GET",
      redirect: "manual",
      dispatcher: guardedAgent,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      headers: { "user-agent": opts.userAgent ?? "StartNowHQ-Verifier/1.0 (+read-only)", accept: "text/html,application/json;q=0.9,*/*;q=0.5" },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) throw new SafeFetchError("Redirect without location");
      url = validateUrl(new URL(loc, url).toString());
      redirects.push(url.toString());
      continue;
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    return { ok: res.ok, status: res.status, finalUrl: url.toString(), headers, body: Buffer.concat(chunks).toString("utf8"), durationMs: Date.now() - started, redirects, truncated };
  }
  throw new SafeFetchError("Too many redirects");
}

function validateUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError("Invalid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new SafeFetchError("Only http(s) URLs are allowed");
  if (u.username || u.password) throw new SafeFetchError("Credentials in URLs are not allowed");
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ""))) throw new SafeFetchError("Private addresses are not allowed");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw new SafeFetchError("Internal hostnames are not allowed");
  return u;
}

/** Passive, single-page inspection of a live site. No crawling, forms or scanning. */
export async function inspectLiveSite(url: string) {
  const r = await safeGet(url);
  const title = /<title[^>]*>([^<]{0,200})<\/title>/i.exec(r.body)?.[1]?.trim() ?? null;
  const metaDescription = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']{0,300})/i.exec(r.body)?.[1] ?? null;
  const generator = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']{0,100})/i.exec(r.body)?.[1] ?? null;
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(r.body);
  const securityHeaders = ["strict-transport-security", "content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy", "permissions-policy"];
  const signals: { name: string; evidence: string }[] = [];
  if (r.headers["x-vercel-id"] || r.headers["server"]?.toLowerCase() === "vercel") signals.push({ name: "Hosted on Vercel", evidence: `response header ${r.headers["x-vercel-id"] ? "x-vercel-id" : "server: Vercel"}` });
  if (/\/_next\/static\//.test(r.body)) signals.push({ name: "Next.js", evidence: "HTML references /_next/static/ assets" });
  if (r.headers["x-powered-by"]) signals.push({ name: r.headers["x-powered-by"]!, evidence: "x-powered-by header" });
  if (generator) signals.push({ name: generator, evidence: "meta generator tag" });
  return {
    requestedUrl: url,
    finalUrl: r.finalUrl,
    status: r.status,
    ok: r.ok,
    durationMs: r.durationMs,
    redirects: r.redirects,
    title,
    metaDescription,
    hasViewportMeta: viewport,
    https: r.finalUrl.startsWith("https://"),
    securityHeaders: Object.fromEntries(securityHeaders.map((h) => [h, r.headers[h] ?? null])),
    techSignals: signals,
    retrievedAt: new Date().toISOString(),
  };
}
