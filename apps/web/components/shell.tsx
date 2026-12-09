"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  BadgeCheck,
  Bell,
  BookOpen,
  Bot,
  Boxes,
  CalendarClock,
  CircleDollarSign,
  Cpu,
  LayoutDashboard,
  Lightbulb,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Network,
  OctagonX,
  ScrollText,
  Search,
  Settings,
  ShieldAlert,
  Sun,
  Target,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api, post } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { ago } from "@/lib/format";
import { CommandPalette } from "./command-palette";
import { RealtimeBridge, toggleTheme } from "./providers";
import { Button, cx, Loading } from "./ui";

export const NAV: { group: string; items: { href: string; label: string; icon: LucideIcon }[] }[] = [
  {
    group: "Command",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutDashboard },
      { href: "/assistant", label: "CEO Assistant", icon: MessageSquare },
      { href: "/approvals", label: "Approvals", icon: BadgeCheck },
      { href: "/activity", label: "Live activity", icon: Activity },
    ],
  },
  {
    group: "Work",
    items: [
      { href: "/missions", label: "Missions", icon: Target },
      { href: "/recommendations", label: "Recommendations", icon: Lightbulb },
      { href: "/schedules", label: "Schedules", icon: CalendarClock },
    ],
  },
  {
    group: "Organization",
    items: [
      { href: "/agents", label: "Agents", icon: Bot },
      { href: "/org-chart", label: "Org chart", icon: Network },
    ],
  },
  {
    group: "Products",
    items: [
      { href: "/products", label: "Products", icon: Boxes },
      { href: "/knowledge", label: "Company Brain", icon: BookOpen },
      { href: "/security", label: "Security", icon: ShieldAlert },
    ],
  },
  {
    group: "Operations",
    items: [
      { href: "/providers", label: "AI providers", icon: Cpu },
      { href: "/usage", label: "Usage & budgets", icon: CircleDollarSign },
      { href: "/audit", label: "Audit log", icon: ScrollText },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

function NavLinks({ onNavigate, pending }: { onNavigate?: () => void; pending: number }) {
  const path = usePathname();
  return (
    <nav className="space-y-5">
      {NAV.map((g) => (
        <div key={g.group}>
          <div className="mb-1 px-2 text-[11px] font-medium tracking-wide text-faint uppercase">{g.group}</div>
          {g.items.map((it) => {
            const active = it.href === "/" ? path === "/" : path.startsWith(it.href);
            return (
              <Link
                key={it.href}
                href={it.href}
                onClick={onNavigate}
                className={cx("flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm transition", active ? "bg-accent-soft font-medium text-fg" : "text-muted hover:bg-raised hover:text-fg")}
              >
                <it.icon className={cx("size-4", active && "text-accent")} />
                <span className="flex-1">{it.label}</span>
                {it.href === "/approvals" && pending > 0 && <span className="rounded-full bg-violet-600 px-1.5 text-[10px] font-semibold text-white">{pending}</span>}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

interface Notification {
  id: string;
  title: string;
  body: string | null;
  link: string | null;
  severity: string;
  readAt: string | null;
  createdAt: string;
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["notifications"], queryFn: () => api<{ notifications: Notification[]; unread: number }>("/api/notifications") });
  const read = useMutation({ mutationFn: () => post("/api/notifications/read", {}), onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications"] }) });
  return (
    <div className="relative">
      <Button variant="ghost" size="sm" aria-label="Notifications" onClick={() => setOpen((o) => !o)} className="relative h-8 w-8 px-0">
        <Bell className="size-4" />
        {(q.data?.unread ?? 0) > 0 && <span className="absolute top-1 right-1 size-2 rounded-full bg-red-500" />}
      </Button>
      {open && (
        <div className="absolute right-0 z-50 mt-2 w-80 rounded-xl border border-line bg-panel shadow-xl">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            <button className="text-xs text-accent" onClick={() => read.mutate()}>
              Mark all read
            </button>
          </div>
          <div className="max-h-96 overflow-auto">
            {!q.data?.notifications.length && <p className="p-4 text-sm text-muted">Nothing yet.</p>}
            {q.data?.notifications.map((n) => (
              <Link key={n.id} href={n.link ?? "#"} onClick={() => setOpen(false)} className={cx("block border-b border-line px-3 py-2 last:border-0 hover:bg-raised", !n.readAt && "bg-accent-soft/40")}>
                <div className="text-sm font-medium">{n.title}</div>
                {n.body && <div className="line-clamp-2 text-xs text-muted">{n.body}</div>}
                <div className="mt-0.5 text-[11px] text-faint">{ago(n.createdAt)}</div>
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const router = useRouter();
  const qc = useQueryClient();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const approvals = useQuery({ queryKey: ["approvals", "pending"], queryFn: () => api<{ approvals: unknown[] }>("/api/approvals?status=pending"), enabled: Boolean(auth.data?.organization) });

  useEffect(() => {
    if (!auth.data) return;
    if (auth.data.bootstrapRequired) router.replace("/setup");
    else if (!auth.data.user) router.replace("/login");
    else if (!auth.data.organization || !auth.data.organization.onboardingCompletedAt) router.replace("/onboarding");
  }, [auth.data, router]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    if ("serviceWorker" in navigator && location.protocol === "https:") void navigator.serviceWorker.register("/sw.js");
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const logout = useMutation({
    mutationFn: () => post("/api/auth/logout"),
    onSettled: () => {
      qc.clear();
      router.replace("/login");
    },
  });

  if (auth.isLoading || !auth.data?.user || !auth.data.organization?.onboardingCompletedAt) {
    return (
      <div className="grid min-h-dvh place-items-center">
        <Loading label="Loading HQ" />
      </div>
    );
  }
  const org = auth.data.organization;
  const pending = approvals.data?.approvals.length ?? 0;

  return (
    <div className="flex min-h-dvh">
      <RealtimeBridge />
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-line bg-panel px-3 py-4 lg:flex">
        <Link href="/" className="mb-6 flex items-center gap-2 px-2">
          <img src="/icon.svg" alt="" className="size-7" />
          <div className="leading-tight">
            <div className="text-sm font-semibold">{org.name}</div>
            <div className="text-[11px] text-faint">Start Now HQ</div>
          </div>
        </Link>
        <div className="flex-1 overflow-y-auto">
          <NavLinks pending={pending} />
        </div>
        <div className="mt-4 border-t border-line pt-3">
          <div className="px-2 text-xs text-muted">{auth.data.user.name}</div>
          <div className="px-2 text-[11px] text-faint">{auth.data.user.role}</div>
        </div>
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <div className="absolute inset-y-0 left-0 w-72 overflow-y-auto bg-panel p-4">
            <div className="mb-4 flex items-center justify-between">
              <span className="font-semibold">{org.name}</span>
              <Button variant="ghost" size="sm" onClick={() => setMobileOpen(false)} aria-label="Close menu">
                <X className="size-4" />
              </Button>
            </div>
            <NavLinks pending={pending} onNavigate={() => setMobileOpen(false)} />
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {org.killSwitchEngaged && (
          <div className="flex items-center justify-center gap-2 bg-red-600 px-4 py-1.5 text-sm font-medium text-white">
            <OctagonX className="size-4" /> Emergency stop is engaged — no agent work will run.
            <Link href="/settings" className="underline">
              Manage
            </Link>
          </div>
        )}
        <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-line bg-bg/80 px-4 backdrop-blur">
          <Button variant="ghost" size="sm" className="lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu">
            <Menu className="size-4" />
          </Button>
          <button onClick={() => setPaletteOpen(true)} className="flex h-8 min-w-0 max-w-sm flex-1 items-center gap-2 rounded-md border border-line bg-panel px-3 text-sm text-faint hover:border-accent/40" aria-label="Search">
            <Search className="size-3.5 shrink-0" />
            <span className="flex-1 truncate text-left">Search<span className="hidden sm:inline"> or jump to…</span></span>
            <kbd className="hidden rounded border border-line px-1 font-mono text-[10px] sm:inline">Ctrl K</kbd>
          </button>
          <div className="flex-1" />
          {pending > 0 && (
            <Link href="/approvals" className="hidden items-center gap-1.5 rounded-md bg-violet-600 px-2.5 py-1 text-xs font-medium text-white sm:flex">
              <BadgeCheck className="size-3.5" /> {pending} awaiting you
            </Link>
          )}
          <Notifications />
          <Button variant="ghost" size="sm" className="h-8 w-8 px-0" onClick={toggleTheme} aria-label="Toggle theme">
            <Sun className="hidden size-4 dark:block" />
            <Moon className="size-4 dark:hidden" />
          </Button>
          <Button variant="ghost" size="sm" className="h-8 w-8 px-0" onClick={() => logout.mutate()} aria-label="Sign out">
            <LogOut className="size-4" />
          </Button>
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">{children}</main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
