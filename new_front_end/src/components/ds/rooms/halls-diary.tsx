"use client";

/**
 * Rooms › Halls (2026-12-10, docs/claude-notes/events-and-catering.md): which hall is taken when, a
 * week at a time. Each booking shows its times, what it is and how many; confirmed (reserved) and
 * held (still at Negotiation or Set up) in the chart's colours, one only asked about at Inquiry with
 * a dashed edge. A booking opens on a click.
 */
import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { getHallDiary, type DiaryBooking } from "@/lib/api/events";
import { DateInput } from "@/components/ds/date-input";
import { Button } from "@/design-system";

const DAY = 86_400_000;
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dayHead = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const STATE_WORD: Record<string, string> = { CONFIRMED: "Confirmed", HELD: "Held", QUOTED: "Asked about" };

export function HallsDiaryView({ onReport }: { onReport: (hall: { id: string; name: string }) => void }) {
  const { session } = useSession();
  const today = useHotelDay()?.today ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const from = picked ?? today;
  const to = from ? addDays(from, 6) : null;
  const q = useQuery({
    queryKey: ["halls", "diary", from, to],
    queryFn: () => getHallDiary(session!, from!, to!),
    enabled: !!session && !!from,
    refetchInterval: 30_000,
  });
  const days = useMemo(() => (from ? Array.from({ length: 7 }, (_, i) => addDays(from, i)) : []), [from]);
  const halls = q.data?.halls ?? [];

  if (!from) return <p className="meta">Checking today&rsquo;s date at the hotel…</p>;
  return (
    <section className="hall-diary">
      <div className="hall-diary-bar">
        <Button kind="quiet" compact onClick={() => setPicked(addDays(from, -7))}>← Week before</Button>
        <DateInput value={from} onChange={(e) => e.target.value && setPicked(e.target.value)} aria-label="From" />
        <Button kind="quiet" compact onClick={() => setPicked(addDays(from, 7))}>Week after →</Button>
        {picked && picked !== today ? (
          <Button kind="quiet" compact onClick={() => setPicked(null)}>This week</Button>
        ) : null}
        <span className="meta">{halls.length} halls</span>
      </div>
      {q.isLoading ? <p className="meta">Reading the halls…</p> : null}
      {q.error && !q.data ? <p className="meta" role="alert">The halls could not be read — try again.</p> : null}
      {halls.length ? (
        <div className="hall-diary-grid" style={{ gridTemplateColumns: `180px repeat(${days.length}, minmax(120px, 1fr))` }}>
          <div className="hd-corner" />
          {days.map((d) => (
            <div key={d} className={`hd-day${d === today ? " today" : ""}`}>{dayHead(d)}</div>
          ))}
          {halls.map((h) => (
            <HallRow key={h.id} hall={h} days={days} today={today} onReport={onReport} />
          ))}
        </div>
      ) : !q.isLoading ? (
        <p className="meta">No halls yet. They are added in the console under Events and catering › Halls.</p>
      ) : null}
      <div className="hall-legend">
        <span><i className="lg conf" />Confirmed (reserved)</span>
        <span><i className="lg held" />Held (Negotiation or Set up)</span>
        <span><i className="lg asked" />Asked about at Inquiry</span>
      </div>
    </section>
  );
}

function HallRow({ hall, days, today, onReport }: {
  hall: { id: string; name: string; capacity: number; isAvailable: boolean; isDeficient: boolean; bookings: DiaryBooking[] };
  days: string[];
  today: string | null;
  onReport: (hall: { id: string; name: string }) => void;
}) {
  return (
    <>
      <div className="hd-hall">
        <b>{hall.name}</b>
        <span className="meta">{hall.capacity} people</span>
        {hall.isDeficient ? <span className="hd-flag bad">Fault reported</span> : !hall.isAvailable ? <span className="hd-flag bad">Not in use</span> : null}
        <Button kind="quiet" compact onClick={() => onReport({ id: hall.id, name: hall.name })}>Faults</Button>
      </div>
      {days.map((d) => {
        const list = hall.bookings.filter((b) => b.date === d);
        return (
          <div key={d} className={`hd-cell${d === today ? " today" : ""}`}>
            {list.map((b) => (
              <Link
                key={b.allocationId}
                href={`/bookings/${b.entryId}`}
                className={`hd-bk ${b.state === "CONFIRMED" ? "conf" : b.state === "HELD" ? "held" : "asked"}`}
                title={`${STATE_WORD[b.state] ?? b.state} · ${b.entryId}${b.who ? ` · ${b.who}` : ""}`}
              >
                <span className="hd-time">{b.startTime}–{b.endTime}</span>
                <span className="hd-title">{b.title}{b.people ? ` · ${b.people}` : ""}</span>
                {b.who ? <span className="hd-who">{b.who}</span> : null}
              </Link>
            ))}
          </div>
        );
      })}
    </>
  );
}
