"use client";

/**
 * CHANGE THE PACKAGE (2026-12-09, operator: "if the user made a mistake while choosing an agent's package
 * and later realises, there is no option to change package"). Another package of the booking's agency or
 * company, for every stay of the trip, from Negotiation to Stay; a wrong agency is changed at Inquiry only.
 *
 * Worked one section at a time (the operator's rule): the package · what changes · the money paid over
 * (only when a stay before Check-in holds money) · why. Every figure is the server's; the desk only shows
 * them. Who may is Admin › Rules › Who approves — the FOM before the guests are in, the GM once they are.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { HeldPapersCard } from "@/components/ds/workspace/held-papers";
import { changePackage, getPackageChange, type PackageChangeOutcome, type PackageChangePreview, type PackageFigures } from "@/lib/api/package-change";
import { fmtDay, money } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { Choice, DsDialog, toastRefusal, useRefreshEntry, type ChangeBookingItem } from "./kit";
import { PartDone, PartHead } from "./s7-extend";

/**
 * The next section brought into view inside the pop-up only: `scrollIntoView` would scroll the page behind
 * it too, and the page never moves on its own (the operator's rule).
 */
const reveal = (id: string) =>
  setTimeout(() => {
    const el = document.getElementById(id);
    let box = el?.parentElement ?? null;
    while (box && box !== document.body) {
      const oy = getComputedStyle(box).overflowY;
      if ((oy === "auto" || oy === "scroll") && box.scrollHeight > box.clientHeight) break;
      if (box.getAttribute("role") === "dialog") {
        box = null;
        break;
      }
      box = box.parentElement;
    }
    if (!el || !box || box === document.body) return;
    box.scrollBy({ top: el.getBoundingClientRect().top - box.getBoundingClientRect().top - 8, behavior: "smooth" });
  }, 80);

const FIGURE_ROWS: ReadonlyArray<readonly [keyof PackageFigures, string]> = [
  ["room", "Room"],
  ["extraBed", "Extra bed"],
  ["breakfast", "Breakfast"],
  ["lunch", "Lunch"],
  ["dinner", "Dinner"],
  ["cp", "Breakfast plan (CP)"],
  ["mapLunch", "Half board, lunch (MAP)"],
  ["mapDinner", "Half board, dinner (MAP)"],
  ["ap", "Full board (AP)"],
];

const STEPS_WITH_IT = new Set(["S2", "S3", "S4", "S5", "S6", "S7"]);

/** The menu item and its pop-up, for every step's Change booking menu. Null on a booking with no agency or company. */
export function usePackageChange(entry: EntryDetail): { item: ChangeBookingItem | null; dialog: ReactNode } {
  const [open, setOpen] = useState(false);
  const inq = entry.inquiry;
  const party = inq?.travelAgent?.displayName ?? inq?.corporateAccount?.displayName ?? null;
  if (!(inq?.travelAgentId || inq?.corporateAccountId) || !STEPS_WITH_IT.has(String(entry.currentStage))) return { item: null, dialog: null };
  const parked = entry.status === "PARKED";
  return {
    item: {
      key: "package",
      label: "Change the package",
      note: `Another of ${party ? `${party}'s` : "the agency's"} packages: the stay is priced again on it, the papers made again. Rates typed by hand keep their price. Who may is set in the admin console.`,
      onSelect: parked ? undefined : () => setOpen(true),
      reason: parked ? "Resume the booking first" : undefined,
    },
    dialog: open ? <PackageChangeDialog entry={entry} onClose={() => setOpen(false)} /> : null,
  };
}

function FiguresTable({ types, fromName, toName }: { types: NonNullable<PackageChangePreview["compare"]>["types"]; fromName: string; toName: string }) {
  return (
    <div className="pkg-figures">
      {types.map((t) => {
        const rows = FIGURE_ROWS.filter(([k]) => (t.from?.[k] ?? null) != null || (t.to?.[k] ?? null) != null);
        return (
          <table key={t.roomTypeId} className="table compact pkg-tbl">
            <thead>
              <tr>
                <th>
                  {t.name} <span className="meta">· {t.rooms} room{t.rooms === 1 ? "" : "s"}</span>
                </th>
                <th className="num">{fromName}</th>
                <th className="num">{toName}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([k, label]) => {
                const a = t.from?.[k] ?? null;
                const b = t.to?.[k] ?? null;
                const moved = (a ?? 0) !== (b ?? 0);
                return (
                  <tr key={k} className={moved ? "pkg-moved" : undefined}>
                    <td>{label}</td>
                    <td className="num">{a == null ? "—" : money(a)}</td>
                    <td className="num">
                      <b>{b == null ? "—" : money(b)}</b>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        );
      })}
    </div>
  );
}

function PackageChangeDialog({ entry, onClose }: { entry: EntryDetail; onClose: () => void }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const [at, setAt] = useState(1);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [moneyOver, setMoneyOver] = useState<"REFUND" | "KEEP" | null>(null);
  const [reason, setReason] = useState("");
  const [done, setDone] = useState<PackageChangeOutcome | null>(null);

  const base = useQuery({
    queryKey: ["package-change", entry.id, null, null],
    queryFn: () => getPackageChange(session!, entry.id),
    enabled: !!session,
  });
  const current = base.data?.packages.current ?? [];
  // One package on the booking: that is the one changed.
  useEffect(() => {
    if (!from && current.length === 1) setFrom(current[0]!.id);
  }, [current, from]);
  const preview = useQuery({
    queryKey: ["package-change", entry.id, from, to],
    queryFn: () => getPackageChange(session!, entry.id, from, to),
    enabled: !!session && !!from && !!to,
  });
  const p = (from && to ? preview.data : null) ?? base.data ?? null;
  const cmp = from && to ? (preview.data?.compare ?? null) : null;
  const nameOf = (id: string | null) =>
    (id && (p?.packages.current.find((c) => c.id === id)?.name ?? p?.packages.choices.find((c) => c.id === id)?.name)) || "—";
  const others = (p?.packages.choices ?? []).filter((c) => c.id !== from);
  const paidBefore = (cmp?.stays ?? []).filter((s) => !s.inHouse && (s.paid ?? 0) > 0);
  const inHouse = (cmp?.stays ?? []).filter((s) => s.inHouse);
  const parts = paidBefore.length ? (["pkg", "what", "money", "why"] as const) : (["pkg", "what", "why"] as const);
  type Part = (typeof parts)[number];
  const nOf = (k: Part) => (parts as readonly Part[]).indexOf(k) + 1;
  const stateOf = (k: Part): "open" | "done" | "waiting" => (at === nOf(k) ? "open" : at > nOf(k) ? "done" : "waiting");
  const idOf = (n: number) => `pkg-part-${n}-${entry.id}`;
  const goTo = (n: number) => {
    setAt(n);
    reveal(idOf(n));
  };
  // A package picked again sends the later sections back to waiting.
  useEffect(() => {
    if ((!from || !to) && at > 1) setAt(1);
  }, [from, to, at]);

  const part1Why = !p ? "Reading the packages" : p.refusal ? p.refusal : !from ? "Say which package changes" : !to ? "Pick the package to change to" : null;
  const part2Why = !cmp ? (preview.isError ? "The figures could not be read — try again" : "Reading the figures") : cmp.roomsMoved === 0 ? `No room is on ${nameOf(from)}` : null;
  const part3Why = !moneyOver ? "Say what happens to the money paid over" : null;

  const go = useMutation({
    mutationFn: () =>
      changePackage(session!, entry.id, {
        fromPackageId: from!,
        toPackageId: to!,
        reason: reason.trim() || null,
        moneyOver: paidBefore.length ? moneyOver : null,
        expectedVersion: entry.version ?? null,
      }),
    onSuccess: (o) => {
      setDone(o);
      refresh([
        ["package-change", entry.id],
        ["held-documents", entry.id],
        ["rate-reference", entry.id],
        ["booking-rooms", entry.id],
        ["stay-nights", entry.id],
        ["refund-requests", entry.id],
      ]);
      const stopped = o.stays.filter((s) => !s.done);
      if (stopped.length) toast.error(`Not finished on ${stopped.map((s) => s.entryId).join(", ")} — see what it says`);
      else toast.success(`The package is now ${o.to.name}`);
    },
    onError: (e) => toastRefusal(e, "The package was not changed"),
  });

  const lastOpen = at >= nOf("why");
  const actWhy = !p
    ? "Reading the packages"
    : p.refusal
      ? p.refusal
      : !lastOpen
        ? "Finish the sections above"
        : !(p.mayApprove || preview.data?.mayApprove)
          ? `${(preview.data ?? p).act?.what ?? "This"} is for ${(preview.data ?? p).act?.who ?? "the FOM or above"}`
          : null;
  const ready = !actWhy && !go.isPending;

  if (done) {
    return (
      <DsDialog
        open
        closeX
        onClose={onClose}
        title={`Package changed — ${done.from.name} → ${done.to.name}`}
        footer={
          <Button kind="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="pkg-result">
          {done.stays
            .filter((s) => s.way !== "LEFT")
            .map((s) => (
              <section key={s.entryId} className="pkg-stay" data-pkg-stay={s.entryId}>
                <div className="pkg-stay-h">
                  <b>{s.entryId}</b> <span className="meta">· {s.step}</span>
                </div>
                {!s.done ? (
                  <p className="danger-ink" role="alert">
                    <b>Not finished:</b> {s.stopped}
                  </p>
                ) : null}
                {s.priorTotal != null && s.newTotal != null ? (
                  <p className="pkg-total">
                    Stay {money(s.priorTotal)} → <b>{money(s.newTotal)}</b>
                  </p>
                ) : null}
                {s.way === "REQUOTE" && s.quotation?.to ? (
                  <p>
                    Quotation <b>{s.quotation.to}</b> replaces {s.quotation.from} — send it from Negotiation&rsquo;s quotation.
                  </p>
                ) : null}
                {s.way === "NO_QUOTE" ? <p>Priced on {done.to.name} when its table is saved.</p> : null}
                {s.way === "INQUIRY" ? <p>Its packages changed — nothing was priced yet.</p> : null}
                {s.nights.length ? (
                  <p data-pkg-nights>
                    Nights already charged put right: {[...new Set(s.nights.map((n) => n.date))].map((d) => fmtDay(d)).join(", ")} ·{" "}
                    <b>
                      {s.nightsDelta < 0 ? "−" : "+"}
                      {money(Math.abs(s.nightsDelta))}
                    </b>{" "}
                    before service charge and GST
                  </p>
                ) : null}
                {s.leftOut.length ? (
                  <p className="warn-ink" role="status">
                    Left as they were — rooms the guests had left:{" "}
                    {s.leftOut.map((l) => `Room ${l.roomNumber}${l.from ? ` ${fmtDay(l.from)}${l.to ? ` to ${fmtDay(l.to)}` : ""}` : ""}`).join(" · ")}. Correct them with Correct a charge if they should change too.
                  </p>
                ) : null}
                {s.money && s.money.over > 0 ? (
                  <p data-pkg-money>
                    Paid {money(s.money.paid)} against the new total {money(s.money.newTotal)}:{" "}
                    <b>{money(s.money.over)}</b>{" "}
                    {s.money.choice === "REFUND" ? `waits for the FOM to give back${s.money.refundRequestId ? ` (${s.money.refundRequestId})` : ""}` : "kept on the bill"}
                  </p>
                ) : null}
                {s.heldPapers.length ? (
                  s.entryId === entry.id ? (
                    <HeldPapersCard entryId={entry.id} onlyDocumentIds={s.heldPapers.map((h) => h.documentId)} title="The new papers — send them or leave them" />
                  ) : (
                    <p>Its new papers wait in {s.entryId}&rsquo;s Papers, to send or leave.</p>
                  )
                ) : null}
              </section>
            ))}
        </div>
      </DsDialog>
    );
  }

  return (
    <DsDialog
      open
      closeX
      onClose={onClose}
      width={600}
      title="Change the package"
      busy={go.isPending}
      footer={
        <div className="pkg-foot">
          {actWhy && lastOpen ? (
            <span className="warn-ink" role="status" data-pkg-held>
              {actWhy}
            </span>
          ) : null}
          <div className="pkg-foot-acts">
            <Button kind="quiet" onClick={onClose}>
              Close
            </Button>
            <Button className={ready ? "go" : undefined} state={ready ? "default" : "inert"} title={actWhy ?? undefined} onClick={ready ? () => go.mutate() : undefined}>
              {go.isPending ? "Changing…" : "Change the package"}
            </Button>
          </div>
        </div>
      }
    >
      {/* 1 · the package */}
      <div className={`ext-part ${stateOf("pkg") === "open" ? "open" : "folded"}`} id={idOf(1)}>
        <PartHead n={1} title="The package" state={stateOf("pkg")} summary={`${nameOf(from)} → ${nameOf(to)}`} onEdit={() => goTo(1)} />
        {stateOf("pkg") === "open" ? (
          <>
            {p?.refusal ? (
              <p className="danger-ink" role="alert">
                {p.refusal}
              </p>
            ) : null}
            {p?.party ? (
              <p>
                Booked by <b>{p.party.name}</b>. Only their own packages are offered — a booking made for the wrong {p.party.kind === "AGENCY" ? "agency" : "company"} is changed at Inquiry.
              </p>
            ) : null}
            {current.length > 1 ? (
              <div className="field">
                <label>Change</label>
                <Choice options={current.map((c) => [c.id, `${c.name} · ${c.roomTypes.join(", ") || "no rooms"}`] as const)} value={from} onChange={(v) => setFrom(v)} />
              </div>
            ) : current.length === 1 ? (
              <p>
                On <b>{current[0]!.name}</b>
                {current[0]!.roomTypes.length ? <span className="meta"> · {current[0]!.roomTypes.join(", ")}</span> : null}
              </p>
            ) : null}
            {from ? (
              others.length ? (
                <div className="field">
                  <label>Change to</label>
                  <Choice options={others.map((c) => [c.id, c.name] as const)} value={to} onChange={(v) => setTo(v)} />
                </div>
              ) : (
                <p className="warn-ink">{p?.party?.name ?? "They"} have no other current package — add one in the admin console first.</p>
              )
            ) : null}
            <PartDone ready={!part1Why} why={part1Why} onDone={() => goTo(2)} />
          </>
        ) : null}
      </div>

      {/* 2 · what changes */}
      <div className={`ext-part ${stateOf("what") === "open" ? "open" : "folded"}`} id={idOf(2)}>
        <PartHead n={2} title="What changes" state={stateOf("what")} summary={cmp ? `${cmp.roomsMoved} room${cmp.roomsMoved === 1 ? "" : "s"} priced again` : undefined} waitsFor="The package" onEdit={() => goTo(2)} />
        {stateOf("what") === "open" && cmp ? (
          <>
            <FiguresTable types={cmp.types} fromName={nameOf(from)} toName={nameOf(to)} />
            {cmp.typedKept.length ? (
              <p>
                <b>Typed by hand, kept:</b> {cmp.typedKept.map((k) => `Room ${k.roomNumber} ${k.what} ${money(k.amount)}`).join(" · ")}
              </p>
            ) : null}
            {cmp.followed.length ? (
              <p>
                <b>Copied from {nameOf(from)}, now on {nameOf(to)}:</b> {cmp.followed.map((k) => `Room ${k.roomNumber} ${k.what} ${money(k.amount)}`).join(" · ")}
              </p>
            ) : null}
            {inHouse.map((s) => (
              <p key={s.entryId} className="warn-ink" data-pkg-inhouse>
                <b>
                  {s.nightsCharged} night{s.nightsCharged === 1 ? "" : "s"} already charged
                </b>{" "}
                on {s.entryId} are put right by the difference, each with its service charge and GST. Nothing posted is rewritten.
              </p>
            ))}
            {(p?.stays.length ?? 0) > 1 ? (
              <ul className="pkg-stays">
                {p!.stays.map((s) => (
                  <li key={s.entryId}>
                    <b>{s.entryId}</b> <span className="meta">· {s.step}</span> — {s.words}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{p?.stays[0]?.words}</p>
            )}
            <PartDone ready={!part2Why} why={part2Why} onDone={() => goTo(nOf("what") + 1)} />
          </>
        ) : stateOf("what") === "open" ? (
          <p className="meta">{part2Why}</p>
        ) : null}
      </div>

      {/* 3 · the money paid over, only when a stay before Check-in holds money */}
      {paidBefore.length ? (
        <div className={`ext-part ${stateOf("money") === "open" ? "open" : "folded"}`} id={idOf(nOf("money"))}>
          <PartHead
            n={nOf("money")}
            title="Money paid over"
            state={stateOf("money")}
            summary={moneyOver === "REFUND" ? "Given back" : moneyOver === "KEEP" ? "Kept on the bill" : undefined}
            waitsFor="What changes"
            onEdit={() => goTo(nOf("money"))}
          />
          {stateOf("money") === "open" ? (
            <>
              <p>
                Paid so far: {paidBefore.map((s) => `${s.entryId} ${money(s.paid)}`).join(" · ")}. If that is more than the new total:
              </p>
              <Choice
                options={[
                  ["REFUND", "Give the difference back"],
                  ["KEEP", "Keep it on the bill"],
                ]}
                value={moneyOver}
                onChange={setMoneyOver}
              />
              {moneyOver === "REFUND" ? <p>It waits for the FOM to give back, the way the money came.</p> : null}
              <PartDone ready={!part3Why} why={part3Why} onDone={() => goTo(nOf("why"))} />
            </>
          ) : null}
        </div>
      ) : null}

      {/* last · why */}
      <div className={`ext-part ${stateOf("why") === "open" ? "open" : "folded"}`} id={idOf(nOf("why"))}>
        <PartHead n={nOf("why")} title="Why" state={stateOf("why")} waitsFor={paidBefore.length ? "Money paid over" : "What changes"} />
        {stateOf("why") === "open" ? (
          <div className="field">
            <label>Why · optional</label>
            <input className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
        ) : null}
      </div>
    </DsDialog>
  );
}
