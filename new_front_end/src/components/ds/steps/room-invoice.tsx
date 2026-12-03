"use client";

/**
 * A ROOM'S OWN TAX INVOICE (2026-12-03, operator: "sometimes during stay or check out, customers when
 * they come, they ask for different invoice per room … with the guest name directed to the person
 * staying in that room"; ruled the same day: its own numbered tax invoice; on an agency's or a
 * company's booking a switch between what the guest pays and everything on the room; made from
 * "Who's paying for what", where a guest pays for one room).
 *
 * One section at a time: whom it is made out to, then (an agency's or a company's booking) what it
 * carries; then Issue. The paper is beside the box as it will read. Once issued it has its number and
 * is sent from the same box. Every figure is the server's; the desk adds nothing up.
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { getRoomInvoices, issueRoomInvoice, type RoomInvoiceListed, type RoomInvoiceShare } from "@/lib/api/documents";
import { money } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { DsDialog, SendPaperPanel, Choice, toastRefusal, useRefreshEntry } from "./kit";
import { PartDone, PartHead } from "./s7-extend";
import { ReqMark } from "./new-inquiry-parts";
import { TaxInvoiceSendDialog } from "./tax-invoice-send";

export function useRoomInvoices(entry: Pick<EntryDetail, "id" | "updatedAt">, enabled = true) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["room-invoices", entry.id, entry.updatedAt],
    queryFn: () => getRoomInvoices(session!, entry.id),
    enabled: !!session && enabled,
    refetchInterval: 30_000,
  });
}

const SHARE_WORD: Record<RoomInvoiceShare, string> = {
  GUEST: "What the guest pays",
  WHOLE_ROOM: "Everything on the room",
};

const OTHER = "__other__";

export function RoomInvoiceDialog({ entry, roomId, onClose }: { entry: EntryDetail; roomId: string; onClose: () => void }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const q = useRoomInvoices(entry);
  const room = q.data?.rooms.find((r) => r.roomId === roomId) ?? null;
  const party = q.data?.party ?? null;
  const named = useMemo(() => (room?.guests ?? []).filter((g) => g.named), [room]);

  // 1 · Made out to — the room's guest by default; another name typed when asked.
  const [pick, setPick] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (pick != null || !room) return;
    setPick(room.defaultBillTo ? (named.find((g) => g.name === room.defaultBillTo)?.key ?? OTHER) : named[0]?.key ?? OTHER);
  }, [room, named, pick]);
  const billTo = (pick === OTHER ? typed : named.find((g) => g.key === pick)?.name ?? "").trim();

  // 2 · What it carries — an agency's or a company's booking only.
  const [share, setShare] = useState<RoomInvoiceShare | null>(null);
  useEffect(() => {
    if (q.data && !party) setShare("WHOLE_ROOM");
  }, [q.data, party]);
  const left = room?.left.find((l) => l.share === (share ?? "GUEST")) ?? null;

  const parts = party ? 2 : 1;
  const [at, setAt] = useState(1);
  const [issued, setIssued] = useState<RoomInvoiceListed | null>(null);

  const issue = useMutation({
    mutationFn: () => issueRoomInvoice(session!, entry.id, { roomId, billToName: billTo, ...(party ? { share: share! } : {}) }),
    onSuccess: (inv) => {
      toast.success(`Tax invoice ${inv.invoiceNumber} issued for Room ${inv.roomNumber ?? ""}, made out to ${inv.billTo ?? billTo}`);
      refresh([["room-invoices", entry.id], ["folio-documents", entry.id], ["settlement-targets"]]);
      setIssued(inv);
    },
    onError: (e) => {
      toastRefusal(e, "The room's tax invoice could not be issued");
      refresh([["room-invoices", entry.id]]);
    },
  });

  if (issued) {
    return (
      <TaxInvoiceSendDialog
        entry={entry}
        target={{ id: issued.id, invoiceNumber: issued.invoiceNumber }}
        roomGuest={{ name: issued.billTo ?? billTo, roomNumber: issued.roomNumber ?? room?.roomNumber ?? "" }}
        onClose={onClose}
        onSent={onClose}
      />
    );
  }

  const roomNo = room?.roomNumber ?? "";
  const nameReady = billTo.length > 0;
  const shareReady = !party || !!share;
  const refusal = shareReady ? (left?.refusal ?? null) : null;
  const ready = !!room && nameReady && shareReady && !refusal && at > parts;
  const why = !room
    ? q.isLoading
      ? "Reading the room"
      : "That room is not on this booking"
    : at <= parts
      ? "finish the sections first"
      : refusal;

  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={issue.isPending}
      width={560}
      beside={
        room && nameReady && shareReady ? (
          <SendPaperPanel
            paper={{
              kind: "room-invoice",
              entryId: entry.id,
              roomId,
              share: share ?? "WHOLE_ROOM",
              billTo,
              label: `Tax invoice · Room ${roomNo} · not issued yet`,
              refreshKey: `${entry.updatedAt}`,
            }}
          />
        ) : undefined
      }
      title={`Tax invoice for Room ${roomNo}`}
      caseLines={[
        entry.id,
        room?.guestsWords ? `In the room: ${room.guestsWords}` : null,
        room && room.invoices.length ? `Already issued: ${room.invoices.map((i) => i.invoiceNumber).join(", ")}` : null,
      ].filter(Boolean)}
      footer={
        <>
          {!ready && why ? <span className="meta">{why}</span> : null}
          <Button kind="quiet" state={issue.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button
            className={ready ? "go" : undefined}
            icon="lock"
            state={issue.isPending ? "working" : ready ? "default" : "inert"}
            title={ready ? undefined : (why ?? undefined)}
            workingLabel="Issuing…"
            onClick={() => issue.mutate()}
          >
            Issue tax invoice
          </Button>
        </>
      }
    >
      {!room ? null : (
        <>
          <div className={`ext-part${at === 1 ? " open" : " folded"}`}>
            <PartHead n={1} title="Made out to" state={at === 1 ? "open" : "done"} summary={billTo} onEdit={() => setAt(1)} />
            {at === 1 ? (
              <>
                {named.length ? (
                  <div className="field">
                    <label>The guest staying in Room {roomNo}</label>
                    <Choice
                      options={[...named.map((g) => [g.key, g.lead ? `${g.name} · lead` : g.name] as const), [OTHER, "Another name"] as const]}
                      value={pick}
                      onChange={setPick}
                    />
                  </div>
                ) : (
                  <p className="sm">No names are on the guest table for this room yet — type the name the guest asks for.</p>
                )}
                {pick === OTHER || !named.length ? (
                  <div className="field">
                    <label>
                      Name on the invoice
                      {typed.trim() ? null : <ReqMark />}
                    </label>
                    <input className="input" value={typed} maxLength={120} onChange={(e) => setTyped(e.target.value)} placeholder="as the guest wants it" autoFocus />
                  </div>
                ) : null}
                <PartDone ready={nameReady} why={nameReady ? null : "type the name"} onDone={() => setAt(2)} />
              </>
            ) : null}
          </div>

          {party ? (
            <div className={`ext-part${at === 2 ? " open" : at > 2 ? " folded" : " waiting"}`}>
              <PartHead
                n={2}
                title="What it carries"
                state={at === 2 ? "open" : at > 2 ? "done" : "waiting"}
                summary={share ? SHARE_WORD[share] : undefined}
                waitsFor="made out to"
                onEdit={() => setAt(2)}
              />
              {at === 2 ? (
                <>
                  <p className="sm">{party} booked this stay.</p>
                  <Choice
                    options={room.left.map((l) => [l.share, `${SHARE_WORD[l.share]} · ${money(l.total)}`] as const)}
                    value={share}
                    onChange={setShare}
                  />
                  {share && left?.refusal ? (
                    <p className="stop-ink room-inv-refusal" role="alert">
                      {left.refusal}
                    </p>
                  ) : null}
                  <PartDone ready={!!share && !left?.refusal} why={!share ? "choose one" : (left?.refusal ? "not with this choice" : null)} onDone={() => setAt(3)} />
                </>
              ) : null}
            </div>
          ) : null}

          {at > parts && refusal ? (
            <p className="stop-ink room-inv-refusal" role="alert">
              {refusal}
            </p>
          ) : null}
          {at > parts && !refusal && (q.data?.unappliedAdvance ?? 0) > 0 ? (
            <p className="warn-ink sm" role="status">
              {money(q.data!.unappliedAdvance)} of the advance is not put against any room, so it is not on this invoice. To show it here, put it
              against Room {roomNo} with Take payment first.
            </p>
          ) : null}
          {at > parts && !refusal && left ? (
            <p className="sm">
              <b>{money(left.total)}</b> on {left.charges} charge{left.charges === 1 ? "" : "s"}. It gets its own number when issued, and cannot be
              changed after.
            </p>
          ) : null}
        </>
      )}
    </DsDialog>
  );
}
