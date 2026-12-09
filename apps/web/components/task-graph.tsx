"use client";

import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useMemo } from "react";
import type { Task } from "@/lib/types";
import { cx, StatusBadge } from "./ui";

type TaskNodeData = { task: Task; agent?: string; selected: boolean };

function TaskNode({ data }: NodeProps<Node<TaskNodeData>>) {
  const t = data.task;
  return (
    <div className={cx("w-56 rounded-lg border bg-panel px-3 py-2 text-left shadow-sm", data.selected ? "border-accent ring-2 ring-accent/30" : "border-line")}>
      <Handle type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-faint" />
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] text-faint">{t.planKey}</span>
        <StatusBadge status={t.status} />
      </div>
      <div className="mt-1 line-clamp-2 text-xs font-medium text-fg">{t.title}</div>
      <div className="mt-1 truncate text-[10px] text-muted">
        {data.agent ?? t.requiredRole ?? "unassigned"}
        {t.attempt > 1 ? ` · attempt ${t.attempt}/${t.maxAttempts}` : ""}
      </div>
      <Handle type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-faint" />
    </div>
  );
}

const nodeTypes = { task: TaskNode };

/** Left-to-right layered layout by dependency depth. */
export function TaskGraph({ tasks, agents, selectedId, onSelect }: { tasks: Task[]; agents: Map<string, string>; selectedId: string | null; onSelect: (id: string) => void }) {
  const { nodes, edges } = useMemo(() => {
    const depth = new Map<string, number>();
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const d = (id: string, seen = new Set<string>()): number => {
      if (depth.has(id)) return depth.get(id)!;
      if (seen.has(id)) return 0;
      seen.add(id);
      const t = byId.get(id);
      const v = t && t.dependsOn.length ? 1 + Math.max(...t.dependsOn.map((x) => d(x, seen))) : 0;
      depth.set(id, v);
      return v;
    };
    tasks.forEach((t) => d(t.id));
    const rows = new Map<number, number>();
    const nodes: Node<TaskNodeData>[] = tasks.map((t) => {
      const col = depth.get(t.id) ?? 0;
      const row = rows.get(col) ?? 0;
      rows.set(col, row + 1);
      return { id: t.id, type: "task", position: { x: col * 280, y: row * 110 }, data: { task: t, agent: t.assignedAgentId ? agents.get(t.assignedAgentId) : undefined, selected: t.id === selectedId } };
    });
    const edges: Edge[] = tasks.flatMap((t) =>
      t.dependsOn.map((dep) => ({
        id: `${dep}-${t.id}`,
        source: dep,
        target: t.id,
        animated: t.status === "running",
        style: { stroke: "var(--faint)", strokeWidth: 1.5 },
      })),
    );
    return { nodes, edges };
  }, [tasks, agents, selectedId]);

  return (
    <div className="h-[380px] overflow-hidden rounded-lg border border-line bg-raised">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.2, maxZoom: 1 }} nodesDraggable={false} nodesConnectable={false} onNodeClick={(_, n) => onSelect(n.id)} proOptions={{ hideAttribution: true }} minZoom={0.3}>
        <Background gap={20} size={1} color="var(--line)" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
