"use client";

/**
 * The guest's note, answered (2026-12-01, operator, on the hotel's ENT-20261130-0008: "make it
 * prominent so that the user knows something needs to be done before reserving it … the guest asked
 * to be allocated rooms on 2nd or 3rd floor, but that can only be done in stage 5").
 *
 * Before Reserve the desk says the request is arranged, or that it is done at Arrival — the floor of
 * the rooms is chosen when the rooms are given. At Arrival a request left for then is said done
 * before the move to Check-in. Every answer is the server's, a History line; nothing is kept in the
 * browser. The rule (which notes ask, what holds Reserve and Check-in) is
 * services/domain/guest-preference-service.ts.
 */
import { useState } from "react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system/components/primitives";
import { useSession } from "@/hooks/use-session";
import { answerPreference, getPreferenceStanding, type PreferenceStanding } from "@/lib/api/booking-notes";
import { fmtStamp } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { Choice, Live, toastRefusal } from "./kit";

export const preferenceKey = (entryId: string) => ["preference-answer", entryId] as const;

/** The standing of each stay given, in the same order. */
export function usePreferenceStandings(entries: EntryDetail[], enabled = true) {
  const { session } = useSession();
  return useQueries({
    queries: entries.map((e) => ({
      queryKey: [...preferenceKey(e.id), e.updatedAt],
      queryFn: () => getPreferenceStanding(session!, e.id),
      enabled: !!session && enabled,
      staleTime: 0,
    })),
  });
}

function quote(note: string | null): string {
  const n = note ?? "";
  return `“${n.length > 160 ? `${n.slice(0, 160)}…` : n}”`;
}

function answeredWords(s: PreferenceStanding, tz: string): string {
  const a = s.reserve;
  if (!a) return "";
  const who = [a.byName, fmtStamp(a.at, tz)].filter(Boolean).join(" · ");
  return a.answer === "AT_ARRIVAL"
    ? `To be done at Arrival${a.how ? ` — “${a.how}”` : ""} · ${who}`
    : `Arranged — “${a.how ?? ""}” · ${who}`;
}

/**
 * On the Reserve page: the guest's note and its answer. `entries` are the stays viewed (a trip's
 * stays share the note, so one answer is recorded on each).
 */
export function PreferenceBeforeReserve({ entries, tz, past }: { entries: EntryDetail[]; tz: string; past?: boolean }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const reads = usePreferenceStandings(entries);
  const standings = reads.map((r) => r.data ?? null);
  const first = standings.find((s) => s?.asks) ?? null;
  const open = entries.filter((_, i) => standings[i]?.reserveOpen);
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState<"ARRANGED" | "AT_ARRIVAL" | null>(null);
  const [how, setHow] = useState("");

  const save = useMutation({
    mutationFn: async () => {
      for (const [i, e] of entries.entries()) {
        if (!standings[i]?.asks) continue;
        await answerPreference(session!, e.id, { at: "RESERVE", answer: answer!, how: how.trim() || null });
      }
    },
    onSuccess: async () => {
      for (const e of entries) await qc.invalidateQueries({ queryKey: preferenceKey(e.id) });
      setEditing(false);
      setHow("");
      setAnswer(null);
      toast.success(answer === "AT_ARRIVAL" ? "Noted — it is asked again at Arrival" : "The guest's request is answered");
    },
    onError: (e) => toastRefusal(e, "The answer was not recorded"),
  });

  if (!first) return null;
  const isOpen = open.length > 0 || editing;
  const ready = answer === "AT_ARRIVAL" || (answer === "ARRANGED" && how.trim().length > 0);

  if (!isOpen) {
    return (
      <div className="pref-line" data-preference="answered">
        <span className="pref-k">{first.label}</span>
        <span className="pref-v">
          <b>{quote(first.note)}</b>
          <span className="who">{answeredWords(first, tz)}</span>
        </span>
        {!past ? (
          <Live>
            <Button kind="quiet" compact onClick={() => setEditing(true)}>
              Change
            </Button>
          </Live>
        ) : null}
      </div>
    );
  }

  return (
    <div className="answer-due pref-due" role="alert" data-preference="open">
      <span className="due-head">
        <span className="pref-mark" aria-hidden>
          !
        </span>
        Answer the guest&rsquo;s request before you reserve
      </span>
      <span className="pref-note">
        The guest asked: <b>{quote(first.note)}</b>
      </span>
      {past ? null : (
        <Live>
          <Choice
            options={[
              ["ARRANGED", "It is arranged"],
              ["AT_ARRIVAL", "Do it at Arrival"],
            ]}
            value={answer}
            onChange={setAnswer}
          />
          {answer ? (
            <div className="pref-how">
              <input
                className="input"
                value={how}
                maxLength={300}
                placeholder={answer === "ARRANGED" ? "How it was arranged" : "A note for Arrival (optional) — e.g. rooms on the 2nd floor"}
                aria-label={answer === "ARRANGED" ? "How it was arranged" : "A note for Arrival"}
                onChange={(e) => setHow(e.target.value)}
              />
              <Button className="go" state={save.isPending ? "working" : ready ? "default" : "inert"} workingLabel="Recording…" onClick={() => save.mutate()}>
                Record the answer
              </Button>
              {editing && open.length === 0 ? (
                <Button kind="quiet" compact onClick={() => setEditing(false)}>
                  Keep the answer
                </Button>
              ) : null}
            </div>
          ) : null}
          {answer === "AT_ARRIVAL" ? <span className="sm">At Arrival the desk says how it was done, before the move to Check-in.</span> : null}
          {answer === "ARRANGED" && !how.trim() ? <span className="sm warn-ink">Type how it was arranged</span> : null}
        </Live>
      )}
    </div>
  );
}

/** At Arrival: a request left for Arrival, said done before the move to Check-in. */
export function PreferenceAtArrival({ entry, tz, past }: { entry: EntryDetail; tz: string; past?: boolean }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const [read] = usePreferenceStandings([entry]);
  const s = read?.data ?? null;
  const [how, setHow] = useState("");
  const save = useMutation({
    mutationFn: () => answerPreference(session!, entry.id, { at: "ARRIVAL", how: how.trim() }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: preferenceKey(entry.id) });
      setHow("");
      toast.success("The guest's request is done");
    },
    onError: (e) => toastRefusal(e, "It was not recorded"),
  });
  if (!s || s.reserve?.answer !== "AT_ARRIVAL") return null;

  if (!s.arrivalOpen && s.arrival) {
    return (
      <div className="pref-line" data-preference="done">
        <span className="pref-k">{s.label}</span>
        <span className="pref-v">
          <b>{quote(s.note)}</b>
          <span className="who">
            Done at Arrival — “{s.arrival.how}” · {[s.arrival.byName, fmtStamp(s.arrival.at, tz)].filter(Boolean).join(" · ")}
          </span>
        </span>
      </div>
    );
  }

  return (
    <div className="answer-due pref-due" role="alert" data-preference="arrival">
      <span className="due-head">
        <span className="pref-mark" aria-hidden>
          !
        </span>
        Do the guest&rsquo;s request now — it was left for Arrival
      </span>
      <span className="pref-note">
        The guest asked: <b>{quote(s.note)}</b>
      </span>
      {s.reserve?.how ? <span className="sm">Noted at Reserve: “{s.reserve.how}”</span> : null}
      {past ? null : (
        <Live>
          <div className="pref-how">
            <input
              className="input"
              value={how}
              maxLength={300}
              placeholder="How it was done — e.g. Rooms 301 and 302, 3rd floor"
              aria-label="How it was done"
              onChange={(e) => setHow(e.target.value)}
            />
            <Button className="go" state={save.isPending ? "working" : how.trim() ? "default" : "inert"} workingLabel="Recording…" onClick={() => save.mutate()}>
              It&rsquo;s done
            </Button>
          </div>
          <span className="sm">The move to Check-in waits for it.</span>
        </Live>
      )}
    </div>
  );
}
