export interface DagNode {
  key: string;
  dependsOn: string[];
}

export type DagValidation =
  | { ok: true; order: string[]; depthByKey: Record<string, number> }
  | { ok: false; errors: string[] };

/**
 * Validates a task graph: unique keys, known dependencies, no self-edges, no cycles,
 * bounded size and bounded dependency depth. Returns a topological order.
 */
export function validateDag(nodes: DagNode[], opts: { maxNodes?: number; maxDepth?: number } = {}): DagValidation {
  const errors: string[] = [];
  const maxNodes = opts.maxNodes ?? 24;
  const maxDepth = opts.maxDepth ?? 8;
  if (nodes.length === 0) errors.push("Plan has no tasks");
  if (nodes.length > maxNodes) errors.push(`Plan has ${nodes.length} tasks; limit is ${maxNodes}`);

  const keys = new Set<string>();
  for (const n of nodes) {
    if (keys.has(n.key)) errors.push(`Duplicate task key "${n.key}"`);
    keys.add(n.key);
  }
  for (const n of nodes) {
    for (const d of n.dependsOn) {
      if (d === n.key) errors.push(`Task "${n.key}" depends on itself`);
      else if (!keys.has(d)) errors.push(`Task "${n.key}" depends on unknown task "${d}"`);
    }
  }
  if (errors.length) return { ok: false, errors };

  // Kahn's algorithm
  const indeg = new Map<string, number>(nodes.map((n) => [n.key, 0]));
  const children = new Map<string, string[]>(nodes.map((n) => [n.key, []]));
  for (const n of nodes) {
    const uniqueDeps = [...new Set(n.dependsOn)];
    indeg.set(n.key, uniqueDeps.length);
    for (const d of uniqueDeps) children.get(d)!.push(n.key);
  }
  const queue = nodes.filter((n) => indeg.get(n.key) === 0).map((n) => n.key);
  const order: string[] = [];
  const depthByKey: Record<string, number> = Object.fromEntries(queue.map((k) => [k, 0]));
  while (queue.length) {
    const k = queue.shift()!;
    order.push(k);
    for (const c of children.get(k)!) {
      depthByKey[c] = Math.max(depthByKey[c] ?? 0, (depthByKey[k] ?? 0) + 1);
      indeg.set(c, indeg.get(c)! - 1);
      if (indeg.get(c) === 0) queue.push(c);
    }
  }
  if (order.length !== nodes.length) {
    const cyclic = nodes.filter((n) => !order.includes(n.key)).map((n) => n.key);
    return { ok: false, errors: [`Dependency cycle among: ${cyclic.join(", ")}`] };
  }
  const deepest = Math.max(...Object.values(depthByKey));
  if (deepest > maxDepth) return { ok: false, errors: [`Dependency chain depth ${deepest} exceeds limit ${maxDepth}`] };
  return { ok: true, order, depthByKey };
}

export interface TaskStateLite {
  id: string;
  status: string;
  dependsOn: string[]; // task ids
}

/** Tasks whose dependencies are all completed and which are still pending. */
export function readyTasks(tasks: TaskStateLite[]): string[] {
  const status = new Map(tasks.map((t) => [t.id, t.status]));
  return tasks
    .filter((t) => t.status === "pending" && t.dependsOn.every((d) => status.get(d) === "completed" || status.get(d) === "skipped"))
    .map((t) => t.id);
}

/** Pending tasks that can never run because a dependency failed or was cancelled. */
export function doomedTasks(tasks: TaskStateLite[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const doomed = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of tasks) {
      if (doomed.has(t.id) || t.status !== "pending") continue;
      const bad = t.dependsOn.some((d) => {
        const dep = byId.get(d);
        return !dep || dep.status === "blocked" || dep.status === "failed" || dep.status === "cancelled" || doomed.has(d);
      });
      if (bad) {
        doomed.add(t.id);
        changed = true;
      }
    }
  }
  return [...doomed];
}
