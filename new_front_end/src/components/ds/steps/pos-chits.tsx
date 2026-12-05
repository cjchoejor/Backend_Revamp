"use client";

/**
 * Chits waiting — restaurant bills charged to a guest's room that could not go on the bill by
 * themselves (2026-12-04, POS integration; docs/claude-notes/pos.md).
 *
 * A bill the restaurant's till charges to a room posts itself to the guest's folio. What waits here
 * is the rest: a room with nobody in it, a bill whose figures the PMS makes differently, a guest over
 * the credit limit, a booking already settled, and a posted bill the till has since voided. The desk
 * posts it (to this booking or another in house), the FOM refuses it, or the desk takes a voided one
 * off. Every figure is the server's; the card reads itself again every 15 s while it has something.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import {
  getEntryPosCharges,
  getInHouseRooms,
  getWaitingPosCharges,
  postPosCharge,
  refusePosCharge,
  takeOffPosCharge,
  type PosChit,
} from "@/lib/api/pos";
import { fmtDateTime, money } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { Choice, DsDialog, NotNow, ReasonDialog, StepCard, atLeast, toastRefusal, useRefreshEntry } from "./kit";

/** What the desk acts on: bills waiting, and posted bills the till voided. */
const needsTheDesk = (c: PosChit) => c.state === "WAITING" || c.voidWaiting;

/** Why "Post" cannot be pressed for this chit, in the desk's words — null when it can. */
function postHeld(c: PosChit, level: string | undefined): string | null {
  switch (c.waitingReason) {
    case "FIGURES_DIFFER":
      return "the till's figures must match first — refuse it and have the restaurant collect it";
    case "OUTLET_NOT_ALLOWED":
      return "this outlet's bills do not go to rooms";
    case "CREDIT_LIMIT":
      return atLeast(level, "L2") ? null : "the FOM accepts a bill over the credit limit";
    default:
      return null;
  }
}

function itemsWords(c: PosChit): string {
  const parts = c.items.filter((i) => i.quantity > 0).map((i) => `${i.name} ×${i.quantity}`);
  return parts.length > 4 ? `${parts.slice(0, 4).join(", ")} + ${parts.length - 4} more` : parts.join(", ");
}

function ChitRow({
  chit,
  tz,
  showBooking,
  onPost,
  onPostElsewhere,
  onRefuse,
  onTakeOff,
  busy,
}: {
  chit: PosChit;
  tz?: string;
  showBooking?: boolean;
  onPost: () => void;
  onPostElsewhere: () => void;
  onRefuse: () => void;
  onTakeOff: () => void;
  busy: boolean;
}) {
  const { session } = useSession();
  const fom = atLeast(session?.actorLevel, "L2");
  const held = postHeld(chit, session?.actorLevel);
  // When nothing here can be pressed by this person, one line says who can (never a reason under each button).
  const canPost = !chit.voidWaiting && !held;
  const canElsewhere = !chit.voidWaiting && (!held || chit.waitingReason === "CREDIT_LIMIT");
  const nobodyHere = !chit.voidWaiting && !canPost && !canElsewhere && !fom;
  return (
    <div className="notice next" role="status" data-pos-chit={chit.billId} style={{ marginTop: 10, flexWrap: "wrap", alignItems: "flex-start" }}>
      <span className="fom-wait-text" style={{ flex: "1 1 340px" }}>
        <b>
          {chit.outletName} · bill {chit.billId} · {chit.roomNumber ? `room ${chit.roomNumber}` : "the whole booking"}
          {chit.guestName ? ` · ${chit.guestName}` : ""} · <span className="money">{money(chit.total)}</span>
        </b>
        <span>
          {chit.serviceType} · {itemsWords(chit)} · served by {chit.servedBy}, {fmtDateTime(chit.settledAt, tz)}
          {showBooking && chit.entryId ? ` · ${chit.entryId}` : ""}
        </span>
        <span role="alert" style={{ color: "var(--danger)", fontWeight: 600 }}>
          {chit.voidWaiting
            ? `Voided at the till by ${chit.servedBy}${chit.voidReason ? `: "${chit.voidReason}"` : ""} — still on the bill`
            : chit.waitingWords ?? "Waiting"}
        </span>
        {nobodyHere ? <span className="sm">The FOM refuses it, and the restaurant collects it at the till.</span> : null}
      </span>
      <span style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-start" }}>
        {chit.voidWaiting ? (
          <Button className="go" state={busy ? "working" : "default"} workingLabel="Taking it off…" onClick={onTakeOff}>
            Take it off
          </Button>
        ) : (
          <>
            {chit.entryId ? (
              <Button className={canPost ? "go" : undefined} state={busy ? "working" : canPost ? "default" : "inert"} title={held ?? undefined} workingLabel="Posting…" onClick={onPost}>
                Post
              </Button>
            ) : null}
            <Button kind="secondary" state={canElsewhere && !busy ? "default" : "inert"} title={canElsewhere ? undefined : (held ?? undefined)} onClick={onPostElsewhere}>
              {chit.entryId ? "Post to another room" : "Post to a room"}
            </Button>
            <Button kind="secondary" state={fom && !busy ? "default" : "inert"} title={fom ? undefined : "the FOM refuses a bill"} onClick={onRefuse}>
              Refuse
            </Button>
          </>
        )}
      </span>
    </div>
  );
}

/** The rows and their dialogs, for a booking or for the whole hotel. */
function ChitRows({ chits, tz, showBooking, onChanged }: { chits: PosChit[]; tz?: string; showBooking?: boolean; onChanged: (chit: PosChit) => void }) {
  const { session } = useSession();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [elsewhere, setElsewhere] = useState<PosChit | null>(null);
  const [refusing, setRefusing] = useState<PosChit | null>(null);
  const [pick, setPick] = useState<string | null>(null);

  const inHouse = useQuery({
    queryKey: ["pos-in-house"],
    queryFn: () => getInHouseRooms(session!),
    enabled: !!session && !!elsewhere,
    staleTime: 0,
  });
  useEffect(() => {
    if (elsewhere) setPick(null);
  }, [elsewhere]);

  const post = useMutation({
    mutationFn: (v: { chit: PosChit; entryId?: string; roomNumber?: string }) => {
      setBusyId(v.chit.billId);
      return postPosCharge(session!, v.chit.billId, { entryId: v.entryId ?? null, roomNumber: v.roomNumber ?? null });
    },
    onSuccess: (chit) => {
      setElsewhere(null);
      toast.success(`${chit.outletName} bill ${chit.billId} posted to room ${chit.roomNumber} — its service charge and GST with it`);
      onChanged(chit);
    },
    onError: (e) => toastRefusal(e, "The bill could not be posted"),
    onSettled: () => setBusyId(null),
  });
  const refuse = useMutation({
    mutationFn: (v: { chit: PosChit; reason: string }) => {
      setBusyId(v.chit.billId);
      return refusePosCharge(session!, v.chit.billId, v.reason);
    },
    onSuccess: (chit) => {
      setRefusing(null);
      toast.success(`Bill ${chit.billId} refused — nothing went on the bill`);
      onChanged(chit);
    },
    onError: (e) => toastRefusal(e, "The bill could not be refused"),
    onSettled: () => setBusyId(null),
  });
  const takeOff = useMutation({
    mutationFn: (chit: PosChit) => {
      setBusyId(chit.billId);
      return takeOffPosCharge(session!, chit.billId);
    },
    onSuccess: (chit) => {
      toast.success(
        chit.correctionLineId
          ? `Bill ${chit.billId} taken off — its service charge and GST with it`
          : `The FOM is asked to take bill ${chit.billId} off the settled bill`,
      );
      onChanged(chit);
    },
    onError: (e) => toastRefusal(e, "The bill could not be taken off"),
    onSettled: () => setBusyId(null),
  });

  const rooms = inHouse.data?.rooms ?? [];
  const options = useMemo(
    () =>
      rooms.map(
        (r) => [`${r.entryId}|${r.roomNumber}`, `Room ${r.roomNumber} · ${r.guests.join(", ") || r.bookingName || "guest"} · ${r.entryId}`] as const,
      ),
    [rooms],
  );
  const [pickEntry, pickRoom] = pick ? pick.split("|") : [null, null];

  return (
    <>
      {chits.map((c) => (
        <ChitRow
          key={c.billId}
          chit={c}
          tz={tz}
          showBooking={showBooking}
          busy={busyId === c.billId}
          onPost={() => post.mutate({ chit: c })}
          onPostElsewhere={() => setElsewhere(c)}
          onRefuse={() => setRefusing(c)}
          onTakeOff={() => takeOff.mutate(c)}
        />
      ))}

      <DsDialog
        open={!!elsewhere}
        onClose={() => setElsewhere(null)}
        closeX
        title="Post to a room"
        caseLines={elsewhere ? [`${elsewhere.outletName} · bill ${elsewhere.billId}`, `${money(elsewhere.total)} · the till said room ${elsewhere.roomNumber}`] : []}
        busy={post.isPending}
        footer={
          <>
            <NotNow onClick={() => setElsewhere(null)} busy={post.isPending} />
            <Button
              className="go"
              state={post.isPending ? "working" : pick ? "default" : "inert"}
              reason={pick ? undefined : "pick the room"}
              workingLabel="Posting…"
              onClick={() => elsewhere && pickEntry && post.mutate({ chit: elsewhere, entryId: pickEntry, roomNumber: pickRoom ?? undefined })}
            >
              Post
            </Button>
          </>
        }
      >
        {inHouse.isLoading ? <p className="sm">Reading who is in house…</p> : null}
        {inHouse.data && !rooms.length ? (
          <p className="notice stop" role="alert">
            Nobody is in house — the bill cannot go to a room. Refuse it and have the restaurant collect it.
          </p>
        ) : null}
        {rooms.length ? <Choice options={options} value={pick} onChange={setPick} /> : null}
      </DsDialog>

      <ReasonDialog
        open={!!refusing}
        onClose={() => setRefusing(null)}
        title="Refuse the bill"
        caseLines={refusing ? [`${refusing.outletName} · bill ${refusing.billId} · room ${refusing.roomNumber}`, money(refusing.total)] : []}
        confirmLabel="Refuse it"
        danger
        busy={refuse.isPending}
        placeholder="e.g. the guest says it is not theirs — the restaurant collects it"
        onConfirm={(reason) => refusing && refuse.mutate({ chit: refusing, reason })}
      />
    </>
  );
}

/** On Stay and Check-out: this booking's restaurant bills waiting for the desk. Nothing when none wait. */
export function ChitsWaitingCard({ entry, tz }: { entry: EntryDetail; tz?: string }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const refresh = useRefreshEntry(entry.id);
  const live = entry.status === "ACTIVE" && (entry.currentStage === "S7" || entry.currentStage === "S8");
  const q = useQuery({
    queryKey: ["pos-charges", entry.id],
    queryFn: () => getEntryPosCharges(session!, entry.id),
    enabled: !!session && live,
    staleTime: 0,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
  const waiting = (q.data?.chits ?? []).filter(needsTheDesk);

  // A bill posted or taken off on another screen moves the folio: read it again here.
  const sig = (q.data?.chits ?? []).map((c) => `${c.billId}:${c.state}:${c.correctionLineId ?? ""}`).join("|");
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!q.data) return;
    if (seen.current !== null && seen.current !== sig) refresh([["billing-summary"], ["settlement-buckets"]]);
    seen.current = sig;
  }, [q.data, sig, refresh]);

  if (!live || !waiting.length) return null;
  return (
    <StepCard
      title="Chits waiting"
      status={
        <b style={{ color: "var(--danger)" }}>
          {waiting.length} restaurant bill{waiting.length === 1 ? "" : "s"} for the desk
        </b>
      }
    >
      <ChitRows
        chits={waiting}
        tz={tz}
        onChanged={() => {
          void qc.invalidateQueries({ queryKey: ["pos-charges", entry.id] });
          void qc.invalidateQueries({ queryKey: ["pos-waiting"] });
          refresh([["billing-summary"], ["settlement-buckets"]]);
        }}
      />
    </StepCard>
  );
}

/** How a bill settled at the till reads: "Paid by cash", "Free of charge (FOC)". */
const OUTLET_PAID_WORD: Record<string, string> = { CASH: "cash", SCAN: "scan (QR)", CARD: "card" };
function outletPaidWords(c: PosChit): string {
  if (c.paymentStatus === "COMPLIMENTARY" || c.paymentMode === "COMPLIMENTARY") return "Free of charge (FOC)";
  return `Paid by ${OUTLET_PAID_WORD[c.paymentMode ?? ""] ?? (c.paymentMode ?? "").toLowerCase()}`;
}

/**
 * Restaurant bills paid at the till (cash, scan, card) or given free of charge, with this booking's
 * room or the whole booking picked (2026-12-05, operator: "it should be shown in the folio … reflected
 * as paid … so the guest isnt charge again"; ruled: listed, not added to what the guest owes). They
 * are not on the folio and not in its figures: the till's bill is its own tax bill and its money the
 * restaurant's. Shown on the booking's bill, under it, only when there are some.
 */
export function PaidAtRestaurantCard({ entry, tz }: { entry: EntryDetail; tz?: string }) {
  const { session } = useSession();
  const q = useQuery({
    queryKey: ["pos-charges", entry.id],
    queryFn: () => getEntryPosCharges(session!, entry.id),
    enabled: !!session && !!entry.folio,
    staleTime: 0,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
  const rows = (q.data?.chits ?? []).filter((c) => c.state === "SETTLED_AT_OUTLET");
  if (!rows.length) return null;
  return (
    <StepCard title="Paid at the restaurant" status={`${rows.length} bill${rows.length === 1 ? "" : "s"} · not on this bill, nothing owed`}>
      <div data-paid-at-restaurant>
        {rows.map((c) => (
          <div
            key={c.billId}
            data-pos-paid={c.billId}
            style={{ display: "flex", gap: 12, alignItems: "baseline", padding: "6px 0", borderTop: "1px solid var(--line, #e5e7eb)" }}
          >
            <span style={{ flex: "1 1 auto", minWidth: 0 }}>
              <b>{c.billId}</b> · {c.roomNumber ? `room ${c.roomNumber}` : "the whole booking"} · {c.serviceType}
              <span className="sm" style={{ display: "block" }}>
                {itemsWords(c)} · {fmtDateTime(c.settledAt, tz)}
              </span>
            </span>
            <span style={{ textAlign: "right", flex: "0 0 auto" }}>
              <span className="money">{money(c.total)}</span>
              <span style={{ display: "block", color: "var(--success)", fontWeight: 600 }}>{outletPaidWords(c)}</span>
            </span>
          </div>
        ))}
      </div>
    </StepCard>
  );
}

/** Every restaurant bill waiting for the desk, hotel-wide — read every 30 s. */
export function useWaitingChits() {
  const { session } = useSession();
  return useQuery({
    queryKey: ["pos-waiting"],
    queryFn: () => getWaitingPosCharges(session!),
    enabled: !!session,
    staleTime: 0,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

/** Hotel-wide (Billing › Restaurant bills): every restaurant bill waiting for the desk. */
export function WaitingChitsList({ tz }: { tz?: string }) {
  const qc = useQueryClient();
  const q = useWaitingChits();
  const chits = q.data?.chits ?? [];
  if (q.isLoading) return <p className="sm">Reading the restaurant bills…</p>;
  if (!chits.length) return <p className="sm" data-pos-waiting="none">No restaurant bill is waiting for the desk.</p>;
  return (
    <section className="card" data-pos-waiting style={{ marginBottom: 16 }}>
      <div className="hd" style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
        <h3 style={{ margin: 0 }}>Restaurant bills waiting</h3>
        <b style={{ color: "var(--danger)" }}>{chits.length} for the desk</b>
      </div>
      <div className="bd">
        <ChitRows
          chits={chits}
          tz={tz}
          showBooking
          onChanged={(c) => {
            void qc.invalidateQueries({ queryKey: ["pos-waiting"] });
            if (c.entryId) void qc.invalidateQueries({ queryKey: ["pos-charges", c.entryId] });
          }}
        />
      </div>
    </section>
  );
}
