/**
 * The event's papers (2026-12-10, docs/claude-notes/events-and-catering.md): the quotation, priced
 * the way the party's papers show a price (the rate; with service charge; with GST), and the event
 * order the kitchen and the hall team work from — times, numbers, set-up and notes, no money.
 */
import {
  footer,
  miniTable,
  note,
  renderDocumentPage,
  renderMasthead,
  renderTitle,
  row,
  section,
  subheading,
  type DocumentMasthead,
} from "./legphel-document-shell.js";

export type EventQuotationPaper = {
  masthead: DocumentMasthead;
  number: string;
  date: string;
  validUntil: string | null;
  to: string;
  forGuest: string | null;
  title: string;
  people: number;
  /** RATE | WITH_SC | WITH_SC_GST (null = all three). */
  paperShows: string | null;
  days: Array<{
    day: string;
    rows: Array<{ item: string; detail: string | null; per: string; qty: string; rate: string; withSc: string; withGst: string; amount: string }>;
  }>;
  totals: { net: string; serviceCharge: string; gst: string; total: string; serviceChargeLabel: string; gstLabel: string };
  bookingRef: string;
};

export function renderEventQuotationHtml(p: EventQuotationPaper): string {
  const show = p.paperShows ?? "WITH_SC_GST";
  const cols = [
    { header: "Item" },
    { header: "Per" },
    { header: "Qty", align: "r" as const },
    { header: "Rate", align: "r" as const },
    ...(show === "WITH_SC" || show === "WITH_SC_GST" ? [{ header: "With SC", align: "r" as const }] : []),
    ...(show === "WITH_SC_GST" ? [{ header: "With GST", align: "r" as const }] : []),
    { header: "Amount", align: "r" as const },
  ];
  const body = [
    renderMasthead(p.masthead),
    renderTitle("Quotation", p.validUntil ? `Valid until ${p.validUntil} · Not a booking confirmation` : "Not a booking confirmation"),
    row("Quotation no.", p.number, { boldValue: true }),
    row("Date", p.date),
    row("To", p.to, { boldValue: true }),
    p.forGuest ? row("For", p.forGuest) : "",
    row("Event", `${p.title} · ${p.people} people`, { boldValue: true }),
    section,
    ...p.days.map((d) =>
      [
        subheading(d.day),
        miniTable(
          cols,
          d.rows.map((r) => [
            r.detail ? { lead: r.item, text: r.detail } : r.item,
            r.per,
            r.qty,
            r.rate,
            ...(show === "WITH_SC" || show === "WITH_SC_GST" ? [r.withSc] : []),
            ...(show === "WITH_SC_GST" ? [r.withGst] : []),
            r.amount,
          ]),
        ),
      ].join("\n"),
    ),
    section,
    row("Before tax", p.totals.net),
    row(p.totals.serviceChargeLabel, p.totals.serviceCharge),
    row(p.totals.gstLabel, p.totals.gst),
    row("Total", `Nu ${p.totals.total}`, { total: true, boldValue: true }),
    // One count a line since 2026-12-10: the bill takes the number as it stands on the day.
    note("Meals and refreshments are billed at the numbers served on the day. Rates are per head unless said otherwise."),
    footer([p.number, p.bookingRef, "E&OE"]),
  ].join("\n");
  return renderDocumentPage({ documentTitle: `Quotation ${p.number}`, family: "commercial", body });
}

export type EventOrderPaper = {
  masthead: DocumentMasthead;
  version: number;
  bookingRef: string;
  enquiryRef: string;
  title: string;
  people: number;
  who: string | null;
  coordinator: string | null;
  madeAt: string;
  needs: string | null;
  teamNotes: string | null;
  days: Array<{ day: string; rows: Array<{ time: string; what: string; people: string; where: string }> }>;
};

export function renderEventOrderHtml(p: EventOrderPaper): string {
  const body = [
    renderMasthead(p.masthead),
    renderTitle("Event order", `Version ${p.version} · for the kitchen and the hall team · no prices`, true),
    row("Event", `${p.title} · ${p.people} people`, { boldValue: true }),
    row("Booking", `${p.bookingRef} · enquiry ${p.enquiryRef}`),
    p.who ? row("For", p.who) : "",
    p.coordinator ? row("Coordinator", p.coordinator) : "",
    row("Made", p.madeAt),
    p.needs ? row("They need", p.needs) : "",
    p.teamNotes ? row("Notes for the team", p.teamNotes) : "",
    section,
    ...p.days.map((d) =>
      [subheading(d.day), miniTable([{ header: "Time" }, { header: "What" }, { header: "People", align: "r" }, { header: "Where · notes" }], d.rows.map((r) => [r.time, r.what, r.people, r.where]))].join("\n"),
    ),
    footer([`Event order · ${p.bookingRef} · v${p.version}`]),
  ].join("\n");
  return renderDocumentPage({ documentTitle: `Event order ${p.bookingRef} v${p.version}`, family: "internal", body });
}
