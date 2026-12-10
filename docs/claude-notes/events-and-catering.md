# Companies' price lists, halls, events, and meals and refreshments

The plan the operator approved is [docs/corporate-events-plan.html](../corporate-events-plan.html) (9 Dec 2026, two rounds of answers, no questions left). On 9 Dec evening the operator said: "build it step by step, don't wait for me for approval to start the next step … test thoroughly for every case". This file is the build's record: the decisions, each piece as built, and how it was verified.

## Contents

- The operator's rulings (from the plan's answers)
- Design decisions made while building
- Build log, piece by piece
- What was verified
- What is not built
- The check before Reserve moved onto the event (2026-12-10)
- The event's page drawn as a booking's (2026-12-10)
- Meals typed into the table; the quotation worked as a booking's (2026-12-10)
- One count a line, the table drawn as the room Negotiation table (2026-12-10)
- SC, GST and FOC on each row; the × in the item's cell (2026-12-10)

## The operator's rulings (from the plan's answers)

1. Halls: Conference 1 for 40, Conference 2 for 20, Conference 3 for 12.
2. A hall is free or a rate, as agreed with the company. Guests book halls too (weddings, celebrations) and pay the hotel's rate. Full day, half day — and (11) maybe by the hour: all three ways, each optional per hall.
3. Meals: billed at the number promised, more if more ate ("people can choose to eat and not"). The final numbers' time is set by the user, as a hold time is: a hotel setting, a booking can have its own.
4. A company can have a price per room type (NCHM: single, double, executive). Short of rooms, a better room at the same price is negotiating (a rate agreed at Negotiation).
5. Names come later, usually at check-in, as for any booking. Nothing is given back for want of names.
6. Who pays: sometimes the guests, sometimes the company. No default; picked for each booking.
7. Item by item or one price a head for the day (a day package): both, the user picks.
8. Money to the chhertum on every paper.
9. Anyone can book an event. A conference for a booked or in-house guest is its own booking number attached to their booking (same enquiry).
10. BPC/BYD records: leave for now.

## Design decisions made while building

- **A company's price list is its rate package plus event items.** Rooms and the staying guests' meals keep the package's money-tested path (a rate per room type through overrides — NCHM's single, double and executive rooms are the hotel's Standard Single, Standard Double and Executive types; breakfast, lunch, dinner, meal plans). What is new hangs on the same package version: `CateringItem` rows (breakfast, lunch, dinner, refreshments, day packages, extras), what the party pays for a hall (`hallFullDayRate` / `hallHalfDayRate` / `hallHourlyRate`: null = the hotel's rate, 0 = free), how its papers print a price (`paperShows`), and the period the list was agreed for (`listValidFrom/To`, informational). No one-guest/two-guest price: the hotel's room types already split single and double.
- **Items are changed in place on the live version** (as a room-type override is), every change audited with its before and after; a package saved as a new version copies them. A change reaches the events that follow the list: lines not typed by hand, not on the bill, on an event with no quotation.
- **The hotel's own list** is the items with no package (`ratePackageId` null) — for anyone without a list of their own (a guest's wedding, a direct customer, an agency's group).
- **With service charge / with GST** per unit are the server's, by the folio's own rule (`lineTax`, the configured rates) — `withTaxFigures` in `lib/event-price-list.ts`. The bill taxes a line's total (heads × rate), rounded once per line, as every folio line is.
- **An event is its own booking** (`Entry.kind = EVENT`, `useType` CONFERENCE) under the same enquiry, as a trip's stays are. It walks the nine steps on its own moves (`moveEvent`, `POST …/event/move`), never `progress-stage` (which refuses it): the rooms' gates (pick, holds, reservation, assignment, keys, IDs, nights on the bill) never see it. Check-in is passed straight from Arrival to Stay ("the event starts", on its first day). Its dates follow its halls (first day → the day after the last).
- **The rooms' machinery leaves an event alone**: the pre-arrival worker skips it; trip moves (`otherStaysAtInquiry`, `staysTogether`) and trip papers (quotation, proforma, voucher) read `kind: "ROOMS"` only; switching between an event and the rooms parks nothing; a return stay does not clash with an event's days; the rooms' cancel routes refuse it (an event is called off with `POST …/event/cancel`, refused while money is held on it); a decline gives back its halls; settling its bill skips the rooms' departure.
- **A Conference rooms booking no longer waits for a hall at Inquiry** (Policy 67's S1 exit gate now applies to EVENT only — the old dead end the plan found). The hall is added with Add an event.
- **The quotation** is a `Quotation` row whose `commercialTerms` is `{ kind: "EVENT", figures, perUnit }`, made and sent from the event's own routes (never the rooms' quotation service, whose send renders the rooms' paper); its paper is rendered once at send and kept (`pdfStorageKey`, write-once). The paper prints the party's columns (`paperShows`: rate; with SC; with SC and GST).
- **The event order** (no prices) is a PDF per version, its storage key on the `EVENT.ORDER_MADE` trace; "out of date" = an event change traced after the newest order.
- **Who pays** an event: `DIRECT_BILL` (the agency or company) or `GUEST_PAY`, no default; its lines are posted with the event folio's own billing model (the rooms' default would send F&B to the guest).
- **An advance on an event at Set up** skips the proforma gate (the accepted quotation is its paper).
- **Posting** (`postEventDay`) writes in its own transaction (folio line + `postChargeTaxCompanionsTx`, each part marked posted in the same transaction, row lock on `event_bookings`), so a day already sealed by a night audit is still posted, and never twice. The hotel-wide night audit posts ended days first (`postEndedEventDays`).
- **The billing summary** of an event is its own figures' total, no nights, nothing "added" (it had read the event quotation as a nightly price: 334,026.00 for 110,302.50 — fixed before any real event).
- **How the bills go** (`Inquiry.billWay`) is drawn from the ledgers only (`bill-way-service`): ONE_BILL = every line; ROOMS_AND_FOOD = ROOM component vs F&B + services + credits (a legacy room night's render tax stays with the rooms); EACH_GUEST = each room's own lines, what no room carries, and each event. The three always add to the same total (`agree`). Choosing it records and audits; it changes no payer by itself.
- **Halls**: one size per hall (the operator gave one number each). The hotel's rates live on `Space` (null = not offered that way). A hire is FULL_DAY (09:00–17:00 unless typed), HALF_DAY (09:00–13:00 unless typed, at most 6 hours) or HOURLY (start to end, charged by its hours). A clash is another booking HELD or CONFIRMED in the same hall the same day, the hall's minutes between events included; QUOTED (picked at Inquiry) holds nothing.

## Build log, piece by piece

1. Company price lists — **built** (commits a8e1515d backend, 7a2d4312 desk). Admin › Corporate accounts › Price list (each package's Events and catering row and the hall/papers/validity fields), Admin › Events and catering › Hotel's list. Routes `/api/admin/catering-items` (L4). Verified: 40 API checks (figures 280 → 308.00 / 323.40 … 860 → 946.00 / 993.30, refusals, the front desk refused, a new version carries 8 items, hall rates null/0 round trip, audit lines), the screens in a browser with no errors.
2. Halls — **built** (4014ed2f, b0741dcb). `scripts/setup-conference-halls.ts` (run on dev2: Hall A → Conference 1 for 40; 2 for 20; 3 for 12 added). Admin › Events and catering › Halls (rates, kept-free minutes, comes with). Rooms › Halls diary (`GET /api/halls/diary`). Verified: 11 API checks and both screens. **The hotel's server still has "Hall A" (200) and "Mini Conference" (10): run the script there at deployment.**
3. The event booking — **backend built** (18dd2f72). `services/domain/event-booking-service.ts` (make, details, halls by day, programme lines, copy a day, figures, readiness, final numbers, who pays, `moveEvent`, `cancelEvent`), `event-papers-service.ts` (quotation made / sent / accepted, rendered once at send and kept; the event order, a version each time; out-of-date check), `pdf-templates/legphel-event-templates.ts`, routes in `routes/events/router.ts` (all L1): `POST /api/events`, `POST /api/entries/:id/events` (Add an event), `GET|PATCH /api/entries/:id/event`, `…/event/halls`, `…/event/lines`, `…/event/lines/copy-day`, `…/event/final-numbers`, `…/event/payer`, `…/event/quotation`, `/api/event-quotations/:id/send|accept|pdf`, `…/event/order`, `…/event/order/:v/pdf`, `…/event/move`, `…/event/cancel`, `POST /api/halls/check`, `…/event/price-list`. Guards so the rooms' machinery leaves an event alone: progress-stage and the rooms' cancel routes refuse it, W4 skips it, trip moves/papers read `kind: "ROOMS"` only, switch-stay parks nothing between an event and the rooms, return stays don't clash with it, decline releases halls, an event advance at Set up skips the proforma gate. Verified: 44 HTTP checks (`scratchpad ev/p3.cjs`), both papers looked at.
4. Meals and refreshments on the bill — **backend built** (d83569ba). `event-posting-service.ts`: `postEventDay` (own transaction, marked posted in it, idempotent; billing model = the event folio's), `postEndedEventDays` called at the start of `runNightAudit`; desk `POST …/event/post-day`. Settlement skips the rooms' departure for an event. `audit-money.ts` A24. Verified: a dinner tonight (hotel's rates, 4 h × 900, dinner promised 20 / served 22 → 22, water promised 20 / served 15 → 20; 17,300.00 → 19,981.50 on the bill to the chhertum, 9 lines, posting twice adds nothing, advance 5,000 at Set up, settled cash, Closed); the Ministry's full-day package (hall in the package → no hall line; 8,600 → 9,933.00 by the night audit's hook, DIRECT_BILL, a FINAL invoice held for the desk, Closed). Money audit before and after: 8 critical (the old till chits) · 0 warnings · 2 info, unchanged; A24 proved by raising a line Nu 600 (caught twice) and restored.
 Desk (3ba680f1, 2a6f4200): `components/ds/workspace/event-workspace.tsx` (the event's page — steps, the event, halls and days with the live hall check, meals and refreshments with expected / final / served / billed, the quotation, who pays and an advance, the event order, final numbers, each day on the bill, settling, the total; the file tabs Charges & payments (bill and money only), History, Notes), `ds-workspace.tsx` sends `kind === "EVENT"` there; `components/ds/steps/add-event.tsx` (Change booking › Add an event, Negotiation to Stay); the new enquiry's **Event (a hall)**; the trip strip names an event. Verified by clicks: Add an event from a rooms booking → Inquiry → Negotiation (item added, quotation made, sent, accepted) → Set up (the guest pays) → Reserve (event order v1) → Arrival, no page errors, the page does not move when a file tab is switched; the new enquiry's event path → the event's page.
5. Bills together or apart — **built** (47bf1865, fb58e33a). `Inquiry.billWay` (migration `20261210120000_inquiry_bill_way`), `GET|POST /api/entries/:id/bill-way`, `components/ds/steps/bill-way-card.tsx` under Charges & payments › The bill on every booking of an enquiry with an event. Verified on real bills: two rooms in house (4,620.00) + a lunch event added today (6,006.00) → one bill 10,626.00; rooms 4,620.00 + food and hall 6,006.00; Room 202 2,310.00 + Room 204 2,310.00 + event 6,006.00; the enquiry's one-bill view also 10,626.00.
6. The final numbers' time — `events.finalNumbersDue` {daysBefore, time} (registry validator; Admin › Events and catering › Settings); 3 days 12:00 moves an event on 22 Dec to 19 Dec 12:00 Bhutan; a booking's own time wins.

## What was verified

- Money audit before the build and after every money piece: 8 critical (the old till chits of 5 Dec, unchanged) · 0 warnings · 2 info — nothing new from any event bill. A24 proved on a broken line and restored.
- Edge cases (`ev/p6.cjs`, 13 checks): a typed price kept; an unquoted event follows a list change (220 → 230) and a new package version (its lines re-pointed to the new version's items); a day copied; a day with items keeps its last hall; a replaced or unsent quotation can't be accepted; made again = the same number, v2; cancelling with Nu 1,000.00 held refused, then refunded (FOM) and cancelled, its three halls given back; a card payment without its bank refused. The erase script (`delete-booking.ts`, dry run) finds an event's own tables. One test quotation was emailed: dev mail goes to `EMAIL_REDIRECT_ALL_TO`, not to the company.
- HTTP suites in the session scratchpad (`ev/p1.cjs` 40 checks, `p2.cjs` 11, `p3.cjs` 44, `p4.cjs` + `p4b.cjs` 26, `p5.cjs` 10), all passing; browser drives (`p1ui`, `p2ui`, `p3ui`, `p3flow`, `p5ui`, `pnew`, `pages`) with no page errors; the two papers looked at as images.

**Test data left on dev2 for the operator** (all named TEST): the company "TEST Ministry of Agriculture & Livestock" (CORP-20261209-0001) and its "2027 price list" with eight items; the hotel's own list (7 items); Conference 1/2/3 with example rates (10,000/6,000/1,500 · 6,000/3,500/900 · 4,000/2,500/600); events ENT-20261209-0007 (the workshop, Arrival, 12–14 Jan), -0008 (cancelled), -0009 (declined), -0010 (dinner, Closed, settled), -0011 (the Ministry's day package, Closed, billed to them), -0012 (UI board dinner, Arrival, on Sonam Dema's enquiry), -0013 (farewell lunch, Stay, with TEST-ED-BW-ENT's two rooms), -0014 (engagement lunch, Inquiry, no hall yet).

## What is not built

- **Printed bills for the split ways** (a room bill / food bill paper, each guest's paper): the bills are on the desk card; the one-bill paper is the enquiry's existing bill view; each room's tax invoice exists (room invoices). Choosing a way does not change any payer by itself.
- **Hall setups by layout** (theatre/classroom sizes) and joining two halls: one size per hall, as the operator gave.
- **The rooms booking at Inquiry** has no Add an event (its Change booking menu starts at Negotiation); an event-only enquiry is made from the new enquiry.
- **Moving an event's day or hall after it is on the bill**, partial cancellation of a day, cancellation charges on an event.
- **The package form** was given its events section but not reshaped to the one-section-at-a-time rule.
- **The hotel's server**: run the migrations, `scripts/setup-conference-halls.ts --commit` (it has "Hall A" 200 and "Mini Conference" 10 — the script leaves the Mini Conference alone), then type the halls' rates and the hotel's list in Admin › Events and catering.

## The check before Reserve moved onto the event (2026-12-10)

**Asked.** On ENT-20261210-0005, a room booking whose kind of stay is Conference, the operator saw "Conference verification · venue, catering and AV not yet verified · the FOM verifies it before Reserve" and asked what it was for. The answer: Policy 67 (SIG-S4 §1.5 exit 8: "hall confirmed, seating confirmed, F&B confirmed against work order, special requests reviewed"). It was built before event bookings existed, so the FOM was asked to confirm a venue and catering that a room booking does not hold. The operator ruled: **"move it onto the event booking"**.

**What changed.**
- **Room bookings** are no longer asked. `confirmReservation` no longer calls the check. The Reserve step's "Conference verification" line, its Verify dialog and its to-do are gone. The route `POST /entries/:id/conference/verify` is removed (404).
- **The event booking** carries it. `policies/27-work-order/p67-conference-verification-required.ts` now reads the event's check (`readEventCheck`): the latest `CONFERENCE.VERIFIED` record, kept under that name so earlier History lines still read. The check goes **stale** when, after it, a hall is added, changed or removed; a programme line is added, changed or removed; a day is copied; or the number of people or what they asked for changes. The team's own notes do not count.
- **The move to Reserve**: `eventReadiness` at Set up lists "Have the FOM, the GM or an admin check the hall, catering and audio-visual", or "The hall or the programme changed after it was checked — have … check it again". `moveEvent` refuses with it ("Not yet — …").
- **`POST /api/entries/:id/event/check`** `{venue, catering, audioVisual, note?}`: all three ticks are required. Allowed at Negotiation or Set up; refused at Inquiry and once reserved ("a change now goes on the kitchen's order"). It records what was checked (the halls with day and time, people, needs, how many programme lines) and the note. History reads it as "Hall, catering and audio-visual confirmed · Conference 3 · 10 Dec 2026 20:00–21:00 · Note: …". The event read (`GET …/event`) carries `check`.
- **Who may check** is Admin › Rules › Who approves › Events, "Checking an event before Reserve" (`EVENT_CHECK`, defaults the FOM and the GM; an admin always). It is read through `enforceMayApprove`, as the standing rule asks, no longer a fixed FOM level.
- **On the desk**: the event page's "Checked before Reserve" card at Negotiation and Set up. It is red at Set up while unchecked or stale; at Negotiation it may be done early and is not yet owed. Check / Check again is green for those who may, held with "The FOM, the GM or an admin check it" for others. The dialog lists the halls with times, people, programme items and what they asked for, then three ticks ("Audio-visual is confirmed, or none is needed" — a dinner needs none) and a note.

**Verified** (dev2).
- `ev/p8.cjs`, 19 checks over HTTP: the event read; the Set up list; Reserve refused; the front desk refused (403, the roles in words); two ticks refused; the FOM's check; stale after a line added, after more people and after a line removed (the team's notes left it standing); Reserve refused with "changed after it was checked"; checked, reserved; no check after Reserve; four records on History with their words; the admin letting the front desk check, then putting it back; the old route 404.
- `ev/p8ui.cjs` in the browser. The front desk sees no conference line on ENT-20261210-0005, and the red card and held Check on the event. The FOM's dialog shows the hall, time, needs, people and programme; "Checked" waits for three ticks; after it, "Checked by FOM 1" and the note, with `scrollY` unchanged. Admin › Who approves › Events lists the row. No page errors.

**Left as test data.** ENT-20261210-0007 (checked, reserved), -0008 (cancelled), -0009 (checked at Set up), **-0010 (at Set up, not checked — to try it)**. The setting `approvals.eventCheck.roles` was saved once by the test and put back to the defaults (FOM and GM).



## The event's page drawn as a booking's (2026-12-10)

**Asked.** On the user's own event (ENT-20261210-0011, "meeting"): "i dont think the UI page for the events is done well like how we do for the bookings of rooms, whole UI looks rusty even the right panel looks rusty". The event page had its own frame: a row of chips, a strip of step names, every card open at once, a "Move to …" bar at the foot, and a plain file panel.

**What it is now** (`event-workspace.tsx`). The room booking's own frame, classes and pieces (`ws ws-top ws-cols theme-blue`):
- **Head.** The event's name, the enquiry's number, the stay picker (`StayPicker`) and an Event chip; Cancelled or Closed when so.
- **Step line.** "N · Step" with its "?"; `FlowProgress` ("1 of 2 done · now: …"); **Change booking** with "Change the event's details" and "Cancel the event". The latter is shut, with its reason, once the event has started.
- **Sections numbered and opening in turn** (`StepFlow`, `StepCard flow=`). The numbering comes from the server: `eventReadiness` items now carry `card` (halls, event, programme, quotation, payer, check, days, settle). An item with no card is a wait, said in the move dock ("To move on: wait for the event's first day …").
- **One step's cards at a time**, the step's own first:
  - Inquiry: the event, halls and days.
  - Negotiation: meals, the quotation (after the meals), the halls, the check (may be done early).
  - Set up: who pays, the check, then halls and meals.
  - Reserve and Arrival: the kitchen's order, the final numbers, meals, halls, who pays.
  - Stay: each day on the bill, meals (served), halls.
  - Check-out: the bill.
  - Closed: "The event is closed" with where the bill ended, then meals and halls.
  - Cancelled: the notice alone.
- **The move** floats at the work's foot, as on a booking's page.
- **The booking file on the right:**
  - The head: the clocks named by `timerLabel` (the enquiry's lapse), plus "Final numbers due" from Set up to Arrival; each day with its halls and times; people; items; how it came in (`channelWord` · party).
  - Tabs: Event (details with Edit, and Numbers), Charges (The price · The bill · Money received), Papers (quotations and kitchen's orders, each with View), Notes, History. It opens on Charges.
- **The price.** Drawn as a booking's price (`EventPrice`, `ChargesView eventPrice=`): the blue "Event total" band, each day's hall and items, net value, service charge, GST, total — the server's own figures (`eventFigures`).
- **Wording.** A hall on its own is a whole event, so "Nothing on the programme yet" is no longer red. The quotation's Make and Send are the green acts. The price list's dates carry their year. The PO line in the bill keeps its red.
- **Styles.** The old event-only frame rules (`ev-page`, `ev-head`, `ev-steps`, `ev-cols`, `ev-file`, `ev-move`, `ev-unmet`) are gone. The forms and tables keep theirs.

**Found on the way: an event counted as a stay.** Adding a hall made the room booking read "stay 2 of 2". The desk read every booking of the enquiry as a stay (`tripOf`, stays together, a trip's cancel, a trip's papers, the Inquiry trip list). `lib/ds/trip-stays.ts` (`roomStays`, `eventBookings`) is now used in each of those; the backend's trip services already filtered `kind: "ROOMS"`. The stay picker lists the stays, then the enquiry's events under their own heading (each with its step), and an event's own page carries the picker too. An event is never worked together with the stays, nor follows one.

**Verified.**
- Screenshots of every step against the room page: Inquiry, Negotiation, Set up, Reserve, Arrival, Stay, Check-out, Closed, cancelled. Also the file's tabs (The price, Event, Papers, History) and the room booking's picker with its Event heading. No page errors.
- `ev/p9flow.cjs` by clicks: Change booking › Add an event on ENT-20261210-0005 → the event page at Inquiry (picker and file present) → Negotiation (an item added, the quotation made, sent and accepted) → Set up (who pays, the check) → Reserve (the kitchen's order) → Arrival. `scrollY` unchanged on a file tab switch.
- `ev/p8ui.cjs` again. Its text checks for the old foot list now read the step line's menu, which names the check.
- The test events made on the way were cancelled (ENT-20261210-0012, -0013 — made under the operator's enquiry INQ-20261210-0005 — -0015, -0016).

## Meals typed into the table; the quotation worked as a booking's (2026-12-10)

**Asked.** On the operator's event ENT-20261210-0017: "need tabular format for this" (the add-an-item form under the meals table), "also the quotation needs some working, like how it done in room booking, even the view opens a new tab instead".

**Meals and refreshments.** Each day's table ends with **Add an item**. It opens a typing row inside the table, under the same headings:
- Time (`TimeInput`, "All day" when blank).
- Item: a pick from their list or the hotel's, or "Something not on a list…" with its name, a head or a piece, and its kind.
- For, How many, and Price (blank takes the list's price, shown as the placeholder).
- **Add** (green once an item is picked), and **Done**.

The row stays open for the next item. Enter adds and Escape closes. The table's other columns show "—" until the server prices the line. Copy a day stays a pop-up, now with an X.

**The quotation** (`QuotationCard`, `EventQuotationSendDialog`):
- **Title and state.** "Quotation · QUO-… · vN" with its standing (made · not sent, sent · awaiting the answer, accepted, replaced).
- **Preview** opens the paper in the side drawer beside the page; there is no new tab.
- **Send** opens a box with the paper beside it:
  - email or WhatsApp, the address or number starting at the backend's own default (`useInvoiceRecipient`, the company's contact);
  - Print instead, and Send now (green).
- **On the card:**
  - when it was made, with the amount;
  - when it was sent and to whom;
  - a red line when the event changed since ("it is Nu 5,544.00 now. Make it again before sending"). Send is then held with "make it again first", and **Make it again** is offered.
- **The guest's answer.** "Awaiting their answer", then **Record the answer**: they wrote to us, or they told us, with what they said, which a spoken answer requires. Then "Accepted · when".
- **Earlier versions** are listed under the card, each with Preview.
- **The kitchen's order and the Papers tab** preview in the same drawer.
- **The drawer.** `PaperRef` gained `event-quotation` and `event-order`. They are read from their PDFs (`PdfPaperPreview` → `FrozenPdfFrame`; a draft is rendered, not stored). The drawer's PDF and Print still open the browser's own viewer, as for every paper.
- **Charges › The price** says "As on the programme now — QUO-… quoted Nu X" when the event moved on since its quotation. It no longer says "As quoted" over a figure that was not quoted.

**Verified.**
- `ev/p10ui.cjs`, 23 checks in the browser on a TEST company event (ENT-20261210-0018, cancelled afterwards):
  - the typing row is a row of the table (9 cells under 9 headings);
  - Add, the row staying open, and Enter adding the second item;
  - the quotation made and titled;
  - Preview in the drawer, with the browser's tab count unchanged, here and from the Papers tab;
  - the send box with the paper beside it, sent on WhatsApp, "Sent … · to WhatsApp +975 …";
  - the answer recorded, Accepted on the card;
  - no page errors.
- The operator's ENT-20261210-0017 was looked at only, not changed: v2 made, not sent, the red change line, Make it again, Send held, and the price card's new words.

## One count a line, the table drawn as the room Negotiation table (2026-12-10)

**Asked.** On ENT-20261210-0017, Morning refreshments read Expected 20, Final 0, Billed 0, Amount Nu 0.00, while Mineral water read Expected 20, Final blank, Billed 20. The operator: "i dont get this … i dont think we need this expected and final here, during stay if there's reduction we can just reduce there, also make the table like how it is in negotiation in room booking".

**The rule now (a money change, the operator's).**
- A line has one count, **How many**, and that is what is billed.
- It is typed at Negotiation and stays typable through the event until the day is on the bill; a reduction during the event is typed there.
- Before, the bill took the larger of the final number (else the expected) and what was served. The promised number was the floor, and a reduction during the event was impossible. Now the count is the bill.
- The server's `billedCount` is unchanged (`max(finalCount ?? expected, served ?? 0)`). The desk keeps it to one number: typing How many sends `{ expected: n, finalCount: null, served: null }`, so any final or served number written before is cleared and the bill is the number in the box. The box shows `billed`, so a line from before (the operator's Morning refreshments: final 0) shows the 0 it is billed at until someone types it.
- Every change is `EVENT.PROGRAMME_LINE_CHANGED` with from → to (verified: 20→18, 18→12).

**The final numbers.**
- The due time stays (the operator's round-2 ruling).
- At Arrival the card says "If their numbers changed, change How many in the table below, then mark them final", with **The numbers are final**. It calls `POST …/event/final-numbers` with no lines; the route now takes an empty list and only marks them given.
- It then reads "Final · when".

**The table** (`ProgrammeCard`). It is drawn in the room Negotiation table's own frame and classes (`desk-root tool` › `rct` › `rct-t ev-rct`):
- The grouped head: THE ITEM · CHARGES · BEFORE TAX.
- The columns: Time · Item · For · How many · Rate · Amount.
- For each day, a band (`nightband stayhead`) with the date, its items, "On the bill" when posted, and the day's amount.
- The hall as its own row, so the day adds up.
- Each item a row, with How many in the room table's boxes and × to take it off.
- An **Add an item** row ending each day's rows. The typing row is a row of the table.
- The Σ row, then the green-banded **Event total**: net + SC + GST = total, all the server's figures.

**Two safeguards found in testing.**
- The test typed "12" into "18" and the box saved **1128**: the click had put the caret inside the number. Clicking a count box now selects its number, so typing replaces it.
- A per-head count above the event's people is drawn amber, with "More than the event's N people". It is not blocked.

The table's buttons are styled to look like the desk's own (the old tools' wrapper drops their style): "Add an item" and "Done" with an edge, "Add" green once ready.

**Verified.**
- `ev/p11.cjs`, 16 checks (ENT-20261210-0020 and -0023, left at Stay as TEST):
  - the columns; no Expected, Final, Billed or Served;
  - the band, the hall row and the live total;
  - How many showing the billed 0 of an old final 0, and typing 18 clearing final and served;
  - adding in the row, and × taking one off;
  - The numbers are final at Arrival, with the counts untouched;
  - reduced 18 → 12 during the event;
  - the History records;
  - no page errors.
- Click-replaces and the amber flag (15 for 10 people) checked in the browser.
- `ev/p10ui.cjs` passed again (23).
- The money audit before and after: 8 critical (the old A23 till chits) · 0 warnings · 2 informational.

## SC, GST and FOC on each row; the × in the item's cell (2026-12-10)

**Asked.** "place this "x" mark somewhere else, giving a column for it looks too much", then "in room booking negotiation table it has columns like foc, service charge gst, need that as well".

**The ×.** No column of its own. It sits at the right edge of the item's own cell, faint until the row is pointed at, red on hover. The typing row's Add and Done sit in its Amount cell, which has no figure until the line is priced.

**SC, GST and FOC (a money change).** As a room's on the negotiation table:
- Each hall row and each item has its own **SC** (service charge on or waived) and **FOC** (free of charge).
- **GST** is always charged (the operator's ruling of 2026-08-01, "GST is statutory"): shown ticked and fixed.
- Stored on the row: `SpaceAllocation.serviceChargeApplies / isFoc` and `EventProgrammeLine.serviceChargeApplies / isFoc` (migration `20261210190000_event_rows_service_charge_and_foc`, defaults SC on, not FOC — every existing figure unchanged).
- **One rule for every reader:**
  - `eventFigures`: a FOC row nets 0; an SC-waived row's tax is `lineTax` with the service charge off, so GST is on the net alone.
  - Posting the day (`event-posting-service`): a FOC row posts nothing, marked "free of charge"; an SC-waived row posts with `postChargeTaxCompanionsTx({ serviceCharge: false })`.
  - The quotation paper: an SC-waived row's "with SC" is its rate; a FOC row reads "Free of charge" — — —.
  - The money audit's **A24** expects nothing for a FOC row and no service charge where it was waived.
- **When:**
  - Set when a line is added (`serviceChargeApplies`, `isFoc`), or changed by `PATCH …/event/lines/:id` and `PATCH …/event/halls/:allocationId` (`setHallTerms`).
  - Agreed before the event starts, as a room's before the guests are in. From Stay the server refuses: "The event has started — Working lunch's service charge and free of charge were agreed before it began". On the desk the ticks are then shut.
  - Copying a day copies them.
  - Every change is on History with from → to (`EVENT.PROGRAMME_LINE_CHANGED`, `EVENT.HALL_CHANGED`).
- **On the desk:** the table's Charges group is Rate · Amount · SC · GST · FOC. The Σ row carries the service charge and GST totals under their columns, and a FOC row's amount reads FOC. Charges › The price says "free of charge" or "no service charge" on such a row.
- The quotation paper's note now reads "Meals and refreshments are billed at the numbers served on the day" — the one-count rule. Papers already made keep their words.

**Verified.**
- `ev/p13.cjs`, 13 checks over HTTP (ENT-20261210-0025, left at Stay as TEST):
  - water added FOC (net, SC, GST 0, the rate kept), and the lunch taxed as before;
  - SC waived on the lunch (GST 250.00 = 5% of 5,000.00) and on the hall;
  - the totals adding the rows (net 6,800.00 · SC 0.00 · GST 340.00 · total 7,140.00);
  - History's from → to;
  - the quotation's total equal to the figures, and its paper (hall 900.00 / 900.00 / 945.00, lunch 500.00 / 500.00 / 525.00, water "Free of charge");
  - the terms refused once the event is on, for the lunch and for the hall;
  - the day posted: on the bill net 6,800 · SC 0 · GST 340 exactly the figures, nothing for the water, and the balance Nu 7,140.00.
- **A24 proved:** flipping the posted lunch's SC back on in the database made the audit report it (9 critical); put back, 8.
- In the browser on a TEST event (cancelled after):
  - the columns, and GST ticked and fixed on every row;
  - unticking SC and ticking FOC changed the server's figures;
  - the page did not move, and there were no page errors.
- Money audit before and after: 8 critical (the old A23 till chits) · 0 warnings · 2 informational.

