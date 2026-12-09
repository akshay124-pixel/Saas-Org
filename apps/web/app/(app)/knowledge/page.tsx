"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Markdown } from "@/components/markdown";
import { Badge, Button, Card, cx, Empty, ErrorBox, Field, Input, Loading, PageHeader, Select, Textarea, type Tone } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago, dt, titleCase } from "@/lib/format";

const TRUST: { key: string; label: string; tone: Tone; human?: boolean }[] = [
  { key: "authoritative_policy", label: "Policy", tone: "violet", human: true },
  { key: "approved_decision", label: "Approved decision", tone: "blue", human: true },
  { key: "verified_fact", label: "Verified fact", tone: "green" },
  { key: "agent_recommendation", label: "Agent recommendation", tone: "amber" },
  { key: "unverified_observation", label: "Unverified", tone: "gray" },
  { key: "temporary_context", label: "Temporary", tone: "gray" },
];
const trust = (k: string) => TRUST.find((t) => t.key === k) ?? { key: k, label: k, tone: "gray" as Tone };

interface Doc {
  id: string;
  title: string;
  namespace: string;
  category: string;
  trustLevel: string;
  sourceType: string;
  sourceUri: string | null;
  version: number;
  updatedAt: string;
  createdByAgentId: string | null;
}

function Brain() {
  const auth = useAuth();
  const role = auth.data?.user?.role;
  const qc = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const selected = params.get("doc");
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState({ title: "", content: "", trustLevel: "verified_fact", category: "general" });
  const docs = useQuery({ queryKey: ["knowledge", filter], queryFn: () => api<{ documents: Doc[] }>(`/api/knowledge${filter ? `?trust=${filter}` : ""}`) });
  const search = useQuery({
    queryKey: ["knowledge-search", submitted],
    queryFn: () => api<{ hits: { documentId: string; title: string; heading: string | null; content: string; trustLevel: string; score: number; matchedBy: string[] }[] }>(`/api/knowledge/search?q=${encodeURIComponent(submitted)}`),
    enabled: submitted.length >= 2,
  });
  const doc = useQuery({
    queryKey: ["knowledge-doc", selected],
    queryFn: () => api<{ document: Doc & { content: string; verifiedAt: string | null; expiresAt: string | null }; versions: { id: string; version: number; createdAt: string }[]; chunkCount: number }>(`/api/knowledge/${selected}`),
    enabled: Boolean(selected),
  });
  const add = useMutation({
    mutationFn: () => post<{ id: string }>("/api/knowledge", v),
    onSuccess: (r) => {
      setAdding(false);
      setV({ title: "", content: "", trustLevel: "verified_fact", category: "general" });
      void qc.invalidateQueries({ queryKey: ["knowledge"] });
      router.push(`/knowledge?doc=${r.id}`);
    },
  });
  const promote = useMutation({ mutationFn: (p: { id: string; trustLevel: string }) => post(`/api/knowledge/${p.id}/promote`, { trustLevel: p.trustLevel }), onSuccess: () => qc.invalidateQueries() });
  const archive = useMutation({ mutationFn: (id: string) => post(`/api/knowledge/${id}/archive`), onSuccess: () => { router.push("/knowledge"); void qc.invalidateQueries({ queryKey: ["knowledge"] }); } });
  const admin = can(role, "admin");

  return (
    <div className="space-y-6">
      <PageHeader
        title="Company Brain"
        subtitle="Shared, versioned knowledge with trust levels. Agents may only write recommendations and observations; policies and decisions are human-authored."
        actions={can(role, "member") && <Button variant="primary" onClick={() => setAdding((a) => !a)}><Plus className="size-4" /> Add knowledge</Button>}
      />
      {adding && (
        <Card title="Add knowledge">
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <Field label="Title"><Input value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} /></Field>
              </div>
              <Field label="Trust level">
                <Select value={v.trustLevel} onChange={(e) => setV({ ...v, trustLevel: e.target.value })}>
                  {TRUST.map((t) => (
                    <option key={t.key} value={t.key} disabled={t.human && !admin}>{t.label}</option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="Content (Markdown)" hint="Secrets are redacted automatically, but do not paste credentials here."><Textarea rows={10} value={v.content} onChange={(e) => setV({ ...v, content: e.target.value })} /></Field>
            {add.error && <ErrorBox error={add.error} />}
            <div className="flex justify-end"><Button variant="primary" loading={add.isPending} disabled={!v.title || !v.content} onClick={() => add.mutate()}>Save</Button></div>
          </div>
        </Card>
      )}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setSubmitted(query.trim()); }}>
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the Company Brain (hybrid keyword + semantic when embeddings are configured)" />
        <Button type="submit"><Search className="size-4" /> Search</Button>
      </form>
      {submitted && (
        <Card title={`Results for “${submitted}”`} action={<button className="text-xs text-accent" onClick={() => { setSubmitted(""); setQuery(""); }}>Clear</button>}>
          {search.isLoading ? <Loading /> : !search.data?.hits.length ? <p className="text-sm text-muted">No matches you are allowed to see.</p> : (
            <ul className="space-y-3">
              {search.data.hits.map((h, i) => (
                <li key={i}>
                  <button className="text-left" onClick={() => router.push(`/knowledge?doc=${h.documentId}`)}>
                    <div className="flex items-center gap-2 text-sm font-medium"><Badge tone={trust(h.trustLevel).tone}>{trust(h.trustLevel).label}</Badge> {h.title}{h.heading && <span className="text-faint">› {h.heading}</span>}</div>
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted">{h.content}</p>
                    <span className="text-[10px] text-faint">matched by {h.matchedBy.join(" + ")}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div>
          <div className="mb-2 flex flex-wrap gap-1">
            <button onClick={() => setFilter("")} className={cx("rounded-md px-2 py-1 text-xs", !filter ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>All</button>
            {TRUST.map((t) => (
              <button key={t.key} onClick={() => setFilter(t.key)} className={cx("rounded-md px-2 py-1 text-xs", filter === t.key ? "bg-accent-soft font-medium" : "text-muted hover:bg-raised")}>{t.label}</button>
            ))}
          </div>
          <Card pad={false}>
            {docs.isLoading ? <div className="p-4"><Loading /></div> : !docs.data?.documents.length ? <div className="p-4"><Empty title="No documents" /></div> : (
              <ul className="max-h-[70dvh] divide-y divide-line overflow-auto">
                {docs.data.documents.map((d) => (
                  <li key={d.id}>
                    <button onClick={() => router.push(`/knowledge?doc=${d.id}`)} className={cx("block w-full px-3 py-2 text-left hover:bg-raised", selected === d.id && "bg-accent-soft")}>
                      <div className="truncate text-sm font-medium">{d.title}</div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-faint"><Badge tone={trust(d.trustLevel).tone}>{trust(d.trustLevel).label}</Badge> v{d.version} · {titleCase(d.sourceType)} · {ago(d.updatedAt)}</div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <div>
          {!selected ? <Empty title="Select a document" /> : doc.isLoading ? <Loading /> : doc.error ? <ErrorBox error={doc.error} /> : doc.data && (
            <Card
              title={doc.data.document.title}
              action={admin && (
                <div className="flex gap-1">
                  {!["authoritative_policy", "approved_decision", "verified_fact"].includes(doc.data.document.trustLevel) && (
                    <Button size="sm" onClick={() => promote.mutate({ id: doc.data!.document.id, trustLevel: "verified_fact" })}>Mark verified</Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => confirm("Archive this document?") && archive.mutate(doc.data!.document.id)}>Archive</Button>
                </div>
              )}
            >
              <div className="mb-3 flex flex-wrap gap-2 text-xs text-muted">
                <Badge tone={trust(doc.data.document.trustLevel).tone}>{trust(doc.data.document.trustLevel).label}</Badge>
                <span>v{doc.data.document.version}</span>
                <span>{doc.data.chunkCount} chunks</span>
                <span>updated {dt(doc.data.document.updatedAt)}</span>
                {doc.data.document.verifiedAt && <span>verified {dt(doc.data.document.verifiedAt)}</span>}
                {doc.data.document.sourceUri && <span className="truncate">source: {doc.data.document.sourceUri}</span>}
              </div>
              <Markdown>{doc.data.document.content}</Markdown>
              {doc.data.versions.length > 0 && (
                <div className="mt-4 border-t border-line pt-3 text-xs text-muted">
                  Earlier versions: {doc.data.versions.map((x) => <button key={x.id} className="mr-2 text-accent" onClick={() => router.push(`/knowledge?doc=${x.id}`)}>v{x.version}</button>)}
                </div>
              )}
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

export default function KnowledgePage() {
  return <Suspense><Brain /></Suspense>;
}
