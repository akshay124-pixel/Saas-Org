"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Notice, PageHeader, Select, StatusBadge } from "@/components/ui";
import { api, errorMessage, patch, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, dt } from "@/lib/format";
import type { ProviderConfig } from "@/lib/types";

interface Adapter {
  key: string;
  label: string;
  mode: string;
  description: string;
  capabilities: Record<string, unknown>;
}

const MODE_LABEL: Record<string, string> = { subscription: "Subscription CLI", api: "Pay-per-use API", local: "Local model", manual: "Manual", test: "Test (development only)" };

export default function ProvidersPage() {
  const auth = useAuth();
  const qc = useQueryClient();
  const admin = can(auth.data?.user?.role, "admin");
  const q = useQuery({ queryKey: ["providers"], queryFn: () => api<{ adapters: Adapter[]; configurations: ProviderConfig[] }>("/api/providers") });
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["providers"] });
  const check = useMutation({ onMutate: () => setErr(null), mutationFn: (id: string) => post(`/api/providers/${id}/health`), onSettled: refresh, onError: (e) => setErr(errorMessage(e)) });
  const upd = useMutation({ mutationFn: (p: { id: string; body: Record<string, unknown> }) => patch(`/api/providers/${p.id}`, p.body), onSettled: refresh, onError: (e) => setErr(errorMessage(e)) });
  const [adding, setAdding] = useState({ providerKey: "", apiKey: "", baseUrl: "", economy: "", standard: "", strong: "" });
  const add = useMutation({
    mutationFn: () =>
      post("/api/providers", {
        providerKey: adding.providerKey,
        enabled: false,
        apiKey: adding.apiKey || undefined,
        baseUrl: adding.baseUrl || undefined,
        tierModels: { economy: adding.economy || undefined, standard: adding.standard || undefined, strong: adding.strong || undefined },
      }),
    onSuccess: () => {
      setAdding({ providerKey: "", apiKey: "", baseUrl: "", economy: "", standard: "", strong: "" });
      void refresh();
    },
    onError: (e) => setErr(errorMessage(e)),
  });
  if (q.isLoading) return <Loading />;
  const configured = new Set(q.data?.configurations.map((c) => c.providerKey));
  const addable = q.data?.adapters.filter((a) => !configured.has(a.key) && a.mode !== "test") ?? [];
  const sel = q.data?.adapters.find((a) => a.key === adding.providerKey);

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title="AI providers" subtitle="Routing order: pinned provider → subscription CLIs → local models → paid APIs (only if authorized in Settings) → manual." />
      <Notice>
        Subscription CLIs (Claude Code, Codex) run with the login inside the worker via their official headless modes. HQ never reuses browser sessions or scrapes chat apps. When a subscription hits its usage limit, work pauses until the reported reset time unless you have authorized paid API fallback.
      </Notice>
      {err && <ErrorBox error={err} />}
      <div className="space-y-3">
        {q.data?.configurations.map((p) => {
          const limited = p.limitedUntil && new Date(p.limitedUntil) > new Date();
          const detail = (p.healthDetail ?? {}) as Record<string, unknown>;
          return (
            <Card key={p.id}>
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-48 flex-1">
                  <div className="flex items-center gap-2 font-medium">
                    {p.label} <Badge>{MODE_LABEL[p.effectiveMode] ?? p.effectiveMode}</Badge>
                  </div>
                  <div className="mt-0.5 text-xs text-faint">
                    {p.providerKey} · priority {p.priority} · checked {ago(p.lastHealthCheckAt)}
                    {p.credential && ` · key ${p.credential.hint}`}
                  </div>
                </div>
                <StatusBadge status={limited ? "limited" : p.health} />
                {!p.enabled && <Badge>Disabled</Badge>}
                {admin && (
                  <div className="flex gap-2">
                    {p.providerKey !== "manual" && (
                      <Button size="sm" loading={check.isPending && check.variables === p.id} onClick={() => check.mutate(p.id)}>
                        Health check
                      </Button>
                    )}
                    <Button size="sm" variant={p.enabled ? "secondary" : "primary"} onClick={() => upd.mutate({ id: p.id, body: { enabled: !p.enabled } })}>
                      {p.enabled ? "Disable" : "Enable"}
                    </Button>
                  </div>
                )}
              </div>
              {typeof detail.reason === "string" && <Notice tone="amber">{detail.reason}</Notice>}
              {limited && <Notice tone="amber">Usage limit reached — routing resumes after {dt(p.limitedUntil)}.</Notice>}
              <dl className="mt-3 grid gap-2 text-xs sm:grid-cols-4">
                {["economy", "standard", "strong"].map((t) => (
                  <div key={t}>
                    <dt className="text-faint">{t} model</dt>
                    <dd className="font-mono">{p.settings?.tierModels?.[t as "economy"] ?? "default"}</dd>
                  </div>
                ))}
                <div>
                  <dt className="text-faint">Signed in</dt>
                  <dd>{typeof detail.authMethod === "string" ? `${detail.authMethod}${typeof detail.subscriptionType === "string" ? ` (${detail.subscriptionType})` : ""}` : typeof detail.message === "string" ? detail.message : "—"}</dd>
                </div>
              </dl>
            </Card>
          );
        })}
      </div>
      {admin && addable.length > 0 && (
        <Card title="Add a provider">
          <div className="space-y-3">
            <Field label="Provider">
              <Select value={adding.providerKey} onChange={(e) => setAdding({ ...adding, providerKey: e.target.value })}>
                <option value="">Choose…</option>
                {addable.map((a) => (
                  <option key={a.key} value={a.key}>
                    {a.label} — {MODE_LABEL[a.mode] ?? a.mode}
                  </option>
                ))}
              </Select>
            </Field>
            {sel && <p className="text-sm text-muted">{sel.description}</p>}
            {sel?.mode === "api" && (
              <Field label="API key" hint="Encrypted with AES-256-GCM; only the last 4 characters are ever shown. Used only when paid fallback is authorized or the provider is pinned.">
                <Input type="password" autoComplete="off" value={adding.apiKey} onChange={(e) => setAdding({ ...adding, apiKey: e.target.value })} />
              </Field>
            )}
            {sel?.mode === "local" && (
              <Field label="Base URL" hint="e.g. http://127.0.0.1:11434 for Ollama on this server">
                <Input value={adding.baseUrl} onChange={(e) => setAdding({ ...adding, baseUrl: e.target.value })} />
              </Field>
            )}
            {sel && sel.mode !== "manual" && (
              <div className="grid gap-3 sm:grid-cols-3">
                {(["economy", "standard", "strong"] as const).map((t) => (
                  <Field key={t} label={`${t} model`}>
                    <Input value={adding[t]} onChange={(e) => setAdding({ ...adding, [t]: e.target.value })} placeholder="model id" />
                  </Field>
                ))}
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="primary" disabled={!sel || (sel.mode === "api" && !adding.apiKey)} loading={add.isPending} onClick={() => add.mutate()}>
                Add provider (disabled until checked)
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
