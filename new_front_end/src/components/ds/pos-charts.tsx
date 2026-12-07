"use client";

/**
 * The POS tab's charts (2026-12-07), drawn in plain HTML so the desk needs no chart library.
 *
 * Colour carries a meaning, as on a trading screen (operator: "you know how okx, or trading sites show
 * charts with meaningful colors, show like that"):
 *  - a column is green when it went up on the one before it, red when it went down, grey when it held;
 *    the column's height says the same, the legend names it, and the tooltip says it in words with ▲/▼;
 *  - a change is ▲/▼ with its figure, green when the move is good for the hotel and red when it is not
 *    (more sales is good, more voided bills is not), so colour is never the only cue;
 *  - each way of paying keeps one colour wherever it appears, in a fixed order (the validated chart
 *    palette's first five slots, adjacent in that order), with its name, figure and share beside it.
 * Thin marks (at most 24px, 4px rounded at the data end, square at the baseline, 2px apart), a hairline
 * grid, the highest value labelled, every mark's figure on hover and on keyboard focus. Every figure is
 * the server's: a mark's length is drawn from it and its words are the server's own string.
 */
import { useState } from "react";
import type { PosChange, PosDirection } from "@/lib/api/pos";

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
  /** Which way it went on the column before, and that in words ("▲ Nu.1,200.00 (12.4%) on the day before"). */
  dir?: PosDirection;
  changeText?: string;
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

const DIR_CLASS: Record<PosDirection, string> = { UP: "up", DOWN: "down", SAME: "same" };

/** Columns over time: sales by hour, by day or by month, each coloured by its move on the one before. */
export function ColumnChart({ points, label, before, height = 240 }: { points: ChartPoint[]; label: string; before: string; height?: number }) {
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
                const tone = DIR_CLASS[p.dir ?? "SAME"];
                return (
                  <div
                    key={p.key}
                    className={`pc-col ${tone}${hover === i ? " on" : ""}`}
                    tabIndex={0}
                    role="img"
                    data-dir={p.dir}
                    aria-label={`${p.label}: ${p.valueText}${p.detail ? `, ${p.detail}` : ""}${p.changeText ? `, ${p.changeText}` : ""}`}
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
                        {p.changeText ? <span className={`pc-move ${tone}`}>{p.changeText}</span> : null}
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
      <figcaption className="pc-legend">
        <span>
          <i className="sw up" aria-hidden /> ▲ Up on the {before}
        </span>
        <span>
          <i className="sw down" aria-hidden /> ▼ Down on the {before}
        </span>
        <span>
          <i className="sw same" aria-hidden /> No change
        </span>
      </figcaption>
    </figure>
  );
}

/**
 * A move against the period before: "▲ 12.4%", green when it is good for the hotel and red when it is
 * not. `upIsGood` false for what the hotel wants less of (discounts, voids, credit left unpaid).
 */
export function ChangeMark({
  change,
  upIsGood = true,
  money,
  title,
  size = "sm",
  show = "pct",
}: {
  change: PosChange;
  /** "pct": the share moved (the figure when there was nothing before); "diff": the figure itself. */
  show?: "pct" | "diff";
  upIsGood?: boolean;
  /** Writes the server's unsigned difference ("Nu.4,990.00"); without it the count is printed. */
  money?: (v: string) => string;
  title?: string;
  size?: "sm" | "lg";
}) {
  const diffText = money ? money(change.diff) : Number(change.diff).toLocaleString("en-US");
  if (change.dir === "SAME") {
    return (
      <span className={`pos-move same ${size}`} title={title} data-move="SAME">
        No change
      </span>
    );
  }
  const good = (change.dir === "UP") === upIsGood;
  const arrow = change.dir === "UP" ? "▲" : "▼";
  return (
    <span className={`pos-move ${good ? "good" : "bad"} ${size}`} title={title} data-move={change.dir}>
      <span aria-hidden>{arrow}</span>
      <span className="sr-only">{change.dir === "UP" ? "Up" : "Down"}</span> {show === "pct" && change.pct != null ? `${change.pct}%` : diffText}
      {size === "lg" && show === "pct" && change.pct != null ? <span className="pm-diff"> · {diffText}</span> : null}
    </span>
  );
}

export type BarRow = { key: string; name: string; sub?: string | null; value: number; valueText: string; title?: string; move?: React.ReactNode };

/** Ranked bars, longest first, each with its figure at the tip and its move beside it. */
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
            {r.value > 0 ? <span className="pb-bar" style={{ width: `${(r.value / max) * 52}%` }} /> : null}
            <span className="pb-val">{r.valueText}</span>
            {r.move ?? null}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Each way of paying keeps one colour (and its place in the bar) wherever it shows. */
const MODE_ORDER = ["CASH", "SCAN", "CARD", "ROOM", "CREDIT", "NONE"] as const;
const MODE_SLOT: Record<string, string> = { CASH: "m1", SCAN: "m2", CARD: "m3", ROOM: "m4", CREDIT: "m5", NONE: "m0" };

export type ShareRow = { mode: string; words: string; bills: number; total: string; share: string };

/** The whole split into its parts: one bar of coloured parts (2px apart), then each part named. */
export function ShareBar({ rows, money, plural }: { rows: ShareRow[]; money: (v: string) => string; plural: (n: number, one: string) => string }) {
  const [hover, setHover] = useState<string | null>(null);
  const rank = (m: string) => {
    const i = (MODE_ORDER as readonly string[]).indexOf(m);
    return i < 0 ? MODE_ORDER.length : i;
  };
  const ordered = [...rows].sort((a, b) => rank(a.mode) - rank(b.mode));
  return (
    <div className="pos-share" data-share-bar>
      <div className="ps-bar" role="img" aria-label={ordered.map((r) => `${r.words} ${r.share}%`).join(", ")}>
        {ordered.map((r) =>
          Number(r.share) > 0 ? (
            <span
              key={r.mode}
              className={`ps-part ${MODE_SLOT[r.mode] ?? "m6"}${hover === r.mode ? " on" : ""}${hover && hover !== r.mode ? " dim" : ""}`}
              style={{ flexGrow: Number(r.share) }}
              title={`${r.words}: ${money(r.total)} · ${r.share}%`}
              onMouseEnter={() => setHover(r.mode)}
              onMouseLeave={() => setHover(null)}
            />
          ) : null,
        )}
      </div>
      <div className="ps-legend" role="list">
        {ordered.map((r) => (
          <div
            key={r.mode}
            role="listitem"
            className={`ps-row${hover === r.mode ? " on" : ""}`}
            data-mode={r.mode}
            onMouseEnter={() => setHover(r.mode)}
            onMouseLeave={() => setHover(null)}
          >
            <i className={`sw ${MODE_SLOT[r.mode] ?? "m6"}`} aria-hidden />
            <span className="ps-name">
              {r.words}
              <small>{plural(r.bills, "bill")}</small>
            </span>
            <span className="ps-val">{money(r.total)}</span>
            <span className="ps-pct">{r.share}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}
