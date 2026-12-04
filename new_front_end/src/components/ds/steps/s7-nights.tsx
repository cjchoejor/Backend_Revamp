"use client";

/**
 * Stay — the nights (SS03 amendment T2; prototype `V16.stayBase` "The nights").
 *
 * One row per night of the stay: whether it is on this booking's bill, and the room charges posted for
 * it (each room's own line, never added up here). Read from the server (2026-12-04): the booking read
 * carries only the newest 100 lines of a bill, and on a long stay the card called every earlier night
 * "not on this bill" (ENT-20261122-0003, 309 lines). The server answers each night with the same rule
 * the move to Check-out and settlement use — every room held that night carries its room charge — so the
 * card, the gate and settlement cannot disagree. The step's gate is every night of the stay on the bill.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip } from "@/design-system";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { useSession } from "@/hooks/use-session";
import { runNightAudit } from "@/lib/api/in-stay";
import { getStayNights, type StayNight } from "@/lib/api/folio-days";
import { fmtDate, fmtDay, money } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { Live, StepCard, atLeast, toastRefusal, useRefreshEntry } from "./kit";
import { DateInput } from "@/components/ds/date-input";

/** Every night of a stay, `YYYY-MM-DD` — calendar arithmetic only. */
export function stayNights(checkIn?: string | null, checkOut?: string | null): string[] {
  if (!checkIn || !checkOut) return [];
  const start = Date.parse(`${checkIn.slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${checkOut.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  const out: string[] = [];
  for (let t = start, n = 0; t < end && n < 366; t += 86_400_000, n++) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** "28 and 29 Nov", "30 Nov and 1 Dec" — several nights in the desk's words. */
export function nightsWord(days: readonly string[]): string {
  const sorted = [...days].sort();
  const parts = sorted.map((d, i) => {
    const next = sorted[i + 1];
    return next && next.slice(0, 7) === d.slice(0, 7) ? String(Number(d.slice(8, 10))) : fmtDay(d);
  });
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** Each night of the stay and whether it is on this booking's bill — the server's answer. */
export function useStayNights(entry: Pick<EntryDetail, "id" | "updatedAt">, enabled = true) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["stay-nights", entry.id, entry.updatedAt],
    queryFn: () => getStayNights(session!, entry.id),
    enabled: !!session && enabled,
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });
}

export function NightsCard({
  entry,
  setNightAuditOk,
}: {
  entry: EntryDetail;
  setNightAuditOk: (v: boolean) => void;
}) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const hotel = useHotelDay();
  const read = useStayNights(entry);
  const data = read.data && read.data.entryId === entry.id ? read.data : null;
  const today = hotel?.today ?? data?.hotelToday ?? null;
  const elevated = atLeast(session?.actorLevel, "L2");
  const nights: StayNight[] = data?.nights ?? [];
  const lastNight = data?.lastNight ?? "";
  const missing = data?.missing ?? [];

  // The gate, as the move to Check-out asks it: every night of the stay on this booking's bill. Not
  // known yet reads as not met — never as met.
  const allOnBill = !!data && nights.every((n) => n.onBill);
  useEffect(() => {
    setNightAuditOk(allOnBill);
  }, [allOnBill, setNightAuditOk]);

  // Which night to post: the one picked, else the earliest night up to tonight not on the bill.
  const firstOpen = nights.find((n) => (n.ended || n.date === today) && !n.onBill)?.date ?? "";
  const [picked, setPicked] = useState<string | null>(null);
  const runDate = picked ?? firstOpen;
  const runFuture = !today || (!!runDate && runDate > today);
  const runDone = !!runDate && !!nights.find((n) => n.date === runDate)?.onBill;

  const after = () => refresh([["night-audit"], ["stay-nights", entry.id], ["early-departure-preview", entry.id], ["folio-days", entry.id], ["folio-day-lines", entry.id]]);
  // The run is THIS booking's alone (2026-09-25, operator ruling): it posts the night's lines for this
  // stay and nothing for anyone else; the hotel's own run at 08:00 covers the house.
  const run = useMutation({
    mutationFn: (ymd: string) => runNightAudit(session!, `${ymd}T00:00:00.000Z`, entry.id),
    onSuccess: (out, ymd) => {
      if (out.posted > 0) toast.success(`${fmtDate(ymd)} is on this booking's bill — ${out.posted === 1 ? "one line" : `${out.posted} lines`} posted`);
      else toast.message(`${fmtDate(ymd)} was already on this booking's bill — nothing to post`);
      setPicked(null);
      after();
    },
    onError: (e) => toastRefusal(e, "The night could not be posted"),
  });
  // Every night missing, one after another (2026-12-04): a stay extended over nights already gone.
  const runAll = useMutation({
    mutationFn: async (days: string[]) => {
      let lines = 0;
      for (const d of days) lines += (await runNightAudit(session!, `${d}T00:00:00.000Z`, entry.id)).posted;
      return { days, lines };
    },
    onSuccess: ({ days }) => {
      toast.success(`${nightsWord(days)} ${days.length === 1 ? "is" : "are"} on this booking's bill now`);
      setPicked(null);
      after();
    },
    onError: (e) => {
      toastRefusal(e, "The nights could not all be posted");
      after();
    },
  });
  const busy = run.isPending || runAll.isPending;

  const status = (n: StayNight) => {
    if (n.onBill) {
      if (n.roomCharges.length === 0) return <Chip tone="quiet">{n.hotelRun === "COMPLETE" ? "audited" : "nothing to post"}</Chip>;
      return (
        <Chip tone="success" icon="check">
          {n.hotelRun === "COMPLETE" ? "audited" : n.date === today ? "posted tonight, ahead of the hotel's run" : "posted for this booking"}
        </Chip>
      );
    }
    if (!today) return <Chip tone="quiet">…</Chip>;
    if (n.ended || n.date === today) {
      return (
        <span className="row-acts" style={{ alignItems: "center" }}>
          {n.ended ? <Chip tone="danger">not on this bill</Chip> : <Chip tone="quiet">tonight</Chip>}
          {elevated ? (
            <Live>
              <Button kind="quiet" compact state={busy ? "inert" : "default"} onClick={() => run.mutate(n.date)}>
                {n.date === today ? "Post tonight" : "Post it"}
              </Button>
            </Live>
          ) : null}
        </span>
      );
    }
    return <Chip tone="quiet">ahead</Chip>;
  };

  return (
    <StepCard flow="nights" title="The nights" icon="clock">
      {read.isError && !data ? (
        <p className="stop-ink" role="alert">
          The nights could not be read — they read again by themselves
        </p>
      ) : !data ? (
        <span className="meta">Reading the nights…</span>
      ) : nights.length === 0 ? (
        <span className="meta">No stay dates on record.</span>
      ) : (
        <>
          {missing.length > 0 ? (
            <div className="nights-missing" role="alert" data-nights-missing>
              <b className="stop-ink">
                {nightsWord(missing)} {missing.length === 1 ? "is" : "are"} not on this booking&rsquo;s bill
              </b>
              {elevated ? (
                <Live>
                  <Button className="go" compact state={busy ? (runAll.isPending ? "working" : "inert") : "default"} workingLabel="Posting…" onClick={() => runAll.mutate(missing)}>
                    {missing.length === 1 ? "Post it" : `Post the ${missing.length} nights`}
                  </Button>
                </Live>
              ) : (
                <span className="meta">The FOM posts {missing.length === 1 ? "it" : "them"}</span>
              )}
            </div>
          ) : null}
          <table className="table compact">
            <thead>
              <tr>
                <th>Night</th>
                <th>On the bill</th>
                <th>Room charge · net</th>
              </tr>
            </thead>
            <tbody>
              {nights.map((n) => (
                <tr key={n.date} className="static" data-night={n.date}>
                  <td>
                    {fmtDate(n.date)}
                    {n.date === lastNight ? <span className="meta"> · the last night</span> : null}
                  </td>
                  <td>{status(n)}</td>
                  <td className="money">
                    {n.roomCharges.length === 0 ? (
                      <span className="dash">—</span>
                    ) : (
                      n.roomCharges.map((l, i) => (
                        <span key={l.lineId}>
                          {i > 0 ? <span className="meta"> · </span> : null}
                          {l.roomNumber && n.roomCharges.length > 1 ? <span className="meta">Room {l.roomNumber} </span> : null}
                          {/* A night put right after a change tonight (2026-10-29) — the ledger's own line, named. */}
                          {l.correction ? <span className="meta">put right </span> : null}
                          {money(l.amount)}
                        </span>
                      ))
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <Live>
        <div className="row-acts" style={{ marginTop: 12, alignItems: "flex-end" }}>
          {elevated ? (
            <>
              <div className="field" style={{ width: 180 }}>
                <label>Night to post</label>
                <DateInput
                  className="input"
                  value={runDate}
                  max={today && lastNight && lastNight < today ? lastNight : (today ?? undefined)}
                  min={nights[0]?.date}
                  disabled={!today}
                  title={today ? undefined : "checking today's date at the hotel…"}
                  onChange={(e) => setPicked(e.target.value)}
                />
              </div>
              <Button
                kind="secondary"
                compact
                state={run.isPending ? "working" : !runDate || runFuture || runDone || busy ? "inert" : "default"}
                title={
                  !today
                    ? "checking today's date at the hotel…"
                    : !runDate
                      ? "every night up to tonight is on the bill"
                      : runFuture
                        ? "a night ahead of today cannot be posted"
                        : runDone
                          ? "this night is already on the bill"
                          : undefined
                }
                workingLabel="Posting…"
                onClick={() => runDate && run.mutate(runDate)}
              >
                {runDate ? `Post the night · ${fmtDay(runDate)}` : "Post the night"}
              </Button>
            </>
          ) : (
            <Button kind="secondary" compact state="inert" unlockRole="FOM" reason="Posting a night for this booking">
              Post the night
            </Button>
          )}
        </div>
      </Live>
    </StepCard>
  );
}
