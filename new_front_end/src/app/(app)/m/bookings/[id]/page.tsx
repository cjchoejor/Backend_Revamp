"use client";

/**
 * One booking on the phone (2026-12-01): who, when, which rooms, where it stands, who booked it, the
 * money as the server reads it, someone to ring, and any ask on it waiting for an answer. Read only —
 * the work itself is done on the desk ("Open on the full desk").
 */
import Link from "next/link";
import { use } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/hooks/use-session";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useDeskBookings } from "@/hooks/use-desk-data";
import { usePaymentStatus } from "@/hooks/use-payment-status";
import { useLiveBooking } from "@/hooks/use-live-booking";
import { getBillingSummary, getEntry } from "@/lib/api/entries";
import { fmtStay, money } from "@/lib/ds/format";
import { bookerOfRow, rowNameOf } from "@/lib/ds/status";
import { stepName, stepNoOfStage } from "@/lib/ds/steps";
import { usePhoneApprovals, useMayAnswer } from "@/components/m/phone-shell";
import { ApprovalCard } from "@/components/m/approval-card";

export default function PhoneBooking({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const entryId = decodeURIComponent(id);
  const { session } = useSession();
  const clock = useHotelClock(30_000);
  const entryQ = useQuery({ queryKey: ["entry", entryId], queryFn: () => getEntry(session!, entryId), enabled: !!session });
  const billQ = useQuery({ queryKey: ["billing-summary", entryId], queryFn: () => getBillingSummary(session!, entryId), enabled: !!session });
  const pay = usePaymentStatus(entryId);
  // A change made elsewhere — an answer, the desk's work — shows by itself (2026-12-01).
  useLiveBooking(entryId);
  const row = (useDeskBookings().data?.items ?? []).find((r) => r.id === entryId) ?? null;
  const approvals = usePhoneApprovals();
  const may = useMayAnswer();
  const asks = (approvals.data?.waiting ?? []).filter((a) => a.entryId === entryId);
  const e = entryQ.data;

  if (entryQ.error && !e) return <div className="ph-empty">That booking could not be read.</div>;
  if (!e) return <div className="ph-empty">Opening the booking…</div>;

  const name = rowNameOf(e as never);
  const step = stepNoOfStage(e.currentStage);
  const where = e.status === "ACTIVE" ? stepName(step) : e.status === "PARKED" ? `Parked at ${stepName(step)}` : "Ended";
  const rooms = row?.roomNumbers?.length
    ? `Room${row.roomNumbers.length > 1 ? "s" : ""} ${row.roomNumbers.join(", ")}`
    : row?.roomsHeld?.byType?.length
      ? row.roomsHeld.byType.map((t) => `${t.count} ${t.name}`).join(", ")
      : null;
  const party = [e.adultCount ? `${e.adultCount} adult${e.adultCount === 1 ? "" : "s"}` : null, e.childCount ? `${e.childCount} child${e.childCount === 1 ? "" : "ren"}` : null].filter(Boolean).join(", ");
  const booker = row ? bookerOfRow(row) : null;
  const phone = e.contactPersonPhone?.trim() || e.inquiry?.callerPhone?.trim() || null;
  const head = billQ.data?.headline ?? null;
  const live = e.folio && (e.folio.state === "LIVE" || e.folio.state === "OUTSTANDING");

  return (
    <>
      <h1 className="ph-h">{name}</h1>
      <div className="ph-date">
        {e.id} · {where}
      </div>

      {asks.length ? (
        <>
          <div className="ph-section">
            <h3>Waiting for an answer</h3>
          </div>
          {asks.map((a) => (
            <ApprovalCard key={`${a.kind}:${a.id}`} a={a} may={may(a.act)} tz={clock.tz} now={clock.now} />
          ))}
        </>
      ) : null}

      <div className="ph-section">
        <h3>The stay</h3>
      </div>
      <dl className="ph-facts">
        <div>
          <dt>Dates</dt>
          <dd>{e.checkInDate && e.checkOutDate ? fmtStay(e.checkInDate, e.checkOutDate) : "—"}</dd>
        </div>
        <div>
          <dt>Rooms</dt>
          <dd>{rooms ?? "—"}</dd>
        </div>
        <div>
          <dt>Guests</dt>
          <dd>{party || "—"}</dd>
        </div>
        <div>
          <dt>Booked by</dt>
          <dd>{booker ? (booker.kind === "walk-in" ? "Walk-in" : booker.name) : "—"}</dd>
        </div>
        <div>
          <dt>Contact</dt>
          <dd>
            {phone ? (
              <a href={`tel:${phone.replace(/[^\d+]/g, "")}`} style={{ textDecoration: "underline" }}>
                {e.contactPersonName?.trim() ? `${e.contactPersonName.trim()} · ` : ""}
                {phone}
              </a>
            ) : (
              "—"
            )}
          </dd>
        </div>
      </dl>

      <div className="ph-section">
        <h3>Money</h3>
      </div>
      <dl className="ph-facts ph-money">
        <div>
          <dt>{head?.kind === "BILLED_SO_FAR" ? "Billed so far" : "The stay"}</dt>
          <dd>{head?.amount != null ? money(head.amount) : "—"}</dd>
        </div>
        <div>
          <dt>Received</dt>
          <dd>{pay.data ? money(pay.data.totalReceived) : "—"}</dd>
        </div>
        {live && e.folio?.outstandingBalance != null ? (
          <div>
            <dt>On the bill</dt>
            <dd style={{ color: Number(e.folio.outstandingBalance) > 0 ? "var(--danger)" : undefined }}>{money(e.folio.outstandingBalance)}</dd>
          </div>
        ) : null}
      </dl>

      <div className="ph-section">
        <Link href={`/bookings/${encodeURIComponent(e.id)}?step=${step}`}>Open on the full desk</Link>
      </div>
    </>
  );
}
