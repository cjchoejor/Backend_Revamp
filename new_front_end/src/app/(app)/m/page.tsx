"use client";

/**
 * The phone view's home (2026-12-01): today at a glance — the approvals waiting for this person, the
 * guests arriving and leaving today and those in house — then the asks to answer and what needs a
 * person, each a press away. Every count is read off the same lists the desk's Today reads.
 */
import Link from "next/link";
import { useMemo } from "react";
import { useDeskBookings } from "@/hooks/use-desk-data";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { attentionItems, dayLists, forThisPerson, waitingText } from "@/lib/ds/attention";
import { fmtLongDate } from "@/lib/ds/format";
import { usePhoneApprovals, useMayAnswer } from "@/components/m/phone-shell";
import { ApprovalCard } from "@/components/m/approval-card";
import { PushCard } from "@/components/m/push-card";
import { useSession } from "@/hooks/use-session";

export default function PhoneHome() {
  const { session } = useSession();
  const clock = useHotelClock(30_000);
  const hotelDay = useHotelDay();
  const bookings = useDeskBookings();
  const approvals = usePhoneApprovals();
  const may = useMayAnswer();
  const today = hotelDay?.today ?? null;
  const rows = bookings.data?.items ?? [];
  const lists = useMemo(() => dayLists(rows, today, clock.tz), [rows, today, clock.tz]);
  const fom = !!session && session.actorLevel !== "L1";
  const urgent = useMemo(
    () => forThisPerson(attentionItems(rows, clock.now, today, clock.tz, bookings.data?.repliesOff), (act) => may(act)).filter((i) => i.band === "overdue" && (fom || !i.critical)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, today, fom, Math.floor(clock.now / 60_000)],
  );
  const mine = (approvals.data?.waiting ?? []).filter((a) => may(a.act));
  const inHouseRooms = lists.inHouse.reduce((n, r) => n + (r.roomNumbers?.length ?? 0), 0);

  return (
    <>
      <h1 className="ph-h">Today</h1>
      <div className="ph-date">{today ? fmtLongDate(today) : "Checking the hotel's date…"}</div>
      <PushCard compact />
      <div className="ph-tiles">
        <Link href="/m/approvals" className={`ph-tile${mine.length ? " warn" : ""}`} data-tile="approvals">
          <b>{approvals.data ? mine.length : "—"}</b>
          <span>{mine.length === 1 ? "approval waits for you" : "approvals wait for you"}</span>
        </Link>
        <Link href="/m/notifications" className={`ph-tile${urgent.length ? " danger" : ""}`} data-tile="overdue">
          <b>{bookings.data ? urgent.length : "—"}</b>
          <span>overdue</span>
        </Link>
        <Link href="/m/bookings?show=arriving" className="ph-tile" data-tile="arriving">
          <b>{bookings.data ? lists.arriving.length : "—"}</b>
          <span>arriving today</span>
        </Link>
        <Link href="/m/bookings?show=leaving" className="ph-tile" data-tile="leaving">
          <b>{bookings.data ? lists.leaving.length : "—"}</b>
          <span>leaving today</span>
        </Link>
        <Link href="/m/bookings?show=inhouse" className="ph-tile" data-tile="inhouse" style={{ gridColumn: "1 / -1" }}>
          <b>{bookings.data ? lists.inHouse.length : "—"}</b>
          <span>
            {lists.inHouse.length === 1 ? "booking" : "bookings"} in house · {inHouseRooms} {inHouseRooms === 1 ? "room" : "rooms"}
          </span>
        </Link>
      </div>

      {mine.length ? (
        <>
          <div className="ph-section">
            <h3>Waiting for your answer</h3>
            <Link href="/m/approvals">All approvals</Link>
          </div>
          {mine.slice(0, 3).map((a) => (
            <ApprovalCard key={`${a.kind}:${a.id}`} a={a} may tz={clock.tz} now={clock.now} />
          ))}
        </>
      ) : null}

      <div className="ph-section">
        <h3>Overdue</h3>
        <Link href="/m/notifications">All alerts</Link>
      </div>
      {!bookings.data ? (
        <div className="ph-empty">Reading the bookings…</div>
      ) : urgent.length ? (
        urgent.slice(0, 6).map((i) => (
          <Link key={i.key} href={`/m/bookings/${encodeURIComponent(i.entryId)}`} className="ph-row">
            <span className="main">
              <b>{i.need}</b>
              <span>{i.name}</span>
            </span>
            <span className="end overdue">{waitingText(i, clock.now, clock.tz).value}</span>
          </Link>
        ))
      ) : (
        <div className="ph-empty">Nothing overdue.</div>
      )}
    </>
  );
}
