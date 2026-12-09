"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { errorMessage, post, setCsrf } from "@/lib/api";
import { Button, ErrorBox, Field, Input } from "./ui";

export function AuthForm({ mode, tokenRequired = false }: { mode: "login" | "setup"; tokenRequired?: boolean }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: "", email: "", password: "", bootstrapToken: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ csrfToken: string }>(mode === "login" ? "/api/auth/login" : "/api/auth/register", mode === "login" ? { email: form.email, password: form.password } : form);
      setCsrf(r.csrfToken);
      await qc.invalidateQueries({ queryKey: ["auth"] });
      router.replace(mode === "login" ? "/" : "/onboarding");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh place-items-center px-4">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-2xl border border-line bg-panel p-6 shadow-sm">
        <div className="flex items-center gap-2.5">
          <img src="/icon.svg" alt="" className="size-9" />
          <div>
            <h1 className="text-lg font-semibold">{mode === "login" ? "Sign in to HQ" : "Create the founder account"}</h1>
            <p className="text-xs text-muted">{mode === "login" ? "Start Now HQ" : "This first account becomes the organization owner. Registration closes afterwards."}</p>
          </div>
        </div>
        {mode === "setup" && (
          <Field label="Your name">
            <Input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoComplete="name" />
          </Field>
        )}
        {mode === "setup" && tokenRequired && (
          <Field label="Founder setup token" hint="Use HQ_BOOTSTRAP_TOKEN from your VPS.">
            <Input required type="password" autoComplete="off" value={form.bootstrapToken}
              onChange={(e) => setForm({ ...form, bootstrapToken: e.target.value })} />
          </Field>
        )}
        <Field label="Email">
          <Input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" />
        </Field>
        <Field label="Password" hint={mode === "setup" ? "At least 12 characters." : undefined}>
          <Input required type="password" minLength={mode === "setup" ? 12 : 1} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete={mode === "login" ? "current-password" : "new-password"} />
        </Field>
        {error && <ErrorBox error={error} />}
        <Button type="submit" variant="primary" loading={busy} className="w-full">
          {mode === "login" ? "Sign in" : "Create account"}
        </Button>
      </form>
    </div>
  );
}
