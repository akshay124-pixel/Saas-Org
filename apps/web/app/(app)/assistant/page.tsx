"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Send, Target } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { Markdown } from "@/components/markdown";
import { Button, Card, cx, ErrorBox, Loading, Notice, PageHeader, Textarea } from "@/components/ui";
import { api, post, productCandidates } from "@/lib/api";
import { ago } from "@/lib/format";
import type { Mission } from "@/lib/types";

interface Conv {
  conversationId: string;
  messages: { id: string; senderType: string; body: string; createdAt: string; proposal: { title?: string; objective?: string } | null }[];
  pending: boolean;
  lastError: { message?: string } | null;
}

const SUGGESTIONS = ["What is the organization working on right now?", "What needs my decision today?", "Which agents failed recently and why?", "Plan a security review of Start Now"];

function Assistant() {
  const qc = useQueryClient();
  const router = useRouter();
  const params = useSearchParams();
  const [text, setText] = useState(params.get("ask") ?? "");
  const end = useRef<HTMLDivElement>(null);
  const q = useQuery({ queryKey: ["assistant"], queryFn: () => api<Conv>("/api/assistant"), refetchInterval: (query) => (query.state.data?.pending ? 2500 : false) });
  const ask = useMutation({
    mutationFn: (message: string) => post("/api/assistant", { message }),
    onSuccess: () => {
      setText("");
      void qc.invalidateQueries({ queryKey: ["assistant"] });
    },
  });
  const launch = useMutation({
    // productId omitted: the API links the registered product the objective concerns, or asks.
    mutationFn: (p: { title?: string; objective?: string; productId?: string }) => post<{ mission: Mission }>("/api/missions", { title: p.title, objective: p.objective, productId: p.productId }),
    onSuccess: (r) => router.push(`/missions/${r.mission.id}`),
  });
  // Block body is required: modern browsers return a Promise from scrollIntoView, and an
  // expression body would hand it to React as the effect cleanup, which throws on unmount.
  useEffect(() => {
    end.current?.scrollIntoView({ behavior: "smooth" });
  }, [q.data?.messages.length, q.data?.pending]);

  if (q.isLoading) return <Loading />;
  const d = q.data;
  return (
    <div className="mx-auto flex max-w-3xl flex-col" style={{ minHeight: "calc(100dvh - 8rem)" }}>
      <PageHeader title="CEO Assistant" subtitle="Your Chief of Staff. Answers from live organization data; proposes missions but never starts work without your click." />
      {q.error && <ErrorBox error={q.error} />}
      <div className="flex-1 space-y-4">
        {d?.messages.length === 0 && (
          <Card>
            <p className="mb-3 text-sm text-muted">Try asking:</p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} onClick={() => setText(s)} className="rounded-full border border-line px-3 py-1 text-sm hover:border-accent/50">
                  {s}
                </button>
              ))}
            </div>
          </Card>
        )}
        {d?.messages.map((m) => (
          <div key={m.id} className={cx("flex", m.senderType === "user" ? "justify-end" : "justify-start")}>
            <div className={cx("max-w-[85%] rounded-2xl px-4 py-2.5", m.senderType === "user" ? "bg-accent text-accent-fg" : "border border-line bg-panel")}>
              {m.senderType === "user" ? <p className="text-sm whitespace-pre-wrap">{m.body}</p> : <Markdown>{m.body}</Markdown>}
              {m.proposal?.objective && (
                <div className="mt-3 rounded-lg border border-line bg-raised p-3">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted">
                    <Target className="size-3.5" /> Proposed mission
                  </div>
                  <div className="mt-1 text-sm font-medium">{m.proposal.title}</div>
                  <p className="mt-1 line-clamp-4 text-xs text-muted">{m.proposal.objective}</p>
                  <Button size="sm" variant="primary" className="mt-2" loading={launch.isPending} onClick={() => launch.mutate(m.proposal!)}>
                    Create this mission
                  </Button>
                </div>
              )}
              <div className={cx("mt-1 text-[10px]", m.senderType === "user" ? "text-accent-fg/70" : "text-faint")}>{ago(m.createdAt)}</div>
            </div>
          </div>
        ))}
        {d?.pending && (
          <div className="flex items-center gap-2 text-sm text-muted">
            <Loader2 className="size-4 animate-spin" /> Chief of Staff is thinking…
          </div>
        )}
        {d?.lastError && !d.pending && <Notice tone="amber">Last reply failed: {d.lastError.message ?? "unknown error"}</Notice>}
        {ask.error && <ErrorBox error={ask.error} />}
        {launch.error && <ErrorBox error={launch.error} />}
        {productCandidates(launch.error).length > 0 && launch.variables && (
          <div className="flex flex-wrap gap-2">
            {productCandidates(launch.error).map((p) => (
              <Button key={p.id} size="sm" onClick={() => launch.mutate({ ...launch.variables!, productId: p.id })}>Launch for {p.name}</Button>
            ))}
          </div>
        )}
        <div ref={end} />
      </div>
      <div className="sticky bottom-0 mt-4 bg-bg pt-2 pb-2">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) ask.mutate(text.trim());
          }}
        >
          <Textarea
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (text.trim()) ask.mutate(text.trim());
              }
            }}
            placeholder="Ask about the organization or describe something you want done…"
          />
          <Button type="submit" variant="primary" disabled={!text.trim() || d?.pending} loading={ask.isPending} aria-label="Send">
            <Send className="size-4" />
          </Button>
        </form>
      </div>
    </div>
  );
}

export default function AssistantPage() {
  return (
    <Suspense>
      <Assistant />
    </Suspense>
  );
}
