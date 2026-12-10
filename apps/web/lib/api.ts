"use client";

/** Same-origin API client. Cookies carry the session; mutations carry the CSRF token. */
let csrfToken: string | null = null;

export function setCsrf(token: string | null | undefined) {
  csrfToken = token ?? null;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public issues?: { path: string; message: string }[],
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Products the API asks the founder to choose between before it creates a product-specific mission. */
export function productCandidates(err: unknown): { id: string; name: string }[] {
  if (!(err instanceof ApiError) || err.details?.reason !== "PRODUCT_REQUIRED") return [];
  return Array.isArray(err.details.candidates) ? (err.details.candidates as { id: string; name: string }[]) : [];
}

async function ensureCsrf() {
  if (csrfToken) return;
  const res = await fetch("/api/auth/state", { credentials: "same-origin" });
  if (res.ok) setCsrf((await res.json()).csrfToken);
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? (init.body !== undefined ? "POST" : "GET");
  if (method !== "GET") await ensureCsrf();
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(method !== "GET" && csrfToken ? { "x-csrf-token": csrfToken } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const e = json?.error ?? {};
    if (res.status === 401 && typeof window !== "undefined" && !location.pathname.startsWith("/login") && !location.pathname.startsWith("/setup")) {
      location.href = "/login";
    }
    throw new ApiError(res.status, e.code ?? "ERROR", e.message ?? `Request failed (${res.status})`, e.issues, e.details);
  }
  return json as T;
}

export const post = <T = unknown>(path: string, body: unknown = {}) => api<T>(path, { method: "POST", body });
export const patch = <T = unknown>(path: string, body: unknown) => api<T>(path, { method: "PATCH", body });
export const put = <T = unknown>(path: string, body: unknown) => api<T>(path, { method: "PUT", body });
export const del = <T = unknown>(path: string) => api<T>(path, { method: "DELETE" });

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.issues?.length ? `${e.message}: ${e.issues.map((i) => `${i.path} ${i.message}`).join("; ")}` : e.message;
  return e instanceof Error ? e.message : String(e);
}
