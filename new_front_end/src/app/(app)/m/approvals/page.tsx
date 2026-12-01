"use client";

/**
 * Approvals on the phone (2026-12-01): every ask waiting — those this person may answer first, with
 * Approve and Turn down — then those answered in the last seven days. The notification opens here.
 */
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { usePhoneApprovals, useMayAnswer } from "@/components/m/phone-shell";
import { ApprovalCard } from "@/components/m/approval-card";

export default function PhoneApprovals() {
  const clock = useHotelClock(30_000);
  const q = usePhoneApprovals();
  const may = useMayAnswer();
  const waiting = [...(q.data?.waiting ?? [])].sort((a, b) => Number(may(b.act)) - Number(may(a.act)));
  const mine = waiting.filter((a) => may(a.act)).length;
  return (
    <>
      <h1 className="ph-h">Approvals</h1>
      <div className="ph-date">
        {q.data ? (
          <>
            {waiting.length} waiting{mine ? <b style={{ color: "var(--warning)" }}> · {mine} for you</b> : null}
          </>
        ) : (
          "Reading the asks…"
        )}
      </div>
      {q.error && !q.data ? (
        <div className="ph-empty">The approvals could not be read. Pull down to try again.</div>
      ) : null}
      {q.data && !waiting.length ? <div className="ph-empty">Nothing waits for an answer.</div> : null}
      {waiting.map((a) => (
        <ApprovalCard key={`${a.kind}:${a.id}`} a={a} may={may(a.act)} tz={clock.tz} now={clock.now} />
      ))}
      {q.data?.answered.length ? (
        <>
          <div className="ph-section">
            <h3>Answered · last 7 days</h3>
          </div>
          {q.data.answered.slice(0, 20).map((a) => (
            <ApprovalCard key={`${a.kind}:${a.id}`} a={a} may={false} tz={clock.tz} now={clock.now} />
          ))}
        </>
      ) : null}
    </>
  );
}
