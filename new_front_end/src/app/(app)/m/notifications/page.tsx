"use client";

/**
 * Alerts on the phone (2026-12-01): the bell's list — overdue, due soon and waiting — each opening its
 * booking; and the switch for this phone's notifications.
 */
import Link from "next/link";
import { useMemo, useState } from "react";
import { useDeskBookings } from "@/hooks/use-desk-data";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { useSession } from "@/hooks/use-session";
import { attentionItems, forThisPerson, waitingText, type Band } from "@/lib/ds/attention";
import { useMayAnswer } from "@/hooks/use-approval-alerts";
import { PushCard } from "@/components/m/push-card";

const BANDS: Array<[Band | "all", string]> = [
  ["all", "All"],
  ["overdue", "Overdue"],
  ["soon", "Due soon"],
  ["waiting", "Waiting"],
];

export default function PhoneAlerts() {
  const { session } = useSession();
  const clock = useHotelClock(30_000);
  const hotelDay = useHotelDay();
  const bookings = useDeskBookings();
  const [band, setBand] = useState<Band | "all">("all");
  const may = useMayAnswer();
  const fom = !!session && session.actorLevel !== "L1";
  const items = useMemo(
    () =>
      forThisPerson(attentionItems(bookings.data?.items ?? [], clock.now, hotelDay?.today ?? null, clock.tz, bookings.data?.repliesOff), (act) => may(act))
        .filter((i) => fom || !i.critical)
        .sort((a, b) => Number(!!b.critical) - Number(!!a.critical)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bookings.data, hotelDay?.today, fom, may, Math.floor(clock.now / 60_000)],
  );
  const shown = band === "all" ? items : items.filter((i) => i.band === band);
  return (
    <>
      <h1 className="ph-h">Alerts</h1>
      <div className="ph-date">{bookings.data ? `${items.length} need a person` : "Reading the bookings…"}</div>
      <PushCard />
      <div className="ph-filters" role="group" aria-label="Show">
        {BANDS.map(([b, word]) => (
          <button key={b} type="button" aria-pressed={band === b} onClick={() => setBand(b)}>
            {word} · {b === "all" ? items.length : items.filter((i) => i.band === b).length}
          </button>
        ))}
      </div>
      {bookings.data && !shown.length ? <div className="ph-empty">Nothing here.</div> : null}
      {shown.map((i) => {
        const w = waitingText(i, clock.now, clock.tz);
        return (
          <Link key={i.key} href={`/m/bookings/${encodeURIComponent(i.entryId)}`} className="ph-row" data-alert={i.band}>
            <span className="main">
              <b>{i.need}</b>
              <span>
                {i.name} · {i.entryId}
              </span>
            </span>
            <span className={`end ${i.band === "overdue" ? "overdue" : i.band === "soon" ? "soon" : ""}`}>{w.value || (i.band === "overdue" ? "Overdue" : i.band === "soon" ? "Due soon" : "Waiting")}</span>
          </Link>
        );
      })}
    </>
  );
}
