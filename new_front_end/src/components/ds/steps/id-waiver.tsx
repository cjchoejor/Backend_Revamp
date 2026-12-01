"use client";

/**
 * Checking guests in without their ID documents, and out with them still missing (2026-12-01,
 * operator: "sometime at night guests checks in and some of them refuses to give their ID
 * documents … a user needs to ask the gm or admin for approval to let the check in go in without
 * fulfilling the documents … later they can fill in the details from the right panel guests tab";
 * ruled the same day: check-out waits for the details, or for the GM's word to leave without them).
 *
 * At Check-in: below the guest table, the ask (a message to the GM or an admin), its answer, and
 * for those who may answer, the answer itself. At Stay and Check-out: the IDs still owed, the guest
 * table one press away, and the ask to let the guests leave without them. Who answers is Admin ›
 * Rules › Who approves; every word of where the IDs stand is the server's.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useMayApprove } from "@/hooks/use-approvals";
import { useSession } from "@/hooks/use-session";
import { askIdWaiver, decideIdWaiver, getIdStanding, withdrawIdWaiver, type IdStanding, type IdWaiverKind, type IdWaiverRow } from "@/lib/api/id-waiver";
import { fmtDateTime } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { DsDialog, Live, atLeast, toastRefusal, useOpenFileTab } from "./kit";

export const idStandingKey = (entryId: string) => ["id-waiver", entryId] as const;

/** Where the guests' IDs stand — read again whenever the booking changes. */
export function useIdStanding(entry: EntryDetail | null, enabled = true) {
  const { session } = useSession();
  return useQuery({
    queryKey: [...idStandingKey(entry?.id ?? ""), entry?.updatedAt ?? null],
    queryFn: () => getIdStanding(session!, entry!.id),
    enabled: !!session && !!entry && enabled,
    staleTime: 0,
  });
}

function useRefreshIds(entryId: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: idStandingKey(entryId) });
    void qc.invalidateQueries({ queryKey: ["entry", entryId] });
    void qc.invalidateQueries({ queryKey: ["entry-trace", entryId] });
    void qc.invalidateQueries({ queryKey: ["desk-bookings"] });
    void qc.invalidateQueries({ queryKey: ["waiting-for-fom"] });
  };
}

const ACT = { CHECK_IN: "CHECKIN_WITHOUT_ID", CHECK_OUT: "CHECKOUT_WITHOUT_ID" } as const;

/** "the GM · 1 Dec 11:40 PM". */
function whoWhen(name: string | null, at: string | null, tz: string): string {
  return [name, at ? fmtDateTime(at, tz) : null].filter(Boolean).join(" · ");
}

/* ------------------------------------------------------------------ at Check-in */

/** Below the guest table at Check-in: ask, wait, or the answer. Nothing when every ID is on file. */
export function IdWaiverAtCheckIn({ entry, tz, past }: { entry: EntryDetail; tz: string; past?: boolean }) {
  const { session } = useSession();
  const standing = useIdStanding(entry).data ?? null;
  const may = useMayApprove(ACT.CHECK_IN, atLeast(session?.actorLevel, "L3")).may;
  const [askOpen, setAskOpen] = useState(false);
  const [decide, setDecide] = useState<null | { decision: "APPROVE" | "REJECT"; requestId: string | null }>(null);
  const refresh = useRefreshIds(entry.id);
  const withdraw = useMutation({
    mutationFn: () => withdrawIdWaiver(session!, entry.id, standing!.checkIn.open!.id),
    onSuccess: () => {
      toast.success("The ask is taken back");
      refresh();
    },
    onError: (e) => toastRefusal(e, "It could not be taken back"),
  });
  if (!standing || entry.currentStage !== "S6") return null;
  const { open, approved, turnedDown } = standing.checkIn;
  if (standing.complete && !approved) return null;

  if (approved) {
    return (
      <div className="balance-due ok id-waiver" role="status" data-id-waiver="approved">
        <span className="due-head ok-ink">Check-in without ID approved</span>
        <span className="sm">
          {approved.decisionNote ? `“${approved.decisionNote}” · ` : ""}
          {whoWhen(approved.decidedByName, approved.decidedAt, tz)}
        </span>
        {!standing.complete ? <span className="sm">{standing.missingWords}. Fill them in on the Guests tab during the stay.</span> : null}
      </div>
    );
  }

  return (
    <div className={`id-waiver${open ? " answer-due" : ""}`} role={open ? "status" : undefined} data-id-waiver={open ? "open" : turnedDown ? "turned-down" : "none"}>
      {open ? (
        <>
          <span className="due-head">Waiting for {standing.approvers.checkIn}&rsquo;s answer — check in without ID</span>
          <span className="sm">
            “{open.reason}” · asked {whoWhen(open.requestedByName, open.requestedAt, tz)}
          </span>
          <span className="sm">{standing.missingWords}</span>
          {past ? null : (
            <Live>
              <div className="actbar">
                {may ? (
                  <>
                    <Button className="go" onClick={() => setDecide({ decision: "APPROVE", requestId: open.id })}>
                      Let them check in
                    </Button>
                    <Button kind="secondary" onClick={() => setDecide({ decision: "REJECT", requestId: open.id })}>
                      Turn it down
                    </Button>
                  </>
                ) : null}
                <Button kind="quiet" state={withdraw.isPending ? "working" : "default"} workingLabel="Taking back…" onClick={() => withdraw.mutate()}>
                  Take the ask back
                </Button>
              </div>
            </Live>
          )}
        </>
      ) : (
        <>
          {turnedDown && turnedDown.status === "REJECTED" ? (
            <span className="stop-ink sm" role="alert">
              {turnedDown.decidedByName ?? "The GM"} turned it down{turnedDown.decisionNote ? ` — “${turnedDown.decisionNote}”` : ""}. Take the IDs, or ask again.
            </span>
          ) : null}
          {past ? null : (
            <Live>
              <div className="id-waiver-row">
                <span className="sm">The guest will not give their ID?</span>
                {may ? (
                  <Button kind="secondary" onClick={() => setDecide({ decision: "APPROVE", requestId: null })}>
                    Check in without ID
                  </Button>
                ) : (
                  <Button kind="secondary" onClick={() => setAskOpen(true)}>
                    Ask to check in without ID
                  </Button>
                )}
              </div>
            </Live>
          )}
        </>
      )}
      {askOpen ? <AskDialog entry={entry} kind="CHECK_IN" standing={standing} onClose={() => setAskOpen(false)} onDone={refresh} /> : null}
      {decide ? (
        <DecideDialog
          entry={entry}
          kind="CHECK_IN"
          standing={standing}
          decision={decide.decision}
          request={decide.requestId ? open : null}
          tz={tz}
          onClose={() => setDecide(null)}
          onDone={refresh}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ at Stay and Check-out */

/**
 * At Stay and Check-out, on a booking checked in without ID: what is still missing, the guest table
 * one press away, and the ask to let the guests leave without them. Check-out waits for one or the
 * other. Nothing once the IDs are on file.
 */
export function IdsOwed({ entry, tz, past }: { entry: EntryDetail; tz: string; past?: boolean }) {
  const { session } = useSession();
  const standing = useIdStanding(entry, entry.currentStage === "S7" || entry.currentStage === "S8").data ?? null;
  const may = useMayApprove(ACT.CHECK_OUT, atLeast(session?.actorLevel, "L3")).may;
  const openTab = useOpenFileTab();
  const [askOpen, setAskOpen] = useState(false);
  const [decide, setDecide] = useState<null | { decision: "APPROVE" | "REJECT"; requestId: string | null }>(null);
  const refresh = useRefreshIds(entry.id);
  const withdraw = useMutation({
    mutationFn: () => withdrawIdWaiver(session!, entry.id, standing!.checkOut.open!.id),
    onSuccess: () => {
      toast.success("The ask is taken back");
      refresh();
    },
    onError: (e) => toastRefusal(e, "It could not be taken back"),
  });
  if (!standing || !standing.owed) return null;
  const { open, approved, turnedDown } = standing.checkOut;
  const checkedIn = standing.checkIn.approved;

  if (approved) {
    return (
      <div className="balance-due ok id-waiver" role="status" data-ids-owed="released">
        <span className="due-head ok-ink">The guests may leave without their ID</span>
        <span className="sm">
          {standing.missingWords} · {approved.decisionNote ? `“${approved.decisionNote}” · ` : ""}
          {whoWhen(approved.decidedByName, approved.decidedAt, tz)}
        </span>
      </div>
    );
  }

  return (
    <div className="ids-owed" role="alert" data-ids-owed={open ? "asked" : "owed"}>
      <span className="due-head">
        <span className="ids-owed-mark" aria-hidden>
          !
        </span>
        ID documents still to collect
      </span>
      <span className="ids-owed-what">{standing.missingWords}</span>
      {checkedIn ? (
        <span className="sm">
          Checked in without ID · {whoWhen(checkedIn.decidedByName, checkedIn.decidedAt, tz)}. Check-out waits for them.
        </span>
      ) : null}
      {open ? (
        <span className="sm">
          Asked {standing.approvers.checkOut} to let them leave without · “{open.reason}” · {whoWhen(open.requestedByName, open.requestedAt, tz)}
        </span>
      ) : turnedDown && turnedDown.status === "REJECTED" ? (
        <span className="stop-ink sm">
          {turnedDown.decidedByName ?? "The GM"} turned down leaving without them{turnedDown.decisionNote ? ` — “${turnedDown.decisionNote}”` : ""}
        </span>
      ) : null}
      {past ? null : (
        <Live>
          <div className="actbar">
            <Button className="go" onClick={() => openTab("guests")}>
              Open the guest table
            </Button>
            {open ? (
              <>
                {may ? (
                  <>
                    <Button kind="secondary" onClick={() => setDecide({ decision: "APPROVE", requestId: open.id })}>
                      Let them leave without
                    </Button>
                    <Button kind="secondary" onClick={() => setDecide({ decision: "REJECT", requestId: open.id })}>
                      Turn it down
                    </Button>
                  </>
                ) : null}
                <Button kind="quiet" state={withdraw.isPending ? "working" : "default"} workingLabel="Taking back…" onClick={() => withdraw.mutate()}>
                  Take the ask back
                </Button>
              </>
            ) : may ? (
              <Button kind="secondary" onClick={() => setDecide({ decision: "APPROVE", requestId: null })}>
                Let them leave without
              </Button>
            ) : (
              <Button kind="secondary" onClick={() => setAskOpen(true)}>
                Ask to let them leave without
              </Button>
            )}
          </div>
        </Live>
      )}
      {askOpen ? <AskDialog entry={entry} kind="CHECK_OUT" standing={standing} onClose={() => setAskOpen(false)} onDone={refresh} /> : null}
      {decide ? (
        <DecideDialog
          entry={entry}
          kind="CHECK_OUT"
          standing={standing}
          decision={decide.decision}
          request={decide.requestId ? open : null}
          tz={tz}
          onClose={() => setDecide(null)}
          onDone={refresh}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ for whoever answers */

/**
 * In "Waiting for your answer": each ID ask on this booking, answered right there — the GM opening
 * the booking from the bell at night has the ask, the message and both answers in one place.
 */
export function IdWaiverAsks({ entry, tz, kinds }: { entry: EntryDetail; tz: string; /** The kinds this person may answer. */ kinds: IdWaiverKind[] }) {
  const standing = useIdStanding(entry).data ?? null;
  const [decide, setDecide] = useState<null | { kind: IdWaiverKind; decision: "APPROVE" | "REJECT"; request: IdWaiverRow }>(null);
  const refresh = useRefreshIds(entry.id);
  if (!standing) return null;
  const asks = [standing.checkIn.open, standing.checkOut.open].filter((x): x is IdWaiverRow => !!x && kinds.includes(x.kind));
  if (!asks.length) return null;
  return (
    <>
      {asks.map((a) => (
        <div key={a.id} className="fom-wait-row" data-id-ask={a.kind}>
          <span className="fom-wait-text">
            <b>{a.kind === "CHECK_IN" ? "The desk asks to check the guests in without ID" : "The desk asks to let the guests leave without their ID"}</b>
            <span>“{a.reason}”</span>
            <span>{standing.missingWords}</span>
            <span className="sm">asked {whoWhen(a.requestedByName, a.requestedAt, tz)}</span>
          </span>
          <span className="fom-wait-acts">
            <Button className="go" onClick={() => setDecide({ kind: a.kind, decision: "APPROVE", request: a })}>
              {a.kind === "CHECK_IN" ? "Let them check in" : "Let them leave"}
            </Button>
            <Button kind="secondary" onClick={() => setDecide({ kind: a.kind, decision: "REJECT", request: a })}>
              Turn it down
            </Button>
          </span>
        </div>
      ))}
      {decide ? (
        <DecideDialog
          entry={entry}
          kind={decide.kind}
          standing={standing}
          decision={decide.decision}
          request={decide.request}
          tz={tz}
          onClose={() => setDecide(null)}
          onDone={refresh}
        />
      ) : null}
    </>
  );
}

/** The open ID asks on a booking, for the waiting box's count. */
export function useOpenIdAsks(entry: EntryDetail, enabled: boolean): number {
  const s = useIdStanding(entry, enabled).data;
  return s ? Number(!!s.checkIn.open) + Number(!!s.checkOut.open) : 0;
}

/* ------------------------------------------------------------------ the two pop-ups */

function AskDialog({ entry, kind, standing, onClose, onDone }: { entry: EntryDetail; kind: IdWaiverKind; standing: IdStanding; onClose: () => void; onDone: () => void }) {
  const { session } = useSession();
  const [reason, setReason] = useState("");
  const who = kind === "CHECK_IN" ? standing.approvers.checkIn : standing.approvers.checkOut;
  const ask = useMutation({
    mutationFn: () => askIdWaiver(session!, entry.id, { kind, reason: reason.trim() }),
    onSuccess: () => {
      toast.success(`Asked — ${who} ${/ or /.test(who) ? "are" : "is"} told on their screen`);
      onDone();
      onClose();
    },
    onError: (e) => toastRefusal(e, "The ask was not sent"),
  });
  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={ask.isPending}
      title={kind === "CHECK_IN" ? "Ask to check in without ID" : "Ask to let the guests leave without their ID"}
      caseLines={[standing.missingWords, `${who} answers`]}
      footer={
        <>
          <Button kind="quiet" state={ask.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button
            className={reason.trim() ? "go" : undefined}
            state={ask.isPending ? "working" : reason.trim() ? "default" : "inert"}
            workingLabel="Sending…"
            title={reason.trim() ? undefined : "write what happened"}
            onClick={() => ask.mutate()}
          >
            Send the ask
          </Button>
        </>
      }
    >
      <div className="field">
        <label>What happened?</label>
        <textarea
          className="input"
          rows={3}
          maxLength={600}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={kind === "CHECK_IN" ? "e.g. arrived at 1 am and will not show any ID — we will ask again in the morning" : "e.g. they left at 5 am before the desk could take the IDs"}
          autoFocus
        />
      </div>
    </DsDialog>
  );
}

function DecideDialog({
  entry,
  kind,
  standing,
  decision,
  request,
  tz,
  onClose,
  onDone,
}: {
  entry: EntryDetail;
  kind: IdWaiverKind;
  standing: IdStanding;
  decision: "APPROVE" | "REJECT";
  /** The ask being answered — null when deciding straight away, with no ask. */
  request: IdWaiverRow | null;
  tz: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { session } = useSession();
  const [note, setNote] = useState("");
  // Turning down says why; deciding with no ask says why too — it is the booking's only record of it.
  const needsNote = decision === "REJECT" || !request;
  const ready = !needsNote || !!note.trim();
  const save = useMutation({
    mutationFn: () => decideIdWaiver(session!, entry.id, { kind, requestId: request?.id ?? null, decision, note: note.trim() || null }),
    onSuccess: () => {
      toast.success(decision === "REJECT" ? "Turned down — the desk sees why" : kind === "CHECK_IN" ? "Check-in without ID approved" : "The guests may leave without their ID");
      onDone();
      onClose();
    },
    onError: (e) => toastRefusal(e, "The answer was not recorded"),
  });
  const title =
    decision === "REJECT"
      ? kind === "CHECK_IN"
        ? "Turn down checking in without ID"
        : "Turn down leaving without ID"
      : kind === "CHECK_IN"
        ? "Let them check in without ID"
        : "Let them leave without their ID";
  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={save.isPending}
      title={title}
      caseLines={[
        standing.missingWords,
        request ? `“${request.reason}” · ${whoWhen(request.requestedByName, request.requestedAt, tz)}` : null,
      ].filter((x): x is string => !!x)}
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button
            className={ready && decision === "APPROVE" ? "go" : undefined}
            kind={decision === "REJECT" ? "danger" : undefined}
            state={save.isPending ? "working" : ready ? "default" : "inert"}
            workingLabel="Recording…"
            title={ready ? undefined : "say why"}
            onClick={() => save.mutate()}
          >
            {decision === "REJECT" ? "Turn it down" : kind === "CHECK_IN" ? "Let them check in" : "Let them leave"}
          </Button>
        </>
      }
    >
      <div className="field">
        <label>
          {decision === "REJECT" ? "Why — the desk reads it" : needsNote ? "Why they go on without ID" : "A note for the desk (optional)"}
        </label>
        <textarea
          className="input"
          rows={3}
          maxLength={600}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={decision === "REJECT" ? "e.g. ask their friend for the passport first" : "e.g. collect them in the morning"}
          autoFocus
        />
      </div>
    </DsDialog>
  );
}
