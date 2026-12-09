"use client";

/**
 * How the bills go, when an enquiry has rooms and an event (2026-12-10,
 * docs/claude-notes/events-and-catering.md): one bill for everything, a room bill and a food bill,
 * or each guest their own room with the event to the party. Picked here, no default. The bills each
 * way are the bills as they stand — the server's, from the bookings' own bills — and always add up
 * to the same total.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import { ApiError } from "@/lib/api/client";
import { getBillWays, setBillWay, type BillWay } from "@/lib/api/events";
import { money } from "@/lib/ds/format";
import { Choice, StepCard } from "./kit";
import type { EntryDetail } from "@/types/api";

const OPTIONS: ReadonlyArray<readonly [BillWay, string]> = [
  ["ONE_BILL", "One bill for everything"],
  ["ROOMS_AND_FOOD", "A room bill and a food bill"],
  ["EACH_GUEST", "Each guest their own room"],
] as const;

export function BillWayCard({ entry }: { entry: EntryDetail }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const hasEvent = (entry.inquiry?.entries ?? []).some((x) => x.kind === "EVENT") || entry.kind === "EVENT";
  const others = (entry.inquiry?.entries ?? []).filter((x) => x.id !== entry.id && x.status !== "CANCELLED" && x.status !== "EXPIRED");
  const on = hasEvent && others.length > 0;
  const q = useQuery({ queryKey: ["bill-way", entry.id, entry.inquiryId], queryFn: () => getBillWays(session!, entry.id), enabled: !!session && on, refetchInterval: 30_000 });
  const set = useMutation({
    mutationFn: (w: BillWay) => setBillWay(session!, entry.id, w),
    onSuccess: () => {
      toast.success("Saved — for every booking of this enquiry");
      void qc.invalidateQueries({ predicate: (k) => JSON.stringify(k.queryKey).includes(entry.inquiryId) || JSON.stringify(k.queryKey).includes(entry.id) });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : (e as Error).message),
  });
  if (!on) return null;
  const bw = q.data;
  const bills = bw?.way ? bw.ways[bw.way] : null;
  return (
    <StepCard
      title="How the bills go"
      status={bw?.way ? bw.wayWords : <b className="warn-ink">Not picked yet — the rooms and the event are billed each on their own</b>}
    >
      <Choice options={OPTIONS} value={bw?.way ?? null} onChange={(w) => set.mutate(w)} disabled={set.isPending} />
      {bw ? (
        <>
          <table className="ev-table" style={{ marginTop: 10 }}>
            <thead>
              <tr><th>Booking</th><th className="num">As priced</th><th className="num">On the bill now</th></tr>
            </thead>
            <tbody>
              {bw.bookings.map((b) => (
                <tr key={b.entryId}>
                  <td>{b.label}</td>
                  <td className="num">{money(b.priced)}</td>
                  <td className="num">{money(b.billed.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {bills ? (
            <>
              <table className="ev-table" style={{ marginTop: 10 }}>
                <thead>
                  <tr><th>Bill</th><th className="num">Total</th></tr>
                </thead>
                <tbody>
                  {bills.map((b) => (
                    <tr key={b.key}>
                      <td>
                        <b>{b.title}</b>
                        <div className="meta">to {b.to}</div>
                      </td>
                      <td className="num">
                        <b>{money(b.total)}</b>
                        <div className="meta">{money(b.net)} + SC {money(b.serviceCharge)} + GST {money(b.gst)}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className={bw.agree ? "ok-ink" : "stop-ink"} role="status" style={{ marginTop: 6 }}>
                <b>
                  {bills.length > 1 ? `${bills.map((b) => money(b.total)).join(" + ")} = ` : ""}
                  {money(bw.billedTotal)} on the bills so far{bw.agree ? ", the same whichever way" : " — the ways do not agree; tell the office"}
                </b>
              </p>
            </>
          ) : null}
        </>
      ) : q.isLoading ? <p className="meta">Reading the bills…</p> : null}
    </StepCard>
  );
}
