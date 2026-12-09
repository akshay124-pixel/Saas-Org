"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, Card, Empty, ErrorBox, Field, Input, Loading, PageHeader, StatusBadge, Textarea } from "@/components/ui";
import { api, post } from "@/lib/api";
import { can, useAuth } from "@/lib/auth";
import { ago } from "@/lib/format";
import type { Product } from "@/lib/types";

export default function ProductsPage() {
  const auth = useAuth();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [v, setV] = useState({ name: "", liveUrl: "", description: "" });
  const q = useQuery({ queryKey: ["products"], queryFn: () => api<{ products: Product[] }>("/api/products") });
  const add = useMutation({
    mutationFn: () => post("/api/products", { name: v.name, liveUrl: v.liveUrl || null, description: v.description || null }),
    onSuccess: () => {
      setAdding(false);
      setV({ name: "", liveUrl: "", description: "" });
      void qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Products"
        subtitle="Products the organization operates. HQ observes them through read-only integrations and never modifies production directly."
        actions={
          can(auth.data?.user?.role, "admin") && (
            <Button variant="primary" onClick={() => setAdding((a) => !a)}>
              <Plus className="size-4" /> Register product
            </Button>
          )
        }
      />
      {adding && (
        <Card title="Register product">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              <Input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
            </Field>
            <Field label="Live URL">
              <Input type="url" value={v.liveUrl} onChange={(e) => setV({ ...v, liveUrl: e.target.value })} placeholder="https://" />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Description">
                <Textarea rows={2} value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} />
              </Field>
            </div>
          </div>
          {add.error && <div className="mt-3"><ErrorBox error={add.error} /></div>}
          <div className="mt-4 flex justify-end">
            <Button variant="primary" loading={add.isPending} disabled={!v.name.trim()} onClick={() => add.mutate()}>
              Register
            </Button>
          </div>
        </Card>
      )}
      {q.isLoading && <Loading />}
      {q.data?.products.length === 0 && <Empty title="No products registered" />}
      <div className="grid gap-4 md:grid-cols-2">
        {q.data?.products.map((p) => (
          <Link key={p.id} href={`/products/${p.id}`} className="rounded-xl border border-line bg-panel p-4 hover:border-accent/40">
            <div className="flex items-center justify-between">
              <span className="font-semibold">{p.name}</span>
              {p.environment?.liveCheck && <StatusBadge status={p.environment.liveCheck.ok ? "healthy" : "unhealthy"} />}
            </div>
            <div className="mt-0.5 truncate text-xs text-faint">{p.liveUrl ?? "No live URL"}</div>
            {p.description && <p className="mt-2 line-clamp-2 text-sm text-muted">{p.description}</p>}
            <div className="mt-3 flex flex-wrap gap-2 text-xs">
              {["github", "vercel"].map((k) => {
                const i = p.integrations?.find((x) => x.kind === k);
                return (
                  <span key={k} className="flex items-center gap-1">
                    <span className="text-muted">{k === "github" ? "GitHub" : "Vercel"}</span> {i ? <StatusBadge status={i.status} /> : <span className="text-faint">not connected</span>}
                  </span>
                );
              })}
              {p.environment?.liveCheck && <span className="text-faint">checked {ago(p.environment.liveCheck.retrievedAt)}</span>}
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
