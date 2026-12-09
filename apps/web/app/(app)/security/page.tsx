"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Badge, Card, Empty, Loading, PageHeader, Select, StatusBadge } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, titleCase } from "@/lib/format";

interface Finding {
  id: string;
  title: string;
  severity: string;
  category: string;
  description: string;
  evidence: string;
  recommendation: string;
  status: string;
  source: string;
  createdAt: string;
  productName: string | null;
  missionId: string | null;
  missionTitle: string | null;
}

export default function SecurityPage() {
  const auth = useAuth();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["security-findings"], queryFn: () => api<{ findings: Finding[] }>("/api/security-findings") });
  const set = useMutation({ mutationFn: (p: { id: string; status: string }) => post(`/api/security-findings/${p.id}/status`, { status: p.status }), onSettled: () => qc.invalidateQueries({ queryKey: ["security-findings"] }) });
  const admin = can(auth.data?.user?.role, "admin");
  const open = q.data?.findings.filter((f) => f.status === "open") ?? [];
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Security" subtitle="Findings from deterministic scanners (repository and live-site checks) and from agent audits with cited evidence. No intrusive or unauthorized scanning is performed." />
      {q.isLoading && <Loading />}
      {q.data?.findings.length === 0 && <Empty title="No findings recorded">Connect GitHub on a product or run the product audit mission to generate evidence-backed findings.</Empty>}
      <div className="mb-4 flex gap-2 text-sm text-muted">{open.length} open · {(q.data?.findings.length ?? 0) - open.length} resolved/accepted</div>
      <div className="space-y-3">
        {q.data?.findings.map((f) => (
          <Card key={f.id}>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={f.severity} />
              <Badge>{titleCase(f.category)}</Badge>
              <Badge>{f.source}</Badge>
              {f.productName && <span className="text-xs text-muted">{f.productName}</span>}
              <span className="ml-auto text-xs text-faint">{ago(f.createdAt)}</span>
            </div>
            <h3 className="mt-2 font-semibold">{f.title}</h3>
            <p className="mt-1 text-sm">{f.description}</p>
            <p className="mt-2 font-mono text-xs break-all text-muted">Evidence: {f.evidence}</p>
            <p className="mt-2 text-sm">Fix: {f.recommendation}</p>
            <div className="mt-3 flex items-center gap-3 border-t border-line pt-3">
              {f.missionId && <Link href={`/missions/${f.missionId}`} className="text-xs text-accent">From mission: {f.missionTitle}</Link>}
              <div className="flex-1" />
              {admin ? (
                <Select value={f.status} onChange={(e) => set.mutate({ id: f.id, status: e.target.value })} className="w-44">
                  <option value="open">Open</option>
                  <option value="accepted">Risk accepted</option>
                  <option value="fixed">Fixed</option>
                  <option value="false_positive">False positive</option>
                </Select>
              ) : (
                <StatusBadge status={f.status} />
              )}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
