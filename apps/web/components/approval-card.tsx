"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { errorMessage, post } from "@/lib/api";
import { ago, dt, usd } from "@/lib/format";
import type { Approval } from "@/lib/types";
import { Badge, Button, ErrorBox, Json, StatusBadge, Textarea } from "./ui";

const RISK_TONE = { low: "gray", medium: "amber", high: "red", critical: "red" } as const;

export function ApprovalCard({ a, canDecide }: { a: Approval; canDecide: boolean }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [showParams, setShowParams] = useState(false);
  const [mode, setMode] = useState<"request_changes" | "reject" | null>(null);
  const decide = useMutation({
    mutationFn: (decision: string) => post(`/api/approvals/${a.id}/decide`, { decision, note: note || undefined }),
    onSuccess: () => {
      setMode(null);
      setNote("");
      void qc.invalidateQueries();
    },
  });
  const pending = a.status === "pending" || a.status === "deferred";
  const expired = a.expiresAt && new Date(a.expiresAt) < new Date();
  return (
    <div className="rounded-xl border border-line bg-panel p-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={expired && pending ? "expired" : a.status} />
            <Badge tone={RISK_TONE[a.riskLevel as keyof typeof RISK_TONE] ?? "gray"}>{a.riskLevel} risk</Badge>
            <code className="font-mono text-[11px] text-faint">{a.actionType}</code>
          </div>
          <h3 className="mt-1.5 font-semibold">{a.title}</h3>
          <div className="mt-0.5 text-xs text-faint">
            {a.agentTitle ? `Requested by ${a.agentTitle}` : "Requested by the system"}
            {a.missionId && (
              <>
                {" · "}
                <Link href={`/missions/${a.missionId}`} className="text-accent hover:underline">
                  {a.missionTitle ?? "mission"}
                </Link>
              </>
            )}
            {" · "}
            {ago(a.createdAt)}
            {a.expiresAt && pending && ` · expires ${dt(a.expiresAt)}`}
          </div>
        </div>
      </div>
      <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
        {a.reason && (
          <div className="sm:col-span-2">
            <dt className="text-xs text-faint">Why</dt>
            <dd className="whitespace-pre-wrap">{a.reason}</dd>
          </div>
        )}
        {a.expectedBenefit && (
          <div>
            <dt className="text-xs text-faint">Expected benefit</dt>
            <dd>{a.expectedBenefit}</dd>
          </div>
        )}
        <div>
          <dt className="text-xs text-faint">Estimated cost</dt>
          <dd>{a.estimatedCostUsd ? usd(a.estimatedCostUsd) : "Not estimated"}</dd>
        </div>
        {a.affectedResources?.length ? (
          <div>
            <dt className="text-xs text-faint">Affects</dt>
            <dd>{a.affectedResources.join(", ")}</dd>
          </div>
        ) : null}
        {a.rollbackPlan && (
          <div>
            <dt className="text-xs text-faint">Rollback</dt>
            <dd>{a.rollbackPlan}</dd>
          </div>
        )}
        {a.alternatives?.length ? (
          <div className="sm:col-span-2">
            <dt className="text-xs text-faint">Alternatives</dt>
            <dd>{a.alternatives.join(" · ")}</dd>
          </div>
        ) : null}
      </dl>
      <button className="mt-2 text-xs text-accent" onClick={() => setShowParams((s) => !s)}>
        {showParams ? "Hide" : "Show"} exact parameters being approved
      </button>
      {showParams && (
        <div className="mt-2">
          <Json value={a.actionParams} />
          <p className="mt-1 text-[11px] text-faint">The approval is bound to these exact parameters. Any material change requires a new approval.</p>
        </div>
      )}
      {a.decisionNote && <p className="mt-2 text-sm text-muted">Note: {a.decisionNote}</p>}
      {decide.error && (
        <div className="mt-3">
          <ErrorBox error={errorMessage(decide.error)} />
        </div>
      )}
      {canDecide && pending && !expired && (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          {mode && <Textarea rows={2} autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder={mode === "request_changes" ? "What should change?" : "Reason (optional)"} />}
          <div className="flex flex-wrap gap-2">
            {mode ? (
              <>
                <Button variant={mode === "reject" ? "danger" : "primary"} loading={decide.isPending} disabled={mode === "request_changes" && !note.trim()} onClick={() => decide.mutate(mode)}>
                  {mode === "reject" ? "Confirm reject" : "Send back for changes"}
                </Button>
                <Button variant="ghost" onClick={() => setMode(null)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button variant="primary" loading={decide.isPending && decide.variables === "approve"} onClick={() => decide.mutate("approve")} className="flex-1 sm:flex-none">
                  Approve
                </Button>
                <Button onClick={() => setMode("request_changes")} className="flex-1 sm:flex-none">
                  Request changes
                </Button>
                <Button onClick={() => setMode("reject")} className="flex-1 sm:flex-none">
                  Reject
                </Button>
                {a.status !== "deferred" && (
                  <Button variant="ghost" loading={decide.isPending && decide.variables === "defer"} onClick={() => decide.mutate("defer")}>
                    Defer
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {canDecide && a.status === "approved" && (
        <div className="mt-3 border-t border-line pt-3">
          <Button size="sm" variant="ghost" loading={decide.isPending} onClick={() => decide.mutate("revoke")}>
            Revoke approval
          </Button>
        </div>
      )}
    </div>
  );
}
