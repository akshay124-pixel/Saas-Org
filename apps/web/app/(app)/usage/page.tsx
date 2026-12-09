"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge, Button, Card, cx, ErrorBox, Field, Input, Loading, Notice, PageHeader, Select, Table, Td } from "@/components/ui";
import { api, del, patch, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { num, titleCase, usd } from "@/lib/format";

interface Row {
  key: string | null;
  label: string | null;
  cost_kind: string;
  cost: string | null;
  input_tokens: string | null;
  output_tokens: string | null;
  runs: number;
  duration_ms: string | null;
}
interface Usage {
  byProvider: Row[];
  byModel: Row[];
  byAgent: Row[];
  byDepartment: Row[];
  byMission: Row[];
  daily: { day: string; cost_kind: string; cost: string | null; runs: number; tokens: string | null }[];
}
interface Budget {
  id: string;
  scope: string;
  scopeId: string | null;
  period: string;
  limitUsd: string;
  alertThresholdPct: number;
  hardStop: boolean;
  enabled: boolean;
}

const KIND: Record<string, { label: string; tone: "green" | "blue" | "amber" | "gray" }> = {
  actual: { label: "billed", tone: "amber" },
  subscription: { label: "subscription", tone: "blue" },
  estimated: { label: "estimated", tone: "gray" },
  unavailable: { label: "not reported", tone: "gray" },
};

export default function UsagePage() {
  const auth = useAuth();
  const owner = can(auth.data?.user?.role, "owner");
  const qc = useQueryClient();
  const [days, setDays] = useState(30);
  const [dim, setDim] = useState<keyof Omit<Usage, "daily">>("byProvider");
  const q = useQuery({ queryKey: ["usage", days], queryFn: () => api<Usage>(`/api/usage?days=${days}`) });
  const budgets = useQuery({ queryKey: ["budgets"], queryFn: () => api<{ budgets: Budget[] }>("/api/budgets") });
  const [nb, setNb] = useState({ scope: "organization", period: "daily", limitUsd: "5" });
  const addB = useMutation({ mutationFn: () => post("/api/budgets", { scope: nb.scope, period: nb.period, limitUsd: Number(nb.limitUsd) }), onSuccess: () => qc.invalidateQueries({ queryKey: ["budgets"] }) });
  const updB = useMutation({ mutationFn: (p: { id: string; body: Record<string, unknown> }) => patch(`/api/budgets/${p.id}`, p.body), onSuccess: () => qc.invalidateQueries({ queryKey: ["budgets"] }) });
  const delB = useMutation({ mutationFn: (id: string) => del(`/api/budgets/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["budgets"] }) });

  const totals = (q.data?.byProvider ?? []).reduce(
    (acc, r) => {
      acc[r.cost_kind] = (acc[r.cost_kind] ?? 0) + Number(r.cost ?? 0);
      acc.runs = (acc.runs ?? 0) + r.runs;
      return acc;
    },
    { runs: 0 } as Record<string, number>,
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Usage & budgets"
        subtitle="Real usage reported by providers. Billed spend and subscription usage are kept separate: subscription figures are list-price equivalents covered by your plan."
        actions={
          <Select value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-36">
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </Select>
        }
      />
      <div className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-line bg-panel px-4 py-3">
          <div className="text-xs text-muted">Billed API spend</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{usd(totals.actual ?? 0)}</div>
        </div>
        <div className="rounded-xl border border-line bg-panel px-4 py-3">
          <div className="text-xs text-muted">Subscription usage (not billed)</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">≈{usd(totals.subscription ?? 0)}</div>
        </div>
        <div className="rounded-xl border border-line bg-panel px-4 py-3">
          <div className="text-xs text-muted">Estimated (local / unreported)</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{usd(totals.estimated ?? 0)}</div>
        </div>
        <div className="rounded-xl border border-line bg-panel px-4 py-3">
          <div className="text-xs text-muted">Agent runs</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{num(totals.runs)}</div>
        </div>
      </div>

      <Card
        pad={false}
        title={
          <div className="flex flex-wrap gap-1">
            {(["byProvider", "byModel", "byAgent", "byDepartment", "byMission"] as const).map((k) => (
              <button key={k} onClick={() => setDim(k)} className={cx("rounded-md px-2.5 py-1 text-xs font-normal", dim === k ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>
                {titleCase(k.replace("by", "by "))}
              </button>
            ))}
          </div>
        }
      >
        {q.isLoading ? (
          <div className="p-4"><Loading /></div>
        ) : !q.data?.[dim].length ? (
          <p className="p-4 text-sm text-muted">No usage recorded in this period.</p>
        ) : (
          <Table head={["Name", "Cost type", "Runs", "Input tok", "Output tok", "Cost"]}>
            {q.data[dim].map((r, i) => (
              <tr key={i}>
                <Td>{r.label ?? r.key ?? "—"}</Td>
                <Td><Badge tone={KIND[r.cost_kind]?.tone ?? "gray"}>{KIND[r.cost_kind]?.label ?? r.cost_kind}</Badge></Td>
                <Td className="tabular-nums">{r.runs}</Td>
                <Td className="tabular-nums">{num(r.input_tokens)}</Td>
                <Td className="tabular-nums">{num(r.output_tokens)}</Td>
                <Td className="tabular-nums">{r.cost_kind === "subscription" ? `≈${usd(r.cost)}` : r.cost_kind === "unavailable" ? "n/a" : usd(r.cost)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card title="Budgets" pad={false}>
        <div className="p-4 pb-0">
          <Notice>Budgets cap billed and estimated spend. A hard-stop budget blocks new agent work that would exceed it; the mission shows “Blocked: budget” until you raise it.</Notice>
        </div>
        {budgets.isLoading ? (
          <div className="p-4"><Loading /></div>
        ) : (
          <Table head={["Scope", "Period", "Limit (USD)", "Alert at", "Hard stop", ""]}>
            {budgets.data?.budgets.map((b) => (
              <tr key={b.id}>
                <Td>{titleCase(b.scope)}{b.scopeId && <span className="text-xs text-faint"> {b.scopeId.slice(0, 8)}</span>}</Td>
                <Td>{titleCase(b.period)}</Td>
                <Td>
                  {owner ? (
                    <Input type="number" min={0} defaultValue={b.limitUsd} className="w-28" onBlur={(e) => e.target.value !== b.limitUsd && updB.mutate({ id: b.id, body: { limitUsd: Number(e.target.value) } })} />
                  ) : (
                    usd(b.limitUsd)
                  )}
                </Td>
                <Td>{b.alertThresholdPct}%</Td>
                <Td>
                  <input type="checkbox" disabled={!owner} checked={b.hardStop} onChange={(e) => updB.mutate({ id: b.id, body: { hardStop: e.target.checked } })} />
                </Td>
                <Td>{owner && <Button size="sm" variant="ghost" onClick={() => confirm("Delete this budget?") && delB.mutate(b.id)}>Delete</Button>}</Td>
              </tr>
            ))}
          </Table>
        )}
        {owner && (
          <div className="flex flex-wrap items-end gap-3 border-t border-line p-4">
            <Field label="Scope">
              <Select value={nb.scope} onChange={(e) => setNb({ ...nb, scope: e.target.value })} className="w-40">
                <option value="organization">Organization</option>
              </Select>
            </Field>
            <Field label="Period">
              <Select value={nb.period} onChange={(e) => setNb({ ...nb, period: e.target.value })} className="w-32">
                <option value="daily">Daily</option>
                <option value="monthly">Monthly</option>
                <option value="total">Total</option>
              </Select>
            </Field>
            <Field label="Limit (USD)">
              <Input type="number" min={0} value={nb.limitUsd} onChange={(e) => setNb({ ...nb, limitUsd: e.target.value })} className="w-28" />
            </Field>
            <Button onClick={() => addB.mutate()} loading={addB.isPending}>Add budget</Button>
            {(addB.error || updB.error) && <ErrorBox error={addB.error ?? updB.error} />}
          </div>
        )}
      </Card>
    </div>
  );
}
