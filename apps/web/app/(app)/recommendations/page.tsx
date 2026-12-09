"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Button, Card, cx, Empty, ErrorBox, Loading, PageHeader } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, titleCase } from "@/lib/format";
import type { Mission } from "@/lib/types";

interface Rec {
  id: string;
  title: string;
  category: string;
  priority: string;
  rationale: string;
  expectedBenefit: string | null;
  effort: string | null;
  confidence: string | null;
  risks: string | null;
  suggestedNextAction: string | null;
  evidence: { claim: string; source?: string }[];
  status: string;
  agentTitle: string | null;
  missionId: string | null;
  missionTitle: string | null;
  convertedMissionId: string | null;
  createdAt: string;
}

const PRI = { critical: "red", high: "red", medium: "amber", low: "gray" } as const;

export default function RecommendationsPage() {
  const auth = useAuth();
  const qc = useQueryClient();
  const router = useRouter();
  const [status, setStatus] = useState("open");
  const q = useQuery({ queryKey: ["recommendations", status], queryFn: () => api<{ recommendations: Rec[] }>(`/api/recommendations?status=${status}`) });
  const convert = useMutation({ mutationFn: (id: string) => post<{ mission: Mission }>(`/api/recommendations/${id}/convert`), onSuccess: (r) => router.push(`/missions/${r.mission.id}`) });
  const setSt = useMutation({ mutationFn: (p: { id: string; status: string }) => post(`/api/recommendations/${p.id}/status`, { status: p.status }), onSettled: () => qc.invalidateQueries({ queryKey: ["recommendations"] }) });
  const member = can(auth.data?.user?.role, "member");
  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader title="Recommendations" subtitle="Evidence-backed proposals produced by agents during missions. Convert one into a mission to act on it." />
      <div className="mb-4 flex gap-1">
        {[["open", "Open"], ["accepted,converted", "Accepted"], ["dismissed", "Dismissed"]].map(([v, l]) => (
          <button key={v} onClick={() => setStatus(v!)} className={cx("rounded-md px-3 py-1.5 text-sm", status === v ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>
            {l}
          </button>
        ))}
      </div>
      {q.isLoading && <Loading />}
      {(convert.error || q.error) && <ErrorBox error={convert.error ?? q.error} />}
      {q.data?.recommendations.length === 0 && <Empty title="No recommendations">They appear here as agents complete mission work.</Empty>}
      <div className="space-y-3">
        {q.data?.recommendations.map((r) => (
          <Card key={r.id}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={PRI[r.priority as keyof typeof PRI] ?? "gray"}>{r.priority}</Badge>
              <Badge>{titleCase(r.category)}</Badge>
              {r.effort && <Badge>effort {r.effort}</Badge>}
              {r.confidence && <Badge>{r.confidence} confidence</Badge>}
              <span className="ml-auto text-xs text-faint">
                {r.agentTitle ?? "Agent"} · {ago(r.createdAt)}
              </span>
            </div>
            <h3 className="mt-2 font-semibold">{r.title}</h3>
            <p className="mt-1 text-sm">{r.rationale}</p>
            {r.expectedBenefit && <p className="mt-2 text-sm text-muted">Benefit: {r.expectedBenefit}</p>}
            {r.risks && <p className="mt-1 text-sm text-muted">Risks: {r.risks}</p>}
            {r.evidence.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-xs text-muted">
                {r.evidence.map((e, i) => (
                  <li key={i}>
                    {e.claim} {e.source && <span className="text-faint">({e.source})</span>}
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
              {r.missionId && (
                <Link href={`/missions/${r.missionId}`} className="text-xs text-accent">
                  From: {r.missionTitle}
                </Link>
              )}
              <div className="flex-1" />
              {r.convertedMissionId ? (
                <Link href={`/missions/${r.convertedMissionId}`}>
                  <Button size="sm">Open mission</Button>
                </Link>
              ) : (
                member &&
                r.status === "open" && (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => setSt.mutate({ id: r.id, status: "dismissed" })}>
                      Dismiss
                    </Button>
                    <Button size="sm" variant="primary" loading={convert.isPending && convert.variables === r.id} onClick={() => convert.mutate(r.id)}>
                      Convert to mission
                    </Button>
                  </>
                )
              )}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
