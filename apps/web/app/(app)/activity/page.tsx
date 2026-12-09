"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { Badge, Button, Card, cx, Empty, Loading, PageHeader, StatusBadge, Table, Td } from "@/components/ui";
import { api } from "@/lib/api";
import { ago, dt, span, titleCase } from "@/lib/format";
import type { EventRow, Execution } from "@/lib/types";

const TYPES = [
  { label: "Everything", type: "" },
  { label: "Missions", type: "mission" },
  { label: "Tasks", type: "task" },
  { label: "Executions", type: "execution" },
  { label: "Approvals", type: "approval" },
  { label: "Providers", type: "provider" },
];

function link(e: EventRow) {
  if (e.subjectType === "mission" && e.subjectId) return `/missions/${e.subjectId}`;
  if (e.subjectType === "agent" && e.subjectId) return `/agents/${e.subjectId}`;
  if (e.subjectType === "product" && e.subjectId) return `/products/${e.subjectId}`;
  const mid = (e.payload as { missionId?: string } | undefined)?.missionId;
  return mid ? `/missions/${mid}` : null;
}

export default function ActivityPage() {
  const [type, setType] = useState("");
  const running = useQuery({ queryKey: ["executions", "live"], queryFn: () => api<{ executions: Execution[] }>("/api/executions?status=queued,running,waiting_input&limit=50"), refetchInterval: 10_000 });
  const feed = useInfiniteQuery({
    queryKey: ["activity", type],
    queryFn: ({ pageParam }) => api<{ events: EventRow[] }>(`/api/activity?limit=60${type ? `&type=${type}` : ""}${pageParam ? `&before=${pageParam}` : ""}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.events.length === 60 ? last.events.at(-1)!.id : undefined),
  });
  const events = feed.data?.pages.flatMap((p) => p.events) ?? [];
  return (
    <div className="space-y-6">
      <PageHeader title="Live activity" subtitle="Real events from the orchestration engine, streamed as they happen. Nothing here is simulated." />
      <Card title={`Running now (${running.data?.executions.length ?? 0})`} pad={false}>
        {running.isLoading ? (
          <div className="p-4"><Loading /></div>
        ) : !running.data?.executions.length ? (
          <p className="p-4 text-sm text-muted">No agent is running right now.</p>
        ) : (
          <Table head={["Agent", "Work", "Status", "Provider", "Running for"]}>
            {running.data.executions.map((e) => (
              <tr key={e.id}>
                <Td>{e.agentTitle ?? "—"}</Td>
                <Td>
                  <div className="text-sm">{e.taskTitle ?? titleCase(e.purpose)}</div>
                  {e.missionId && <Link href={`/missions/${e.missionId}`} className="text-xs text-accent">{e.missionTitle}</Link>}
                </Td>
                <Td><StatusBadge status={e.status} /></Td>
                <Td className="text-xs">{e.providerKey ?? "routing…"} {e.model && <span className="text-faint">/ {e.model}</span>}</Td>
                <Td className="text-xs">{span(e.startedAt ?? e.queuedAt, null)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <div className="flex flex-wrap gap-1">
        {TYPES.map((t) => (
          <button key={t.label} onClick={() => setType(t.type)} className={cx("rounded-md px-3 py-1.5 text-sm", type === t.type ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>
            {t.label}
          </button>
        ))}
      </div>
      <Card pad={false}>
        {feed.isLoading && <div className="p-4"><Loading /></div>}
        {!feed.isLoading && events.length === 0 && <div className="p-4"><Empty title="No events yet" /></div>}
        <ul className="divide-y divide-line">
          {events.map((e) => {
            const href = link(e);
            const body = (
              <div className="flex items-start gap-3 px-4 py-2.5">
                <Badge className="mt-0.5 shrink-0">{e.type}</Badge>
                <div className="min-w-0 flex-1 text-sm">{e.summary}</div>
                <span className="shrink-0 text-xs text-faint" title={dt(e.createdAt)}>{ago(e.createdAt)}</span>
              </div>
            );
            return <li key={e.id}>{href ? <Link href={href} className="block hover:bg-raised">{body}</Link> : body}</li>;
          })}
        </ul>
        {feed.hasNextPage && (
          <div className="border-t border-line p-3 text-center">
            <Button size="sm" loading={feed.isFetchingNextPage} onClick={() => feed.fetchNextPage()}>Load older</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
