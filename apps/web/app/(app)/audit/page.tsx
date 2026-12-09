"use client";

import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { ShieldCheck, ShieldX } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Card, ErrorBox, Input, Loading, Notice, PageHeader, Table, Td } from "@/components/ui";
import { api } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { dt } from "@/lib/format";

interface Entry {
  id: number;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  createdAt: string;
  hash: string;
}

export default function AuditPage() {
  const auth = useAuth();
  const [action, setAction] = useState("");
  const [applied, setApplied] = useState("");
  const q = useInfiniteQuery({
    queryKey: ["audit", applied],
    queryFn: ({ pageParam }) => api<{ entries: Entry[] }>(`/api/audit?limit=100${applied ? `&action=${encodeURIComponent(applied)}` : ""}${pageParam ? `&before=${pageParam}` : ""}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.entries.length === 100 ? last.entries.at(-1)!.id : undefined),
    enabled: can(auth.data?.user?.role, "admin"),
  });
  const verify = useMutation({ mutationFn: () => api<{ ok: boolean; checked: number; brokenAt: number | null }>("/api/audit/verify") });
  if (!can(auth.data?.user?.role, "admin")) return <Notice tone="amber">The audit log is visible to admins and the owner.</Notice>;
  const rows = q.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit log"
        subtitle="Append-only and hash-chained: the database rejects updates and deletes, and each entry's hash covers the previous one."
        actions={
          <Button onClick={() => verify.mutate()} loading={verify.isPending}>
            Verify integrity
          </Button>
        }
      />
      {verify.data &&
        (verify.data.ok ? (
          <Notice>
            <span className="flex items-center gap-2"><ShieldCheck className="size-4" /> Chain intact — {verify.data.checked} entries verified.</span>
          </Notice>
        ) : (
          <Notice tone="amber">
            <span className="flex items-center gap-2"><ShieldX className="size-4" /> Chain broken at entry #{verify.data.brokenAt}. Investigate immediately.</span>
          </Notice>
        ))}
      {verify.error && <ErrorBox error={verify.error} />}
      <form className="flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); setApplied(action.trim()); }}>
        <Input value={action} onChange={(e) => setAction(e.target.value)} placeholder="Filter by action prefix, e.g. approval. or provider." />
        <Button type="submit">Filter</Button>
      </form>
      <Card pad={false}>
        {q.isLoading ? (
          <div className="p-4"><Loading /></div>
        ) : (
          <Table head={["#", "When", "Actor", "Action", "Target", "Details"]}>
            {rows.map((r) => (
              <tr key={r.id}>
                <Td className="font-mono text-xs text-faint">{r.id}</Td>
                <Td className="text-xs whitespace-nowrap">{dt(r.createdAt)}</Td>
                <Td className="text-xs"><Badge>{r.actorType}</Badge> {r.actorId && <span className="font-mono text-faint">{r.actorId.slice(0, 8)}</span>}</Td>
                <Td className="font-mono text-xs">{r.action}</Td>
                <Td className="text-xs">{r.targetType ? `${r.targetType} ${r.targetId?.slice(0, 8) ?? ""}` : "—"}</Td>
                <Td className="max-w-md text-xs">
                  {r.metadata && Object.keys(r.metadata).length > 0 ? <code className="line-clamp-2 font-mono break-all text-muted">{JSON.stringify(r.metadata)}</code> : "—"}
                  {r.ip && <div className="text-faint">ip {r.ip}</div>}
                </Td>
              </tr>
            ))}
          </Table>
        )}
        {q.hasNextPage && (
          <div className="border-t border-line p-3 text-center">
            <Button size="sm" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load older</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
