"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApprovalCard } from "@/components/approval-card";
import { cx, Empty, ErrorBox, Loading, PageHeader } from "@/components/ui";
import { api } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import type { Approval } from "@/lib/types";

const TABS = [
  { label: "Waiting for you", status: "pending,deferred" },
  { label: "Approved", status: "approved,consumed" },
  { label: "Rejected / expired", status: "rejected,expired,revoked,changes_requested" },
];

export default function ApprovalsPage() {
  const auth = useAuth();
  const [t, setT] = useState(0);
  const q = useQuery({ queryKey: ["approvals", TABS[t]!.status], queryFn: () => api<{ approvals: Approval[] }>(`/api/approvals?status=${TABS[t]!.status}`) });
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title="Approvals" subtitle="Each approval covers one exact action with exact parameters, expires, and can only be used once." />
      <div className="mb-4 flex gap-1">
        {TABS.map((x, i) => (
          <button key={x.label} onClick={() => setT(i)} className={cx("rounded-md px-3 py-1.5 text-sm", i === t ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>
            {x.label}
          </button>
        ))}
      </div>
      {q.isLoading && <Loading />}
      {q.error && <ErrorBox error={q.error} />}
      {q.data?.approvals.length === 0 && <Empty title={t === 0 ? "Nothing needs your decision" : "None"} />}
      <div className="space-y-3">
        {q.data?.approvals.map((a) => (
          <ApprovalCard key={a.id} a={a} canDecide={can(auth.data?.user?.role, "admin")} />
        ))}
      </div>
    </div>
  );
}
