"use client";

/**
 * The POS tab's Bills (2026-12-07, operator: "also the user should be able to see the bills as well").
 *
 * The bills of the days and outlet picked above, newest first: find one by its number, table, room,
 * guest, who served it or a dish; show sold, given free or voided; by how it was paid. A click opens the
 * bill as the till sent it — its dishes, figures, payments, where a room charge went, and the till's own
 * record of what was done to it. Every figure is the bill's own (GET /api/pos/bills, /api/pos/bills/:id);
 * nothing is added up here.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button, Chip, EmptyState, Input, Select } from "@/design-system";
import { Choice, DsDialog } from "@/components/ds/steps/kit";
import { LoadFailed, LoadingBlock } from "@/components/ds/ui";
import { getPosBill, listPosBills, type PosBillKind } from "@/lib/api/pos";
import type { Session } from "@/types/session";
import { fmtDateTime, fmtTime, money, plural } from "@/lib/ds/format";

const KINDS: ReadonlyArray<readonly ["" | PosBillKind, string]> = [
  ["", "All"],
  ["SOLD", "Sold"],
  ["FREE", "Given free"],
  ["VOIDED", "Voided"],
];
const MODES: ReadonlyArray<readonly [string, string]> = [
  ["", "Any way"],
  ["CASH", "Cash"],
  ["SCAN", "Scan (QR)"],
  ["CARD", "Card"],
  ["ROOM", "Charged to rooms"],
  ["CREDIT", "Credit"],
  ["NONE", "Not recorded"],
];
const KIND_TONE: Record<PosBillKind, "default" | "quiet" | "danger"> = { SOLD: "default", FREE: "quiet", VOIDED: "danger" };

export function BillsView({ session, from, to, outlet, tz }: { session: Session; from: string; to: string; outlet: string; tz: string }) {
  const [find, setFind] = useState("");
  const [findNow, setFindNow] = useState("");
  const [kind, setKind] = useState<"" | PosBillKind>("");
  const [mode, setMode] = useState("");
  const [take, setTake] = useState(50);
  const [open, setOpen] = useState<string | null>(null);
  // Look up once the typing pauses, not at every key.
  useEffect(() => {
    const t = setTimeout(() => setFindNow(find.trim()), 300);
    return () => clearTimeout(t);
  }, [find]);
  useEffect(() => setTake(50), [from, to, outlet, kind, mode, findNow]);

  const q = useQuery({
    queryKey: ["pos", "bills", from, to, outlet, kind, mode, findNow, take],
    queryFn: () => listPosBills(session, { from, to, outlet: outlet || null, kind: kind || null, mode: mode || null, find: findNow || null, take }),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  const l = q.data;
  const oneDay = from === to;

  return (
    <div className="card pos-card" data-bills-view>
      <div className="pc-head pos-bill-filters">
        <Input placeholder="Bill number, table, room, guest, dish" value={find} onChange={(e) => setFind(e.target.value)} style={{ maxWidth: 300 }} aria-label="Find a bill" />
        <div className="pbf-group">
          <span className="pf-label">Show</span>
          <Choice options={KINDS} value={kind} onChange={setKind} />
        </div>
        <label className="pbf-group">
          <span className="pf-label">Paid by</span>
          <Select value={mode} onChange={(e) => setMode(e.target.value)} style={{ minWidth: 170 }}>
            {MODES.map(([v, w]) => (
              <option key={v} value={v}>
                {w}
              </option>
            ))}
          </Select>
        </label>
        {l ? (
          <span className="meta" data-bills-count>
            {plural(l.count, "bill")}
            {l.soldBills ? ` · ${plural(l.soldBills, "sold bill")} ${money(l.soldTotal)} with taxes` : ""}
          </span>
        ) : null}
      </div>
      {q.isError && !l ? <LoadFailed what="the bills" onRetry={() => void q.refetch()} /> : null}
      {!l ? (
        q.isError ? null : <LoadingBlock />
      ) : !l.bills.length ? (
        <EmptyState title="No bills">{findNow || kind || mode ? "No bill in these days fits what is picked." : "Nothing was closed at the tills between these dates."}</EmptyState>
      ) : (
        <>
          <table className={`table zebra pos-table pos-bills-table${q.isFetching && q.isPlaceholderData ? " refetching" : ""}`}>
            <thead>
              <tr>
                <th>Bill</th>
                <th>{oneDay ? "Closed" : "Closed on"}</th>
                <th>Table or room</th>
                <th>Dishes</th>
                <th>Served by</th>
                <th>Paid by</th>
                <th>Bill is</th>
                <th className="num">With taxes</th>
              </tr>
            </thead>
            <tbody>
              {l.bills.map((b) => (
                <tr
                  key={b.id}
                  data-bill={b.id}
                  tabIndex={0}
                  className="pos-bill-row"
                  onClick={() => setOpen(b.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setOpen(b.id);
                    }
                  }}
                >
                  <td>
                    <b className="pos-bill-no">{b.id}</b>
                    <div className="meta">
                      {b.tillName}
                      {outlet ? "" : ` · ${b.outletName}`}
                    </div>
                  </td>
                  <td>{b.closedAt ? (oneDay ? fmtTime(b.closedAt, tz) : fmtDateTime(b.closedAt, tz)) : "—"}</td>
                  <td>
                    {b.roomNo ? `Room ${b.roomNo}` : b.tableNo ? `Table ${b.tableNo}` : b.serviceType}
                    {b.customerName ? <div className="meta">{b.customerName}</div> : null}
                  </td>
                  <td className="pos-bill-dishes">
                    {b.firstLines ?? "—"}
                    {b.lines > 3 ? <span className="meta"> and {b.lines - 3} more</span> : null}
                  </td>
                  <td>{b.servedBy}</td>
                  <td>
                    {b.paymentWords ?? "—"}
                    {b.paymentMode === "CREDIT" && Number(b.amountDue) > 0 && b.kind === "SOLD" ? <div className="pos-owed">{money(b.amountDue)} owed</div> : null}
                  </td>
                  <td>
                    <Chip tone={KIND_TONE[b.kind]}>{b.kindWords}</Chip>
                  </td>
                  <td className={`num money${b.kind === "SOLD" ? "" : " struck"}`}>{money(b.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {l.count > l.bills.length ? (
            <div className="pos-more">
              <button type="button" className="act" onClick={() => setTake((n) => n + 50)} disabled={q.isFetching}>
                {q.isFetching ? "Loading…" : `Show 50 more of ${(l.count - l.bills.length).toLocaleString("en-US")}`}
              </button>
            </div>
          ) : null}
        </>
      )}
      {open ? <BillDialog session={session} billId={open} tz={tz} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

function BillDialog({ session, billId, tz, onClose }: { session: Session; billId: string; tz: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["pos", "bill", billId], queryFn: () => getPosBill(session, billId), refetchInterval: 30_000 });
  const b = q.data;
  const f = b?.figures;
  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      register="report"
      width={600}
      title={`Bill ${billId}`}
      footer={
        <Button kind="quiet" onClick={onClose}>
          Close
        </Button>
      }
    >
      {!b || !f ? (
        q.isError ? (
          <LoadFailed what="the bill" onRetry={() => void q.refetch()} />
        ) : (
          <LoadingBlock />
        )
      ) : (
        <div className="pos-bill" data-bill-full={b.id}>
          <div className="pb-chips">
            <Chip tone={KIND_TONE[b.kind]}>{b.kindWords}</Chip>
            {b.paymentWords ? <Chip>{b.paymentWords}</Chip> : null}
            {b.paymentMode === "CREDIT" && Number(f.amountDue) > 0 ? <Chip tone="warning">{money(f.amountDue)} owed</Chip> : null}
          </div>
          <dl className="pb-facts">
            <div>
              <dt>Outlet</dt>
              <dd>
                {b.outletName} · {b.tillName}
              </dd>
            </div>
            <div>
              <dt>{b.roomNo ? "Room" : b.tableNo ? "Table" : "Served as"}</dt>
              <dd>
                {b.roomNo ?? b.tableNo ?? b.serviceType}
                {b.roomNo || b.tableNo ? ` · ${b.serviceType}` : ""}
              </dd>
            </div>
            {b.customerName || b.customerPhone ? (
              <div>
                <dt>Guest</dt>
                <dd>{[b.customerName, b.customerPhone].filter(Boolean).join(" · ")}</dd>
              </div>
            ) : null}
            <div>
              <dt>Served by</dt>
              <dd>{b.servedBy}</dd>
            </div>
            <div>
              <dt>Opened</dt>
              <dd>{fmtDateTime(b.openedAt, tz)}</dd>
            </div>
            {b.settledAt ? (
              <div>
                <dt>Closed</dt>
                <dd>{fmtDateTime(b.settledAt, tz)}</dd>
              </div>
            ) : null}
            {b.paidAt && b.paidAt !== b.settledAt ? (
              <div>
                <dt>Paid</dt>
                <dd>{fmtDateTime(b.paidAt, tz)}</dd>
              </div>
            ) : null}
            {b.voidedAt ? (
              <div className="pb-void">
                <dt>Voided</dt>
                <dd>
                  {fmtDateTime(b.voidedAt, tz)}
                  {b.voidReason ? ` · ${b.voidReason}` : ""}
                </dd>
              </div>
            ) : null}
          </dl>

          <table className="table pos-table pb-lines">
            <thead>
              <tr>
                <th>Dish</th>
                <th className="num">Qty</th>
                <th className="num">Price</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {b.lines.map((x) => (
                <tr key={x.id}>
                  <td>
                    {x.name}
                    {x.category ? <div className="meta">{x.category}</div> : null}
                  </td>
                  <td className="num">{x.quantity}</td>
                  <td className="num money">{money(x.unitPrice)}</td>
                  <td className="num money">{money(x.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <dl className="pb-sums">
            <div>
              <dt>Dishes</dt>
              <dd>{money(f.gross)}</dd>
            </div>
            {Number(f.discount) > 0 ? (
              <div>
                <dt>Discount{f.discountPercent ? ` (${f.discountPercent}%)` : ""}</dt>
                <dd>− {money(f.discount)}</dd>
              </div>
            ) : null}
            <div>
              <dt>Sales</dt>
              <dd>{money(f.net)}</dd>
            </div>
            <div>
              <dt>Service charge ({f.serviceChargePercent}%)</dt>
              <dd>{money(f.serviceCharge)}</dd>
            </div>
            <div>
              <dt>GST ({f.gstPercent}%)</dt>
              <dd>{money(f.gst)}</dd>
            </div>
            <div className="pb-total">
              <dt>With taxes</dt>
              <dd>{money(f.total)}</dd>
            </div>
            {b.kind !== "SOLD" ? null : b.paymentMode === "ROOM" ? (
              // A room charge is not owed at the till: it goes on the guest's room bill.
              <>
                {Number(f.amountSettled) > 0 ? (
                  <div>
                    <dt>Paid at the outlet</dt>
                    <dd>{money(f.amountSettled)}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>To the room's bill</dt>
                  <dd>{money(f.amountDue)}</dd>
                </div>
              </>
            ) : (
              <>
                <div>
                  <dt>Paid</dt>
                  <dd>{money(f.amountSettled)}</dd>
                </div>
                {Number(f.amountDue) > 0 ? (
                  <div className="pb-owed">
                    <dt>Still owed</dt>
                    <dd>{money(f.amountDue)}</dd>
                  </div>
                ) : null}
              </>
            )}
          </dl>

          {b.payments.length ? (
            <section className="pb-part">
              <h5>Payments</h5>
              {b.payments.map((p) => (
                <div key={p.id} className="pb-row">
                  <span>{p.words}</span>
                  <span className="meta">{fmtDateTime(p.at, tz)}</span>
                  <b className="money">{money(p.amount)}</b>
                </div>
              ))}
            </section>
          ) : null}

          {b.roomCharge ? (
            <section className="pb-part" data-bill-room-charge>
              <h5>
                Charged to a room · <span className={`pb-state ${b.roomCharge.state.toLowerCase()}`}>{b.roomCharge.words}</span>
              </h5>
              {b.roomCharge.waitingWords ? <div>{b.roomCharge.waitingWords}</div> : null}
              <div className="pb-row">
                <span>
                  {[b.roomCharge.roomNumber ? `Room ${b.roomCharge.roomNumber}` : null, b.roomCharge.guestName].filter(Boolean).join(" · ") || "—"}
                  {b.roomCharge.postedAt ? <span className="meta"> · on the bill {fmtDateTime(b.roomCharge.postedAt, tz)}</span> : null}
                </span>
                {b.roomCharge.entryId ? (
                  <Link className="act" href={`/bookings/${encodeURIComponent(b.roomCharge.entryId)}`}>
                    Open the booking
                  </Link>
                ) : null}
              </div>
              {b.roomCharge.note ? <div className="meta">{b.roomCharge.note}</div> : null}
            </section>
          ) : null}

          {b.record.length ? (
            <section className="pb-part">
              <h5>What the till recorded</h5>
              <ol className="pb-record">
                {b.record.map((r) => (
                  <li key={r.id}>
                    <span className="meta">{fmtDateTime(r.at, tz)}</span>
                    <span>
                      <b>{r.words}</b> by {r.by}
                      {r.reason ? ` — ${r.reason}` : ""}
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
        </div>
      )}
    </DsDialog>
  );
}
