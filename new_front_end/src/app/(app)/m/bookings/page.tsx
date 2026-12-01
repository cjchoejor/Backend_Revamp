"use client";

/**
 * Bookings on the phone (2026-12-01): arriving today, leaving today and in house, or a search over
 * every booking the desk lists (a name, a booking number, a phone, a room). Each opens its summary.
 */
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";
import { useDeskBookings } from "@/hooks/use-desk-data";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useHotelDay } from "@/hooks/use-hotel-day";
import type { DeskListRow } from "@/lib/api/desk";
import { dayLists } from "@/lib/ds/attention";
import { fmtDate } from "@/lib/ds/format";
import { rowNameOf } from "@/lib/ds/status";
import { stepName, stepNoOfStage } from "@/lib/ds/steps";

type Show = "arriving" | "leaving" | "inhouse";
const SHOWS: Array<[Show, string]> = [
  ["arriving", "Arriving today"],
  ["leaving", "Leaving today"],
  ["inhouse", "In house"],
];

export default function PhoneBookingsPage() {
  return (
    <Suspense fallback={<div className="ph-empty">Opening…</div>}>
      <PhoneBookings />
    </Suspense>
  );
}

function PhoneBookings() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? "/m/bookings";
  const clock = useHotelClock(60_000);
  const hotelDay = useHotelDay();
  const bookings = useDeskBookings();
  const [find, setFind] = useState("");
  const asked = params.get("show");
  const show: Show = asked === "leaving" || asked === "inhouse" ? asked : "arriving";
  const rows = bookings.data?.items ?? [];
  const lists = useMemo(() => dayLists(rows, hotelDay?.today ?? null, clock.tz), [rows, hotelDay?.today, clock.tz]);
  const q = find.trim().toLowerCase();
  const found = useMemo(() => {
    if (!q) return [];
    const digits = q.replace(/\D/g, "");
    return rows
      .filter((r) => {
        const hay = [rowNameOf(r), r.id, r.inquiryId, r.inquiry?.callerPhone, ...(r.roomNumbers ?? [])].filter(Boolean).join(" ").toLowerCase();
        return hay.includes(q) || (digits.length >= 4 && (r.inquiry?.callerPhone ?? "").replace(/\D/g, "").includes(digits));
      })
      .slice(0, 40);
  }, [rows, q]);
  const list = q ? found : show === "arriving" ? lists.arriving : show === "leaving" ? lists.leaving : lists.inHouse;
  const pick = (s: Show) => {
    const p = new URLSearchParams(params.toString());
    p.set("show", s);
    router.replace(`${pathname}?${p}`, { scroll: false });
  };
  return (
    <>
      <h1 className="ph-h">Bookings</h1>
      <input className="ph-search" type="search" inputMode="search" placeholder="Name, booking number, phone or room" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find a booking" />
      {!q ? (
        <div className="ph-filters" role="group" aria-label="Show">
          {SHOWS.map(([s, word]) => (
            <button key={s} type="button" aria-pressed={show === s} onClick={() => pick(s)}>
              {word} · {s === "arriving" ? lists.arriving.length : s === "leaving" ? lists.leaving.length : lists.inHouse.length}
            </button>
          ))}
        </div>
      ) : null}
      {!bookings.data ? <div className="ph-empty">Reading the bookings…</div> : !list.length ? <div className="ph-empty">{q ? "No booking matches." : "None."}</div> : null}
      {list.map((r) => (
        <BookingRow key={r.id} r={r} />
      ))}
    </>
  );
}

function BookingRow({ r }: { r: DeskListRow }) {
  const rooms = r.roomNumbers?.length ? `Room${r.roomNumbers.length > 1 ? "s" : ""} ${r.roomNumbers.join(", ")}` : r.roomsHeld?.byType?.map((t) => `${t.count} ${t.name}`).join(", ") ?? null;
  return (
    <Link href={`/m/bookings/${encodeURIComponent(r.id)}`} className="ph-row" data-booking={r.id}>
      <span className="main">
        <b>{rowNameOf(r)}</b>
        <span>{[r.id, r.checkInDate && r.checkOutDate ? `${fmtDate(r.checkInDate)} – ${fmtDate(r.checkOutDate)}` : null, rooms].filter(Boolean).join(" · ")}</span>
      </span>
      <span className="end">{r.status === "ACTIVE" ? stepName(stepNoOfStage(r.currentStage)) : r.status === "PARKED" ? "Parked" : "Ended"}</span>
    </Link>
  );
}
