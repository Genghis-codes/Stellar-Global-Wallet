"use client";

import { useState } from "react";
import type { MonthBucket } from "@/lib/analytics/spending";
import { formatAmount, formatCompact } from "@/lib/format";

export interface MonthlyFlowChartProps {
  months: MonthBucket[];
  /** Asset code for labels (e.g. "XLM"). */
  unit: string;
}

const HEIGHT = 200;
const PAD_TOP = 12;
const PAD_BOTTOM = 24;
const PAD_LEFT = 44;
const SERIES = [
  { key: "sent", label: "Sent", className: "fill-chart-1", swatch: "bg-chart-1" },
  { key: "received", label: "Received", className: "fill-chart-2", swatch: "bg-chart-2" },
] as const;

export function monthLabel(month: string, style: "short" | "long" = "short"): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-US", {
    month: style === "short" ? "short" : "long",
    year: style === "long" ? "numeric" : undefined,
    timeZone: "UTC",
  });
}

/** A bar anchored to the baseline with its top corners rounded (radius ≤ 4px). */
export function barPath(x: number, baseline: number, width: number, height: number): string {
  const r = Math.min(4, width / 2, height);
  return [
    `M${x},${baseline}`,
    `V${baseline - height + r}`,
    `Q${x},${baseline - height} ${x + r},${baseline - height}`,
    `H${x + width - r}`,
    `Q${x + width},${baseline - height} ${x + width},${baseline - height + r}`,
    `V${baseline}`,
    "Z",
  ].join(" ");
}

/** Round the axis maximum up to 1, 2 or 5 × 10^n so ticks land on readable values. */
export function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(value));
  const f = value / exp;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
}

/**
 * Grouped bars of sent vs received per month (one axis, one unit). Hovering
 * or focusing a month shows its exact values; a table view carries the same
 * numbers for screen readers and anyone who prefers text.
 */
export function MonthlyFlowChart({ months, unit }: MonthlyFlowChartProps) {
  const [active, setActive] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);
  const max = niceMax(Math.max(0, ...months.flatMap((m) => [Number(m.sent), Number(m.received)])));
  const width = Math.max(320, months.length * 44 + PAD_LEFT);
  const plotH = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const slot = (width - PAD_LEFT) / Math.max(1, months.length);
  const barW = Math.max(4, Math.min(16, slot / 2 - 4));
  const y = (v: number) => PAD_TOP + plotH - (v / max) * plotH;
  const ticks = [0, max / 2, max];
  const activeMonth = active !== null ? months[active] : undefined;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-4 text-sm text-fg-muted">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className={`h-2.5 w-2.5 rounded-sm ${s.swatch}`} aria-hidden />
            {s.label}
          </span>
        ))}
        <button type="button" className="ml-auto text-sm text-primary hover:underline" onClick={() => setShowTable((v) => !v)}>
          {showTable ? "Show chart" : "Show table"}
        </button>
      </div>

      {showTable ? (
        <table className="w-full text-sm">
          <caption className="sr-only">Sent and received per month ({unit})</caption>
          <thead>
            <tr className="text-left text-fg-muted">
              <th className="py-1 font-medium">Month</th>
              <th className="py-1 text-right font-medium">Sent</th>
              <th className="py-1 text-right font-medium">Received</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {months.map((m) => (
              <tr key={m.month} className="border-t border-border">
                <td className="py-1">{monthLabel(m.month, "long")}</td>
                <td className="py-1 text-right">{formatAmount(m.sent)}</td>
                <td className="py-1 text-right">{formatAmount(m.received)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="relative overflow-x-auto">
          <svg
            role="img"
            aria-label={`Sent and received ${unit} per month`}
            viewBox={`0 0 ${width} ${HEIGHT}`}
            className="h-52 min-w-full"
            style={{ width }}
            onMouseLeave={() => setActive(null)}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD_LEFT} x2={width} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
                <text x={PAD_LEFT - 6} y={y(t) + 4} textAnchor="end" className="fill-fg-muted text-[10px]">
                  {formatCompact(t)}
                </text>
              </g>
            ))}
            {months.map((m, i) => {
              const cx = PAD_LEFT + slot * i + slot / 2;
              return (
                <g
                  key={m.month}
                  tabIndex={0}
                  role="button"
                  aria-label={`${monthLabel(m.month, "long")}: sent ${formatAmount(m.sent)}, received ${formatAmount(m.received)} ${unit}`}
                  onMouseEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                  className="outline-none"
                >
                  {/* Hit target larger than the bars. */}
                  <rect x={cx - slot / 2} y={PAD_TOP} width={slot} height={plotH} className={active === i ? "fill-surface-muted" : "fill-transparent"} />
                  {SERIES.map((s, j) => {
                    const v = Number(m[s.key]);
                    const h = Math.max(0, (v / max) * plotH);
                    const x = j === 0 ? cx - barW - 1 : cx + 1;
                    return h > 0 ? (
                      <path
                        key={s.key}
                        className={s.className}
                        d={barPath(x, y(0), barW, h)}
                      />
                    ) : null;
                  })}
                  <text x={cx} y={HEIGHT - 6} textAnchor="middle" className="fill-fg-muted text-[10px]">
                    {monthLabel(m.month)}
                  </text>
                </g>
              );
            })}
          </svg>
          {activeMonth && (
            <div
              role="status"
              className="pointer-events-none absolute top-0 rounded-lg border border-border bg-surface px-3 py-2 text-xs shadow-md"
              style={{ left: Math.min(PAD_LEFT + slot * active! + slot, width - 160) }}
            >
              <p className="font-medium text-fg">{monthLabel(activeMonth.month, "long")}</p>
              <p className="text-fg-muted">
                Sent <span className="tabular-nums text-fg">{formatAmount(activeMonth.sent)}</span> {unit}
              </p>
              <p className="text-fg-muted">
                Received <span className="tabular-nums text-fg">{formatAmount(activeMonth.received)}</span> {unit}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
