"use client";

import Link from "next/link";
import { Badge, Card, PageHeader } from "@/components/ui";

type Status = "built" | "partial" | "planned";
const MODULES: { name: string; status: Status; href?: string; note: string }[] = [
  { name: "Founder onboarding (12 steps)", status: "built", href: "/onboarding", note: "Organization, providers, limits, budget, team, product, live check, GitHub, Vercel, initial missions." },
  { name: "Executive dashboard", status: "built", href: "/", note: "Live aggregates only; unconnected data shown as not connected." },
  { name: "CEO assistant", status: "built", href: "/assistant", note: "Answers from an org snapshot; proposes missions, never starts them." },
  { name: "Mission control", status: "built", href: "/missions", note: "Lifecycle, filters, progress." },
  { name: "Mission detail & task graph", status: "built", note: "DAG view, task outputs, conversation, executions, artifacts, final report." },
  { name: "Approvals center", status: "built", href: "/approvals", note: "Approve / reject / request changes / defer / revoke; bound to exact parameters; mobile friendly." },
  { name: "Live activity", status: "built", href: "/activity", note: "Running executions and event stream over SSE." },
  { name: "Agents directory & hiring", status: "built", href: "/agents", note: "46 role templates across 9 departments." },
  { name: "Agent profile & permissions", status: "built", note: "Autonomy, tier, pinned provider, instructions, memory, allowed actions." },
  { name: "Org chart", status: "built", href: "/org-chart", note: "Reporting lines." },
  { name: "Products & integrations", status: "built", href: "/products", note: "Live check, read-only GitHub and Vercel, repository analysis, initial missions A–G." },
  { name: "Company Brain", status: "built", href: "/knowledge", note: "Trust levels, versions, role visibility, hybrid search (semantic needs an embeddings provider)." },
  { name: "Security center", status: "built", href: "/security", note: "Scanner and agent findings with evidence and triage." },
  { name: "Recommendations", status: "built", href: "/recommendations", note: "Convert to mission or dismiss." },
  { name: "Schedules / recurring workflows", status: "built", href: "/schedules", note: "Cron with time zone, skip-if-running; all disabled by default." },
  { name: "AI providers", status: "built", href: "/providers", note: "Claude Code, Codex, Anthropic/OpenAI/Gemini APIs, Ollama, manual; real health checks." },
  { name: "Usage & budgets", status: "built", href: "/usage", note: "Billed vs subscription vs estimated, by provider/model/agent/department/mission." },
  { name: "Audit log", status: "built", href: "/audit", note: "Append-only, hash-chained, integrity verification." },
  { name: "Settings, policies & emergency stop", status: "built", href: "/settings", note: "Limits, paid-fallback authorization, policy rules, action catalog, kill switch." },
  { name: "Command palette & global search", status: "built", note: "Ctrl/Cmd + K." },
  { name: "Notifications", status: "built", note: "In-app; email delivery is planned." },
  { name: "Engineering view (PRs, CI)", status: "partial", note: "Read-only PR and CI status on product pages. Agents cannot push code or open PRs yet." },
  { name: "Deployments", status: "partial", note: "Read-only Vercel deployment history. No deploy or rollback actions (by design until sandboxing ships)." },
  { name: "Sandboxed coding agents", status: "planned", note: "Docker-isolated write workspaces for branch/PR work. Today coding agents are read-only." },
  { name: "QA & test runs", status: "partial", note: "Founders can queue offline Node tests against a snapshot or proposed patch from mission artifacts. Requires the VPS QA worker." },
  { name: "Incidents", status: "planned", note: "Schema exists; no monitoring integration yet." },
  { name: "Growth: leads, campaigns, experiments", status: "planned", note: "Schema exists. Outreach drafts only via missions; HQ never sends external messages without approval." },
  { name: "Customers & support inbox", status: "planned", note: "Needs a support or email integration." },
  { name: "Finance & business metrics", status: "planned", note: "Needs a billing/analytics integration; HQ never estimates revenue." },
  { name: "Team members & invitations", status: "planned", note: "Roles and RBAC exist in the API; invitation UI is not built." },
  { name: "Email notifications & daily digest", status: "planned", note: "Requires an SMTP provider you configure." },
];

const TONE = { built: "green", partial: "amber", planned: "gray" } as const;

export default function ModulesPage() {
  const count = (s: Status) => MODULES.filter((m) => m.status === s).length;
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Module status" subtitle={`${count("built")} built · ${count("partial")} partial · ${count("planned")} planned. Planned modules are not shown as working screens.`} />
      <Card pad={false}>
        <ul className="divide-y divide-line">
          {MODULES.map((m) => (
            <li key={m.name} className="flex items-start gap-3 px-4 py-3">
              <Badge tone={TONE[m.status]} className="mt-0.5 w-16 justify-center">{m.status}</Badge>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{m.href ? <Link href={m.href} className="hover:text-accent">{m.name}</Link> : m.name}</div>
                <div className="text-xs text-muted">{m.note}</div>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
