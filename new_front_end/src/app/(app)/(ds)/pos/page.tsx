"use client";

/**
 * POS (2026-12-07, operator: "when signed in as GM or Admin … they can see another tab which is, POS.
 * they click there, they can see different outlets, and also the tills active, and a dashboard,
 * showing the revenue generated for the day, or date range, use graphs, also show which food was
 * ordered the most, and the revenue they generated").
 *
 * Who sees the tab is Admin › Outlets and tills › Who sees POS (the GM and admins as built); the server
 * refuses the figures to anyone else. Every figure is the server's (GET /api/pos/dashboard), read off
 * the tills' own bills; nothing is added up here. One filter row (outlet, dates) scopes all three tabs,
 * so their numbers always agree. Today's figures read themselves again every 30 seconds.
 */
import { Suspense, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Chip, EmptyState, Input, Tabs } from "@/design-system";
import { Help } from "@/components/ds/help";
import { Choice } from "@/components/ds/steps/kit";
import { DateInput } from "@/components/ds/date-input";
import { BarList, ColumnChart, type ChartPoint } from "@/components/ds/pos-charts";
import { LoadFailed, LoadingBlock } from "@/components/ds/ui";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useViewAccess } from "@/hooks/use-view-access";
import { getPosDashboard, type PosDashboard, type PosTillState } from "@/lib/api/pos";
import { fmtDateTime, fmtDay, money, plural } from "@/lib/ds/format";

type Range = "today" | "yesterday" | "7" | "30" | "month" | "pick";
const RANGES: ReadonlyArray<readonly [Range, string]> = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["7", "Last 7 days"],
  ["30", "Last 30 days"],
  ["month", "This month"],
  ["pick", "Pick dates"],
];

/** A day's date moved by whole days (calendar dates only — no money). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function dayWords(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export default function PosPage() {
  return (
    <Suspense fallback={<LoadingBlock />}>
      <PosDashboardPage />
    </Suspense>
  );
}

function PosDashboardPage() {
  const { session } = useSession();
  const access = useViewAccess();
  const hotel = useHotelDay();
  const params = useSearchParams();
  const router = useRouter();
  const view = (params.get("view") as "sales" | "dishes" | "tills" | null) ?? "sales";
  const range = (params.get("range") as Range | null) ?? "today";
  const outlet = params.get("outlet") ?? "";
  const set = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v == null || v === "") p.delete(k);
      else p.set(k, v);
    }
    router.replace(`/pos${p.toString() ? `?${p.toString()}` : ""}`, { scroll: false });
  };

  const today = hotel?.today ?? null;
  const span = useMemo(() => {
    if (!today) return null;
    switch (range) {
      case "yesterday":
        return { from: addDays(today, -1), to: addDays(today, -1) };
      case "7":
        return { from: addDays(today, -6), to: today };
      case "30":
        return { from: addDays(today, -29), to: today };
      case "month":
        return { from: `${today.slice(0, 8)}01`, to: today };
      case "pick": {
        const from = params.get("from") || today;
        const to = params.get("to") || from;
        return from <= to ? { from, to } : { from: to, to: from };
      }
      default:
        return { from: today, to: today };
    }
  }, [today, range, params]);

  const may = access?.POS_DASHBOARD?.may === true;
  const q = useQuery({
    queryKey: ["pos", "dashboard", span?.from, span?.to, outlet],
    queryFn: () => getPosDashboard(session!, { from: span!.from, to: span!.to, outlet: outlet || null }),
    enabled: !!session && !!span && may,
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });

  if (access && !may) {
    return (
      <div className="page pos-page">
        <EmptyState title="The POS tab is not yours to see">
          It is for {access.POS_DASHBOARD?.words ?? "the GM or an admin"}. An admin can change who may see it in Admin › Outlets and tills › Who sees POS.
        </EmptyState>
      </div>
    );
  }

  const d = q.data;
  const outletName = d?.outlets.find((o) => o.id === outlet)?.name;
  const working = d?.tills.filter((t) => t.state === "WORKING").length ?? 0;
  const rangeWords = span ? (span.from === span.to ? dayWords(span.from) : `${dayWords(span.from)} to ${dayWords(span.to)}`) : "";

  return (
    <div className="page pos-page" data-pos-page>
      <div className="page-head lead-tabs">
        <div>
          <h2>POS</h2>
          <div className="meta">
            {outletName ?? "All outlets"} · {rangeWords}
          </div>
        </div>
        <Tabs
          items={[
            { id: "sales", label: "Sales" },
            { id: "dishes", label: <>Dishes{d ? <span className="tab-n">{d.items.all.length}</span> : null}</> },
            { id: "tills", label: <>Tills{d ? <span className="tab-n">{working} working</span> : null}</> },
          ]}
          selected={view}
          onSelect={(id) => set({ view: id === "sales" ? null : id })}
        />
      </div>

      <div className="pos-filters" data-pos-filters>
        {d && d.outlets.length > 1 ? (
          <Choice
            options={[["", "All outlets"] as const, ...d.outlets.map((o) => [o.id, o.name] as const)]}
            value={outlet}
            onChange={(v) => set({ outlet: v || null })}
          />
        ) : null}
        <Choice options={RANGES} value={range} onChange={(v) => set({ range: v === "today" ? null : v, ...(v === "pick" && span ? { from: span.from, to: span.to } : { from: null, to: null }) })} />
        {range === "pick" && span ? (
          <span className="pos-dates">
            <DateInput value={span.from} max={today ?? undefined} onChange={(e) => e.target.value && set({ from: e.target.value })} />
            <span>to</span>
            <DateInput value={span.to} max={today ?? undefined} onChange={(e) => e.target.value && set({ to: e.target.value })} />
          </span>
        ) : null}
      </div>

      {q.isError && !d ? <LoadFailed what="the POS figures" onRetry={() => void q.refetch()} /> : null}
      {!d ? (
        q.isError ? null : <LoadingBlock />
      ) : (
        <div className={`pos-body${q.isFetching && q.isPlaceholderData ? " refetching" : ""}`}>
          <div hidden={view !== "sales"}>
            <SalesView d={d} />
          </div>
          <div hidden={view !== "dishes"}>
            <DishesView d={d} />
          </div>
          <div hidden={view !== "tills"}>
            <TillsView d={d} />
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "warn" }) {
  return (
    <div className={`card pos-tile${tone ? ` ${tone}` : ""}`} data-tile={label}>
      <span className="pt-label">{label}</span>
      <span className="pt-value">{value}</span>
      {sub ? <span className="pt-sub">{sub}</span> : null}
    </div>
  );
}

function SalesView({ d }: { d: PosDashboard }) {
  const [asTable, setAsTable] = useState(false);
  const t = d.totals;
  const step = d.series.step;
  const points: ChartPoint[] = d.series.points.map((p) => ({
    key: p.key,
    xLabel: step === "hour" ? p.label : step === "day" ? fmtDay(p.key) : MON[Number(p.key.slice(5, 7)) - 1],
    label: step === "hour" ? `${p.label} to ${String(Number(p.key) + 1).padStart(2, "0")}:00` : step === "day" ? dayWords(p.key) : `${MON[Number(p.key.slice(5, 7)) - 1]} ${p.key.slice(0, 4)}`,
    value: Number(p.net),
    valueText: money(p.net),
    detail: plural(p.bills, "bill"),
  }));
  const chartTitle = step === "hour" ? "Sales by hour" : step === "day" ? "Sales by day" : "Sales by month";
  if (!t.bills && !t.freeBills && !t.voidedBills) {
    return <EmptyState title="No bills in these days">Nothing was closed at the tills between these dates.</EmptyState>;
  }
  return (
    <div className="pos-sales">
      <div className="pos-hero card" data-hero>
        <span className="pt-label">
          Sales
          <Help label="What counts as sales">
            Bills closed at the tills on these days, after their discount and before service charge and GST. Bills given free and bills voided are not in it;
            they are counted apart. A bill charged to a room or left on credit is a sale on the day it was closed.
          </Help>
        </span>
        <span className="ph-value">{money(t.net)}</span>
        <span className="pt-sub">
          {money(t.total)} with service charge and GST · {plural(t.bills, "bill")}
        </span>
      </div>
      <div className="pos-tiles">
        <Tile label="Bills" value={t.bills.toLocaleString("en-US")} />
        <Tile label="Average bill" value={money(t.averageBill)} sub="with taxes" />
        <Tile label="Service charge" value={money(t.serviceCharge)} />
        <Tile label="GST" value={money(t.gst)} />
        <Tile label="Discounts" value={money(t.discount)} />
        <Tile label="Credit not yet paid" value={money(t.creditOwed)} tone={Number(t.creditOwed) > 0 ? "warn" : undefined} />
        <Tile label="Given free" value={money(t.freeTotal)} sub={plural(t.freeBills, "bill")} />
        <Tile label="Voided" value={money(t.voidedTotal)} sub={plural(t.voidedBills, "bill")} />
      </div>

      <div className="card pos-card" data-chart="sales">
        <div className="pc-head">
          <h4>{chartTitle}</h4>
          <button type="button" className="act" onClick={() => setAsTable((v) => !v)}>
            {asTable ? "Show as chart" : "Show as table"}
          </button>
        </div>
        {asTable ? (
          <table className="table zebra pos-table">
            <thead>
              <tr>
                <th>{step === "hour" ? "Hour" : step === "day" ? "Day" : "Month"}</th>
                <th className="num">Bills</th>
                <th className="num">Sales</th>
              </tr>
            </thead>
            <tbody>
              {points.map((p, i) => (
                <tr key={p.key}>
                  <td>{p.label}</td>
                  <td className="num">{d.series.points[i].bills}</td>
                  <td className="num money">{p.valueText}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <ColumnChart points={points} label={chartTitle} />
        )}
      </div>

      <div className="pos-pair">
        <div className="card pos-card" data-chart="paid">
          <div className="pc-head">
            <h4>How it was paid</h4>
            <Help label="How it was paid">The bills sold, with service charge and GST, by how each stands now: a credit bill paid later shows as paid.</Help>
          </div>
          <BarList
            label="How it was paid"
            rows={d.byMode.map((m) => ({ key: m.mode, name: m.words, sub: plural(m.bills, "bill"), value: Number(m.total), valueText: money(m.total), title: `${m.share}% of the total` }))}
          />
        </div>
        <div className="card pos-card" data-chart="ordered">
          <div className="pc-head">
            <h4>Ordered most</h4>
            <Help label="Ordered most">How many of each dish went out on the bills closed, those given free too.</Help>
          </div>
          <BarList
            label="Ordered most"
            rows={d.items.mostOrdered.map((i) => ({ key: i.name, name: i.name, sub: i.category, value: i.quantity, valueText: i.quantity.toLocaleString("en-US"), title: `${money(i.sales)} sales` }))}
          />
        </div>
        <div className="card pos-card" data-chart="earned">
          <div className="pc-head">
            <h4>Most sales</h4>
            <Help label="Most sales">Each dish's price times how many were sold, before the bill's discount, service charge and GST.</Help>
          </div>
          <BarList
            label="Most sales"
            rows={d.items.topBySales.map((i) => ({ key: i.name, name: i.name, sub: `${i.quantity.toLocaleString("en-US")} ordered`, value: Number(i.sales), valueText: money(i.sales), title: `${i.salesShare}% of the dishes' sales` }))}
          />
        </div>
      </div>
    </div>
  );
}

function DishesView({ d }: { d: PosDashboard }) {
  const [find, setFind] = useState("");
  const [order, setOrder] = useState<"ordered" | "sales">("ordered");
  const [shown, setShown] = useState(50);
  const rows = useMemo(() => {
    const f = find.trim().toLowerCase();
    const list = d.items.all.filter((i) => !f || i.name.toLowerCase().includes(f) || (i.category ?? "").toLowerCase().includes(f));
    return order === "sales" ? [...list].sort((a, b) => Number(b.sales) - Number(a.sales) || a.name.localeCompare(b.name)) : list;
  }, [d.items.all, find, order]);
  if (!d.items.all.length) return <EmptyState title="No dishes in these days">Nothing was sold at the tills between these dates.</EmptyState>;
  return (
    <div className="card pos-card" data-dishes>
      <div className="pc-head">
        <Input placeholder="Find a dish or a category" value={find} onChange={(e) => setFind(e.target.value)} style={{ maxWidth: 320 }} />
        <Choice
          options={[
            ["ordered", "Ordered most"],
            ["sales", "Most sales"],
          ]}
          value={order}
          onChange={setOrder}
        />
        <span className="meta">
          {plural(rows.length, "dish", "dishes")} · {money(d.items.salesTotal)} dish sales
        </span>
      </div>
      <table className="table zebra pos-table">
        <thead>
          <tr>
            <th className="num">#</th>
            <th>Dish</th>
            <th>Category</th>
            <th className="num">Ordered</th>
            <th className="num">On bills</th>
            <th className="num">Sales</th>
            <th className="num">Share</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((i, k) => (
            <tr key={i.name} data-dish={i.name}>
              <td className="num">{k + 1}</td>
              <td>
                <b>{i.name}</b>
              </td>
              <td>{i.category ?? "—"}</td>
              <td className="num">{i.quantity.toLocaleString("en-US")}</td>
              <td className="num">{i.bills.toLocaleString("en-US")}</td>
              <td className="num money">{money(i.sales)}</td>
              <td className="num">{i.salesShare}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown ? (
        <div className="pos-more">
          <button type="button" className="act" onClick={() => setShown((n) => n + 50)}>
            Show 50 more of {rows.length - shown}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const STATE: Record<PosTillState, { words: string; tone: "success" | "quiet" | "warning" | "danger" }> = {
  WORKING: { words: "Working", tone: "success" },
  QUIET: { words: "Not heard from lately", tone: "quiet" },
  NOT_PAIRED: { words: "Not paired", tone: "warning" },
  OFF: { words: "Switched off", tone: "danger" },
};

function TillsView({ d }: { d: PosDashboard }) {
  const tz = useHotelClock(60_000).tz;
  if (!d.tills.length) return <EmptyState title="No tills">Add a till in Admin › Outlets and tills.</EmptyState>;
  return (
    <div className="card pos-card" data-tills-view>
      <table className="table zebra pos-table">
        <thead>
          <tr>
            <th>Till</th>
            <th>Outlet</th>
            <th>Now</th>
            <th>Last heard from</th>
            <th>App</th>
            <th className="num">Bills closed</th>
            <th className="num">With taxes</th>
            <th>Last bill</th>
          </tr>
        </thead>
        <tbody>
          {d.tills.map((t) => (
            <tr key={t.id} data-till={t.id}>
              <td>
                <b>{t.name}</b>
                <div className="meta">bills {t.billPrefix}-…</div>
              </td>
              <td>{t.outletName}</td>
              <td>
                <Chip tone={STATE[t.state].tone}>{STATE[t.state].words}</Chip>
              </td>
              <td>{t.lastSeenAt ? fmtDateTime(t.lastSeenAt, tz) : "—"}</td>
              <td>{t.appVersion ?? "—"}</td>
              <td className="num">{t.bills.toLocaleString("en-US")}</td>
              <td className="num money">{money(t.total)}</td>
              <td>{t.lastBillAt ? fmtDateTime(t.lastBillAt, tz) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
