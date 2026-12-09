"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, Card, cx, ErrorBox, Loading, PageHeader, StatusBadge } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago } from "@/lib/format";
import type { Agent } from "@/lib/types";

interface Template {
  key: string;
  name: string;
  departmentKey: string;
  summary: string;
  isCore: boolean;
  defaultAutonomyLevel: number;
}

export default function AgentsPage() {
  const auth = useAuth();
  const qc = useQueryClient();
  const [hiring, setHiring] = useState(false);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api<{ agents: Agent[] }>("/api/agents") });
  const tpl = useQuery({ queryKey: ["agent-templates"], queryFn: () => api<{ templates: Template[]; departments: { key: string; name: string }[] }>("/api/agent-templates") });
  const hire = useMutation({
    mutationFn: () => post("/api/agents", { templateKeys: [...pick] }),
    onSuccess: () => {
      setPick(new Set());
      setHiring(false);
      void qc.invalidateQueries({ queryKey: ["agents"] });
    },
  });
  const hired = new Set(agents.data?.agents.map((a) => a.templateKey));
  const depts = tpl.data?.departments ?? [];
  const byDept = (key: string) => agents.data?.agents.filter((a) => a.departmentKey === key) ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agents"
        subtitle="Every agent has a role, an autonomy level enforced by the policy engine, and a tool allow-list. Stats come from real executions."
        actions={
          can(auth.data?.user?.role, "admin") && (
            <Button variant="primary" onClick={() => setHiring((h) => !h)}>
              <UserPlus className="size-4" /> Hire specialists
            </Button>
          )
        }
      />
      {hiring && (
        <Card title="Hire from the role library" action={<Button variant="primary" size="sm" disabled={!pick.size} loading={hire.isPending} onClick={() => hire.mutate()}>Hire {pick.size || ""}</Button>}>
          {hire.error && <ErrorBox error={hire.error} />}
          <div className="space-y-4">
            {depts.map((d) => {
              const list = tpl.data?.templates.filter((t) => t.departmentKey === d.key && !hired.has(t.key)) ?? [];
              if (!list.length) return null;
              return (
                <div key={d.key}>
                  <div className="mb-1.5 text-xs font-medium text-faint">{d.name}</div>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {list.map((t) => (
                      <label key={t.key} className={cx("flex cursor-pointer gap-2 rounded-lg border p-2.5", pick.has(t.key) ? "border-accent bg-accent-soft" : "border-line hover:bg-raised")}>
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={pick.has(t.key)}
                          onChange={(e) => {
                            const n = new Set(pick);
                            if (e.target.checked) n.add(t.key);
                            else n.delete(t.key);
                            setPick(n);
                          }}
                        />
                        <span>
                          <span className="block text-sm font-medium">{t.name}</span>
                          <span className="line-clamp-2 text-xs text-muted">{t.summary}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}
      {agents.isLoading && <Loading />}
      {depts
        .filter((d) => byDept(d.key).length)
        .map((d) => (
          <div key={d.key}>
            <h2 className="mb-2 text-sm font-semibold text-muted">{d.name}</h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {byDept(d.key).map((a) => (
                <Link key={a.id} href={`/agents/${a.id}`} className="rounded-xl border border-line bg-panel p-4 transition hover:border-accent/40">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-medium">{a.title}</div>
                      <div className="text-xs text-faint">{a.name}</div>
                    </div>
                    <StatusBadge status={a.status === "available" ? a.runtimeState : a.status} />
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <Badge>L{a.autonomyLevel}</Badge>
                    <Badge>{a.reasoningTier}</Badge>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
                    <div>
                      <div className="text-faint">Runs</div>
                      <div className="tabular-nums">{a.stats?.executions ?? 0}</div>
                    </div>
                    <div>
                      <div className="text-faint">Success</div>
                      <div className="tabular-nums">{a.stats?.successRate === null || a.stats?.successRate === undefined ? "—" : `${Math.round(a.stats.successRate * 100)}%`}</div>
                    </div>
                    <div>
                      <div className="text-faint">Last active</div>
                      <div>{ago(a.stats?.lastActiveAt)}</div>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        ))}
    </div>
  );
}
