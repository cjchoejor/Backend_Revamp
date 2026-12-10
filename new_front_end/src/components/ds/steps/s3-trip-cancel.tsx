"use client";

import { roomStays } from "@/lib/ds/trip-stays";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { StayDates } from "@/components/ds/stay-dates";
import { useSession } from "@/hooks/use-session";
import { ApiError } from "@/lib/api/client";
import { cancelEntryAtS3, cancelEntryAtS5, declineEntry, previewTripCancellation } from "@/lib/api/reservation-setup";
import { money, plural } from "@/lib/ds/format";
import { STEP_NAMES } from "@/lib/ds/steps";
import type { EntryDetail, TripStaySummary } from "@/types/api";
import { useRefundHow } from "./cancel-figures";
import { InlineWay, ReasonDialog, atLeast, useCloseAlsoWay, useRefreshEntry } from "./kit";

/**
 * Cancel booking on a booking with more than one stay asks which stays (2026-11-09 viewing together;
 * since 2026-11-30 always, from Inquiry to Arrival, operator: "sometimes when guest cancels, they cancel
 * both their entries, and user dont have to individually get into the entry and cancel it one by one").
 *
 * Each stay goes through its own step's cancellation, in stay order, and a stay refused is named: at
 * Inquiry or Negotiation it is turned down (nothing is charged); at Set up it is cancelled with its
 * charge and refund; at Reserve, Arrival or Check-in it is the FOM's. From Set up every figure is the
 * server's, stay by stay, with any money that moves between the bills (money paid for the trip is one pot).
 */
export function TripCancelWay(props: { entry: EntryDetail; word?: "booking" | "inquiry" }) {
  return <InlineWay render={(done) => <TripCancelForm {...props} onClose={done} />} />;
}

/** The stays of this booking's enquiry still going — a booking with two or more asks which to cancel. */
export function liveTripStays(entry: EntryDetail): TripStaySummary[] {
  return roomStays(entry.inquiry?.entries).filter((s) => s.status === "ACTIVE" || s.status === "PARKED");
}

export function tripCancelApplies(entry: EntryDetail): boolean {
  return liveTripStays(entry).length > 1;
}

/** Whether this person may cancel at least one of the trip's stays (a reserved stay is the FOM's). */
export function tripHasStayToCancel(entry: EntryDetail, fom: boolean): boolean {
  return liveTripStays(entry).some((s) => wayFor(s.id === entry.id ? entry.currentStage : s.currentStage, fom).ok);
}

const stepWord = (stage: string | null | undefined) => STEP_NAMES[Number(String(stage ?? "").replace(/\D/g, "")) - 1] ?? "";

type Way = { kind: "DECLINE" | "S3" | "S5"; ok: boolean; why: string | null };

/** How a stay at its step is cancelled, and whether this person may. */
function wayFor(stage: string | null | undefined, fom: boolean): Way {
  if (stage === "S1" || stage === "S2") return { kind: "DECLINE", ok: true, why: null };
  if (stage === "S3") return { kind: "S3", ok: true, why: null };
  if (stage === "S4" || stage === "S5" || stage === "S6") return { kind: "S5", ok: fom, why: fom ? null : "Reserved — the FOM cancels it" };
  if (stage === "S7" || stage === "S8") return { kind: "S5", ok: false, why: "The guest is staying — use Leaving early on that stay" };
  return { kind: "S5", ok: false, why: "It cannot be cancelled now" };
}

function TripCancelForm({ entry, word = "booking", onClose }: { entry: EntryDetail; word?: "booking" | "inquiry"; onClose: () => void }) {
  const { session } = useSession();
  const closeWay = useCloseAlsoWay();
  const refresh = useRefreshEntry(entry.id);
  const gm = atLeast(session?.actorLevel, "L3");
  const fom = atLeast(session?.actorLevel, "L2");
  const all = roomStays(entry.inquiry?.entries);
  // Numbered as the booking's head numbers them.
  const stayNoOf = (id: string) => all.findIndex((s) => s.id === id) + 1;
  const ordered = liveTripStays(entry).sort((a, b) => stayNoOf(a.id) - stayNoOf(b.id));
  const wayOf = (s: TripStaySummary) => wayFor(s.id === entry.id ? entry.currentStage : s.currentStage, fom);
  const [picked, setPicked] = useState<string[]>([]);
  // Whose charge is waived, stay by stay (2026-11-30, operator: "when we waive, which one are we
  // waiving it for"). The GM's.
  const [waived, setWaived] = useState<string[]>([]);
  const chosen = ordered.filter((s) => picked.includes(s.id) && wayOf(s).ok);
  const priced = chosen.filter((s) => wayOf(s).kind !== "DECLINE").map((s) => s.id);
  const free = chosen.filter((s) => wayOf(s).kind === "DECLINE");
  const canPick = ordered.filter((s) => wayOf(s).ok);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const waiveIds = gm ? waived.filter((id) => priced.includes(id)) : [];
  const toggleWaive = (id: string) => setWaived((w) => (w.includes(id) ? w.filter((x) => x !== id) : [...w, id]));

  const preview = useQuery({
    queryKey: ["trip-cancel-preview", entry.id, priced, waiveIds],
    queryFn: () => previewTripCancellation(session!, entry.id, { stayIds: priced, waiveIds }),
    enabled: !!session && priced.length > 0,
    staleTime: 0,
    retry: false,
  });

  // How any refund goes back; the bank is asked when a stay's refund goes through one (2026-11-12).
  const refund = useRefundHow({
    trip: {
      refundDue: (preview.data?.totalRefund ?? 0) > 0,
      ways: (preview.data?.stays ?? []).filter((s) => s.refund > 0).map((s) => s.refundWayItCame ?? "").filter(Boolean),
    },
  });

  const run = useMutation({
    mutationFn: async (reason: string) => {
      const failed: Array<{ id: string; message: string }> = [];
      const done: string[] = [];
      for (const st of chosen) {
        try {
          const way = wayOf(st);
          if (way.kind === "DECLINE") await declineEntry(session!, st.id, reason);
          else {
            const body = { reason, ...(waiveIds.includes(st.id) ? { penaltyWaiverRequested: true } : {}), ...refund.body };
            if (way.kind === "S3") await cancelEntryAtS3(session!, st.id, body);
            else await cancelEntryAtS5(session!, st.id, body);
          }
          done.push(st.id);
        } catch (e) {
          failed.push({ id: st.id, message: e instanceof ApiError ? e.message : "It could not be cancelled." });
        }
      }
      return { done, failed };
    },
    onSuccess: ({ done, failed }) => {
      for (const f of failed) toast.warning(`Stay ${stayNoOf(f.id)} was not cancelled — ${f.message}`);
      if (done.length) toast.success(`${done.map((id) => `Stay ${stayNoOf(id)}`).join(" and ")} cancelled`);
      refresh([
        ...ordered.flatMap((s) => [
          ["entry", s.id],
          ["payment-status", s.id],
          ["billing-summary", s.id],
        ]),
        ["trip-together"],
        ["trip-quotation"],
        ["trip-proforma"],
        ["trip-voucher"],
        ["rooms"],
        ["rooms-catalog"],
        ["room-chart"],
      ]);
      if (done.length) {
        setPicked([]);
        onClose();
        closeWay();
      }
    },
  });

  const p = preview.data;
  const waiting = priced.length > 0 && (preview.isLoading || preview.isFetching);
  const refused = priced.length > 0 && preview.isError ? (preview.error instanceof ApiError ? preview.error.message : "The figures could not be read.") : null;
  const label = word === "inquiry" ? "inquiry" : "booking";
  const allPicked = canPick.length > 0 && canPick.every((s) => picked.includes(s.id));
  return (
    <ReasonDialog
      open
      danger
      onClose={onClose}
      busy={run.isPending}
      title="Which stays are cancelled?"
      lead={<>This booking has {plural(ordered.length, "stay")}. Tick the ones the guest is cancelling — one, some or all. A stay you leave out carries on. This cannot be undone.</>}
      confirmLabel={chosen.length > 1 ? `Cancel ${plural(chosen.length, "stay")}` : `Cancel the ${chosen.length ? "stay" : label}`}
      placeholder="what the guest or the booker said"
      onConfirm={(r) => run.mutate(r)}
      extraValid={chosen.length > 0 && !waiting && !refused && !(priced.length > 0 && refund.missing)}
      extraReason={chosen.length === 0 ? "tick at least one stay" : refused ? refused : waiting ? "reading the figures" : (refund.missing ?? "reading the figures")}
    >
      {canPick.length > 1 ? (
        <div style={{ marginBottom: 8 }}>
          <Button kind="quiet" compact onClick={() => setPicked(allPicked ? [] : canPick.map((s) => s.id))}>
            {allPicked ? "Untick all" : `Tick all ${plural(canPick.length, "stay")}`}
          </Button>
        </div>
      ) : null}
      <div className="arrival-pick">
        {ordered.map((st) => {
          const way = wayOf(st);
          const on = way.ok && picked.includes(st.id);
          return (
            <label key={st.id} className={`arrival-row${on ? " on" : ""}${way.ok ? "" : " shut"}`} title={way.why ?? undefined}>
              <input type="checkbox" checked={on} disabled={!way.ok} onChange={() => toggle(st.id)} />
              <b>Stay {stayNoOf(st.id)}</b>
              <StayDates checkIn={st.checkInDate} checkOut={st.checkOutDate} />
              <span className="sm">
                at {stepWord(st.id === entry.id ? entry.currentStage : st.currentStage)}
                {st.status === "PARKED" ? " · parked" : ""}
                {st.id === entry.id ? " · this one" : ""}
              </span>
              <span className="mono sm muted">{st.id}</span>
              {way.why ? <span className="sm stop-ink">{way.why}</span> : null}
            </label>
          );
        })}
      </div>
      {refused ? (
        <p className="rct-refusal" role="alert" style={{ marginTop: 10, marginBottom: 0 }}>
          <span className="ic" aria-hidden="true">
            !
          </span>
          {refused}
        </p>
      ) : null}
      {free.length ? (
        <p className="sm" style={{ margin: "10px 0 0" }}>
          {free.map((s) => `Stay ${stayNoOf(s.id)}`).join(" and ")} {free.length === 1 ? "is" : "are"} not set up yet — nothing is charged; the rooms
          picked for {free.length === 1 ? "it" : "them"} go back on sale.
        </p>
      ) : null}
      {priced.length > 0 && p ? (
        <div style={{ marginTop: 12 }} data-trip-cancel-figures>
          <table className="table compact">
            <thead>
              <tr>
                <th>Stay</th>
                <th style={{ textAlign: "right" }}>Held for it</th>
                <th style={{ textAlign: "right" }}>Charged</th>
                <th style={{ textAlign: "right" }}>Refunded</th>
                {gm ? <th style={{ textAlign: "center" }}>Waive the charge</th> : null}
              </tr>
            </thead>
            <tbody>
              {p.stays.map((s) => {
                const isWaived = s.waived === true;
                const nothing = s.chargeCapped <= 0;
                return (
                  <tr key={s.entryId} className="static" data-stay-waived={isWaived ? "yes" : "no"}>
                    <td className="nowrap">Stay {stayNoOf(s.entryId)}</td>
                    <td className="money" style={{ textAlign: "right" }}>
                      {money(s.advanceReceived)}
                    </td>
                    <td className="money" style={{ textAlign: "right" }}>
                      {money(s.charge)}
                      {isWaived ? (
                        <span className="sub ok-ink">waived · the terms ask {money(s.chargeCapped)}</span>
                      ) : s.chargeBeforeCap > s.chargeCapped ? (
                        <span className="sub">the terms ask {money(s.chargeBeforeCap)}</span>
                      ) : null}
                      {s.rule ? <span className="sub" data-cancel-rule>{s.rule}</span> : null}
                    </td>
                    <td className="money" style={{ textAlign: "right" }}>
                      {money(s.refund)}
                    </td>
                    {gm ? (
                      <td style={{ textAlign: "center" }} title={nothing && !isWaived ? "Nothing is charged, so there is nothing to waive" : undefined}>
                        <input
                          type="checkbox"
                          aria-label={`Waive the charge on Stay ${stayNoOf(s.entryId)}`}
                          checked={isWaived}
                          disabled={nothing && !isWaived}
                          onChange={() => toggleWaive(s.entryId)}
                        />
                        {nothing && !isWaived ? <span className="sub muted">nothing to waive</span> : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {p.moves.length ? (
            <ul className="sm" style={{ margin: "8px 0 0", paddingLeft: 18 }} data-trip-moves>
              {p.moves.map((m, i) => (
                <li key={i}>
                  <b>{money(m.amount)}</b> moves from Stay {stayNoOf(m.fromEntryId)}&rsquo;s bill to Stay {stayNoOf(m.toEntryId)}&rsquo;s
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {priced.length > 0 ? (
        <>
          {!gm && p?.stays.some((s) => s.chargeCapped > 0) ? <p className="meta">Only the GM can waive a cancellation charge.</p> : null}
          {gm && p?.stays.some((s) => s.waived) ? <WaivedLine stays={p.stays} stayNoOf={stayNoOf} /> : null}
          {refund.fields}
        </>
      ) : null}
    </ReasonDialog>
  );
}

/** Whose charge is waived and who still pays, in words. */
function WaivedLine({ stays, stayNoOf }: { stays: Array<{ entryId: string; waived?: boolean }>; stayNoOf: (id: string) => number }) {
  const names = (list: typeof stays) => list.map((s) => `Stay ${stayNoOf(s.entryId)}`).join(" and ");
  const off = stays.filter((s) => s.waived);
  const pay = stays.filter((s) => !s.waived);
  return (
    <p className="sm ok-ink" style={{ margin: "8px 0 0" }} data-waived-for>
      Charge waived for {names(off)}, on your authority as GM.
      {pay.length ? ` ${names(pay)} still ${pay.length === 1 ? "pays its" : "pay their"} charge.` : ""}
    </p>
  );
}
