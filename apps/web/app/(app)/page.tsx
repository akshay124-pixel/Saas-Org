"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CircleAlert, CircleCheck, Plus } from "lucide-react";
import Link from "next/link";
import { ExecChart } from "@/components/exec-chart";
import { Badge, Button, Card, Empty, ErrorBox, Loading, Notice, PageHeader, Stat, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { ago, num, titleCase, usd } from "@/lib/format";
import type { EventRow } from "@/lib/types";

interface Dashboard {
  agents: { total: number; available: number; running: number; queued: number; waiting: number; failed: number; paused: number } | undefined;
  missions: Record<string, number>;
  activeMissions: { id: string; title: string; status: string; updatedAt: string }[];
  blockedMissions: { id: string; title: string; status: string; error: string | null }[];
  pendingApprovals: number;
  executionsByDay: { day: string; succeeded: number; failed: number }[];
  usageThisMonth: { costKind: string; costUsd: number | null; tokens: number; runs: number }[];
  securityFindings: Record<string, number>;
  recommendations: { id: string; title: string; priority: string; rationale: string }[];
  recentEvents: EventRow[];
  products: { id: string; name: string; liveUrl: string | null; liveCheck: { status: number; ok: boolean; durationMs: number; retrievedAt: string } | null; latestProductionDeploy: { state: string; created_at_provider: string; url: string | null } | null }[];
  engineering: { openPullRequests: number | null; recentFailingCiRuns: number | null };
  providers: { providerKey: string; label: string; enabled: boolean; health: string; limitedUntil: string | null }[];
  businessMetrics: { metric: string; value: number; source: string; asOf: string }[];
}

const COST_LABEL: Record<string, string> = { actual: "Billed API spend", subscription: "Subscription (not billed)", estimated: "Estimated", unavailable: "Usage not reported", none: "No cost" };

export default function DashboardPage() {
  const q = useQuery({ queryKey: ["dashboard"], queryFn: () => api<Dashboard>("/api/dashboard") });
  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data!;
  const active = d.activeMissions.length;
  const completed = d.missions.COMPLETED ?? 0;
  const succ = d.executionsByDay.reduce((a, r) => a + r.succeeded, 0);
  const fail = d.executionsByDay.reduce((a, r) => a + r.failed, 0);
  const enabledHealthy = d.providers.filter((p) => p.enabled && p.health === "healthy");
  const findings = Object.values(d.securityFindings).reduce((a, n) => a + n, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Executive dashboard"
        subtitle="Every number below comes from the database or a connected integration. Blank means not connected — never estimated."
        actions={
          <Link href="/missions/new">
            <Button variant="primary">
              <Plus className="size-4" /> New mission
            </Button>
          </Link>
        }
      />

      {enabledHealthy.length === 0 && (
        <Notice tone="amber">
          No healthy AI provider is enabled, so agents cannot run. <Link href="/providers" className="font-medium underline">Set up a provider</Link>.
        </Notice>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Awaiting your decision" value={d.pendingApprovals} sub="approvals" href="/approvals" />
        <Stat label="Active missions" value={active} sub={`${completed} completed all-time`} href="/missions" />
        <Stat label="Agents working" value={`${d.agents?.running ?? 0}/${d.agents?.total ?? 0}`} sub={`${d.agents?.queued ?? 0} queued · ${d.agents?.waiting ?? 0} waiting`} href="/agents" />
        <Stat label="Executions (14 days)" value={succ + fail} sub={succ + fail ? `${Math.round((succ / (succ + fail)) * 100)}% succeeded` : "none yet"} href="/activity" />
        <Stat label="Open security findings" value={findings} sub={d.securityFindings.critical ? `${d.securityFindings.critical} critical` : "from real scans only"} href="/security" />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          {(d.blockedMissions.length > 0 || d.pendingApprovals > 0) && (
            <Card title="Needs your attention">
              <ul className="space-y-2">
                {d.pendingApprovals > 0 && (
                  <li>
                    <Link href="/approvals" className="flex items-center gap-2 text-sm hover:underline">
                      <Badge tone="violet">Approval</Badge> {d.pendingApprovals} request(s) waiting for a decision <ArrowRight className="size-3.5" />
                    </Link>
                  </li>
                )}
                {d.blockedMissions.map((m) => (
                  <li key={m.id}>
                    <Link href={`/missions/${m.id}`} className="flex items-start gap-2 text-sm hover:underline">
                      <StatusBadge status={m.status} />
                      <span>
                        {m.title}
                        {m.error && <span className="block text-xs text-muted">{m.error}</span>}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card title="Active missions" action={<Link href="/missions" className="text-xs text-accent">All missions</Link>}>
            {d.activeMissions.length === 0 ? (
              <Empty title="No missions in progress" action={<Link href="/missions/new"><Button size="sm">Create a mission</Button></Link>}>
                Start one from a product page (initial missions A–G), the CEO assistant or the New mission button.
              </Empty>
            ) : (
              <ul className="divide-y divide-line">
                {d.activeMissions.map((m) => (
                  <li key={m.id}>
                    <Link href={`/missions/${m.id}`} className="flex items-center gap-3 py-2 text-sm hover:text-accent">
                      <span className="flex-1 truncate">{m.title}</span>
                      <StatusBadge status={m.status} />
                      <span className="w-20 text-right text-xs text-faint">{ago(m.updatedAt)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Agent executions">
            <ExecChart data={d.executionsByDay} />
          </Card>

          <Card title="Products" action={<Link href="/products" className="text-xs text-accent">Manage</Link>}>
            {d.products.length === 0 ? (
              <Empty title="No product registered" action={<Link href="/products"><Button size="sm">Register product</Button></Link>} />
            ) : (
              <div className="space-y-3">
                {d.products.map((p) => (
                  <Link key={p.id} href={`/products/${p.id}`} className="block rounded-lg border border-line p-3 hover:border-accent/40">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">{p.name}</span>
                      <span className="text-xs text-faint">{p.liveUrl}</span>
                    </div>
                    <div className="mt-2 grid gap-2 text-xs sm:grid-cols-4">
                      <div>
                        <div className="text-faint">Live check</div>
                        {p.liveCheck ? (
                          <div className="flex items-center gap-1">
                            {p.liveCheck.ok ? <CircleCheck className="size-3.5 text-emerald-600" /> : <CircleAlert className="size-3.5 text-red-600" />}
                            HTTP {p.liveCheck.status} · {p.liveCheck.durationMs}ms · {ago(p.liveCheck.retrievedAt)}
                          </div>
                        ) : (
                          <span className="text-muted">Not checked</span>
                        )}
                      </div>
                      <div>
                        <div className="text-faint">Production deploy</div>
                        {p.latestProductionDeploy ? (
                          <span>
                            {titleCase(p.latestProductionDeploy.state.toLowerCase())} · {ago(p.latestProductionDeploy.created_at_provider)}
                          </span>
                        ) : (
                          <span className="text-muted">Vercel not connected</span>
                        )}
                      </div>
                      <div>
                        <div className="text-faint">Open PRs</div>
                        <span className={d.engineering.openPullRequests === null ? "text-muted" : ""}>{d.engineering.openPullRequests ?? "GitHub not connected"}</span>
                      </div>
                      <div>
                        <div className="text-faint">Failing CI (last 5)</div>
                        <span className={d.engineering.recentFailingCiRuns === null ? "text-muted" : ""}>{d.engineering.recentFailingCiRuns ?? "GitHub not connected"}</span>
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-6">
          <Card title="AI usage this month" action={<Link href="/usage" className="text-xs text-accent">Details</Link>}>
            {d.usageThisMonth.length === 0 ? (
              <p className="text-sm text-muted">No agent runs this month.</p>
            ) : (
              <ul className="space-y-2 text-sm">
                {d.usageThisMonth.map((u) => (
                  <li key={u.costKind} className="flex items-baseline justify-between gap-2">
                    <span className="text-muted">{COST_LABEL[u.costKind] ?? u.costKind}</span>
                    <span className="tabular-nums">
                      {u.costKind === "subscription" ? `≈${usd(u.costUsd)}` : usd(u.costUsd)} <span className="text-xs text-faint">· {u.runs} runs · {num(u.tokens)} tok</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Providers" action={<Link href="/providers" className="text-xs text-accent">Configure</Link>}>
            <ul className="space-y-1.5 text-sm">
              {d.providers.map((p) => (
                <li key={p.providerKey} className="flex items-center justify-between">
                  <span className={p.enabled ? "" : "text-faint"}>{p.label}</span>
                  {p.enabled ? <StatusBadge status={p.limitedUntil && new Date(p.limitedUntil) > new Date() ? "limited" : p.health} /> : <Badge>Disabled</Badge>}
                </li>
              ))}
            </ul>
          </Card>

          <Card title="Business metrics">
            {d.businessMetrics.length === 0 ? (
              <p className="text-sm text-muted">No revenue, customer or conversion data is connected. HQ does not estimate business metrics; connect an analytics or billing source to see them here.</p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {d.businessMetrics.map((m) => (
                  <li key={m.metric} className="flex justify-between">
                    <span className="text-muted">{titleCase(m.metric)}</span>
                    <span className="tabular-nums">
                      {num(m.value)} <span className="text-xs text-faint">{m.source}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Recommendations" action={<Link href="/recommendations" className="text-xs text-accent">All</Link>}>
            {d.recommendations.length === 0 ? (
              <p className="text-sm text-muted">Agents add evidence-backed recommendations as missions complete.</p>
            ) : (
              <ul className="space-y-2">
                {d.recommendations.map((r) => (
                  <li key={r.id} className="text-sm">
                    <Badge tone={r.priority === "critical" || r.priority === "high" ? "red" : "gray"}>{r.priority}</Badge> {r.title}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Recent activity" action={<Link href="/activity" className="text-xs text-accent">Live feed</Link>}>
            {d.recentEvents.length === 0 ? (
              <p className="text-sm text-muted">Nothing has happened yet.</p>
            ) : (
              <ul className="space-y-2">
                {d.recentEvents.slice(0, 10).map((e) => (
                  <li key={e.id} className="text-sm">
                    <div className="line-clamp-2">{e.summary}</div>
                    <div className="text-[11px] text-faint">{ago(e.createdAt)}</div>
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
