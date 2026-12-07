"use client";

/**
 * The POS tab's charts (2026-12-07), drawn in plain HTML so the desk needs no chart library.
 *
 * One series each, so one colour (`--chart-1`, validated against the card surface) and no legend: the
 * card's title names what is plotted. Thin marks (columns and bars at most 24px, 4px rounded at the
 * data end, square at the baseline, a 2px gap between neighbours), a hairline grid, the highest value
 * labelled, every mark's exact figure on hover and on keyboard focus. The figures are the server's: a
 * mark's length is only drawn from them, and its text is the server's own string.
 */
import { useState } from "react";

export type ChartPoint = {
  key: string;
  /** Under the column ("5 Dec", "14:00"). */
  xLabel: string;
  /** The tooltip's heading ("Sat 5 Dec 2026"). */
  label: string;
  /** The length of the mark, read off the server's figure. */
  value: number;
  /** The server's figure in words ("Nu.12,345.00"). */
  valueText: string;
  /** The second line of the tooltip ("23 bills"). */
  detail?: string;
};

/** Round steps for the value axis: 0, 2K, 4K … never more than five lines. */
function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => max / s <= 4) ?? 10 * mag;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(v);
  return out;
}

/** Axis words: in full under 10,000, compact above (10K, 1.2M). */
function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(n % 1_000 ? 1 : 0)}K`;
  return n.toLocaleString("en-US");
}

/** Columns over time: sales by hour, by day or by month. */
export function ColumnChart({ points, label, height = 220 }: { points: ChartPoint[]; label: string; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(0, ...points.map((p) => p.value));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const peak = max > 0 ? points.findIndex((p) => p.value === max) : -1;
  // At most about 12 labels under the columns, so they never collide.
  const every = Math.max(1, Math.ceil(points.length / 12));
  return (
    <figure className="pos-chart" aria-label={label} data-column-chart>
      <div className="pc-area">
        <div className="pc-ticks" style={{ height }}>
          {ticks.map((t) => (
            <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>
              {compact(t)}
            </span>
          ))}
        </div>
        <div className="pc-main">
          <div className="pc-plot" style={{ height }}>
            {ticks.map((t) => (
              <i key={t} className="pc-gl" style={{ bottom: `${(t / top) * 100}%` }} />
            ))}
            <div className="pc-cols">
              {points.map((p, i) => {
                const h = (p.value / top) * 100;
                const side = i < points.length / 3 ? "left" : i > (points.length * 2) / 3 ? "right" : "mid";
                return (
                  <div
                    key={p.key}
                    className={`pc-col${hover === i ? " on" : ""}`}
                    tabIndex={0}
                    role="img"
                    aria-label={`${p.label}: ${p.valueText}${p.detail ? `, ${p.detail}` : ""}`}
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover((v) => (v === i ? null : v))}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover((v) => (v === i ? null : v))}
                  >
                    {p.value > 0 ? <span className="pc-bar" style={{ height: `${h}%` }} /> : null}
                    {i === peak && hover == null ? (
                      <span className="pc-cap" style={{ bottom: `calc(${h}% + 4px)` }}>
                        {p.valueText}
                      </span>
                    ) : null}
                    {hover === i ? (
                      <span className={`pc-tip ${side}`} style={{ bottom: `calc(${h}% + 8px)` }}>
                        <b>{p.valueText}</b>
                        <span>{p.label}</span>
                        {p.detail ? <span>{p.detail}</span> : null}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="pc-x">
            {points.map((p, i) => (
              <span key={p.key}>{i % every === 0 ? p.xLabel : ""}</span>
            ))}
          </div>
        </div>
      </div>
    </figure>
  );
}

export type BarRow = { key: string; name: string; sub?: string | null; value: number; valueText: string; title?: string };

/** Ranked bars, longest first, each with its figure at the tip. */
export function BarList({ rows, label }: { rows: BarRow[]; label: string }) {
  const max = Math.max(0, ...rows.map((r) => r.value)) || 1;
  return (
    <div className="pos-bars" role="list" aria-label={label} data-bar-list>
      {rows.map((r) => (
        <div key={r.key} className="pb-row" role="listitem" title={r.title} tabIndex={0} aria-label={`${r.name}: ${r.valueText}${r.title ? ` (${r.title})` : ""}`}>
          <span className="pb-name">
            {r.name}
            {r.sub ? <small>{r.sub}</small> : null}
          </span>
          <span className="pb-track">
            {r.value > 0 ? <span className="pb-bar" style={{ width: `${(r.value / max) * 58}%` }} /> : null}
            <span className="pb-val">{r.valueText}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
