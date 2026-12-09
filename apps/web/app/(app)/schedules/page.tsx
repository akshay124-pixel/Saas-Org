"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, Card, ErrorBox, Input, Loading, Notice, PageHeader, StatusBadge } from "@/components/ui";
import { api, errorMessage, patch, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, dt } from "@/lib/format";
import type { Mission } from "@/lib/types";

interface Schedule {
  id: string;
  key: string;
  name: string;
  description: string | null;
  cron: string;
  timezone: string;
  enabled: boolean;
  target: { title: string; objective: string; budgetUsd?: number };
  concurrencyPolicy: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastMissionId: string | null;
  nextRunAt: string | null;
}

export default function SchedulesPage() {
  const auth = useAuth();
  const admin = can(auth.data?.user?.role, "admin");
  const qc = useQueryClient();
  const router = useRouter();
  const [err, setErr] = useState<string | null>(null);
  const q = useQuery({ queryKey: ["schedules"], queryFn: () => api<{ schedules: Schedule[] }>("/api/schedules") });
  const upd = useMutation({ mutationFn: (p: { id: string; body: Record<string, unknown> }) => patch(`/api/schedules/${p.id}`, p.body), onSettled: () => qc.invalidateQueries({ queryKey: ["schedules"] }), onError: (e) => setErr(errorMessage(e)) });
  const run = useMutation({ mutationFn: (id: string) => post<{ mission: Mission }>(`/api/schedules/${id}/run`), onSuccess: (r) => router.push(`/missions/${r.mission.id}`), onError: (e) => setErr(errorMessage(e)) });
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title="Schedules" subtitle="Recurring workflows. Each run creates a mission that goes through the normal plan → approval → execution flow. All start disabled." />
      <Notice>If a previous run is still active, the next run is skipped (no pile-ups). Runs use your subscription capacity; enable only what you need.</Notice>
      {err && <ErrorBox error={err} />}
      {q.isLoading && <Loading />}
      <div className="space-y-3">
        {q.data?.schedules.map((s) => (
          <Card key={s.id}>
            <div className="flex flex-wrap items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold">{s.name}</span>
                  {s.enabled ? <Badge tone="green">Enabled</Badge> : <Badge>Disabled</Badge>}
                </div>
                {s.description && <p className="mt-1 text-sm text-muted">{s.description}</p>}
                <p className="mt-1 line-clamp-2 text-xs text-faint">{s.target.objective}</p>
              </div>
              {admin && (
                <div className="flex gap-2">
                  <Button size="sm" loading={run.isPending && run.variables === s.id} onClick={() => run.mutate(s.id)}>
                    Run now
                  </Button>
                  <Button size="sm" variant={s.enabled ? "secondary" : "primary"} onClick={() => upd.mutate({ id: s.id, body: { enabled: !s.enabled } })}>
                    {s.enabled ? "Disable" : "Enable"}
                  </Button>
                </div>
              )}
            </div>
            <div className="mt-3 grid gap-3 border-t border-line pt-3 text-xs sm:grid-cols-4">
              <div>
                <div className="text-faint">Cron ({s.timezone})</div>
                {admin ? <Input defaultValue={s.cron} className="mt-1 h-7 font-mono text-xs" onBlur={(e) => e.target.value !== s.cron && upd.mutate({ id: s.id, body: { cron: e.target.value } })} /> : <code className="font-mono">{s.cron}</code>}
              </div>
              <div>
                <div className="text-faint">Next run</div>
                {s.enabled ? dt(s.nextRunAt) : "—"}
              </div>
              <div>
                <div className="text-faint">Last run</div>
                {ago(s.lastRunAt)} {s.lastStatus && <StatusBadge status={s.lastStatus.split(" ")[0]} />}
              </div>
              <div>
                <div className="text-faint">Last mission</div>
                {s.lastMissionId ? <Link href={`/missions/${s.lastMissionId}`} className="text-accent">Open</Link> : "—"}
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
