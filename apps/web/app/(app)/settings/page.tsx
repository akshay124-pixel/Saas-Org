"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OctagonX } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Notice, PageHeader, Select, Table, Td, Textarea } from "@/components/ui";
import { api, errorMessage, patch, post, put } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import type { Organization } from "@/lib/types";

interface Rule {
  action: string;
  effect: "allow" | "deny" | "require_approval";
  note?: string;
}

export default function SettingsPage() {
  const auth = useAuth();
  const role = auth.data?.user?.role;
  const owner = can(role, "owner");
  const admin = can(role, "admin");
  const qc = useQueryClient();
  const org = useQuery({ queryKey: ["org"], queryFn: () => api<{ organization: Organization }>("/api/org") });
  const [f, setF] = useState<{ name: string; mission: string; vision: string; goals: string; timezone: string; s: Organization["settings"] } | null>(null);
  useEffect(() => {
    const o = org.data?.organization;
    if (o && !f) setF({ name: o.name, mission: o.mission ?? "", vision: o.vision ?? "", goals: o.goals.join("\n"), timezone: o.timezone, s: { ...o.settings } });
  }, [org.data, f]);
  const save = useMutation({
    mutationFn: () =>
      patch("/api/org", {
        name: f!.name,
        mission: f!.mission || null,
        vision: f!.vision || null,
        goals: f!.goals.split("\n").map((g) => g.trim()).filter(Boolean),
        timezone: f!.timezone,
        settings: owner ? f!.s : { ...f!.s, allowPaidApiFallback: undefined },
      }),
    onSuccess: () => qc.invalidateQueries(),
  });

  const [reason, setReason] = useState("");
  const kill = useMutation({
    mutationFn: (engage: boolean) => post<{ pausedMissions?: number; cancellationRequested?: number }>("/api/killswitch", { engage, reason: engage ? reason || "Emergency stop" : undefined }),
    onSuccess: () => {
      setReason("");
      void qc.invalidateQueries();
    },
  });

  const policies = useQuery({ queryKey: ["policies"], queryFn: () => api<{ rules: Rule[]; version: number }>("/api/policies") });
  const catalog = useQuery({ queryKey: ["policy-catalog"], queryFn: () => api<{ actions: { key: string; description: string; minLevel: number; requiresApproval: boolean; risk: string }[] }>("/api/policy/catalog") });
  const [rules, setRules] = useState<Rule[] | null>(null);
  useEffect(() => {
    if (policies.data && !rules) setRules(policies.data.rules);
  }, [policies.data, rules]);
  const saveRules = useMutation({ mutationFn: () => put("/api/policies", { rules }), onSuccess: () => qc.invalidateQueries({ queryKey: ["policies"] }) });

  if (org.isLoading || !f) return <Loading />;
  const o = org.data!.organization;
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title="Settings" />

      <Card title={<span className="flex items-center gap-2"><OctagonX className="size-4 text-red-600" /> Emergency stop</span>} className={o.killSwitchEngaged ? "border-red-400" : ""}>
        {o.killSwitchEngaged ? (
          <div className="space-y-3">
            <Notice tone="amber">Engaged. All active missions are paused and running executions were cancelled. Releasing does not resume missions — resume each one deliberately.</Notice>
            {owner && <Button variant="primary" loading={kill.isPending} onClick={() => kill.mutate(false)}>Release emergency stop</Button>}
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted">Immediately pauses every mission, cancels running agent processes and blocks all new execution, scheduled runs included.</p>
            {owner ? (
              <div className="flex flex-wrap gap-2">
                <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (recorded in the audit log)" className="max-w-sm" />
                <Button variant="danger" loading={kill.isPending} onClick={() => confirm("Stop all agent work now?") && kill.mutate(true)}>Engage emergency stop</Button>
              </div>
            ) : (
              <p className="text-xs text-faint">Only the owner can engage the emergency stop.</p>
            )}
          </div>
        )}
        {kill.error && <div className="mt-3"><ErrorBox error={errorMessage(kill.error)} /></div>}
        {kill.data?.pausedMissions !== undefined && <p className="mt-2 text-xs text-muted">Paused {kill.data.pausedMissions} mission(s), requested cancellation of {kill.data.cancellationRequested ?? 0} running execution(s).</p>}
      </Card>

      <Card title="Organization">
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name"><Input disabled={!admin} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            <Field label="Time zone"><Input disabled={!admin} value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })} /></Field>
          </div>
          <Field label="Mission"><Textarea disabled={!admin} rows={2} value={f.mission} onChange={(e) => setF({ ...f, mission: e.target.value })} /></Field>
          <Field label="Vision"><Textarea disabled={!admin} rows={2} value={f.vision} onChange={(e) => setF({ ...f, vision: e.target.value })} /></Field>
          <Field label="Goals (one per line)"><Textarea disabled={!admin} rows={4} value={f.goals} onChange={(e) => setF({ ...f, goals: e.target.value })} /></Field>
        </div>
      </Card>

      <Card title="Execution limits">
        <div className="grid gap-4 sm:grid-cols-3">
          {(
            [
              ["defaultAutonomyLevel", "Default autonomy (new agents)", 0, 3],
              ["maxTasksPerMission", "Max tasks per mission", 1, 40],
              ["maxParallelExecutions", "Parallel executions per mission", 1, 16],
              ["maxTaskAttempts", "Attempts per task", 1, 5],
              ["maxDelegationDepth", "Max delegation depth", 1, 4],
              ["executionTimeoutSec", "Execution timeout (seconds)", 60, 7200],
            ] as const
          ).map(([k, label, min, max]) => (
            <Field key={k} label={label}>
              <Input disabled={!admin} type="number" min={min} max={max} value={f.s[k] ?? ""} onChange={(e) => setF({ ...f, s: { ...f.s, [k]: e.target.value === "" ? undefined : Number(e.target.value) } })} />
            </Field>
          ))}
        </div>
        <label className="mt-4 flex items-start gap-3 rounded-lg border border-line p-3">
          <input type="checkbox" className="mt-1" disabled={!owner} checked={Boolean(f.s.allowPaidApiFallback)} onChange={(e) => setF({ ...f, s: { ...f.s, allowPaidApiFallback: e.target.checked } })} />
          <span className="text-sm">
            <span className="font-medium">Authorize paid API fallback</span> {!owner && <Badge>owner only</Badge>}
            <span className="block text-muted">When subscription providers are limited or unavailable, allow routing to configured pay-per-use API keys, within budgets. Without this, HQ never spends on paid APIs.</span>
          </span>
        </label>
      </Card>
      {save.error && <ErrorBox error={save.error} />}
      {save.isSuccess && <Notice>Settings saved.</Notice>}
      {admin && <div className="flex justify-end"><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Save settings</Button></div>}

      <Card title={`Policy rules (v${policies.data?.version ?? 0})`}>
        <p className="mb-3 text-sm text-muted">Organization rules can only tighten the built-in catalog: an “allow” never removes an approval the catalog requires. Most specific rule wins; patterns like <code className="font-mono">github.*</code> are supported.</p>
        {rules && (
          <div className="space-y-2">
            {rules.map((r, i) => (
              <div key={i} className="flex flex-wrap gap-2">
                <Input disabled={!owner} value={r.action} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, action: e.target.value } : x)))} className="w-56 font-mono text-xs" />
                <Select disabled={!owner} value={r.effect} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, effect: e.target.value as Rule["effect"] } : x)))} className="w-44">
                  <option value="require_approval">Require approval</option>
                  <option value="deny">Deny</option>
                  <option value="allow">Allow</option>
                </Select>
                <Input disabled={!owner} value={r.note ?? ""} placeholder="Note" onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, note: e.target.value } : x)))} className="flex-1" />
                {owner && <Button variant="ghost" onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove</Button>}
              </div>
            ))}
            {owner && (
              <div className="flex gap-2 pt-2">
                <Button size="sm" onClick={() => setRules([...rules, { action: "", effect: "require_approval" }])}>Add rule</Button>
                <Button size="sm" variant="primary" loading={saveRules.isPending} disabled={rules.some((r) => !r.action.trim())} onClick={() => saveRules.mutate()}>Save rules</Button>
              </div>
            )}
            {saveRules.error && <ErrorBox error={saveRules.error} />}
          </div>
        )}
      </Card>

      <Card title="Action catalog" pad={false}>
        <Table head={["Action", "Min level", "Approval", "Risk"]}>
          {catalog.data?.actions.map((a) => (
            <tr key={a.key}>
              <Td><code className="font-mono text-xs">{a.key}</code><div className="text-xs text-muted">{a.description}</div></Td>
              <Td>L{a.minLevel}</Td>
              <Td>{a.requiresApproval ? <Badge tone="violet">always</Badge> : "—"}</Td>
              <Td><Badge tone={a.risk === "critical" || a.risk === "high" ? "red" : a.risk === "medium" ? "amber" : "gray"}>{a.risk}</Badge></Td>
            </tr>
          ))}
        </Table>
      </Card>

      <Card title="More">
        <ul className="space-y-1 text-sm">
          <li><Link className="text-accent" href="/providers">AI providers & credentials</Link></li>
          <li><Link className="text-accent" href="/usage">Budgets</Link></li>
          <li><Link className="text-accent" href="/schedules">Recurring workflows</Link></li>
          <li><Link className="text-accent" href="/audit">Audit log</Link></li>
          <li><Link className="text-accent" href="/modules">Module status (what is built vs planned)</Link></li>
        </ul>
      </Card>
    </div>
  );
}
