"use client";

import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, Card, cx, Empty, ErrorBox, Loading, PageHeader, Progress, StatusBadge, Table, Td } from "@/components/ui";
import { api } from "@/lib/api";
import { ago, titleCase } from "@/lib/format";
import type { Mission } from "@/lib/types";

const FILTERS: { label: string; status?: string }[] = [
  { label: "All" },
  { label: "Active", status: "DRAFT,ANALYZING,PLANNING,APPROVED,EXECUTING,REVIEWING,TESTING,RETRYING" },
  { label: "Needs you", status: "AWAITING_APPROVAL,AWAITING_RELEASE_APPROVAL,BLOCKED,PAUSED" },
  { label: "Completed", status: "COMPLETED" },
  { label: "Failed / cancelled", status: "FAILED,CANCELLED,ROLLED_BACK" },
];

export default function MissionsPage() {
  const [f, setF] = useState(0);
  const status = FILTERS[f]!.status;
  const q = useQuery({ queryKey: ["missions", status], queryFn: () => api<{ missions: Mission[] }>(`/api/missions${status ? `?status=${status}` : ""}`) });
  return (
    <div>
      <PageHeader
        title="Mission control"
        subtitle="Missions are planned by the Chief of Staff, executed by agents as a dependency graph and reviewed before completion."
        actions={
          <Link href="/missions/new">
            <Button variant="primary">
              <Plus className="size-4" /> New mission
            </Button>
          </Link>
        }
      />
      <div className="mb-4 flex flex-wrap gap-1">
        {FILTERS.map((x, i) => (
          <button key={x.label} onClick={() => setF(i)} className={cx("rounded-md px-3 py-1.5 text-sm", i === f ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>
            {x.label}
          </button>
        ))}
      </div>
      <Card pad={false}>
        {q.isLoading && <div className="p-4"><Loading /></div>}
        {q.error && <div className="p-4"><ErrorBox error={q.error} /></div>}
        {q.data && q.data.missions.length === 0 && (
          <div className="p-4">
            <Empty title="No missions here" action={<Link href="/missions/new"><Button size="sm">Create a mission</Button></Link>} />
          </div>
        )}
        {q.data && q.data.missions.length > 0 && (
          <Table head={["Mission", "Status", "Progress", "Source", "Updated"]}>
            {q.data.missions.map((m) => (
              <tr key={m.id} className="hover:bg-raised">
                <Td>
                  <Link href={`/missions/${m.id}`} className="font-medium hover:text-accent">
                    {m.title}
                  </Link>
                  {m.error && <div className="mt-0.5 line-clamp-1 text-xs text-red-600 dark:text-red-400">{m.error}</div>}
                </Td>
                <Td>
                  <StatusBadge status={m.status} />
                </Td>
                <Td>{m.progress && m.progress.total > 0 ? <Progress value={m.progress.completed} total={m.progress.total} /> : <span className="text-xs text-faint">—</span>}</Td>
                <Td className="text-xs text-muted">{titleCase(m.source)}</Td>
                <Td className="text-xs whitespace-nowrap text-faint">{ago(m.updatedAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
