"use client";

/**
 * Add an event (2026-12-10, docs/claude-notes/events-and-catering.md; operator: "say a guest is
 * already in or booked, and they say they want to book conference as well … choose the entry number
 * … and then for conference generate another entry number attached to the booking"). The event is
 * its own booking under this booking's enquiry, opened once made; the hall can be picked here or on it.
 */
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { ApiError } from "@/lib/api/client";
import { listSpaces } from "@/lib/api/rooms";
import { addEventToBooking, type HallHireKind } from "@/lib/api/events";
import { DateInput, TimeInput } from "@/components/ds/date-input";
import { Choice, DsDialog, type ChangeBookingItem } from "./kit";
import type { EntryDetail } from "@/types/api";

const HIRE: Array<readonly [HallHireKind, string]> = [
  ["FULL_DAY", "Full day"],
  ["HALF_DAY", "Half day"],
  ["HOURLY", "By the hour"],
] as const;

export function useAddEvent(entry: EntryDetail): { item: ChangeBookingItem | null; dialog: ReactNode } {
  const [open, setOpen] = useState(false);
  if (entry.kind === "EVENT" || !(entry.status === "ACTIVE" || entry.status === "PARKED")) return { item: null, dialog: null };
  return {
    item: {
      key: "add-event",
      label: "Add an event",
      note: "A hall for this guest or party — a meeting, a dinner, a celebration. It is its own booking under this enquiry.",
      onSelect: () => setOpen(true),
    },
    dialog: open ? <AddEventDialog entry={entry} onClose={() => setOpen(false)} /> : null,
  };
}

function AddEventDialog({ entry, onClose }: { entry: EntryDetail; onClose: () => void }) {
  const { session } = useSession();
  const router = useRouter();
  const today = useHotelDay()?.today ?? "";
  const spaces = useQuery({ queryKey: ["spaces"], queryFn: () => listSpaces(session!), enabled: !!session });
  const halls = (spaces.data?.items ?? []).filter((s) => s.spaceType === "HALL" && s.isAvailable);
  const [title, setTitle] = useState("");
  const [people, setPeople] = useState(String(entry.guestCount ?? ""));
  const [date, setDate] = useState(entry.checkInDate && entry.checkInDate.slice(0, 10) >= today ? entry.checkInDate.slice(0, 10) : today);
  const [spaceId, setSpaceId] = useState("");
  const [hire, setHire] = useState<HallHireKind>("FULL_DAY");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [setup, setSetup] = useState("");
  const hall = spaceId || halls[0]?.id || "";

  const make = useMutation({
    mutationFn: () => {
      const n = Number(people);
      if (!title.trim()) throw new Error("Say what the event is");
      if (!Number.isInteger(n) || n < 1) throw new Error("Say how many people");
      if (hire !== "FULL_DAY" && (!start || !end)) throw new Error("Pick the times");
      return addEventToBooking(session!, entry.id, {
        title: title.trim(),
        people: n,
        day: hall && date ? { date, spaceId: hall, hireKind: hire, startTime: start || null, endTime: end || null, people: n, setupStyle: setup.trim() || null } : null,
      });
    },
    onSuccess: (r) => {
      if (r.hallRefused) toast.warning(`The event is made, but the hall was not taken: ${r.hallRefused}`, { duration: 12000 });
      else toast.success(`The event is made: ${r.entryId}`);
      onClose();
      router.push(`/bookings/${r.entryId}`);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : (e as Error).message),
  });

  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      title="Add an event"
      footer={
        <>
          <Button kind="quiet" onClick={onClose}>Cancel</Button>
          <Button kind="primary" className="go" state={make.isPending ? "inert" : "default"} onClick={() => make.mutate()}>
            {make.isPending ? "Making it…" : "Make the event booking"}
          </Button>
        </>
      }
    >
      <div className="ev-form">
        <label className="field wide">
          <span>What it is</span>
          <input className="input" value={title} placeholder="Birthday dinner, board meeting, workshop" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field narrow">
          <span>People</span>
          <input className="input" type="number" min={1} value={people} onChange={(e) => setPeople(e.target.value)} />
        </label>
        <label className="field narrow">
          <span>Day</span>
          <DateInput value={date} min={today || undefined} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="field wide">
          <span>Hall</span>
          <select className="input" value={hall} onChange={(e) => setSpaceId(e.target.value)}>
            {halls.map((h) => (
              <option key={h.id} value={h.id}>{h.name} · {h.capacity} people</option>
            ))}
          </select>
        </label>
        <div className="field wide">
          <span>Hire</span>
          <Choice options={HIRE} value={hire} onChange={setHire} />
        </div>
        {hire !== "FULL_DAY" ? (
          <>
            <label className="field narrow">
              <span>From</span>
              <TimeInput value={start} onChange={(e) => setStart(e.target.value)} aria-label="From" />
            </label>
            <label className="field narrow">
              <span>To</span>
              <TimeInput value={end} onChange={(e) => setEnd(e.target.value)} aria-label="To" />
            </label>
          </>
        ) : null}
        <label className="field wide">
          <span>Set up as</span>
          <input className="input" value={setup} placeholder="Round tables, classroom" onChange={(e) => setSetup(e.target.value)} />
        </label>
        <p className="meta wide">The event gets its own booking number under {entry.inquiryId}; the meals and the price are worked on it.</p>
      </div>
    </DsDialog>
  );
}
