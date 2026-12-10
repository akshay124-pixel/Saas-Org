import { redact } from "@hq/shared";

/** Minimal Vercel REST client. Read-only operations only in this phase. */
const API = "https://api.vercel.com";

/**
 * A failed Vercel API call. Carries only non-secret diagnostics (HTTP status,
 * Vercel error code, request path without query) so it is safe to log.
 */
export class VercelError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly path: string,
  ) {
    super(message);
    this.name = "VercelError";
  }

  /** Structured, token-free fields for logs. */
  get diagnostic() {
    return { provider: "vercel", status: this.status, code: this.code, path: this.path };
  }
}

function friendlyMessage(status: number, code: string | null, raw: string | undefined, scoped: boolean): string {
  if (status === 401) return "The access token is invalid or expired";
  if (status === 403) {
    return scoped
      ? "The access token has no access to this team or project. Check that the token's scope includes this team"
      : "The access token has no access to this project. If the project belongs to a team, set the Team ID";
  }
  if (status === 404) {
    return scoped ? "Project not found in this team. Check the project ID or name and the Team ID" : "Project not found. If it belongs to a team, set the Team ID";
  }
  if (status === 429) return "Rate limited by Vercel. Try again shortly";
  if (status >= 500) return `Vercel is unavailable (HTTP ${status})`;
  return raw ?? `Vercel HTTP ${status}${code ? ` (${code})` : ""}`;
}

async function vc<T>(token: string, path: string, teamId?: string | null): Promise<T> {
  const sep = path.includes("?") ? "&" : "?";
  const team = teamId?.trim() || null;
  const res = await fetch(`${API}${path}${team ? `${sep}teamId=${encodeURIComponent(team)}` : ""}`, {
    headers: { authorization: `Bearer ${token.trim()}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    const code = body.error?.code ?? null;
    throw new VercelError(friendlyMessage(res.status, code, body.error?.message?.replaceAll(token.trim(), "[REDACTED]"), Boolean(team)), res.status, code, path.split("?")[0]!);
  }
  return (await res.json()) as T;
}

/**
 * Account-level identity. Team-scoped tokens cannot read /v2/user, so do not
 * use this to verify a connection: verify with vercelFindProject instead.
 */
export async function vercelWhoAmI(token: string) {
  const r = await vc<{ user: { username: string; email?: string } }>(token, "/v2/user");
  return { username: r.user.username };
}

/**
 * GET /v9/projects/{idOrName}?teamId=… — the project-level check that proves the
 * token can read this project. Works for personal and team-scoped tokens.
 */
export async function vercelFindProject(token: string, nameOrId: string, teamId?: string | null) {
  const r = await vc<any>(token, `/v9/projects/${encodeURIComponent(nameOrId.trim())}`, teamId);
  return {
    id: r.id as string,
    name: r.name as string,
    accountId: (r.accountId as string | undefined) ?? null,
    framework: (r.framework as string | null) ?? null,
    nodeVersion: r.nodeVersion as string | undefined,
    link: r.link ? { type: r.link.type, repo: r.link.repo ?? `${r.link.org ?? ""}/${r.link.repo ?? ""}`, productionBranch: r.link.productionBranch } : null,
    domains: ((r.targets?.production?.alias as string[] | undefined) ?? []).slice(0, 10),
  };
}

export async function vercelBuildLog(token: string, deploymentId: string, teamId?: string | null) {
  try {
    const events = await vc<{ text?: string; payload?: { text?: string } }[]>(token, `/v3/deployments/${encodeURIComponent(deploymentId)}/events?limit=30&direction=backward`, teamId);
    const lines = events.map((event) => event.text ?? event.payload?.text ?? "").filter(Boolean);
    return { deploymentId, lines: lines.map((line) => redact(line.replaceAll(token, "[REDACTED]")).slice(0, 300)).slice(0, 30) };
  } catch (error) {
    return { deploymentId, unavailable: error instanceof VercelError ? `HTTP ${error.status}` : "Build log unavailable" };
  }
}

export async function vercelDeployments(token: string, projectId: string, teamId?: string | null, limit = 20) {
  const r = await vc<{ deployments: any[] }>(token, `/v6/deployments?projectId=${encodeURIComponent(projectId)}&limit=${limit}`, teamId);
  return r.deployments.map((d) => ({
    id: d.uid as string,
    url: d.url ? `https://${d.url}` : null,
    state: (d.state ?? d.readyState) as string,
    target: (d.target as string | null) ?? "preview",
    createdAt: new Date(d.created ?? d.createdAt),
    gitRef: d.meta?.githubCommitRef ?? null,
    commitSha: d.meta?.githubCommitSha ?? null,
    commitMessage: d.meta?.githubCommitMessage ?? null,
  }));
}
