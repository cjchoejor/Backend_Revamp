"use client";

/**
 * Step 8 · settling the bill payer by payer (2026-09-18).
 *
 * A booking an agency or a company made splits its folio by payer: the stay as sold — the room,
 * the meal plan — belongs to the agency's package or the company's account, and what the guest
 * orders at the desk belongs to the guest (the folio's per-line billing model). One settlement
 * for the whole bill put the guest's extras on the agency's invoice, or the package on the
 * guest's cash. When more than one payer still owes, the desk settles each share on its own —
 * the backend's bucket-scoped settlement — and the rooms are released when the last share at the
 * desk is settled. Every figure is the backend's (`GET /folios/:id/settlement-buckets`).
 */
import { BankFields, useBankEntry } from "@/components/ds/bank-fields";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip, Refusal } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { usePaymentStatus } from "@/hooks/use-payment-status";
import { initiateSettlement, listSettlementBuckets, type SettlementBucket } from "@/lib/api/checkout";
import { money } from "@/lib/ds/format";
import type { EntryDetail } from "@/types/api";
import { DsDialog, Live, NotSentChip, atLeast, toastRefusal, useRefreshEntry, words } from "./kit";
import { ledgerKey, useBookedBy } from "./s8-parts";
import { TaxInvoiceSendDialog } from "./tax-invoice-send";
import { CompanyPoAsk } from "./company-po";
import { companyPoWaiting, isCompanyShare } from "@/lib/desk/company-po";
import { useUnansweredDamage } from "./damage-card";
import { Help } from "@/components/ds/help";
import { ReqMark } from "./new-inquiry-parts";

export const SETTLE_METHODS = [
  ["CASH", "Cash"],
  ["CARD", "Card (POS terminal)"],
  ["MOBILE_PAYMENT", "Mobile payment (QR)"],
  ["BANK_TRANSFER", "Bank transfer"],
  // "On account" fits every account holder — a company, an agency, a government office, or a
  // group's tour leader (a direct group has no company; 2026-09-18).
  ["DIRECT_BILL", "On account — invoiced (direct bill)"],
  ["VOUCHER", "The agent's voucher"],
] as const;
export type SettleMethod = (typeof SETTLE_METHODS)[number][0];

/**
 * Cash takes a payment reference whenever money is taken — the backend refuses it without one
 * (s8-settlement-service). A card, QR or transfer gives its bank and journal number instead
 * (2026-11-12, `BankFields`). Keep the two in step.
 */
export const referenceNeeded = (method: SettleMethod) => method === "CASH";

/**
 * The payment reference (or the agency's voucher number) — said to be needed on its label, and red
 * while it is empty and needed (2026-10-30, operator: "it doesn't indicate the user has to fill the
 * transaction reference").
 */
export function ReferenceField({
  method,
  value,
  onChange,
  takesMoney,
}: {
  method: SettleMethod;
  value: string;
  onChange: (v: string) => void;
  /** Money is taken now — a zero payment has nothing to reference. */
  takesMoney: boolean;
}) {
  const voucher = method === "VOUCHER";
  const needed = !voucher && referenceNeeded(method) && takesMoney;
  const missing = needed && !value.trim();
  const placeholder = voucher
    ? "the agency's voucher number"
    : method === "CARD"
      ? "the card slip's number"
      : method === "MOBILE_PAYMENT"
        ? "the QR payment's reference"
        : method === "CASH"
          ? "the cash receipt's number"
          : "the transaction reference";
  return (
    <div className="field">
      <label>
        {voucher ? "Voucher number" : "Payment reference"}
        {needed ? <ReqMark title="needed for cash" /> : <span className="meta"> · optional</span>}
      </label>
      <input className={`input${missing ? " missing" : ""}`} value={value} placeholder={placeholder} aria-invalid={missing || undefined} onChange={(e) => onChange(e.target.value)} />
      {missing ? <span className="hint stop-ink">Needed for cash — fill it in to settle</span> : null}
    </div>
  );
}

/**
 * The ways of settling a billing model allows (2026-09-18). The backend refuses anything but a
 * direct bill on a direct-bill folio; a voucher needs an agency that issued it; a direct bill a
 * company or agency to invoice (a government stay is invoiced the same way).
 */
export function settleMethodsFor(model: string | null, agentBooked: boolean, partyBooked: boolean) {
  if (model === "DIRECT_BILL") return SETTLE_METHODS.filter(([v]) => v === "DIRECT_BILL");
  // Everything to the guest: the guest's own money only (2026-11-26, operator: "showing the agent's
  // voucher for how they pay makes no sense since it's not the agent paying"). The server refuses
  // the rest too (Policy 33).
  if (model === "GUEST_PAY") return SETTLE_METHODS.filter(([v]) => v !== "DIRECT_BILL" && v !== "VOUCHER");
  return SETTLE_METHODS.filter(([v]) =>
    // A company takes the package too since 2026-11-05: it is invoiced, it issues no voucher.
    v === "VOUCHER" ? agentBooked || (model === "TOUR_OPERATOR_VOUCHER" && !partyBooked) : v === "DIRECT_BILL" ? partyBooked || model === "GOVERNMENT" : true,
  );
}

/** What "How they pay" starts at — the billing model's own way, not cash at the desk. */
export function defaultSettleMethod(model: string | null, company = false): SettleMethod {
  if (model === "DIRECT_BILL" || model === "GOVERNMENT") return "DIRECT_BILL";
  if (model === "TOUR_OPERATOR_VOUCHER") return company ? "DIRECT_BILL" : "VOUCHER";
  return "CASH";
}

/** The ways ONE payer's share can be settled: the guest's own share is money at the desk. */
function shareMethods(model: string, company = false) {
  if (model === "GUEST_PAY") return SETTLE_METHODS.filter(([v]) => v !== "DIRECT_BILL" && v !== "VOUCHER");
  if (model === "DIRECT_BILL") return SETTLE_METHODS.filter(([v]) => v === "DIRECT_BILL");
  if (model === "TOUR_OPERATOR_VOUCHER") return company ? SETTLE_METHODS.filter(([v]) => v !== "VOUCHER") : SETTLE_METHODS;
  return SETTLE_METHODS.filter(([v]) => v !== "VOUCHER");
}

export function useSettlementShares(entry: EntryDetail, enabled: boolean) {
  const { session } = useSession();
  const folioId = entry.folio?.id ?? null;
  return useQuery({
    // Keyed on the ledger as well as the booking: a charge posted at Check-out moves the shares
    // without touching the booking (2026-11-24 — the card showed one payer over a bill of two).
    queryKey: ["settlement-buckets", folioId, entry.updatedAt, ledgerKey(entry)],
    queryFn: () => listSettlementBuckets(session!, folioId!),
    enabled: !!session && !!folioId && enabled,
  });
}

/**
 * The shares to settle one by one — or null when the bill settles in one go. Payer by payer when
 * two payers still owe at the desk, or when one has settled and another is still open (the bill
 * then reads OUTSTANDING, which the single form treats as settled).
 */
export function sharesToSettle(buckets: SettlementBucket[] | undefined, folioState: string | null | undefined): SettlementBucket[] | null {
  const shares = buckets ?? [];
  if (shares.length < 2) return null;
  const open = shares.filter((b) => b.outstanding > 0 && !b.invoiceId);
  if (open.length === 0) return null;
  if (open.length > 1 || folioState === "OUTSTANDING") return shares;
  return null;
}

function shareTitle(model: string, booked: ReturnType<typeof useBookedBy>) {
  if (model === "GUEST_PAY") return `The guest's own charges · ${booked.guest}`;
  if (model === "TOUR_OPERATOR_VOUCHER") return `The package · ${booked.party ?? "the agency"}`;
  if (model === "DIRECT_BILL") return `The account · ${booked.party ?? "the company"}`;
  if (model === "GOVERNMENT") return "The government's account";
  return words(model);
}

export function PayerShares({
  entry,
  shares,
  live,
  currency,
  onSettled,
}: {
  entry: EntryDetail;
  shares: SettlementBucket[];
  live: boolean;
  currency: string;
  /** A share was settled — the Check-out section folds once the last one is (2026-10-30). */
  onSettled?: () => void;
}) {
  const booked = useBookedBy(entry);
  return (
    <div style={{ display: "grid", gap: 10, marginTop: 12 }}>
      <p className="sm" style={{ margin: 0 }}>
        This bill has more than one payer — each settles their own share.
        <Help label="About the shares">
          The guest pays their own charges at the desk, {booked.party ?? "the account"} the stay it booked. The rooms are released when the last
          share is settled; what a share leaves owing is collected after the stay.
        </Help>
      </p>
      {shares.map((s) => (
        <ShareRow key={s.billingModel} entry={entry} share={s} live={live} currency={currency} onSettled={onSettled} />
      ))}
    </div>
  );
}

function ShareRow({
  entry,
  share,
  live,
  currency,
  onSettled,
}: {
  entry: EntryDetail;
  share: SettlementBucket;
  live: boolean;
  currency: string;
  onSettled?: () => void;
}) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const booked = useBookedBy(entry);
  const fom = atLeast(session?.actorLevel, "L2");
  const pay = usePaymentStatus(entry.id, { enabled: !!entry.folio });
  const ps = pay.data;
  const folio = entry.folio ?? null;
  const title = shareTitle(share.billingModel, booked);
  const payer = share.billingModel === "GUEST_PAY" ? booked.guest : booked.party ?? booked.payer;
  const company = booked.kind === "Company";
  const methods = shareMethods(share.billingModel, company);
  const owes = share.outstanding;

  const [method, setMethod] = useState<SettleMethod>(defaultSettleMethod(share.billingModel, company));
  const [ref, setRef] = useState("");
  const [paidNow, setPaidNow] = useState("");
  const paidTouched = useRef(false);
  useEffect(() => {
    if (owes <= 0) return;
    if (!paidTouched.current) setPaidNow(String(owes));
  }, [owes]);
  // An invoice this share issued and not yet sent — read and sent in the box beside its paper (2026-11-24).
  const shareInvoice = share.invoiceId ? (entry.folio?.invoices ?? []).find((i) => i.id === share.invoiceId) ?? null : null;
  const [sending, setSending] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // The backend's rules, said before the click (it enforces them regardless). Comparisons with
  // the server's figure only — nothing derived here is shown as money.
  const guestPays = method !== "DIRECT_BILL" && method !== "VOUCHER";
  const typed = paidNow.trim() === "" ? Number.NaN : Number.parseFloat(paidNow);
  const partial = guestPays && Number.isFinite(typed) && typed >= 0 && typed < owes;
  const creditCovers = partial && !!ps?.creditExtensionActive && ps?.ceilingAmount != null && ps.ceilingAmount >= owes - typed;
  const partialLocked = partial && !fom && !creditCovers;
  // The voucher covers this share — what the agency pays for, the package — and is not typed
  // (2026-11-24, operator: "it should only pull the voucher amount covered … and not editable").
  const voucherTyped = owes;
  const voucherValid = owes > 0;
  // Paid now is always typed (it starts at the share), never more than the share (2026-11-12).
  const takesMoney = guestPays && Number.isFinite(typed) && typed > 0;
  const paidWait = !guestPays
    ? undefined
    : !Number.isFinite(typed) || typed < 0
      ? "type what is paid now"
      : typed > owes + 0.004
        ? `more than the ${money(owes, currency)} share`
        : undefined;
  const needsRef = method === "CASH" && takesMoney && !ref.trim();
  const bank = useBankEntry();
  const bankWait = takesMoney ? bank.missing(method) : null;
  const damage = useUnansweredDamage(entry);
  // The company's bill waits for its PO, or the word that they gave none (2026-12-10).
  const poWaiting = owes > 0 && companyPoWaiting(entry, share.billingModel);

  const reason = !live
    ? "only while the booking is at Check-out"
    : damage.unanswered.length
      ? `answer the damage found in ${damage.unanswered.length > 1 ? `Rooms ${damage.unanswered.join(", ")}` : `Room ${damage.unanswered[0]}`} first`
      : poWaiting
      ? "their PO first"
      : partialLocked
      ? "a part-payment needs the FOM or a credit extension"
      : method === "VOUCHER" && !voucherValid
        ? "put in what the voucher covers"
        : paidWait
          ? paidWait
          : needsRef
          ? "cash needs its payment reference"
          : bankWait
            ? bankWait
            : undefined;

  const settle = useMutation({
    mutationFn: () => {
      if (!folio?.id) throw new Error("There is no bill on this booking");
      const body: Parameters<typeof initiateSettlement>[2] = {
        settlementMethod: method,
        billingModelConfirmation: share.billingModel,
        billingModel: share.billingModel,
      };
      if (ref.trim() && method !== "DIRECT_BILL" && method !== "VOUCHER" && !bank.needs(method)) body.paymentVerificationRef = ref.trim();
      if (takesMoney) Object.assign(body, bank.body(method));
      if (method === "VOUCHER") {
        if (voucherValid) body.voucherAmount = voucherTyped;
      } else if (guestPays && Number.isFinite(typed) && typed >= 0) {
        body.partialAmount = typed;
      }
      // Nothing is emailed by the settlement: the invoice is read and sent from this share's row.
      if (method === "DIRECT_BILL" || method === "VOUCHER") body.holdInvoicesForDesk = true;
      return initiateSettlement(session!, folio.id, body);
    },
    onSuccess: () => {
      setConfirmOpen(false);
      toast.success(
        method === "DIRECT_BILL"
          ? `${title} — invoiced to ${payer}. Read the invoice and send it from this share`
          : method === "VOUCHER"
            ? `${title} — the voucher covers it; Billing › Vouchers keeps it until ${payer}'s money comes in`
            : partial
              ? `${title} — settled in part; the rest stays owed`
              : `${title} — settled`,
      );
      refresh([["settlement-targets"], ["settlement-buckets"], ["folio-documents"]]);
      onSettled?.();
    },
    onError: (e) => toastRefusal(e, "The share did not settle"),
  });

  const done = owes <= 0 || !!share.invoiceId;
  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 10, padding: 12 }}>
      <div className="row-acts" style={{ justifyContent: "space-between" }}>
        <b className="sm">{title}</b>
        {share.invoiceId ? (
          <span className="row-acts">
            <Chip tone={owes > 0 ? "warning" : "success"}>
              {owes > 0 ? `invoiced · ${money(owes, currency)} owed` : "invoiced · paid"} · {shareInvoice?.invoiceNumber ?? share.invoiceId}
            </Chip>
            {shareInvoice?.state === "DRAFT" ? (
              <>
                <NotSentChip made="issued" />
                <Live>
                  <Button className="go" compact icon="send" onClick={() => setSending(true)}>
                    Send
                  </Button>
                </Live>
              </>
            ) : null}
          </span>
        ) : owes <= 0 ? (
          <Chip tone="success" icon="check">
            settled
          </Chip>
        ) : (
          <Chip tone="accent">owes {money(owes, currency)}</Chip>
        )}
      </div>
      <div className="meta">
        charges {money(share.charges, currency)} · still owed {money(owes, currency)}
      </div>

      {done ? null : (
        <Live>
          <div className="form3 settle-row" style={{ marginTop: 10 }}>
            <div className="field">
              <label>How they pay</label>
              <select className="input" value={method} onChange={(e) => setMethod(e.target.value as SettleMethod)}>
                {methods.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            {method === "DIRECT_BILL" || method === "VOUCHER" || bank.needs(method) ? null : <ReferenceField method={method} value={ref} onChange={setRef} takesMoney={takesMoney} />}
            {method === "VOUCHER" ? (
              <div className="field">
                <label>
                  The voucher covers
                  <Help label="About the voucher">
                    The agency&rsquo;s share of the bill — the package. It counts as paid here; Billing › Vouchers keeps it until the agency&rsquo;s money comes in.
                  </Help>
                </label>
                <span className="settle-fixed money" data-voucher-covers>
                  {money(owes, currency)}
                </span>
              </div>
            ) : method === "DIRECT_BILL" ? null : (
              <div className="field">
                <label>Paid now · Nu.</label>
                <input
                  className="input money"
                  inputMode="decimal"
                  value={paidNow}
                  placeholder="what is paid now"
                  onChange={(e) => {
                    paidTouched.current = true;
                    setPaidNow(e.target.value);
                  }}
                />
                {partial ? (
                  <span className="hint warn-ink">less than the {money(owes, currency)} share — the rest stays owed, collected after the stay</span>
                ) : null}
              </div>
            )}
          </div>
          {takesMoney ? <BankFields entry={bank} method={method} /> : null}
          {isCompanyShare(share.billingModel) ? (
            <div style={{ marginTop: 10 }}>
              <CompanyPoAsk entry={entry} waiting={poWaiting} />
            </div>
          ) : null}
          {partialLocked ? (
            <div style={{ marginTop: 10 }}>
              <Refusal
                kind="authority"
                message={`Leaving part of the ${money(owes, currency)} share unpaid needs the FOM.`}
                guidance="The FOM settles it, or records a credit extension that covers what is left."
              />
            </div>
          ) : null}
          <div className="row-acts" style={{ marginTop: 10 }}>
            <Button icon="lock" state={reason ? "inert" : "default"} reason={reason} onClick={() => setConfirmOpen(true)}>
              Settle this share
            </Button>
          </div>
        </Live>
      )}

      <DsDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={`Settle ${title}`}
        caseLines={[<b key="p">{payer}</b>, `${money(owes, currency)} on this share`]}
        busy={settle.isPending}
        footer={
          <>
            <Button kind="quiet" state={settle.isPending ? "inert" : "default"} onClick={() => setConfirmOpen(false)}>
              Not yet
            </Button>
            <Button icon="lock" state={settle.isPending ? "working" : "default"} workingLabel="Settling…" onClick={() => settle.mutate()}>
              Settle this share
            </Button>
          </>
        }
      >
        <p className="sm">This cannot be undone. What becomes binding:</p>
        <ul className="plain-list sm" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          <li>
            {method === "DIRECT_BILL" ? (
              <>
                The <b className="money">{money(owes, currency)}</b> share is invoiced to {payer}. Nothing is sent yet: you read the invoice and send it
                from this share.
              </>
            ) : method === "VOUCHER" ? (
              <>
                The agency&rsquo;s voucher covers the <b className="money">{money(owes, currency)}</b> share. It counts as paid on this bill, and
                Billing › Vouchers keeps it until {payer}&rsquo;s money comes in.
              </>
            ) : partial ? (
              <>
                {payer} pays <b className="money">{money(typed, currency)}</b> now — the rest of the {money(owes, currency)} share stays owed.
              </>
            ) : (
              <>
                {payer} pays the <b className="money">{money(owes, currency)}</b> share now.
              </>
            )}
          </li>
          <li>When this is the last share still open, the rooms are released to housekeeping.</li>
        </ul>
      </DsDialog>
      {sending && shareInvoice ? (
        <TaxInvoiceSendDialog entry={entry} target={shareInvoice} onClose={() => setSending(false)} onSent={() => setSending(false)} />
      ) : null}
    </div>
  );
}
