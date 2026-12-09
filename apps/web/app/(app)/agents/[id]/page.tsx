"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { use, useEffect, useState } from "react";
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Notice, PageHeader, Select, StatusBadge, Table, Td, Textarea } from "@/components/ui";
import { api, patch } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, num, span, titleCase } from "@/lib/format";
import type { Agent, Execution, ProviderConfig } from "@/lib/types";

interface Detail {
  agent: Agent & { instructions: string; workingMemory: string[]; maxConcurrent: number };
  template: { summary: string; capabilities: string[]; isCore: boolean } | null;
  executions: Execution[];
  actions: { key: string; description: string; minLevel: number; requiresApproval: boolean; risk: string }[];
}

const LEVELS = ["Observe", "Analyse & recommend", "Plan & internal artifacts", "Sandbox actions", "External actions w/ approval", "Broad autonomy"];

export default function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const auth = useAuth();
  const role = auth.data?.user?.role;
  const q = useQuery({ queryKey: ["agent", id], queryFn: () => api<Detail>(`/api/agents/${id}`) });
  const providers = useQuery({ queryKey: ["providers"], queryFn: () => api<{ configurations: ProviderConfig[] }>("/api/providers") });
  const [form, setForm] = useState<{ autonomyLevel: number; reasoningTier: string; providerConfigId: string; model: string; dailyBudgetUsd: string; instructions: string; memory: string } | null>(null);
  useEffect(() => {
    if (q.data && !form) {
      const a = q.data.agent;
      setForm({ autonomyLevel: a.autonomyLevel, reasoningTier: a.reasoningTier, providerConfigId: a.providerConfigId ?? "", model: a.model ?? "", dailyBudgetUsd: a.dailyBudgetUsd ?? "", instructions: a.instructions, memory: a.workingMemory.join("\n") });
    }
  }, [q.data, form]);
  const save = useMutation({
    mutationFn: () =>
      patch(`/api/agents/${id}`, {
        autonomyLevel: form!.autonomyLevel,
        reasoningTier: form!.reasoningTier,
        providerConfigId: form!.providerConfigId || null,
        model: form!.model || null,
        dailyBudgetUsd: form!.dailyBudgetUsd ? Number(form!.dailyBudgetUsd) : null,
        instructions: form!.instructions,
        workingMemory: form!.memory.split("\n").map((s) => s.trim()).filter(Boolean),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent", id] }),
  });
  const setStatus = useMutation({ mutationFn: (status: string) => patch(`/api/agents/${id}`, { status }), onSuccess: () => qc.invalidateQueries({ queryKey: ["agent", id] }) });

  if (q.isLoading || !form) return <Loading />;
  if (q.error) return <ErrorBox error={q.error} />;
  const { agent, template, executions, actions } = q.data!;
  const admin = can(role, "admin");

  return (
    <div className="space-y-6">
      <Link href="/agents" className="text-xs text-muted hover:text-fg">
        ← Agents
      </Link>
      <PageHeader
        title={agent.title}
        subtitle={
          <span className="flex items-center gap-2">
            {agent.name} · <StatusBadge status={agent.status} /> <StatusBadge status={agent.runtimeState} />
          </span>
        }
        actions={
          admin &&
          (agent.status === "available" ? (
            <Button onClick={() => setStatus.mutate("paused")}>Pause agent</Button>
          ) : (
            <Button variant="primary" onClick={() => setStatus.mutate("available")}>
              Activate
            </Button>
          ))
        }
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Role">
            <p className="text-sm">{template?.summary}</p>
            {agent.responsibilities?.length ? (
              <ul className="mt-3 list-disc space-y-0.5 pl-5 text-sm text-muted">
                {agent.responsibilities.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            ) : null}
          </Card>
          <Card title="Configuration">
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Autonomy level" hint={form.autonomyLevel >= 4 ? "Levels 4–5 can only be granted by the owner. Production and external actions still need approval." : undefined}>
                  <Select disabled={!admin} value={form.autonomyLevel} onChange={(e) => setForm({ ...form, autonomyLevel: Number(e.target.value) })}>
                    {LEVELS.map((l, i) => (
                      <option key={i} value={i} disabled={i >= 4 && role !== "owner"}>
                        {i} — {l}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Reasoning tier">
                  <Select disabled={!admin} value={form.reasoningTier} onChange={(e) => setForm({ ...form, reasoningTier: e.target.value })}>
                    <option value="economy">Economy</option>
                    <option value="standard">Standard</option>
                    <option value="strong">Strong</option>
                  </Select>
                </Field>
                <Field label="Pinned provider" hint="Default: automatic routing (subscription first).">
                  <Select disabled={!admin} value={form.providerConfigId} onChange={(e) => setForm({ ...form, providerConfigId: e.target.value })}>
                    <option value="">Automatic</option>
                    {providers.data?.configurations.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Model override">
                  <Input disabled={!admin} value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="Tier default" />
                </Field>
                <Field label="Daily budget (USD, billed API only)">
                  <Input disabled={!admin} type="number" min={0} value={form.dailyBudgetUsd} onChange={(e) => setForm({ ...form, dailyBudgetUsd: e.target.value })} placeholder="No agent cap" />
                </Field>
              </div>
              <Field label="Instructions">
                <Textarea disabled={!admin} rows={8} value={form.instructions} onChange={(e) => setForm({ ...form, instructions: e.target.value })} className="font-mono text-xs" />
              </Field>
              <Field label="Working memory" hint="One durable note per line. Never put secrets here — memory is included in prompts.">
                <Textarea disabled={!admin} rows={4} value={form.memory} onChange={(e) => setForm({ ...form, memory: e.target.value })} />
              </Field>
              {save.error && <ErrorBox error={save.error} />}
              {save.isSuccess && <Notice>Saved.</Notice>}
              {admin && (
                <div className="flex justify-end">
                  <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
                    Save changes
                  </Button>
                </div>
              )}
            </div>
          </Card>
          <Card title="Recent executions" pad={false}>
            {executions.length === 0 ? (
              <p className="p-4 text-sm text-muted">This agent has not run yet.</p>
            ) : (
              <Table head={["Purpose", "Status", "Provider", "Duration", "Tokens", "When"]}>
                {executions.map((e) => (
                  <tr key={e.id}>
                    <Td>{e.missionId ? <Link href={`/missions/${e.missionId}`} className="text-accent">{titleCase(e.purpose)}</Link> : titleCase(e.purpose)}</Td>
                    <Td>
                      <StatusBadge status={e.status} />
                      {e.error?.message && <div className="mt-1 max-w-xs text-xs text-red-600 dark:text-red-400">{e.error.message}</div>}
                    </Td>
                    <Td className="text-xs">
                      {e.providerKey ?? "—"} {e.model && <span className="text-faint">/ {e.model}</span>}
                    </Td>
                    <Td className="text-xs">{span(e.startedAt, e.finishedAt)}</Td>
                    <Td className="text-xs tabular-nums">{e.inputTokens !== null ? num((e.inputTokens ?? 0) + (e.outputTokens ?? 0)) : "—"}</Td>
                    <Td className="text-xs text-faint">{ago(e.queuedAt)}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>
        <div className="space-y-6">
          <Card title="Performance">
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-faint">Executions</dt>
                <dd className="tabular-nums">{agent.stats?.executions ?? executions.length}</dd>
              </div>
              <div>
                <dt className="text-xs text-faint">Failures (recent 50)</dt>
                <dd className="tabular-nums">{executions.filter((e) => e.status === "failed" || e.status === "timed_out").length}</dd>
              </div>
            </dl>
          </Card>
          <Card title={`Permitted actions (${actions.length})`}>
            <p className="mb-3 text-xs text-muted">Effective permission = action in this list AND autonomy level ≥ action level AND policy rules. Approval requirements from the catalog can never be loosened.</p>
            <ul className="space-y-1.5">
              {actions.map((a) => (
                <li key={a.key} className="flex items-center justify-between gap-2 text-sm">
                  <span className={a.minLevel > agent.autonomyLevel ? "text-faint line-through" : ""} title={a.description}>
                    {a.key}
                  </span>
                  <span className="flex gap-1">
                    <Badge>L{a.minLevel}</Badge>
                    {a.requiresApproval && <Badge tone="violet">approval</Badge>}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          {template?.capabilities?.length ? (
            <Card title="Capabilities">
              <div className="flex flex-wrap gap-1.5">
                {template.capabilities.map((c) => (
                  <Badge key={c}>{c}</Badge>
                ))}
              </div>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
