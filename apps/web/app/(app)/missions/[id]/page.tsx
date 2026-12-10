"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pause, Play, RotateCcw, Send, Square } from "lucide-react";
import Link from "next/link";
import { use, useMemo, useState } from "react";
import { ApprovalCard } from "@/components/approval-card";
import { Markdown } from "@/components/markdown";
import { TaskGraph } from "@/components/task-graph";
import { Badge, Button, Card, cx, Empty, ErrorBox, Loading, Notice, PageHeader, StatusBadge, Table, Td, Textarea } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, dt, num, span, titleCase, usd } from "@/lib/format";
import type { Approval, Execution, Mission, Product, Task } from "@/lib/types";

interface Detail {
  mission: Mission;
  qaEnabled: boolean;
  testRuns: { id: string; status: string; command: string | null; error: string | null }[];
  tasks: Task[];
  executions: Execution[];
  approvals: Approval[];
  artifacts: { id: string; kind: string; title: string; taskId: string | null; createdAt: string; sizeBytes: number | null }[];
  conversationId: string | null;
  messages: { id: string; senderType: string; senderAgentId: string | null; kind: string; body: string; createdAt: string; executionId: string | null }[];
  agents: { id: string; name: string; title: string; templateKey: string; runtimeState: string }[];
}

interface TaskOutput {
  summary?: string;
  deliverable?: string;
  findings?: { title: string; severity: string; description: string; evidence: string; recommendation: string }[];
  sources?: { title?: string; url?: string; path?: string }[];
  blockers?: string[];
  acceptanceCriteria?: { criterion: string; met: boolean; evidence: string }[];
}

const SEV_TONE = { critical: "red", high: "red", medium: "amber", low: "gray", info: "gray" } as const;
const PAUSABLE = ["PLANNING", "APPROVED", "EXECUTING", "REVIEWING", "TESTING", "RETRYING", "AWAITING_APPROVAL", "BLOCKED"];
const TERMINAL = ["COMPLETED", "FAILED", "CANCELLED", "ROLLED_BACK"];

export default function MissionDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const auth = useAuth();
  const role = auth.data?.user?.role;
  const products = useQuery({ queryKey: ["products"], queryFn: () => api<{ products: Product[] }>("/api/products") });
  const q = useQuery({ queryKey: ["mission", id], queryFn: () => api<Detail>(`/api/missions/${id}`), refetchInterval: (query) => (query.state.data?.testRuns?.some(r => ["queued", "running"].includes(r.status)) ? 2_000 : query.state.data && !TERMINAL.includes(query.state.data.mission.status) ? 15_000 : false) });
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<"output" | "conversation" | "executions" | "artifacts">("output");
  const [msg, setMsg] = useState("");
  const act = useMutation({
    mutationFn: (action: "pause" | "resume" | "cancel") => post(`/api/missions/${id}/${action}`, {}),
    onSettled: () => qc.invalidateQueries({ queryKey: ["mission", id] }),
  });
  const retry = useMutation({ mutationFn: (taskId: string) => post(`/api/tasks/${taskId}/retry`, {}), onSettled: () => qc.invalidateQueries({ queryKey: ["mission", id] }) });
  const send = useMutation({
    mutationFn: () => post(`/api/missions/${id}/message`, { body: msg }),
    onSuccess: () => {
      setMsg("");
      void qc.invalidateQueries({ queryKey: ["mission", id] });
    },
  });
  const agentNames = useMemo(() => new Map((q.data?.agents ?? []).map((a) => [a.id, a.title])), [q.data]);

  if (q.isLoading) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const d = q.data!;
  const m = d.mission;
  const productName = products.data?.products.find((p) => p.id === m.productId)?.name;
  const task = d.tasks.find((t) => t.id === (selected ?? d.tasks[0]?.id));
  const out = (task?.output ?? null) as TaskOutput | null;
  const pendingApprovals = d.approvals.filter((a) => a.status === "pending" || a.status === "deferred");
  const report = m.report as { executiveSummary?: string; report?: string } | null;
  const done = d.tasks.filter((t) => t.status === "completed").length;
  const isMember = can(role, "member");

  return (
    <div className="space-y-6">
      <div>
        <Link href="/missions" className="text-xs text-muted hover:text-fg">
          ← Missions
        </Link>
      </div>
      <PageHeader
        title={m.title}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge status={m.status} /> <span>{titleCase(m.source)}</span> · {m.productId ? <Link href={`/products/${m.productId}`} className="hover:text-accent">{productName ?? "Product"}</Link> : <span>Organization-wide</span>} · <span>created {dt(m.createdAt)}</span>
            {d.tasks.length > 0 && <span>· {done}/{d.tasks.length} tasks done</span>}
          </span>
        }
        actions={
          isMember && (
            <>
              {PAUSABLE.includes(m.status) && (
                <Button onClick={() => act.mutate("pause")} loading={act.isPending && act.variables === "pause"}>
                  <Pause className="size-4" /> Pause
                </Button>
              )}
              {m.status === "PAUSED" && (
                <Button variant="primary" onClick={() => act.mutate("resume")} loading={act.isPending && act.variables === "resume"}>
                  <Play className="size-4" /> Resume
                </Button>
              )}
              {!TERMINAL.includes(m.status) && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    if (confirm("Cancel this mission? Running agent work is stopped.")) act.mutate("cancel");
                  }}
                >
                  <Square className="size-4" /> Cancel
                </Button>
              )}
            </>
          )
        }
      />
      {act.error && <ErrorBox error={act.error} />}
      {m.error && <Notice tone="amber">{m.error}</Notice>}

      <Card title="Objective">
        <p className="text-sm whitespace-pre-wrap">{m.objective}</p>
        {m.plan?.summary && (
          <div className="mt-4 border-t border-line pt-3">
            <div className="text-xs font-medium text-faint">Plan</div>
            <p className="mt-1 text-sm">{m.plan.summary}</p>
            {m.plan.risks?.length ? <p className="mt-2 text-xs text-muted">Risks: {m.plan.risks.join(" · ")}</p> : null}
          </div>
        )}
      </Card>

      {pendingApprovals.length > 0 && (
        <div className="space-y-3">
          {pendingApprovals.map((a) => (
            <ApprovalCard key={a.id} a={a} canDecide={can(role, "admin")} />
          ))}
        </div>
      )}

      {report && (report.report || report.executiveSummary) && (
        <Card title="Final report">
          {report.executiveSummary && <p className="mb-3 text-sm font-medium">{report.executiveSummary}</p>}
          {report.report && <Markdown>{report.report}</Markdown>}
        </Card>
      )}

      <Card title="Task graph" action={<span className="text-xs text-faint">Click a task to inspect it</span>}>
        {d.tasks.length === 0 ? (
          <Empty title={["DRAFT", "PLANNING", "ANALYZING"].includes(m.status) ? "Planning in progress" : "No tasks"}>{["DRAFT", "PLANNING"].includes(m.status) ? "The Chief of Staff is breaking the objective into tasks." : null}</Empty>
        ) : (
          <TaskGraph tasks={d.tasks} agents={agentNames} selectedId={task?.id ?? null} onSelect={setSelected} />
        )}
      </Card>

      <div>
        <div className="mb-3 flex gap-1 border-b border-line">
          {(["output", "conversation", "executions", "artifacts"] as const).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={cx("-mb-px border-b-2 px-3 py-2 text-sm", tab === t ? "border-accent font-medium" : "border-transparent text-muted hover:text-fg")}>
              {titleCase(t)}
              {t === "conversation" && ` (${d.messages.length})`}
              {t === "executions" && ` (${d.executions.length})`}
              {t === "artifacts" && ` (${d.artifacts.length})`}
            </button>
          ))}
        </div>

        {tab === "output" &&
          (task ? (
            <Card
              title={
                <span className="flex items-center gap-2">
                  <span className="font-mono text-xs text-faint">{task.planKey}</span> {task.title}
                </span>
              }
              action={
                <span className="flex items-center gap-2">
                  <StatusBadge status={task.status} />
                  {isMember && ["failed", "blocked", "cancelled"].includes(task.status) && !TERMINAL.includes(m.status) && (
                    <Button size="sm" onClick={() => retry.mutate(task.id)} loading={retry.isPending}>
                      <RotateCcw className="size-3.5" /> Retry
                    </Button>
                  )}
                </span>
              }
            >
              <div className="space-y-4">
                <div className="grid gap-3 text-xs sm:grid-cols-4">
                  <div>
                    <div className="text-faint">Agent</div>
                    {task.assignedAgentId ? <Link href={`/agents/${task.assignedAgentId}`} className="text-accent">{agentNames.get(task.assignedAgentId)}</Link> : <span>{task.requiredRole ?? "—"}</span>}
                  </div>
                  <div>
                    <div className="text-faint">Attempts</div>
                    {task.attempt}/{task.maxAttempts}
                  </div>
                  <div>
                    <div className="text-faint">Started</div>
                    {ago(task.startedAt)}
                  </div>
                  <div>
                    <div className="text-faint">Duration</div>
                    {span(task.startedAt, task.completedAt)}
                  </div>
                </div>
                <details className="text-sm">
                  <summary className="cursor-pointer text-xs text-muted">Task brief & acceptance criteria</summary>
                  <p className="mt-2 whitespace-pre-wrap">{task.description}</p>
                  {task.acceptanceCriteria?.length ? (
                    <ul className="mt-2 list-disc pl-5 text-muted">
                      {task.acceptanceCriteria.map((c, i) => (
                        <li key={i}>{c}</li>
                      ))}
                    </ul>
                  ) : null}
                </details>
                {task.lastError && <ErrorBox error={task.lastError} />}
                {!out && !task.lastError && <p className="text-sm text-muted">No output yet.</p>}
                {out?.summary && <p className="text-sm font-medium">{out.summary}</p>}
                {out?.blockers?.length ? <Notice tone="amber">Blockers: {out.blockers.join(" · ")}</Notice> : null}
                {out?.findings?.length ? (
                  <div>
                    <div className="mb-2 text-xs font-medium text-faint">Findings ({out.findings.length})</div>
                    <div className="space-y-2">
                      {out.findings.map((f, i) => (
                        <details key={i} className="rounded-lg border border-line p-2.5 text-sm">
                          <summary className="cursor-pointer">
                            <Badge tone={SEV_TONE[f.severity as keyof typeof SEV_TONE] ?? "gray"}>{f.severity}</Badge> {f.title}
                          </summary>
                          <p className="mt-2">{f.description}</p>
                          <p className="mt-1 text-xs text-muted">Evidence: {f.evidence}</p>
                          <p className="mt-1 text-xs">Recommendation: {f.recommendation}</p>
                        </details>
                      ))}
                    </div>
                  </div>
                ) : null}
                {out?.acceptanceCriteria?.length ? (
                  <div>
                    <div className="mb-1 text-xs font-medium text-faint">Self-assessment (verified by review)</div>
                    <ul className="space-y-1 text-sm">
                      {out.acceptanceCriteria.map((c, i) => (
                        <li key={i}>
                          {c.met ? "✓" : "✗"} {c.criterion} <span className="text-xs text-faint">— {c.evidence}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {out?.deliverable && (
                  <div className="border-t border-line pt-3">
                    <Markdown>{out.deliverable}</Markdown>
                  </div>
                )}
                {out?.sources?.length ? (
                  <div className="text-xs text-muted">
                    Sources:{" "}
                    {out.sources.map((s, i) => (
                      <span key={i} className="mr-2">
                        {s.url ? (
                          <a href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="text-accent underline">
                            {s.title ?? s.url}
                          </a>
                        ) : (
                          (s.path ?? s.title)
                        )}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </Card>
          ) : (
            <Empty title="No tasks yet" />
          ))}

        {tab === "conversation" && (
          <Card>
            <div className="space-y-3">
              {d.messages.length === 0 && <p className="text-sm text-muted">No messages yet.</p>}
              {d.messages.map((mm) => (
                <div key={mm.id} className={cx("rounded-lg px-3 py-2 text-sm", mm.senderType === "user" ? "ml-8 bg-accent-soft" : mm.senderType === "system" ? "bg-raised text-muted" : "mr-8 border border-line")}>
                  <div className="mb-0.5 flex items-center gap-2 text-[11px] text-faint">
                    <span className="font-medium text-muted">{mm.senderType === "agent" ? (agentNames.get(mm.senderAgentId ?? "") ?? "Agent") : mm.senderType === "user" ? "You" : "System"}</span>
                    {mm.kind !== "message" && <span>{titleCase(mm.kind)}</span>}
                    <span>{ago(mm.createdAt)}</span>
                  </div>
                  <div className="line-clamp-[12] whitespace-pre-wrap">{mm.body}</div>
                </div>
              ))}
              {isMember && d.conversationId && (
                <div className="flex gap-2 border-t border-line pt-3">
                  <Textarea rows={2} value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Add a note or guidance for this mission (agents see it on their next task)" />
                  <Button variant="primary" disabled={!msg.trim()} loading={send.isPending} onClick={() => send.mutate()} aria-label="Send">
                    <Send className="size-4" />
                  </Button>
                </div>
              )}
            </div>
          </Card>
        )}

        {tab === "executions" && (
          <Card pad={false}>
            <Table head={["Purpose", "Agent", "Status", "Provider / model", "Duration", "Tokens", "Cost"]}>
              {d.executions.map((e) => (
                <tr key={e.id}>
                  <Td>
                    {titleCase(e.purpose)}
                    {e.attempt && e.attempt > 1 ? <span className="text-xs text-faint"> #{e.attempt}</span> : null}
                  </Td>
                  <Td className="text-xs">{agentNames.get(e.agentId ?? "") ?? "—"}</Td>
                  <Td>
                    <StatusBadge status={e.status} />
                    {e.error?.message && <div className="mt-1 max-w-xs text-xs text-red-600 dark:text-red-400">{e.error.message}</div>}
                  </Td>
                  <Td className="text-xs">
                    {e.providerKey ?? "—"} {e.model && <span className="text-faint">/ {e.model}</span>}
                    {e.resources && <div className="mt-1 text-xs text-muted">
                      {e.resources.commit ? `Source @ ${e.resources.commit.slice(0, 7)}` : "No source grant"} | {e.resources.memory} memory excerpts | {e.resources.vercel ? "Vercel snapshot" : "No Vercel context"} | Web {e.resources.web ? "enabled" : "off"}
                    </div>}
                    {e.mode && <div className="text-faint">{e.mode}</div>}
                  </Td>
                  <Td className="text-xs">{span(e.startedAt, e.finishedAt)}</Td>
                  <Td className="text-xs tabular-nums">{e.inputTokens !== null ? `${num(e.inputTokens)} / ${num(e.outputTokens)}` : "—"}</Td>
                  <Td className="text-xs tabular-nums">{e.costKind === "subscription" ? <span title="List-price equivalent; covered by subscription, not billed">≈{usd(e.costUsd)} sub</span> : e.costKind === "unavailable" ? "n/a" : usd(e.costUsd)}</Td>
                </tr>
              ))}
            </Table>
          </Card>
        )}

        {tab === "artifacts" && <>
          {(d.qaEnabled || d.testRuns?.length > 0) && <MissionQA detail={d} owner={role === "owner"} />}
          <Artifacts list={d.artifacts} />
        </>}
      </div>
    </div>
  );
}

function MissionQA({ detail, owner }: { detail: Detail; owner: boolean }) {
  const [file, setFile] = useState("");
  const [patchId, setPatchId] = useState("");
  const qc = useQueryClient();
  const pending = detail.testRuns.some(run => ["queued", "running"].includes(run.status));
  const queue = useMutation({
    mutationFn: () => post(`/api/missions/${detail.mission.id}/qa`, { file: file.trim(), patchId: patchId || undefined }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mission", detail.mission.id] }),
  });
  return <Card title="Sandbox QA">
    {owner && detail.qaEnabled && <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); queue.mutate(); }}>
      <label className="grid gap-1 text-sm">Node test file
        <input className="rounded border border-line bg-panel px-3 py-2" required value={file} placeholder="test/example.test.mjs" onChange={e => setFile(e.target.value)} />
      </label>
      <label className="grid gap-1 text-sm">Test against
        <select className="rounded border border-line bg-panel px-3 py-2" value={patchId} onChange={e => setPatchId(e.target.value)}>
          <option value="">Product snapshot</option>
          {detail.artifacts.filter(a => a.kind === "diff").map(a => <option key={a.id} value={a.id}>{a.title}</option>)}
        </select>
      </label>
      <Button type="submit" disabled={pending || queue.isPending}>Queue test</Button>
    </form>}
    {queue.error && <ErrorBox error={queue.error} />}
    <ul className="mt-2 space-y-2 text-sm">{detail.testRuns.map(run => <li key={run.id}>
      <StatusBadge status={run.status} /> <code>{run.command}</code> {run.error}
    </li>)}</ul>
  </Card>;
}

function Artifacts({ list }: { list: Detail["artifacts"] }) {
  const [open, setOpen] = useState<string | null>(null);
  const art = useQuery({ queryKey: ["artifact", open], queryFn: () => api<{ artifact: { title: string; content: string | null; mimeType: string } }>(`/api/artifacts/${open}`), enabled: Boolean(open) });
  if (!list.length) return <Empty title="No artifacts yet" />;
  return (
    <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
      <ul className="space-y-1">
        {list.map((a) => (
          <li key={a.id}>
            <button onClick={() => setOpen(a.id)} className={cx("w-full rounded-md px-2 py-1.5 text-left text-sm", open === a.id ? "bg-accent-soft" : "hover:bg-raised")}>
              <div className="truncate">{a.title}</div>
              <div className="text-[11px] text-faint">
                {a.kind} · {ago(a.createdAt)}
              </div>
            </button>
          </li>
        ))}
      </ul>
      <Card>{!open ? <p className="text-sm text-muted">Select an artifact.</p> : art.isLoading ? <Loading /> : art.data?.artifact.content ? art.data.artifact.mimeType !== "text/markdown" ? <pre className="overflow-auto font-mono text-xs whitespace-pre-wrap">{art.data.artifact.content}</pre> : <Markdown>{art.data.artifact.content}</Markdown> : <p className="text-sm text-muted">No inline content.</p>}</Card>
    </div>
  );
}
