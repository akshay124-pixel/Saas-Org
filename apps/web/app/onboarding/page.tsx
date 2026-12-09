"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Badge, Button, Card, cx, ErrorBox, Field, Input, Loading, Notice, Select, StatusBadge, Textarea } from "@/components/ui";
import { api, errorMessage, patch, post } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type { Agent, Organization, Product, ProviderConfig } from "@/lib/types";

const STEPS = [
  "Organization",
  "Mission & vision",
  "Company goals",
  "AI providers",
  "Autonomy & limits",
  "Budget",
  "Core team",
  "Register product",
  "Verify live site",
  "Connect GitHub",
  "Connect Vercel",
  "Review & launch",
] as const;

const CORE = ["chief-of-staff", "cto", "product-manager", "frontend-engineer", "backend-engineer", "uiux-lead", "qa-lead", "devops-engineer"];
const TIMEZONES = ["Asia/Kolkata", "UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Singapore", "Asia/Dubai", "Australia/Sydney"];

export default function OnboardingPage() {
  const auth = useAuth();
  const router = useRouter();
  const qc = useQueryClient();
  const hasOrg = Boolean(auth.data?.organization);
  const [step, setStep] = useState(1);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!auth.data) return;
    if (auth.data.bootstrapRequired) router.replace("/setup");
    else if (!auth.data.user) router.replace("/login");
    else if (auth.data.organization?.onboardingCompletedAt) router.replace("/");
    else if (auth.data.organization) setStep((s) => Math.max(s, auth.data!.organization!.onboardingStep));
  }, [auth.data, router]);

  const org = useQuery({ queryKey: ["org"], queryFn: () => api<{ organization: Organization }>("/api/org"), enabled: hasOrg });

  async function advance(to = step + 1) {
    setError(null);
    if (hasOrg) await patch("/api/org", { onboardingStep: Math.min(to, 12) });
    await qc.invalidateQueries({ queryKey: ["auth"] });
    setStep(Math.min(to, 12));
    window.scrollTo({ top: 0 });
  }

  if (auth.isLoading || !auth.data?.user) return <Loading label="Loading" />;

  const ctx: StepCtx = { org: org.data?.organization, advance, setError };
  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <div className="mb-8 flex items-center gap-3">
        <img src="/icon.svg" alt="" className="size-9" />
        <div>
          <h1 className="text-xl font-semibold">Set up your AI organization</h1>
          <p className="text-sm text-muted">Twelve steps. Everything here can be changed later in Settings. Nothing runs until you launch it.</p>
        </div>
      </div>
      <div className="grid gap-6 md:grid-cols-[220px_1fr]">
        <ol className="space-y-0.5">
          {STEPS.map((s, i) => {
            const n = i + 1;
            const reachable = hasOrg && n <= (auth.data?.organization?.onboardingStep ?? 1);
            return (
              <li key={s}>
                <button
                  disabled={!reachable}
                  onClick={() => setStep(n)}
                  className={cx("flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm", n === step ? "bg-accent-soft font-medium" : reachable ? "text-muted hover:bg-raised" : "text-faint")}
                >
                  <span className={cx("grid size-5 place-items-center rounded-full text-[10px] font-semibold", n < step ? "bg-accent text-accent-fg" : n === step ? "ring-2 ring-accent" : "ring-1 ring-line")}>{n < step ? <Check className="size-3" /> : n}</span>
                  {s}
                </button>
              </li>
            );
          })}
        </ol>
        <div className="space-y-4">
          {error && <ErrorBox error={error} />}
          {step === 1 && (!hasOrg || org.data) && <StepOrganization {...ctx} />}
          {step === 1 && hasOrg && !org.data && <Loading />}
          {step > 1 && !org.data && <Loading />}
          {step === 2 && org.data && <StepMission {...ctx} />}
          {step === 3 && org.data && <StepGoals {...ctx} />}
          {step === 4 && org.data && <StepProviders {...ctx} />}
          {step === 5 && org.data && <StepAutonomy {...ctx} role={auth.data.user.role} />}
          {step === 6 && org.data && <StepBudget {...ctx} />}
          {step === 7 && org.data && <StepTeam {...ctx} />}
          {step >= 8 && step <= 11 && org.data && <ProductSteps {...ctx} step={step} />}
          {step === 12 && org.data && <StepReview {...ctx} onDone={() => router.replace("/")} />}
        </div>
      </div>
    </div>
  );
}

interface StepCtx {
  org: Organization | undefined;
  advance: (to?: number) => Promise<void>;
  setError: (e: string | null) => void;
}

function StepCard({ title, intro, children, footer }: { title: string; intro: ReactNode; children: ReactNode; footer: ReactNode }) {
  return (
    <Card>
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="mt-1 mb-5 text-sm text-muted">{intro}</p>
      <div className="space-y-4">{children}</div>
      <div className="mt-6 flex flex-wrap justify-end gap-2 border-t border-line pt-4">{footer}</div>
    </Card>
  );
}

function useSave(ctx: StepCtx, fn: () => Promise<unknown>) {
  return useMutation({
    mutationFn: async () => {
      await fn();
      await ctx.advance();
    },
    onError: (e) => ctx.setError(errorMessage(e)),
  });
}

function StepOrganization(ctx: StepCtx) {
  const [name, setName] = useState(ctx.org?.name ?? "Start Now");
  const [tz, setTz] = useState(ctx.org?.timezone ?? "Asia/Kolkata");
  const qc = useQueryClient();
  const save = useSave(ctx, async () => {
    if (ctx.org) await patch("/api/org", { name, timezone: tz });
    else {
      await post("/api/org", { name, timezone: tz });
      await qc.invalidateQueries();
    }
  });
  return (
    <StepCard title="Your organization" intro="This creates your AI organization: departments, default AI provider slots (all disabled until checked), a $25 monthly safety budget and recurring workflows (disabled)." footer={<Button variant="primary" loading={save.isPending} onClick={() => save.mutate()} disabled={!name.trim()}>Continue</Button>}>
      <Field label="Organization name">
        <Input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Time zone" hint="Used for schedules, budgets and daily reports.">
        <Select value={tz} onChange={(e) => setTz(e.target.value)}>
          {TIMEZONES.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </Select>
      </Field>
    </StepCard>
  );
}

function StepMission(ctx: StepCtx) {
  const [mission, setMission] = useState(ctx.org?.mission ?? "");
  const [vision, setVision] = useState(ctx.org?.vision ?? "");
  const save = useSave(ctx, () => patch("/api/org", { mission: mission || null, vision: vision || null }));
  return (
    <StepCard title="Mission & vision" intro="Agents read these as founder-authored context when planning. Write them in your own words." footer={<><Button variant="ghost" onClick={() => ctx.advance()}>Skip</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Continue</Button></>}>
      <Field label="Mission">
        <Textarea rows={3} value={mission} onChange={(e) => setMission(e.target.value)} placeholder="e.g. Help Indian merchants launch and grow online stores without technical skills." />
      </Field>
      <Field label="Vision">
        <Textarea rows={3} value={vision} onChange={(e) => setVision(e.target.value)} />
      </Field>
    </StepCard>
  );
}

function StepGoals(ctx: StepCtx) {
  const [text, setText] = useState((ctx.org?.goals ?? []).join("\n"));
  const goals = text.split("\n").map((g) => g.trim()).filter(Boolean);
  const save = useSave(ctx, () => patch("/api/org", { goals }));
  return (
    <StepCard title="Company goals" intro="One goal per line. Agents prioritise work against these; they are never treated as achieved metrics." footer={<><Button variant="ghost" onClick={() => ctx.advance()}>Skip</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Continue</Button></>}>
      <Textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder={"Reach commercial launch readiness\nOnboard the first 100 merchants\nKeep production stable and secure"} />
      <p className="text-xs text-faint">{goals.length} goal(s)</p>
    </StepCard>
  );
}

function StepProviders(ctx: StepCtx) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["providers"], queryFn: () => api<{ configurations: ProviderConfig[] }>("/api/providers") });
  const check = useMutation({
    onMutate: () => ctx.setError(null),
    mutationFn: (id: string) => post(`/api/providers/${id}/health`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["providers"] }),
    onError: (e) => ctx.setError(errorMessage(e)),
  });
  const toggle = useMutation({
    mutationFn: (p: ProviderConfig) => patch(`/api/providers/${p.id}`, { enabled: !p.enabled }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["providers"] }),
  });
  const usable = q.data?.configurations.some((p) => p.enabled && p.health === "healthy");
  return (
    <StepCard
      title="AI providers"
      intro={<>HQ runs agents through official CLIs authenticated in the worker (subscription first). Run a real health check; enable only providers that pass. Paid API keys can be added later under AI providers and are never used without your authorization.</>}
      footer={<Button variant="primary" onClick={() => ctx.advance()}>{usable ? "Continue" : "Continue without a provider"}</Button>}
    >
      {q.isLoading && <Loading />}
      <div className="divide-y divide-line rounded-lg border border-line">
        {q.data?.configurations.map((p) => (
          <div key={p.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
            <div className="min-w-40 flex-1">
              <div className="text-sm font-medium">{p.label}</div>
              <div className="text-xs text-faint">
                {p.providerKey} · {p.effectiveMode}
                {p.healthDetail && typeof p.healthDetail.authMethod === "string" ? ` · signed in via ${p.healthDetail.authMethod}` : ""}
                {typeof p.healthDetail?.reason === "string" && (" · " + p.healthDetail.reason)}
                {p.healthDetail && typeof p.healthDetail.message === "string" ? ` · ${p.healthDetail.message}` : ""}
              </div>
            </div>
            <StatusBadge status={p.health} />
            {p.providerKey !== "manual" && (
              <Button size="sm" loading={check.isPending && check.variables === p.id} onClick={() => check.mutate(p.id)}>
                Check
              </Button>
            )}
            <Button size="sm" variant={p.enabled ? "secondary" : "primary"} disabled={!p.enabled && p.health !== "healthy" && p.providerKey !== "manual"} onClick={() => toggle.mutate(p)}>
              {p.enabled ? "Disable" : "Enable"}
            </Button>
          </div>
        ))}
      </div>
      {!usable && q.data && <Notice tone="amber">No healthy provider is enabled yet. Missions will wait (status “Blocked: no provider”) until one is. Sign in from the worker with <code className="font-mono">claude</code> or <code className="font-mono">codex login</code>, then check again. “Manual” lets you paste results yourself.</Notice>}
    </StepCard>
  );
}

function StepAutonomy(ctx: StepCtx & { role: string | null }) {
  const s = ctx.org?.settings ?? {};
  const [v, setV] = useState({
    defaultAutonomyLevel: s.defaultAutonomyLevel ?? 2,
    maxTasksPerMission: s.maxTasksPerMission ?? 24,
    maxParallelExecutions: s.maxParallelExecutions ?? 3,
    maxTaskAttempts: s.maxTaskAttempts ?? 3,
    allowPaidApiFallback: s.allowPaidApiFallback ?? false,
  });
  const save = useSave(ctx, () => patch("/api/org", { settings: v }));
  const LEVELS = ["0 — Observe only", "1 — Analyse & recommend", "2 — Plan & create internal artifacts", "3 — Act in sandboxes (branches, tests)", "4 — External actions with approval", "5 — Broad autonomy (production still needs approval)"];
  return (
    <StepCard title="Autonomy & limits" intro="Hard limits enforced by the backend. Production deploys, external messages, payments and destructive actions always require your approval regardless of level." footer={<Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Continue</Button>}>
      <Field label="Default autonomy for new agents">
        <Select value={v.defaultAutonomyLevel} onChange={(e) => setV({ ...v, defaultAutonomyLevel: Number(e.target.value) })}>
          {LEVELS.slice(0, 4).map((l, i) => (
            <option key={i} value={i}>
              {l}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Max tasks per mission">
          <Input type="number" min={1} max={40} value={v.maxTasksPerMission} onChange={(e) => setV({ ...v, maxTasksPerMission: Number(e.target.value) })} />
        </Field>
        <Field label="Parallel executions">
          <Input type="number" min={1} max={16} value={v.maxParallelExecutions} onChange={(e) => setV({ ...v, maxParallelExecutions: Number(e.target.value) })} />
        </Field>
        <Field label="Attempts per task">
          <Input type="number" min={1} max={5} value={v.maxTaskAttempts} onChange={(e) => setV({ ...v, maxTaskAttempts: Number(e.target.value) })} />
        </Field>
      </div>
      <label className="flex items-start gap-3 rounded-lg border border-line p-3">
        <input type="checkbox" className="mt-1" checked={v.allowPaidApiFallback} disabled={ctx.role !== "owner"} onChange={(e) => setV({ ...v, allowPaidApiFallback: e.target.checked })} />
        <span className="text-sm">
          <span className="font-medium">Allow paid API fallback</span>
          <span className="block text-muted">When subscription providers are rate-limited, route work to configured pay-per-use API keys (subject to budgets). Off by default; without it, work pauses until limits reset.</span>
        </span>
      </label>
    </StepCard>
  );
}

function StepBudget(ctx: StepCtx) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["budgets"], queryFn: () => api<{ budgets: { id: string; scope: string; period: string; limitUsd: string; hardStop: boolean }[] }>("/api/budgets") });
  const orgBudget = q.data?.budgets.find((b) => b.scope === "organization" && b.period === "monthly");
  const [limit, setLimit] = useState<string | null>(null);
  const save = useSave(ctx, async () => {
    if (orgBudget && limit !== null) await patch(`/api/budgets/${orgBudget.id}`, { limitUsd: Number(limit) });
    await qc.invalidateQueries({ queryKey: ["budgets"] });
  });
  return (
    <StepCard title="Budget" intro="Caps actual pay-per-use API spend (hard stop). Subscription usage is tracked as list-price equivalent but is not billed and does not count against this cap." footer={<Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Continue</Button>}>
      {q.isLoading ? (
        <Loading />
      ) : (
        <Field label="Monthly organization budget (USD)">
          <Input type="number" min={0} step="1" value={limit ?? orgBudget?.limitUsd ?? "25"} onChange={(e) => setLimit(e.target.value)} />
        </Field>
      )}
    </StepCard>
  );
}

function StepTeam(ctx: StepCtx) {
  const qc = useQueryClient();
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api<{ agents: Agent[] }>("/api/agents") });
  const tpl = useQuery({ queryKey: ["agent-templates"], queryFn: () => api<{ templates: { key: string; name: string; summary: string; departmentKey: string }[] }>("/api/agent-templates") });
  const hired = new Set(agents.data?.agents.map((a) => a.templateKey));
  const hire = useSave(ctx, async () => {
    const missing = CORE.filter((k) => !hired.has(k));
    if (missing.length) await post("/api/agents", { templateKeys: missing });
    await qc.invalidateQueries({ queryKey: ["agents"] });
  });
  return (
    <StepCard title="Core team" intro="Hire the eight core roles. More specialists (growth, support, finance, security…) can be hired any time from Agents. Agents only work on missions you create or approve." footer={<Button variant="primary" loading={hire.isPending} onClick={() => hire.mutate()}>{CORE.every((k) => hired.has(k)) ? "Continue" : "Hire core team & continue"}</Button>}>
      {tpl.isLoading ? (
        <Loading />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          {CORE.map((k) => {
            const t = tpl.data?.templates.find((x) => x.key === k);
            return (
              <div key={k} className="rounded-lg border border-line p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">{t?.name ?? k}</span>
                  {hired.has(k) && <Badge tone="green">Hired</Badge>}
                </div>
                <p className="mt-1 line-clamp-2 text-xs text-muted">{t?.summary}</p>
              </div>
            );
          })}
        </div>
      )}
    </StepCard>
  );
}

function ProductSteps(ctx: StepCtx & { step: number }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["products"], queryFn: () => api<{ products: Product[] }>("/api/products") });
  const product = q.data?.products[0];
  if (q.isLoading) return <Loading />;
  if (ctx.step === 8) return <StepProduct {...ctx} product={product} onSaved={() => qc.invalidateQueries({ queryKey: ["products"] })} />;
  if (!product) return <StepCard title="Register a product first" intro="Go back one step and register your product." footer={<Button onClick={() => ctx.advance(8)}>Back</Button>}>{null}</StepCard>;
  if (ctx.step === 9) return <StepVerify {...ctx} product={product} />;
  if (ctx.step === 10) return <StepGitHub {...ctx} product={product} />;
  return <StepVercel {...ctx} product={product} />;
}

function StepProduct(ctx: StepCtx & { product?: Product; onSaved: () => void }) {
  const [v, setV] = useState({ name: ctx.product?.name ?? "Start Now", liveUrl: ctx.product?.liveUrl ?? "", description: ctx.product?.description ?? "" });
  const save = useSave(ctx, async () => {
    const body = { name: v.name, liveUrl: v.liveUrl || null, description: v.description || null, deploymentProvider: "vercel" };
    if (ctx.product) await patch(`/api/products/${ctx.product.id}`, body);
    else await post("/api/products", body);
    ctx.onSaved();
  });
  return (
    <StepCard title="Register your product" intro="HQ manages the product from the outside: it never modifies your production app. Analysis is read-only until you approve otherwise." footer={<Button variant="primary" loading={save.isPending} onClick={() => save.mutate()} disabled={!v.name.trim()}>Continue</Button>}>
      <Field label="Product name">
        <Input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
      </Field>
      <Field label="Live URL" hint="Production URL, e.g. https://your-app.vercel.app">
        <Input type="url" value={v.liveUrl} onChange={(e) => setV({ ...v, liveUrl: e.target.value })} placeholder="https://" />
      </Field>
      <Field label="Description">
        <Textarea rows={3} value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} placeholder="What the product does and for whom." />
      </Field>
    </StepCard>
  );
}

function StepVerify(ctx: StepCtx & { product: Product }) {
  const qc = useQueryClient();
  const verify = useMutation({
    mutationFn: () => post(`/api/products/${ctx.product.id}/verify-url`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["products"] }),
    onError: (e) => ctx.setError(errorMessage(e)),
  });
  const live = ctx.product.environment?.liveCheck;
  return (
    <StepCard title="Verify the live site" intro="One passive HTTPS GET of the public page (no crawling, no scanning). Records status, response time, detected stack and security headers as evidence." footer={<><Button variant="ghost" onClick={() => ctx.advance()}>Skip</Button><Button variant="primary" onClick={() => ctx.advance()} disabled={!live}>Continue</Button></>}>
      <div className="flex items-center gap-3">
        <code className="flex-1 truncate rounded bg-raised px-2 py-1.5 font-mono text-xs">{ctx.product.liveUrl ?? "No live URL set"}</code>
        <Button onClick={() => verify.mutate()} loading={verify.isPending} disabled={!ctx.product.liveUrl}>
          Run check
        </Button>
      </div>
      {live && (
        <div className="rounded-lg border border-line p-3 text-sm">
          <div className="flex items-center gap-2">
            {live.ok ? <Check className="size-4 text-emerald-600" /> : <CircleAlert className="size-4 text-amber-600" />} HTTP {live.status} in {live.durationMs} ms
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {Object.entries(live.securityHeaders ?? {}).map(([h, ok]) => (
              <Badge key={h} tone={ok ? "green" : "amber"}>
                {h}
              </Badge>
            ))}
          </div>
          {ctx.product.techStack.length > 0 && <div className="mt-2 text-xs text-muted">Detected: {ctx.product.techStack.map((t) => t.name).join(", ")}</div>}
        </div>
      )}
    </StepCard>
  );
}

function StepGitHub(ctx: StepCtx & { product: Product }) {
  const qc = useQueryClient();
  const [repo, setRepo] = useState("");
  const [token, setToken] = useState("");
  const gh = ctx.product.integrations?.find((i) => i.kind === "github");
  const connect = useMutation({
    mutationFn: () => post(`/api/products/${ctx.product.id}/github`, { repository: repo, token: token || undefined }),
    onSuccess: () => {
      setToken("");
      void qc.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (e) => ctx.setError(errorMessage(e)),
  });
  return (
    <StepCard title="Connect GitHub (optional)" intro="Use a fine-grained personal access token with read-only access to the one repository (Contents, Metadata, Pull requests, Actions: read). The token is encrypted at rest and never shown again or given to agents." footer={<><Button variant="ghost" onClick={() => ctx.advance()}>{gh?.status === "connected" ? "Continue" : "Skip for now"}</Button></>}>
      {gh && (
        <div className="flex items-center gap-2 text-sm">
          GitHub: <StatusBadge status={gh.status} /> {gh.lastError && <span className="text-xs text-red-600">{gh.lastError}</span>}
        </div>
      )}
      <Field label="Repository" hint="owner/name or https://github.com/owner/name">
        <Input value={repo} onChange={(e) => setRepo(e.target.value)} />
      </Field>
      <Field label="Access token">
        <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={gh ? "Leave blank to reuse the stored token" : "github_pat_…"} />
      </Field>
      <Button variant="primary" loading={connect.isPending} disabled={!repo || (!token && !gh)} onClick={() => connect.mutate()}>
        Connect & analyse repository
      </Button>
    </StepCard>
  );
}

function StepVercel(ctx: StepCtx & { product: Product }) {
  const qc = useQueryClient();
  const [v, setV] = useState({ project: "", teamId: "", token: "" });
  const vc = ctx.product.integrations?.find((i) => i.kind === "vercel");
  const connect = useMutation({
    mutationFn: () => post(`/api/products/${ctx.product.id}/vercel`, { project: v.project, teamId: v.teamId || null, token: v.token || undefined }),
    onSuccess: () => {
      setV((x) => ({ ...x, token: "" }));
      void qc.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (e) => ctx.setError(errorMessage(e)),
  });
  return (
    <StepCard title="Connect Vercel (optional)" intro="Read-only: HQ lists projects and deployments to report real deployment status. It never deploys, promotes or changes settings. Create a token scoped to the team that owns the project." footer={<Button variant="ghost" onClick={() => ctx.advance()}>{vc?.status === "connected" ? "Continue" : "Skip for now"}</Button>}>
      {vc && (
        <div className="flex items-center gap-2 text-sm">
          Vercel: <StatusBadge status={vc.status} /> {vc.lastError && <span className="text-xs text-red-600">{vc.lastError}</span>}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Project name or ID">
          <Input value={v.project} onChange={(e) => setV({ ...v, project: e.target.value })} />
        </Field>
        <Field label="Team ID (optional)">
          <Input value={v.teamId} onChange={(e) => setV({ ...v, teamId: e.target.value })} />
        </Field>
      </div>
      <Field label="Access token">
        <Input type="password" autoComplete="off" value={v.token} onChange={(e) => setV({ ...v, token: e.target.value })} placeholder={vc ? "Leave blank to reuse the stored token" : ""} />
      </Field>
      <Button variant="primary" loading={connect.isPending} disabled={!v.project || (!v.token && !vc)} onClick={() => connect.mutate()}>
        Connect
      </Button>
    </StepCard>
  );
}

function StepReview(ctx: StepCtx & { onDone: () => void }) {
  const qc = useQueryClient();
  const products = useQuery({ queryKey: ["products"], queryFn: () => api<{ products: Product[] }>("/api/products") });
  const product = products.data?.products[0];
  const detail = useQuery({ queryKey: ["product", product?.id], queryFn: () => api<{ initialMissions: { key: string; title: string }[] }>(`/api/products/${product!.id}`), enabled: Boolean(product) });
  const finish = useMutation({
    mutationFn: () => post("/api/org/onboarding/complete"),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["auth"] });
      ctx.onDone();
    },
    onError: (e) => ctx.setError(errorMessage(e)),
  });
  return (
    <StepCard title="Review & first missions" intro="Your organization is ready. The recommended first missions are listed below — none of them start automatically. Launch them from the product page when you are ready; each produces a plan you approve before execution." footer={<Button variant="primary" loading={finish.isPending} onClick={() => finish.mutate()}>Open HQ</Button>}>
      {product ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {detail.data?.initialMissions.map((m) => (
            <li key={m.key} className="flex items-center gap-3 px-3 py-2 text-sm">
              <Badge>{m.key}</Badge> {m.title}
              <span className="ml-auto text-xs text-faint">not started</span>
            </li>
          ))}
        </ul>
      ) : (
        <Notice>No product registered — you can add one later from Products.</Notice>
      )}
    </StepCard>
  );
}
