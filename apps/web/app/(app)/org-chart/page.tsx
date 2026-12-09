"use client";

import { useQuery } from "@tanstack/react-query";
import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useRouter } from "next/navigation";
import { useMemo } from "react";
import { Badge, Card, Empty, Loading, PageHeader, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";

interface OrgNode {
  id: string;
  name: string;
  title: string;
  status: string;
  runtimeState: string;
  reportsTo: string | null;
  department: string | null;
  autonomyLevel: number;
}

type D = { a: OrgNode };
function AgentNode({ data }: NodeProps<Node<D>>) {
  return (
    <div className="w-52 cursor-pointer rounded-lg border border-line bg-panel px-3 py-2 shadow-sm hover:border-accent">
      <Handle type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-faint" />
      <div className="flex items-center justify-between gap-1">
        <span className="truncate text-xs font-semibold text-fg">{data.a.title}</span>
        <StatusBadge status={data.a.status === "available" ? data.a.runtimeState : data.a.status} />
      </div>
      <div className="mt-1 flex items-center justify-between text-[10px] text-muted">
        <span className="truncate">{data.a.department}</span>
        <Badge>L{data.a.autonomyLevel}</Badge>
      </div>
      <Handle type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-faint" />
    </div>
  );
}
const nodeTypes = { agent: AgentNode };

export default function OrgChartPage() {
  const router = useRouter();
  const q = useQuery({ queryKey: ["org-chart"], queryFn: () => api<{ nodes: OrgNode[]; edges: { source: string; target: string }[] }>("/api/org-chart") });
  const { nodes, edges } = useMemo(() => {
    const list = q.data?.nodes ?? [];
    const ids = new Set(list.map((n) => n.id));
    const children = new Map<string, OrgNode[]>();
    const roots: OrgNode[] = [];
    for (const n of list) {
      if (n.reportsTo && ids.has(n.reportsTo)) children.set(n.reportsTo, [...(children.get(n.reportsTo) ?? []), n]);
      else roots.push(n);
    }
    // Tidy tree layout: leaves get consecutive x slots, parents center over children.
    const pos = new Map<string, { x: number; y: number }>();
    let slot = 0;
    const place = (n: OrgNode, depth: number): number => {
      const kids = children.get(n.id) ?? [];
      let x: number;
      if (!kids.length) x = slot++ * 230;
      else {
        const xs = kids.map((k) => place(k, depth + 1));
        x = (Math.min(...xs) + Math.max(...xs)) / 2;
      }
      pos.set(n.id, { x, y: depth * 130 });
      return x;
    };
    roots.forEach((r) => place(r, 0));
    const nodes: Node<D>[] = list.map((a) => ({ id: a.id, type: "agent", position: pos.get(a.id) ?? { x: 0, y: 0 }, data: { a } }));
    const edges: Edge[] = (q.data?.edges ?? []).map((e) => ({ id: `${e.source}-${e.target}`, source: e.source, target: e.target, type: "smoothstep", style: { stroke: "var(--faint)" } }));
    return { nodes, edges };
  }, [q.data]);

  return (
    <div>
      <PageHeader title="Org chart" subtitle="Reporting lines between agents. Click an agent to configure it." />
      <Card pad={false}>
        {q.isLoading ? (
          <div className="p-4"><Loading /></div>
        ) : !nodes.length ? (
          <div className="p-4"><Empty title="No agents hired yet" /></div>
        ) : (
          <div className="h-[70dvh]">
            <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.2, maxZoom: 1 }} nodesDraggable={false} nodesConnectable={false} onNodeClick={(_, n) => router.push(`/agents/${n.id}`)} proOptions={{ hideAttribution: true }} minZoom={0.2}>
              <Background gap={20} size={1} color="var(--line)" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
        )}
      </Card>
    </div>
  );
}
