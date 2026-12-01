"use client";

/**
 * One ask on the phone (2026-12-01): what it is for, the booking, the desk's words, the figures, who
 * asked and when — and, for whoever may answer it, Approve and Turn down. Each opens a sheet from the
 * bottom with exactly what that kind of answer needs, sent to the same answer the desk uses, so the
 * rules, the money and the History lines are the same:
 *   - pay the rest later: when (during the stay by a time · at check-out · after the stay by a date)
 *     and why;
 *   - leave owing: why, and within how many days it is paid (optional);
 *   - correct a charge · change at Negotiation · remove a room · check in or leave without ID: a note
 *     (optional when approving, the why when turning down).
 */
import Link from "next/link";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import type { DeskApproval } from "@/lib/api/desk";
import { decidePayLater, type CheckInPayBy } from "@/lib/api/checkin-payment";
import { decideLeaveOwing } from "@/lib/api/leave-owing";
import { decideChargeCorrection } from "@/lib/api/charge-corrections";
import { decideNegotiationAmendment } from "@/lib/api/entries";
import { decideRoomRemoval } from "@/lib/api/leaving-early";
import { decideIdWaiver } from "@/lib/api/id-waiver";
import { APPROVAL_KIND_WORD, APPROVAL_STATUS_WORD, approvalFacts } from "@/lib/ds/approvals";
import { fmtDateTime, HOTEL_TZ_DEFAULT, span } from "@/lib/ds/format";
import { rowNameOf } from "@/lib/ds/status";
import { stepName, stepNoOfStage } from "@/lib/ds/steps";
import { DateInput, DateTimeInput } from "@/components/ds/date-input";
import { hotelLocalToIso } from "@/components/ds/steps/s2-shared";
import { Choice, Overlay, toastRefusal } from "@/components/ds/steps/kit";

const PAY_BY: ReadonlyArray<readonly [CheckInPayBy, string]> = [
  ["DURING_STAY", "During the stay"],
  ["AT_CHECKOUT", "At check-out"],
  ["AFTER_STAY", "After the stay"],
];

export function ApprovalCard({ a, may, tz, now }: { a: DeskApproval; may: boolean; tz: string; now: number }) {
  const [sheet, setSheet] = useState<null | "APPROVE" | "REJECT">(null);
  const facts = approvalFacts(a);
  const waiting = a.status === "REQUESTED";
  const b = a.booking;
  return (
    <article className={`ph-card ask${waiting ? "" : " done"}`} data-ask={a.kind} data-ask-id={a.id}>
      <span className="kind">{APPROVAL_KIND_WORD[a.kind]}</span>
      <Link className="name" href={`/m/bookings/${encodeURIComponent(a.entryId)}`}>
        {b ? rowNameOf(b) : a.entryId}
      </Link>
      <span className="meta">
        {a.entryId}
        {b ? ` · ${stepName(stepNoOfStage(b.currentStage))}` : ""}
      </span>
      {a.message ? <span className="said">“{a.message}”</span> : null}
      {facts ? <span className="facts">{facts}</span> : null}
      <span className="meta">
        Asked {a.requestedByName ? `by ${a.requestedByName} · ` : ""}
        {fmtDateTime(a.requestedAt, tz)}
        {waiting ? ` · waiting ${span(now - Date.parse(a.requestedAt))}` : ""}
      </span>
      {waiting ? (
        may ? (
          <div className="ph-acts">
            <button type="button" className="ph-btn no" onClick={() => setSheet("REJECT")}>
              Turn down
            </button>
            <button type="button" className="ph-btn go" onClick={() => setSheet("APPROVE")}>
              Approve
            </button>
          </div>
        ) : (
          <span className="meta">Waiting for {a.answeredBy ?? "an answer"}</span>
        )
      ) : (
        <span className={`answer ${a.status === "APPROVED" ? "ok" : a.status === "REJECTED" ? "no" : ""}`}>
          {APPROVAL_STATUS_WORD[a.status]}
          {a.decidedByName ? ` · ${a.decidedByName}` : ""}
          {a.decidedAt ? ` · ${fmtDateTime(a.decidedAt, tz)}` : ""}
          {a.decisionNote ? ` · “${a.decisionNote}”` : ""}
        </span>
      )}
      {sheet ? <AnswerSheet a={a} decision={sheet} tz={tz} onClose={() => setSheet(null)} /> : null}
    </article>
  );
}

function AnswerSheet({ a, decision, tz, onClose }: { a: DeskApproval; decision: "APPROVE" | "REJECT"; tz: string; onClose: () => void }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [payBy, setPayBy] = useState<CheckInPayBy | null>(null);
  const [due, setDue] = useState("");
  const [days, setDays] = useState("");
  const approve = decision === "APPROVE";
  // Turning down always says why; paying later and leaving owing say why on approval too.
  const noteRequired = !approve || a.kind === "PAY_LATER" || a.kind === "LEAVE_OWING";
  const needsDate = approve && a.kind === "PAY_LATER" && (payBy === "DURING_STAY" || payBy === "AFTER_STAY");
  const daysOk = !days.trim() || (/^\d+$/.test(days.trim()) && Number(days) >= 1 && Number(days) <= 365);
  const missing = noteRequired && !note.trim()
    ? "Say why"
    : approve && a.kind === "PAY_LATER" && !payBy
      ? "Pick when they will pay"
      : needsDate && !due
        ? "Pick the date"
        : !daysOk
          ? "Pay within is a number of days, 1 to 365"
          : null;

  const save = useMutation({
    mutationFn: async () => {
      const s = session!;
      const n = note.trim() || null;
      switch (a.kind) {
        case "PAY_LATER":
          return decidePayLater(s, a.entryId, {
            requestId: a.id,
            decision,
            payBy: approve ? payBy : null,
            dueBy: needsDate ? (hotelLocalToIso(due, tz ?? HOTEL_TZ_DEFAULT) ?? new Date(due).toISOString()) : null,
            note: n,
          });
        case "LEAVE_OWING":
          return decideLeaveOwing(s, a.entryId, a.id, { decision, note: n, payWithinDays: approve && days.trim() ? Number(days) : null });
        case "CHARGE_CORRECTION":
          return decideChargeCorrection(s, a.entryId, a.id, { decision, note: n });
        case "NEGOTIATION_CHANGE":
          return decideNegotiationAmendment(s, a.entryId, a.id, { decision, note: n ?? undefined });
        case "ROOM_REMOVE":
          return decideRoomRemoval(s, a.entryId, a.id, { decision, note: n });
        case "ID_CHECK_IN":
        case "ID_CHECK_OUT":
          return decideIdWaiver(s, a.entryId, { kind: a.kind === "ID_CHECK_IN" ? "CHECK_IN" : "CHECK_OUT", requestId: a.id, decision, note: n });
      }
    },
    onSuccess: async () => {
      toast.success(approve ? "Approved — the desk sees it" : "Turned down — the desk sees why");
      await qc.invalidateQueries({ queryKey: ["desk-approvals"] });
      void qc.invalidateQueries({ queryKey: ["desk-bookings"] });
      onClose();
    },
    onError: (e) => toastRefusal(e, "The answer was not recorded"),
  });

  const facts = approvalFacts(a);
  return (
    <Overlay>
      <div className="ph-scrim" onMouseDown={(e) => e.target === e.currentTarget && !save.isPending && onClose()}>
        <div className="ph-sheet" role="dialog" aria-modal="true" aria-label={approve ? "Approve" : "Turn down"} data-answer-sheet={decision}>
          <h3>
            {approve ? "Approve" : "Turn down"} · {APPROVAL_KIND_WORD[a.kind]}
          </h3>
          <div className="case">
            <b>{a.booking ? rowNameOf(a.booking) : a.entryId}</b>
            {a.message ? <span>“{a.message}”</span> : null}
            {facts ? <span>{facts}</span> : null}
          </div>
          {approve && a.kind === "PAY_LATER" ? (
            <>
              <div className="ph-field">
                <label>When will they pay?</label>
                <Choice options={PAY_BY} value={payBy} onChange={setPayBy} />
              </div>
              {needsDate ? (
                <div className="ph-field">
                  <label>{payBy === "DURING_STAY" ? "Paying by" : "Paying by (after they leave)"}</label>
                  {payBy === "DURING_STAY" ? (
                    <DateTimeInput className="input" value={due} onChange={(e) => setDue(e.target.value)} />
                  ) : (
                    <DateInput className="input" value={due} onChange={(e) => setDue(e.target.value)} />
                  )}
                </div>
              ) : null}
            </>
          ) : null}
          {approve && a.kind === "LEAVE_OWING" ? (
            <div className="ph-field">
              <label>Pay within how many days? (optional)</label>
              <input inputMode="numeric" pattern="[0-9]*" value={days} onChange={(e) => setDays(e.target.value.replace(/[^\d]/g, "").slice(0, 3))} placeholder="e.g. 7" />
            </div>
          ) : null}
          <div className="ph-field">
            <label>{!approve ? "Why — the desk reads it" : noteRequired ? "Why — it goes on the booking's history" : "A note for the desk (optional)"}</label>
            <textarea rows={3} maxLength={600} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          {missing ? <span className="ph-why">{missing}</span> : null}
          <div className="ph-acts">
            <button type="button" className="ph-btn" disabled={save.isPending} onClick={onClose}>
              Not now
            </button>
            <button type="button" className={`ph-btn ${approve ? "go" : "no"}`} disabled={!!missing || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "Recording…" : approve ? "Approve" : "Turn down"}
            </button>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
