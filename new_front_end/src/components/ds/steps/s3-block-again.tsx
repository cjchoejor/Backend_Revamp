"use client";

/**
 * The block ended, and then the guest confirmed (2026-12-01, operator, on the hotel's
 * ENT-20261130-0008: "sometimes the guest can also confirm later like this, so we need a button to
 * move it to reserve"). Move to Reserve itself asks for the new block time and goes on: one press,
 * where it took Set block time and then Move to Reserve. The FOM's or GM's call, as a new block time
 * after the block ended always was.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/design-system/components/primitives";
import { DateInput, TimeInput } from "@/components/ds/date-input";
import { useSession } from "@/hooks/use-session";
import { setCommittedHoldExpiry } from "@/lib/api/reservation-setup";
import { fmtDateTime, hotelFormParts } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { DsDialog, toastRefusal } from "./kit";

export function BlockAgainDialog({
  ended,
  tz,
  onClose,
  onBlocked,
}: {
  /** The stays whose block ended — one, or every such stay of a trip viewed together. */
  ended: EntryDetail[];
  tz: string;
  onClose: () => void;
  /** Called once every stay's rooms are blocked again: the move to Reserve goes on from there. */
  onBlocked: () => void;
}) {
  const { session } = useSession();
  const seed = hotelFormParts(new Date(Date.now() + 60 * 60_000).toISOString(), tz);
  const [date, setDate] = useState(seed.date);
  const [time, setTime] = useState(seed.time);
  const endedAt = ended[0]?.committedHold?.expiresAt ?? null;

  const save = useMutation({
    mutationFn: async () => {
      for (const e of ended) {
        await setCommittedHoldExpiry(session!, e.id, { date, time, reason: "The guest confirmed after the block ended" });
      }
    },
    onSuccess: () => {
      onClose();
      onBlocked();
    },
    onError: (e) => toastRefusal(e, "The rooms were not blocked again"),
  });

  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={save.isPending}
      width={520}
      title="The block ended — block the rooms again"
      caseLines={[ended.map((e) => e.id).join(" · "), endedAt ? `ended ${fmtDateTime(endedAt, tz)}` : "the block ended"]}
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button className="go" state={save.isPending ? "working" : date && time ? "default" : "inert"} workingLabel="Blocking…" onClick={() => save.mutate()}>
            Block and move to Reserve
          </Button>
        </>
      }
    >
      <div className="form2">
        <div className="field">
          <label>Blocked until · day</label>
          <DateInput className="input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label>Blocked until · time</label>
          <TimeInput className="input" value={time} onChange={(e) => setTime(e.target.value)} />
        </div>
      </div>
    </DsDialog>
  );
}
