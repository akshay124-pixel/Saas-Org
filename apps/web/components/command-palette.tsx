"use client";

import { useQuery } from "@tanstack/react-query";
import { Command } from "cmdk";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { NAV } from "./shell";

interface SearchResult {
  missions: { id: string; title: string; status: string }[];
  agents: { id: string; title: string; name: string }[];
  products: { id: string; name: string }[];
  knowledge: { id: string; title: string; trustLevel: string }[];
}

const item = "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm aria-selected:bg-accent-soft";
const group = "[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:text-faint [&_[cmdk-group-heading]]:uppercase";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    if (!open) setQ("");
  }, [open]);
  const search = useQuery({
    queryKey: ["search", debounced],
    queryFn: () => api<SearchResult>(`/api/search?q=${encodeURIComponent(debounced)}`),
    enabled: open && debounced.length > 0,
  });
  const go = (href: string) => {
    onOpenChange(false);
    router.push(href);
  };
  if (!open) return null;
  const r = search.data;
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/40 p-4 pt-[12vh]" onClick={() => onOpenChange(false)}>
      <Command shouldFilter={false} className="w-full max-w-xl overflow-hidden rounded-xl border border-line bg-panel shadow-2xl" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && onOpenChange(false)}>
        <Command.Input autoFocus value={q} onValueChange={setQ} placeholder="Search missions, agents, products, knowledge — or type a page" className="h-12 w-full border-b border-line bg-transparent px-4 text-sm outline-none" />
        <Command.List className="max-h-[60vh] overflow-auto p-2">
          {debounced.length > 0 && r && !r.missions.length && !r.agents.length && !r.products.length && !r.knowledge.length && <div className="p-3 text-sm text-muted">No matches for “{debounced}”.</div>}
          {q.trim() && (
            <Command.Group heading="Actions" className={group}>
              <Command.Item className={item} onSelect={() => go(`/missions/new?objective=${encodeURIComponent(q.trim())}`)}>
                New mission: “{q.trim()}”
              </Command.Item>
              <Command.Item className={item} onSelect={() => go(`/assistant?ask=${encodeURIComponent(q.trim())}`)}>
                Ask the CEO assistant
              </Command.Item>
            </Command.Group>
          )}
          {r?.missions.length ? (
            <Command.Group heading="Missions" className={group}>
              {r.missions.map((m) => (
                <Command.Item key={m.id} className={item} onSelect={() => go(`/missions/${m.id}`)}>
                  {m.title} <span className="ml-auto text-xs text-faint">{m.status}</span>
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}
          {r?.agents.length ? (
            <Command.Group heading="Agents" className={group}>
              {r.agents.map((a) => (
                <Command.Item key={a.id} className={item} onSelect={() => go(`/agents/${a.id}`)}>
                  {a.title} <span className="ml-auto text-xs text-faint">{a.name}</span>
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}
          {r?.products.length ? (
            <Command.Group heading="Products" className={group}>
              {r.products.map((p) => (
                <Command.Item key={p.id} className={item} onSelect={() => go(`/products/${p.id}`)}>
                  {p.name}
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}
          {r?.knowledge.length ? (
            <Command.Group heading="Company Brain" className={group}>
              {r.knowledge.map((k) => (
                <Command.Item key={k.id} className={item} onSelect={() => go(`/knowledge?doc=${k.id}`)}>
                  {k.title} <span className="ml-auto text-xs text-faint">{k.trustLevel}</span>
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}
          <Command.Group heading="Go to" className={group}>
            {NAV.flatMap((g) => g.items)
              .filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase()))
              .map((i) => (
                <Command.Item key={i.href} className={item} onSelect={() => go(i.href)}>
                  <i.icon className="size-4 text-muted" /> {i.label}
                </Command.Item>
              ))}
          </Command.Group>
        </Command.List>
      </Command>
    </div>
  );
}
