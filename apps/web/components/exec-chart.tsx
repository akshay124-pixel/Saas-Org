"use client";

import { useMemo, useState } from "react";

/**
 * Stacked bars: succeeded (accent) vs failed (critical red) agent executions per day.
 * Palette validated with the dataviz validator in light and dark (CVD ΔE ≥ 25).
 * Identity is never color-alone: legend + tooltip + table view.
 */
const SUCCESS = "var(--accent)";
const FAIL = "#dc3c3d";

export function ExecChart({ data, days = 14 }: { data: { day: string; succeeded: number; failed: number }[]; days?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const series = useMemo(() => {
    const out: { day: string; succeeded: number; failed: number }[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      const row = data.find((r) => r.day === d);
      out.push({ day: d, succeeded: row?.succeeded ?? 0, failed: row?.failed ?? 0 });
    }
    return out;
  }, [data, days]);
  const max = Math.max(1, ...series.map((s) => s.succeeded + s.failed));
  const H = 120;
  const fmt = (d: string) => new Date(d + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const total = series.reduce((a, s) => a + s.succeeded + s.failed, 0);

  return (
    <div>
      <div className="mb-3 flex items-center gap-4 text-xs text-muted">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: SUCCESS }} /> Succeeded
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm" style={{ background: FAIL }} /> Failed / timed out
        </span>
        <button className="ml-auto text-accent hover:underline" onClick={() => setTable((t) => !t)}>
          {table ? "Chart view" : "Table view"}
        </button>
      </div>
      {total === 0 && !table ? (
        <div className="grid h-[120px] place-items-center rounded-lg border border-dashed border-line text-sm text-muted">No agent executions in the last {days} days.</div>
      ) : table ? (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1 font-medium">Day</th>
              <th className="py-1 text-right font-medium">Succeeded</th>
              <th className="py-1 text-right font-medium">Failed</th>
            </tr>
          </thead>
          <tbody>
            {series.map((s) => (
              <tr key={s.day} className="border-t border-line">
                <td className="py-1">{fmt(s.day)}</td>
                <td className="py-1 text-right tabular-nums">{s.succeeded}</td>
                <td className="py-1 text-right tabular-nums">{s.failed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="relative">
          <div className="pointer-events-none absolute inset-x-0 top-0 border-t border-line" />
          <div className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-line/60" />
          <div className="absolute -top-2 right-0 text-[10px] text-faint tabular-nums">{max}</div>
          <div className="flex items-end gap-1 border-b border-line" style={{ height: H }} role="img" aria-label={`Agent executions per day over the last ${days} days`}>
            {series.map((s, i) => {
              const sh = (s.succeeded / max) * H;
              const fh = (s.failed / max) * H;
              const gap = sh > 0 && fh > 0 ? 2 : 0;
              return (
                <div key={s.day} className="relative flex h-full flex-1 flex-col justify-end" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                  {/* Hit target spans the full column height, wider than the mark. */}
                  <div className="mx-auto flex w-full max-w-5 flex-col justify-end" style={{ opacity: hover === null || hover === i ? 1 : 0.45 }}>
                    {fh > 0 && <div style={{ height: fh, background: FAIL, borderRadius: "4px 4px 0 0", marginBottom: gap }} />}
                    {sh > 0 && <div style={{ height: sh, background: SUCCESS, borderRadius: fh > 0 ? 0 : "4px 4px 0 0" }} />}
                  </div>
                  {hover === i && (
                    <div className={`absolute bottom-full z-10 mb-2 w-max rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs shadow-lg ${i > series.length / 2 ? "right-0" : "left-0"}`}>
                      <div className="font-medium">{fmt(s.day)}</div>
                      <div className="text-muted">
                        {s.succeeded} succeeded · {s.failed} failed
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-faint">
            <span>{fmt(series[0]!.day)}</span>
            <span>Today</span>
          </div>
        </div>
      )}
    </div>
  );
}
