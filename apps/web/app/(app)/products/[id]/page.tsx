"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState } from "react";
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Notice, PageHeader, StatusBadge, Table, Td } from "@/components/ui";
import { api, del, errorMessage, patch, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, dt, titleCase } from "@/lib/format";
import type { Mission, Product } from "@/lib/types";

interface RepoAnalysis {
  languages?: Record<string, number>;
  stack?: { name: string; evidence: string }[];
  fileCount?: number;
  testFileCount?: number;
  hasCi?: boolean;
  defaultBranchProtected?: boolean | null;
  hasCheckout?: boolean;
  commit?: string | null;
  checkoutError?: string | null;
}

interface Detail {
  product: Product;
  integrations: { id: string; kind: string; status: string; config: { repository?: string; projectName?: string; account?: string }; lastCheckedAt: string | null; lastError: string | null; hasCredential: boolean; healthDetail: { pulls?: { number: number; title: string; url?: string; author?: string }[]; workflowRuns?: { name: string; conclusion: string | null; status: string; createdAt?: string; url?: string }[] } | null }[];
  repositories: { id: string; owner: string; name: string; defaultBranch: string | null; url: string | null; analysis: RepoAnalysis | null; lastAnalyzedAt: string | null }[];
  deployments: { id: string; environment: string; state: string; url: string | null; commitSha: string | null; commitMessage: string | null; createdAtProvider: string }[];
  securityFindings: { id: string; title: string; severity: string; status: string; createdAt: string }[];
  initialMissions: { key: string; title: string }[];
}

export default function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const router = useRouter();
  const auth = useAuth();
  const admin = can(auth.data?.user?.role, "admin");
  const q = useQuery({ queryKey: ["product", id], queryFn: () => api<Detail>(`/api/products/${id}`) });
  const missions = useQuery({ queryKey: ["missions", "product", id], queryFn: () => api<{ missions: Mission[] }>(`/api/missions?productId=${id}`) });
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["product", id] });
  const [liveUrl, setLiveUrl] = useState("");
  const saveUrl = useMutation({
    mutationFn: () => patch(`/api/products/${id}`, { liveUrl: liveUrl.trim() }),
    onSuccess: async () => { await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ["products"] })]); },
    onError: (e) => setErr(errorMessage(e)),
  });
  const action = useMutation({
    mutationFn: (path: string) => post(path),
    onSuccess: refresh,
    onError: (e) => setErr(errorMessage(e)),
  });
  const disconnect = useMutation({ mutationFn: (kind: string) => del(`/api/products/${id}/integrations/${kind}`), onSuccess: refresh, onError: (e) => setErr(errorMessage(e)) });
  const launch = useMutation({
    mutationFn: (key: string) => post<{ mission: Mission }>(`/api/products/${id}/missions/${key}`),
    onSuccess: (r) => router.push(`/missions/${r.mission.id}`),
    onError: (e) => setErr(errorMessage(e)),
  });

  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data!;
  const p = d.product;
  const live = p.environment?.liveCheck;
  const gh = d.integrations.find((i) => i.kind === "github");
  const vc = d.integrations.find((i) => i.kind === "vercel");
  const repo = gh?.status === "connected" ? d.repositories.find((r) => `${r.owner}/${r.name}` === gh.config.repository) : undefined;
  const launched = (key: string) => p.onboarding?.[`mission_${key}`];

  return (
    <div className="space-y-6">
      <Link href="/products" className="text-xs text-muted hover:text-fg">
        ← Products
      </Link>
      <PageHeader
        title={p.name}
        subtitle={p.liveUrl ? <a href={p.liveUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{p.liveUrl}</a> : "No live URL"}
        actions={
          admin && (
            <>
              <Button onClick={() => action.mutate(`/api/products/${id}/verify-url`)} loading={action.isPending && action.variables?.endsWith("verify-url")} disabled={!p.liveUrl}>
                Check live site
              </Button>
              <Button onClick={() => action.mutate(`/api/products/${id}/sync`)} loading={action.isPending && action.variables?.endsWith("sync")} disabled={!gh && !vc}>
                <RefreshCw className="size-3.5" /> Sync integrations
              </Button>
            </>
          )
        }
      />
      {err && <ErrorBox error={err} />}
      {!p.liveUrl && admin && <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); saveUrl.mutate(); }}>
        <Field label="Production URL"><Input type="url" required value={liveUrl} placeholder="https://" onChange={(event) => setLiveUrl(event.target.value)} /></Field>
        <Button type="submit" loading={saveUrl.isPending}>Save URL</Button>
      </form>}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Initial missions" action={<Link href={`/missions/new?productId=${id}`} className="text-xs text-accent">New product mission</Link>}>
            <ul className="divide-y divide-line">
              {d.initialMissions.map((m) => {
                const l = launched(m.key);
                return (
                  <li key={m.key} className="flex items-center gap-3 py-2">
                    <Badge>{m.key}</Badge>
                    <span className="flex-1 text-sm">{m.title}</span>
                    {l ? (
                      <Link href={`/missions/${l.detail}`} className="text-xs text-accent">
                        Launched {ago(l.at)}
                      </Link>
                    ) : (
                      can(auth.data?.user?.role, "member") && (
                        <Button size="sm" loading={launch.isPending && launch.variables === m.key} onClick={() => launch.mutate(m.key)}>
                          Launch
                        </Button>
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          </Card>

          <Card title="Repository analysis">
            {!repo ? (
              <Empty title="GitHub not connected">Connect GitHub below to analyse the codebase (read-only).</Empty>
            ) : (
              <div className="space-y-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs">
                    {repo.owner}/{repo.name}
                  </span>
                  {repo.defaultBranch && <Badge>{repo.defaultBranch}</Badge>}
                  {repo.analysis?.defaultBranchProtected === false && <Badge tone="amber">default branch unprotected</Badge>}
                  {repo.analysis?.defaultBranchProtected === true && <Badge tone="green">branch protected</Badge>}
                  {!repo.analysis?.hasCheckout && <Badge tone="amber">Source snapshot unavailable</Badge>}
                  {repo.analysis?.hasCheckout && <Badge tone="blue">read-only checkout @ {repo.analysis.commit?.slice(0, 7)}</Badge>}
                </div>
                {repo.analysis?.checkoutError && <Notice tone="amber">Checkout failed: {repo.analysis.checkoutError}. Repository reads are waiting for a successful sync.</Notice>}
                <dl className="grid gap-3 sm:grid-cols-4">
                  <div>
                    <dt className="text-xs text-faint">Files</dt>
                    <dd>{repo.analysis?.fileCount ?? "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-faint">Test files</dt>
                    <dd>{repo.analysis?.testFileCount ?? "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-faint">CI workflows</dt>
                    <dd>{repo.analysis?.hasCi === undefined ? "—" : repo.analysis.hasCi ? "Yes" : "No"}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-faint">Analysed</dt>
                    <dd>{ago(repo.lastAnalyzedAt)}</dd>
                  </div>
                </dl>
                {repo.analysis?.stack?.length ? (
                  <div className="flex flex-wrap gap-1.5">
                    {repo.analysis.stack.map((x) => (
                      <span key={x.name} title={`Evidence: ${x.evidence}`}>
                        <Badge tone="blue">{x.name}</Badge>
                      </span>
                    ))}
                  </div>
                ) : null}
                {repo.analysis?.languages && (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.keys(repo.analysis.languages).slice(0, 8).map((l) => (
                      <Badge key={l}>{l}</Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>

          <Card title="Deployments" pad={false}>
            {d.deployments.length === 0 ? (
              <p className="p-4 text-sm text-muted">{vc ? "No deployments returned by Vercel yet." : "Vercel not connected."}</p>
            ) : (
              <Table head={["Environment", "State", "Commit", "When"]}>
                {d.deployments.map((x) => (
                  <tr key={x.id}>
                    <Td>{titleCase(x.environment)}</Td>
                    <Td><StatusBadge status={x.state.toLowerCase() === "ready" ? "healthy" : x.state.toLowerCase()} /></Td>
                    <Td className="max-w-xs truncate text-xs">{x.commitMessage ?? x.commitSha?.slice(0, 7) ?? "—"}</Td>
                    <Td className="text-xs text-faint">{dt(x.createdAtProvider)}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>

          {gh?.healthDetail && (
            <div className="grid gap-6 md:grid-cols-2">
              <Card title={`Open pull requests (${gh.healthDetail.pulls?.length ?? 0})`}>
                {gh.healthDetail.pulls?.length ? (
                  <ul className="space-y-1.5 text-sm">
                    {gh.healthDetail.pulls.slice(0, 10).map((pr) => (
                      <li key={pr.number} className="truncate">
                        <span className="text-faint">#{pr.number}</span> {pr.title}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted">None open.</p>
                )}
              </Card>
              <Card title="Recent CI runs">
                {gh.healthDetail.workflowRuns?.length ? (
                  <ul className="space-y-1.5 text-sm">
                    {gh.healthDetail.workflowRuns.slice(0, 8).map((w, i) => (
                      <li key={i} className="flex items-center justify-between gap-2">
                        <span className="truncate">{w.name}</span>
                        <StatusBadge status={w.conclusion === "success" ? "succeeded" : w.conclusion === "failure" ? "failed" : (w.conclusion ?? w.status)} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted">No workflow runs.</p>
                )}
              </Card>
            </div>
          )}

          <Card title="Missions for this product" pad={false}>
            {!missions.data?.missions.length ? (
              <p className="p-4 text-sm text-muted">None yet.</p>
            ) : (
              <ul className="divide-y divide-line">
                {missions.data.missions.map((m) => (
                  <li key={m.id}>
                    <Link href={`/missions/${m.id}`} className="flex items-center gap-3 px-4 py-2 text-sm hover:bg-raised">
                      <span className="flex-1 truncate">{m.title}</span>
                      <StatusBadge status={m.status} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="Live site">
            {live ? (
              <div className="space-y-2 text-sm">
                <div>
                  HTTP {live.status} · {live.durationMs} ms
                </div>
                <div className="text-xs text-faint">Checked {dt(live.retrievedAt)}</div>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(live.securityHeaders ?? {}).map(([h, ok]) => (
                    <Badge key={h} tone={ok ? "green" : "amber"}>
                      {h}
                    </Badge>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted">Not checked yet.</p>
            )}
            {p.techStack.length > 0 && (
              <div className="mt-3 border-t border-line pt-3">
                <div className="mb-1 text-xs text-faint">Detected stack (with evidence)</div>
                <ul className="space-y-1 text-xs">
                  {p.techStack.map((t) => (
                    <li key={t.name} title={t.evidence}>
                      <span className="font-medium">{t.name}</span> <span className="text-faint">— {t.evidence.slice(0, 80)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
          <IntegrationCard kind="github" productId={id} integration={gh} admin={admin} onDisconnect={() => disconnect.mutate("github")} onDone={refresh} />
          <IntegrationCard kind="vercel" productId={id} integration={vc} admin={admin} onDisconnect={() => disconnect.mutate("vercel")} onDone={refresh} />
          <Card title={`Security findings (${d.securityFindings.length})`} action={<Link href="/security" className="text-xs text-accent">All</Link>}>
            {d.securityFindings.length === 0 ? (
              <p className="text-sm text-muted">None recorded.</p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {d.securityFindings.slice(0, 8).map((f) => (
                  <li key={f.id} className="flex items-start gap-2">
                    <StatusBadge status={f.severity} /> <span>{f.title}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function IntegrationCard({ kind, productId, integration, admin, onDisconnect, onDone }: { kind: "github" | "vercel"; productId: string; integration?: Detail["integrations"][number]; admin: boolean; onDisconnect: () => void; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState({ ref: "", team: "", token: "" });
  const connect = useMutation({
    mutationFn: () => post(`/api/products/${productId}/${kind}`, kind === "github" ? { repository: v.ref, token: v.token || undefined } : { project: v.ref, teamId: v.team || null, token: v.token || undefined }),
    onSuccess: () => {
      setOpen(false);
      setV({ ref: "", team: "", token: "" });
      onDone();
    },
  });
  const label = kind === "github" ? "GitHub" : "Vercel";
  return (
    <Card title={label} action={integration && <StatusBadge status={integration.status} />}>
      {integration ? (
        <div className="space-y-1 text-sm">
          <div className="font-mono text-xs">{integration.config?.repository ?? integration.config?.projectName ?? "—"}</div>
          <div className="text-xs text-faint">Checked {ago(integration.lastCheckedAt)}</div>
          {integration.lastError && <div className="text-xs text-red-600 dark:text-red-400">{integration.lastError}</div>}
        </div>
      ) : (
        <p className="text-sm text-muted">Not connected. Read-only access only.</p>
      )}
      {admin && (
        <div className="mt-3 flex gap-2">
          <Button size="sm" onClick={() => setOpen((o) => !o)}>
            {integration ? "Reconnect" : "Connect"}
          </Button>
          {integration && (
            <Button size="sm" variant="ghost" onClick={() => confirm(`Disconnect ${label}? The stored token is revoked.`) && onDisconnect()}>
              Disconnect
            </Button>
          )}
        </div>
      )}
      {open && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          <Field label={kind === "github" ? "Repository (owner/name)" : "Project name or ID"}>
            <Input value={v.ref} onChange={(e) => setV({ ...v, ref: e.target.value })} />
          </Field>
          {kind === "vercel" && (
            <Field label="Team ID (optional)">
              <Input value={v.team} onChange={(e) => setV({ ...v, team: e.target.value })} />
            </Field>
          )}
          <Field label="Access token" hint="Encrypted at rest; never displayed again or given to agents.">
            <Input type="password" autoComplete="off" value={v.token} onChange={(e) => setV({ ...v, token: e.target.value })} placeholder={integration?.hasCredential ? "Leave blank to keep the stored token" : ""} />
          </Field>
          {kind === "github" && <Notice>Use a fine-grained token with read-only Contents, Metadata, Pull requests and Actions access to this repository only.</Notice>}
          {connect.error && <ErrorBox error={errorMessage(connect.error)} />}
          <Button size="sm" variant="primary" loading={connect.isPending} disabled={!v.ref || (!v.token && !integration?.hasCredential)} onClick={() => connect.mutate()}>
            Save & verify
          </Button>
        </div>
      )}
    </Card>
  );
}
