import { afterEach, describe, expect, it, vi } from "vitest";
import { VercelError, vercelDeployments, vercelFindProject } from "@hq/integrations";

const TOKEN = "vcp_secret_team_scoped_token_123";

type Call = { url: URL; auth: string | null };

function mockFetch(handler: (url: URL) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const { status, body } = handler(url);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Vercel integration", () => {
  it("verifies a team-scoped token at project level without calling /v2/user", async () => {
    const calls = mockFetch((url) => {
      // A team-scoped token is rejected by the account-level endpoint.
      if (url.pathname === "/v2/user") return { status: 403, body: { error: { code: "forbidden", message: "User not found" } } };
      if (url.pathname === "/v9/projects/prj_abc") return { status: 200, body: { id: "prj_abc", name: "web", accountId: "team_xyz", framework: "nextjs" } };
      return { status: 404, body: {} };
    });

    const project = await vercelFindProject(` ${TOKEN}\n`, " prj_abc ", " team_xyz ");

    expect(project).toMatchObject({ id: "prj_abc", name: "web", accountId: "team_xyz", framework: "nextjs" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.pathname).toBe("/v9/projects/prj_abc");
    expect(calls[0]!.url.searchParams.get("teamId")).toBe("team_xyz");
    expect(calls[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(calls.some((c) => c.url.pathname === "/v2/user")).toBe(false);
  });

  it("appends teamId after existing query parameters for deployments", async () => {
    const calls = mockFetch(() => ({ status: 200, body: { deployments: [] } }));
    await vercelDeployments(TOKEN, "prj_abc", "team_xyz");
    expect(calls[0]!.url.pathname).toBe("/v6/deployments");
    expect(calls[0]!.url.searchParams.get("projectId")).toBe("prj_abc");
    expect(calls[0]!.url.searchParams.get("teamId")).toBe("team_xyz");
  });

  it("omits teamId when none is given", async () => {
    const calls = mockFetch(() => ({ status: 200, body: { id: "prj_abc", name: "web" } }));
    await vercelFindProject(TOKEN, "prj_abc", "  ");
    expect(calls[0]!.url.searchParams.has("teamId")).toBe(false);
  });

  it.each([
    [401, "invalid or expired"],
    [403, "no access to this team or project"],
    [404, "Project not found in this team"],
    [429, "Rate limited"],
    [503, "unavailable"],
  ])("maps HTTP %i to a clear, token-free error", async (status, text) => {
    mockFetch(() => ({ status, body: { error: { code: "some_code", message: `echo ${TOKEN}` } } }));
    const err = await vercelFindProject(TOKEN, "prj_abc", "team_xyz").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VercelError);
    const ve = err as VercelError;
    expect(ve.message).toContain(text);
    expect(ve.status).toBe(status);
    expect(ve.diagnostic).toEqual({ provider: "vercel", status, code: "some_code", path: "/v9/projects/prj_abc" });
    expect(JSON.stringify({ m: ve.message, d: ve.diagnostic })).not.toContain(TOKEN);
  });
});
