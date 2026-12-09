/** Minimal Vercel REST client. Read-only operations only in this phase. */
const API = "https://api.vercel.com";

async function vc<T>(token: string, path: string, teamId?: string | null): Promise<T> {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${API}${path}${teamId ? `${sep}teamId=${encodeURIComponent(teamId)}` : ""}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `Vercel HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function vercelWhoAmI(token: string) {
  const r = await vc<{ user: { username: string; email?: string } }>(token, "/v2/user");
  return { username: r.user.username };
}

export async function vercelFindProject(token: string, nameOrId: string, teamId?: string | null) {
  const r = await vc<any>(token, `/v9/projects/${encodeURIComponent(nameOrId)}`, teamId);
  return {
    id: r.id as string,
    name: r.name as string,
    framework: (r.framework as string | null) ?? null,
    nodeVersion: r.nodeVersion as string | undefined,
    link: r.link ? { type: r.link.type, repo: r.link.repo ?? `${r.link.org ?? ""}/${r.link.repo ?? ""}`, productionBranch: r.link.productionBranch } : null,
    domains: ((r.targets?.production?.alias as string[] | undefined) ?? []).slice(0, 10),
  };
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
