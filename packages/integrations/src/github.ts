/** Minimal GitHub REST client (fetch-based). Tokens are passed per call, never stored here. */
const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function gh<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "StartNowHQ",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new GitHubError(res.status, body.message ?? `GitHub HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export interface RepoInfo {
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  htmlUrl: string;
  description: string | null;
  permissions: Record<string, boolean>;
  pushedAt: string;
  sizeKb: number;
}

export function parseRepoRef(input: string): { owner: string; name: string } | null {
  const m = /(?:github\.com[/:])?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(input.trim());
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

export async function getRepo(token: string, owner: string, name: string): Promise<RepoInfo> {
  const r = await gh<any>(token, `/repos/${owner}/${name}`);
  return {
    fullName: r.full_name,
    owner: r.owner.login,
    name: r.name,
    defaultBranch: r.default_branch,
    private: r.private,
    htmlUrl: r.html_url,
    description: r.description,
    permissions: r.permissions ?? {},
    pushedAt: r.pushed_at,
    sizeKb: r.size,
  };
}

export async function branchCommit(token: string, owner: string, name: string, branch: string) {
  const data = await gh<{ sha: string }>(token, `/repos/${owner}/${name}/commits/${encodeURIComponent(branch)}`);
  return data.sha;
}

export async function getLanguages(token: string, owner: string, name: string): Promise<Record<string, number>> {
  return gh(token, `/repos/${owner}/${name}/languages`);
}

export async function getTree(token: string, owner: string, name: string, ref: string): Promise<{ paths: string[]; truncated: boolean }> {
  const r = await gh<{ tree: { path: string; type: string }[]; truncated: boolean }>(token, `/repos/${owner}/${name}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  return { paths: r.tree.filter((t) => t.type === "blob").map((t) => t.path), truncated: r.truncated };
}

export async function getFile(token: string, owner: string, name: string, path: string, ref?: string): Promise<string | null> {
  try {
    const r = await gh<{ content?: string; encoding?: string }>(token, `/repos/${owner}/${name}/contents/${path.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
    if (r.content && r.encoding === "base64") return Buffer.from(r.content, "base64").toString("utf8");
    return null;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

export async function listPulls(token: string, owner: string, name: string) {
  const r = await gh<any[]>(token, `/repos/${owner}/${name}/pulls?state=open&per_page=30`);
  return r.map((p) => ({ number: p.number, title: p.title, url: p.html_url, author: p.user?.login, head: p.head?.ref, draft: p.draft, createdAt: p.created_at }));
}

export async function listWorkflowRuns(token: string, owner: string, name: string) {
  const r = await gh<{ workflow_runs: any[] }>(token, `/repos/${owner}/${name}/actions/runs?per_page=20`);
  return r.workflow_runs.map((w) => ({ id: w.id, name: w.name, status: w.status, conclusion: w.conclusion, branch: w.head_branch, sha: w.head_sha, url: w.html_url, createdAt: w.created_at }));
}

export async function listBranchProtection(token: string, owner: string, name: string, branch: string): Promise<boolean | null> {
  try {
    await gh(token, `/repos/${owner}/${name}/branches/${encodeURIComponent(branch)}/protection`);
    return true;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return false;
    return null; // insufficient permission to read protection
  }
}
