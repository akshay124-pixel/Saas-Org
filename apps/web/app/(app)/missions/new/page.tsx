"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Button, Card, ErrorBox, Field, Input, Notice, PageHeader, Select, Textarea } from "@/components/ui";
import { api, post, productCandidates } from "@/lib/api";
import type { Mission, Product } from "@/lib/types";

function NewMission() {
  const router = useRouter();
  const params = useSearchParams();
  const products = useQuery({ queryKey: ["products"], queryFn: () => api<{ products: Product[] }>("/api/products") });
  const [v, setV] = useState({ title: "", objective: params.get("objective") ?? "", productId: params.get("productId") ?? "auto", budgetUsd: "", priority: "1" });
  const create = useMutation({
    mutationFn: () =>
      post<{ mission: Mission }>("/api/missions", {
        objective: v.objective,
        title: v.title || undefined,
        // "auto": the API links the product the objective concerns, or asks which one.
        productId: v.productId === "auto" ? undefined : v.productId || null,
        budgetUsd: v.budgetUsd ? Number(v.budgetUsd) : null,
        priority: Number(v.priority),
      }),
    onSuccess: (r) => router.push(`/missions/${r.mission.id}`),
  });
  return (
    <div className="max-w-2xl">
      <PageHeader title="New mission" subtitle="Describe the outcome you want. The Chief of Staff plans it into tasks for the right agents." />
      <Card>
        <div className="space-y-4">
          <Field label="Objective" hint="Be specific about the outcome, scope and constraints. Agents treat this as your instruction.">
            <Textarea rows={6} value={v.objective} onChange={(e) => setV({ ...v, objective: e.target.value })} placeholder="e.g. Audit checkout on Start Now for conversion and reliability problems and recommend fixes, with evidence." />
          </Field>
          <Field label="Title (optional)">
            <Input value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} placeholder="Generated from the plan if left blank" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Product">
              <Select value={v.productId} onChange={(e) => setV({ ...v, productId: e.target.value })}>
                <option value="auto">Detect from objective</option>
                <option value="">Organization-wide</option>
                {products.data?.products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Priority">
              <Select value={v.priority} onChange={(e) => setV({ ...v, priority: e.target.value })}>
                <option value="0">Low</option>
                <option value="1">Normal</option>
                <option value="2">High</option>
                <option value="3">Urgent</option>
              </Select>
            </Field>
            <Field label="Budget cap (USD)" hint="Billed API spend only">
              <Input type="number" min={0} value={v.budgetUsd} onChange={(e) => setV({ ...v, budgetUsd: e.target.value })} placeholder="Org budget" />
            </Field>
          </div>
          <Notice>Planning starts immediately (read-only). If the plan needs your approval, execution waits for it under Approvals.</Notice>
          {create.error && <ErrorBox error={create.error} />}
          {productCandidates(create.error).length > 0 && <Notice tone="amber">Choose the product above: {productCandidates(create.error).map((p) => p.name).join(", ")}.</Notice>}
          <div className="flex justify-end">
            <Button variant="primary" loading={create.isPending} disabled={v.objective.trim().length < 10} onClick={() => create.mutate()}>
              Create mission
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

export default function NewMissionPage() {
  return (
    <Suspense>
      <NewMission />
    </Suspense>
  );
}
