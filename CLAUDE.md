# LEGPHEL PMS — Backend_ReVamped (Claude operating notes)

This file is the operating reference for Claude when working in this repo. Update it whenever the codebase shape changes meaningfully (new admin services, new schema migrations, new runtime conventions, new dev commands).

## ⚠️ Handover — one developer, one codebase (2026-09-01)

The second developer has **resigned**. cjchoejor now owns the whole system, backend and frontend.

For his final stretch he worked the project alone, so **his branch carries far more than the user's own backend did**: since the two split at `e5693b6`, he made **240 commits** to the user's **16**. His final state was `UI-experiment2`, copied verbatim to **`UI-experiment3`**, where work continued until 2026-10-27; it continues on **`UI-experiment5`** (see the branch table below).

What this changes:

- **`front_end/` on this branch is THE frontend.** It is no longer "the friend's production UI" — it is the product. The user's own testing UI (`my_front_end/`) exists only on `integration-prod-frontend`; whether to keep it is an open question, not a decision already made.
- **There is no second API consumer to keep in step**, so the old "two frontends must agree" framing is dead. The backend-is-the-source-of-truth rule below survives it, for different reasons.
- **`friend_back_end/` and the `git worktree` sync flow are gone.** Nothing needs pulling from anyone.
- **Nobody else reads the commit history.** Messages are now written for the user's future self.

### The backend stays the source of truth — the reason changed, the rule did not

The old justification was "the other frontend can't reach logic that lives in the UI". That consumer is gone. Three reasons keep the rule load-bearing:

- **Two frontends still exist in the repo.** `front_end/` here, `my_front_end/` on the other branch. Any rule duplicated in one drifts from the other the moment either is touched.
- **The desk is not the only caller.** Workers (W1–W41), scripts under `back_end/scripts/`, the night audit and the PDF/email pipeline all re-derive the same figures. A rule in React is invisible to every one of them.
- **A rule in the UI has no audit trail.** Policy gates throw typed errors and write TraceEvents; a React `if` writes nothing, so a refusal can never be explained after the fact.

**No money arithmetic in `front_end/` (enforced 2026-07-22).** Every financial figure the desk shows is read from the API — no sums, no `rate × nights`, no balance fallbacks. `deriveFinancials` ([lib/desk/workspace.ts](front_end/src/lib/desk/workspace.ts)) is a pure *selector* over `EntryDetail` + the `payment-status` response; `moneyOrDash()` renders "—" when the backend has no field. Advance-paid always comes from `GET /api/entries/:id/payment-status` → `totalReceived` (Decimal-safe server-side) via the shared `usePaymentStatus` hook — never from summing folio payment rows. A folio charges total and a stay total (there is still no `frozenTotalAmount` column) come from `GET /api/entries/:id/billing-summary`; keep new figures server-side the same way.

Endpoints that show the pattern:
- `GET /api/lookups/child-policy` → child age bands, meal pricing, unaccompanied-minor cutoff
- `POST /api/lookups/allowed-room-counts` → chargeable-occupants + allowed-room-count envelope
- `GET /api/lookups/hotel-day` → what day it is at the hotel (see **What day it is** under Conventions)
- `POST /api/entries/:id/room-assignments/from-sealed-per-night` → bulk assignment from sealed per-night selection

## ⚠️ Branches — where the work lives now

| Branch | Contains | Status |
|---|---|---|
| `UI-experiment5` | `back_end/` + `new_front_end/` + the retired `front_end/` | **The working branch since 2026-10-27** (operator: "we will be working on that branch now for new UI changes"). Cut from `UI-experiment3` at `e0a8760`, an exact copy at the time. **What the public server takes from 2026-10-30** (operator: "the best and latest updated"), merged into `deployment_branch` on that computer — see that row. Work is done and committed on the development computer. |
| `UI-experiment3` | the same, up to `e0a8760` | Parked at `e0a8760`, fully pushed. All work from 2026-09-01 to 2026-10-27 is here. The public server pulled it until 2026-10-30. Do not commit here. |
| `UI-experiment4` | a side experiment from 2026-10-07 | Parked. The "second screen" (a live read-only board for a second monitor) and an availability preview for dates still being typed: 21 commits that are **not** on `UI-experiment3`/`5`, cut at `90cf626`. Work went back to `UI-experiment3` after it; nothing from it was merged. |
| `deployment_branch` | **what the hosting computer runs** (corrected 2026-11-03, read from the branch's history): `UI-experiment5`'s tree plus that machine's service files (`ops/`, `service-run.mjs`) | The hosting computer (`C:\Users\DELL\Desktop\Backend_Revamp`, commits as "Fuzzy Automation") merges `UI-experiment5` into it itself and pushes; last on 2026-11-02. So a push to `UI-experiment5` does not update the server until that computer merges, migrates, builds and restarts — the routine is in `ops/README.md` on that branch. This computer cannot reach that machine, except that its live database (`legphel_PMS`) can be read, read-only, on the hotel's network: `node C:\Users\ASUS\legphel-remote\rq.cjs "SELECT ...;"` (2026-11-03; the connection string is beside the script, outside the repo; never write through it). Read the booking there first when a bug is reported from the server. Ask before touching this branch from here. |
| `UI-experiment2` | his final state | Frozen. His last push; `UI-experiment3` was cut from it. Do not commit here. |
| `integration-prod-frontend` | the user's own `back_end/` + `my_front_end/` + `front_end/` | **Frozen, but not finished** — holds 16 commits of the user's work not yet ported here (see below). |
| `main` | older daily branch | Stale; predates both. |
| `UI-experiment` | his older branch | Superseded by `UI-experiment2`. |

`UI-experiment5`, `UI-experiment3` and `integration-prod-frontend` are fully pushed. **Nothing is merged between them automatically** — a plain merge would be 119 conflicting backend files (see below), so work is ported deliberately, piece by piece.

## Porting the user's own backend work — all 8 themes closed (2026-10-26)

The user's 16 commits on `integration-prod-frontend` were ported here theme by theme (a straight merge was 119 conflicting backend files). All eight are closed; the S3 billing-model recommendation (`services/domain/billing-model-recommendation.ts`) is still separate and can be ported on its own. The theme table, the `recordKeyReturn` join and the replayed migrations are in [early-tracks-and-porting.md](docs/claude-notes/early-tracks-and-porting.md).

## Databases

| Database | Migrations | Contents | Used by |
|---|---|---|---|
| `legphel_pms_dev` | 32 | the older working data — 27 rooms, 170 entries | `integration-prod-frontend` (what `back_end/.env` still points at) |
| `legphel_pms_dev2` | 56 | **the real property data** — 27 rooms / 10 types, 127 travel agents, 9 corporates, 137 rate packages. Its bookings were cleared on 2026-12-03 for review data (backup: `d:/New Legphel Web/db-backups/legphel_pms_dev2-2026-12-03-before-wipe.dump`; see rooms-chart-and-moves.md) | **this branch** |

`back_end/.env` still points at `legphel_pms_dev`, so running this branch's backend needs an override per terminal — never edit `.env`, or the other branch silently starts writing to the wrong database:

```powershell
cd "d:\New Legphel Web\Backend_ReVamped\back_end"
$env:DATABASE_URL = ((Select-String -Path .env -Pattern '^DATABASE_URL\s*=\s*"?([^"]+)"?').Matches[0].Groups[1].Value) -replace '/legphel_pms_dev\?', '/legphel_pms_dev2?'
npm run dev:workers
```

`$env:` persists for the whole terminal — `Remove-Item Env:DATABASE_URL` or open a fresh window to go back. **Running this branch's backend without the override points his code at the 32-migration database, which is missing 5 tables his features need.** It errors at query time; it does not corrupt.

`pos` is a **schema of our own** (2026-12-04, migration `20261204120000_pos_tills_menus_bills`): the restaurant tills' outlets, tills, menus and bills. Prisma declares `schemas = ["public", "pos"]`, so **every model and enum names its schema** — a new one carries `@@schema("public")` (or `"pos"`), or `prisma validate` refuses it.

`pgboss` is a **second schema**, created by pg-boss itself at first `boss.start()` (i.e. only under `RUN_WORKERS=true`). No Prisma migration creates it. It exists in `legphel_pms_dev` (8 tables) and appears in `legphel_pms_dev2` the first time `dev:workers` runs against it.

**Switching branches means regenerating the Prisma client** — the two schemas differ, and a stale client fails at *query* time, not typecheck:

```bash
cd back_end && npx prisma generate
```

`node_modules` is shared across branches. His backend needs five packages the user's did not (`mrz`, `jsqr`, `sharp`, `tesseract.js`, `@huggingface/transformers` — the ID-OCR work); they are installed, and the user's branch needs nothing he lacks, so no reinstall is needed switching back.

## What this project is

LEGPHEL PMS is a **single-tenant hotel Property Management System** with two distinct surfaces:

- **Operational lifecycle (S1 → S9)** — the 9 stages an entry passes through from inquiry to post-stay. Governed by `docs/SIG-S1..S9` (Stage Implementation Guidelines).
- **Off-axis L4 Admin Console** — the configuration authority surface, accessible only to L4 (General Manager / admin) actors. Governed by `docs/ACIG-v1_1.md` (Admin Console Implementation Guideline).

When working on stage S1–S9 behavior, the relevant SIG is the source of truth. When working on admin console features, ACIG is.

## Documents — where the specs live

All design docs live in `docs/`. The canonical references:

| File | What it covers |
|---|---|
| `docs/ACIG-v1_1.md` | Admin Console Implementation Guideline. Authority for the L4-only admin surface — schema models (§2), config-key meta-registry (§9), the 26 admin services (§6.2), routes (§8). |
| `docs/SIG-S1-v1_2.md` | Stage 1 Implementation Guideline (inquiry intake / availability search). |
| `docs/SIG-S2-v1_3.md` | Stage 2 (quotation). |
| `docs/SIG-S3-v2_0.md` | Stage 3 (committed hold + S4 confirmation prep). |
| `docs/SIG-S4-v2_0.md` | Stage 4 (reservation confirmation; rate freezing). |
| `docs/SIG-S5-v1_0.md` | Stage 5 (pre-arrival window, no-show cutoff, check-in). |
| `docs/SIG-S6-v1_0.md` | Stage 6 (in-house; VIP arrival routing; H1 handoff). |
| `docs/SIG-S7-v1_0.md` | Stage 7 (charge posting; credit ceiling gates; H2 handoff). |
| `docs/SIG-S8-v1_0.md` | Stage 8 (checkout; FOM overrides; W26 checkout timers). |
| `docs/SIG-S9-v1_0.md` | Stage 9 (post-stay; invoices; payment follow-up; government submission; lost & found retention). |
| `docs/admin-console-status-report.md` | Living gap analysis. Read whenever the user asks "what's missing?" — but verify against current code; the report can lag the codebase. |
| `docs/admin-console-visual.html` | UX/style reference. Source for the canonical 9 admin domain definitions. |
| `docs/Legphel-Child-Policy.md` | Front-desk-facing plain-language child policy (age bands, meals, beds, capacity, supervision). Source for the defaults seeded into the 5 `registry.child.*` policies. |
| `docs/legphel-pms-converged.html` | Static HTML prototype of the desired booking-flow layout — three-column desktop (nav + main + summary panel), sticky topbar, event/timer chips. Reference for the unified booking flow at `/inquiries/new`. |
| `docs/policy-wiring-audit-explained.md` | Plain-language walkthrough of the 2026-06-27 policy audit (149 System-A guards + 24 System-B registry policies). Explains System A vs B, what "wired/unwired" means, the shadow-inventory dead-chain case, and shadow-inventory as a concept. Use as reference when someone asks "why is X policy not doing anything?" |
| `docs/multi-room-bug-hunt.md` | Per-bug status table for the 2026-07-13 multi-room sweep (persistence, pricing, state-machine gaps). Location, description, status, fix date. Read before touching `optionSelected` / `CommittedHold` / `roomAssignments`. |
| `docs/backend-bug-hunt.md` | Broader 2026-07-13 backend sweep (auth, money precision, atomicity, silent failures). 41 findings ranked by severity, all currently **Open**. Read before touching auth headers, folio balance math, timer scheduling, or money-typed columns. |
| `docs/rate-mapping-visual.html` | Visual money-flow map (2026-07-28): every rate/amount traced DB table.column → backend computation → API field → UI/PDF, per stage S1–S9, with the 8 confirmed wrong-pull risks flagged (child pricing not applied, meal rates 0 for non-agent, hydration freezing per-room totals from 0, etc.). Open in a browser. Regenerate when pricing code changes. |
| `docs/id-proof-capture-and-ocr.md` | Guest ID capture reference: the as-built system (storage split, guest-detail table, one-ID rule, phone QR handoff + scoped token, all-guests room-grouped mode, S6 verification locks, document-type config) **plus the OCR / QR extraction** — Phase A (passport MRZ + Aadhaar QR, on-phone and server-side W39, suggestions the desk applies) and Phase B (CID/voter/birth-cert via Florence-2 layout OCR + label anchoring in an isolated child) **built 2026-08-18**; Phase B's real-CID spike (`scripts/ocr-spike.ts`) still pending; cloud gated on a privacy ruling. Read before touching identity-proof or OCR code. |
| `docs/folio-documents-bills-and-statements.md` | **Bills & statements (2026-08-22)** — the operator's "tentative invoice · master invoice · tax invoice (indicative in S7) / final in S8" mapped onto DFG-001 (`docs/bills`): C5 Interim Folio Statement, C1 Master Bill, B1 Tax Invoice (DRAFT until issued). Where each lives on the desk and the three gates (folio live → seal → fiscal issue) that justify it; the shared ledger view every bill reads; endpoints; what was verified; what is deliberately NOT built (series allocator / issuance register, issue-time TPN gates, COPY reprints, adjustment notes). Read before touching any bill, statement or the FINAL invoice. |
| `docs/stay-extension-and-interim-payments.md` | **Stay extension ("night extension") + interim payments reference (2026-08-21/22).** The operator's two asks, the rulings (no S1 walk — S7→S4 DATE_EXTENSION on the room-change composite; FOM; same room keeps its rate, a different type starts at published; ask = % or Nu of the PROJECTED total net of money received; bill → answer → money → commit; manual + night-audit prompt), why the old S7→S4 backflow was dead, the end-to-end flow and what the commit does step by step, the data model (INTERIM invoice, InterimPaymentRequest, StayExtensionRequest, claims, Policy 80, config keys), where every piece of code lives, what was verified, what went wrong (the crashed first commit + its recovery script), and what is NOT built (move-day execution of a scheduled move, resumable walks, multi-room moves). Read before touching stay extensions, interim payments, or the S7 money order. |
| `docs/money-audit-2026-08-24.md` | **Money audit (2026-08-24).** What the full-ledger audit checks (balance recompute rule, family-level tax-companion math, frozen-layer reconciliation, night coverage, interim/invoice consistency, billing-summary re-reconciliation), the clean bill for all system-produced ledgers, and the open findings: two Nu 5.25 over-taxations from the pre-2026-08-21 correction bug, the stranded July test cluster, Nu 312 of advances on dead bookings, and the legacy import's pinned-balance recompute hazard (96 folios). Re-run via `back_end/scripts/audit-money.ts`. |
| `docs/early-departure.md` | **Early departure (2026-08-24).** What was wrong (the standard S7→S8 route was date-blind, the night audit ran for un-ended nights and its hotel-wide idempotent record silenced the real nightly run, the old cancel route stranded a LIVE folio), the rulings (SIG-S8 reading — the early leaver settles through S8/S9; GM; slept nights never re-priced; unstayed nights never posted; configurable fee), the build (Policy 36 + the night-ended guard, `Entry.actualCheckOutDate` + `effectiveCheckOutDate()`, `EarlyDepartureRecord`, the preview/record routes, inventory release, the desk block), what was verified, and what is deliberately NOT built (future-dated shortening, auto-refunds, one-room-leaves-early). Read before touching the S7→S8 gate, the night-audit run, or stay-end dates. |
| `docs/room-types-until-arrival.md` | **Room types until Arrival — all six stages BUILT 2026-10-28** ("Stage 1, as built" and "Stages 2–6, as built", with what is not built). The engine: `lib/booking-rooms.ts` (booking rooms on the seal; an older seal reads as fixed rooms), `lib/room-placement.ts` (one room per stay, fixed stays first, quiet ones re-placed), `POST /api/entries/:id/availability/by-type` (L1). The rest: Inquiry picks by type (`…/availability/by-type/seal`); `services/domain/quiet-rooms-service.ts` keeps the system's (quiet) rooms and moves them within their type — pick, holds, live quotations, bed plan, carry-over, one transaction, no new pass — on a save by type, before every hold and at Arrival's assignment; `GET …/booking-rooms` names them "Deluxe Double · room 1" until Arrival, where they are a proposal by number; `POST …/booking-rooms/choose` gives one a particular room of its type, or several (`picks`), fixed — another booking holding it only as the system's choice is moved (`GET …/booking-rooms/choices` says what each room would do). The walks (room change, setup change, seating repair, date move, split, Change configuration at Negotiation) carry the booking rooms onto their new seal (`carryBookingRooms`): untouched rooms stay the system's, a room the change names is fixed. From Inquiry to Reserve a booking holds room types per night ("Deluxe Double · room 1"), with an optional fixed room for a guest who asks for one; the system keeps a quiet real room behind each booking room and may move it within the type until Arrival, where it proposes the room numbers and the desk confirms. The rulings, the one-room-for-the-whole-stay rule, what happens to a setup when the room is changed at Arrival, bookings already in the system (fixed rooms), the build stages and where each lands, the risks. Read before touching room picking, holds, the reservation's rooms or Arrival's assignment. |
| `new_front_end/public/help/room-chart.html` | **How to use the room chart (2026-11-02, moved here from `docs/room-chart-shortcuts.html` on 2026-11-24).** Opened from the Rooms chart's **How to use the chart** button in a pop-up (`?embed=1`: no link out, Esc closes it), or on its own at `/help/room-chart.html`. A contents bar (Reading the chart · Colours · Quick list · Select · Move · Swap · Good to know, the part in view marked), **Reading the chart** (a labelled picture of the toolbar, the two figure rows, a room's number, type code, bed and clean dot, a bar, a free night, Taken), **What the colours mean** (every state's swatch), then 19 animated examples of selecting (click, double-click, Ctrl, Shift, Alt, Alt+Shift, Alt+Ctrl, Esc), moving (a room, the dates, one room off the booking, the whole booking, one night, picked rooms) and swapping (drag onto a taken room, trade rooms and dates, Switch rooms), each with its keys, its steps and who may do it, plus a quick list and what cannot be moved. The bookings on it are made up and nothing touches the system. **Update it when a chart gesture changes** (`clickBar` and `beginPress` in `room-chart.tsx`). |
| `docs/quotation-without-room-types.html` | **The mock-up of an agency's paper without room types (2026-11-13).** Mr forji's trip (INQ-20261113-0030) as it was before the build: the email, the quotation today and without types, the desk's preview and send box, and the questions the operator answered. A page to open in the browser; the build differs where the answers did (no line about allotting rooms). |
| `docs/pos-integration-design.md` | **The restaurant tills' design (2026-12-04)**, as approved and built: findings from both sides (the old server's missing PATCH, mobile data and a PMS on the hotel network), the `pos` models, how a till proves itself, the routes, how a room charge posts and what waits, voids, the old `beta_legphel` data. The as-built story is [pos.md](docs/claude-notes/pos.md). |
| `docs/room-301-two-bookings-explained.html` | **Room 301 on 11 Dec, played step by step (2026-12-06)** — an animated page for the operator: how a one-room booking planned 301 then 201 was handed out as 301 for the whole stay, why the chart showed 2× in 301 while the move check refused 201, and the fix. A page to open in the browser. |
| `docs/desk-part-names.html` | **What each part of the desk is called (2026-10-31).** Labelled pictures of the desk's screens, then a glossary of the names (step line, menu button, badge, menu, menu item, pop-up, in the page), so the operator and Claude use the same word for the same thing. A page to open in the browser, nothing to run. |

When a user asks "what does the spec say about X?", the relevant document above is the source. Quote chapter and verse rather than paraphrasing.

## Feature notes — `docs/claude-notes/` (moved out of this file on 2026-12-01)

This file keeps the rules, the conventions and the pointers. What each feature asked for, how it was built and how it was verified lives in `docs/claude-notes/`, one file per area, word for word as it stood here. Each file opens with a contents list. **Read an area's file before changing that area**: it holds the rulings, the dead ends and the bugs already found there. When the area is not obvious, Grep `docs/claude-notes/` for the function, route, table or booking number. A "see **…**" in this file that names no section here is an entry in those notes: Grep for its title.

| File | What it holds | Read before touching |
|---|---|---|
| [desk-stage-1-inquiry.md](docs/claude-notes/desk-stage-1-inquiry.md) | The caller section, one Name, phone numbers, Charges › Package; the Stage 1 sections and the stage-template layout | the new inquiry, the Inquiry step, callers and contacts |
| [desk-negotiation.md](docs/claude-notes/desk-negotiation.md) | Negotiation's layout; the negotiation table (Save, faults, night by night, meals per night, typeable cells); Change configuration at Negotiation and its approval requests; quote and block cards; the S1 tallies, dialogs at the root | Negotiation, `RoomCompositionsTable`, change configuration |
| [desk-set-up-money-and-trips.md](docs/claude-notes/desk-set-up-money-and-trips.md) | Set up's layout; stays viewed together; trip advance cover and the one-pot cancel; block and Move to Reserve; proforma validity; an earlier pass's advance and refunds; deleting a payment; who signs money off; who pays; the advance and its steps | Set up, the advance, refunds, a trip's money |
| [desk-reserve-to-closed.md](docs/claude-notes/desk-reserve-to-closed.md) | Reserve and Arrival layout, the voucher sent-or-not, the stay changed in place; Check-in (guest table, the rest of the bill), Stay (tonight posted at check-in, Post a charge), Check-out and Closed layout | the step canvases from Reserve on |
| [desk-rooms-by-type-and-booking-changes.md](docs/claude-notes/desk-rooms-by-type-and-booking-changes.md) | Rooms by type (spread, the race by type, Inquiry to Arrival); room type change; every pass's proforma; Arrival's smart switch; a room handed out; when they arrive; one night changed and the bed kept | room placement, quiet rooms, Arrival's assignment |
| [desk-booking-file-and-main-pages.md](docs/claude-notes/desk-booking-file-and-main-pages.md) | The booking file's tabs; "?" explanations; Other ways; the side panel; pending buttons; the bill page; Today; Billing; the Bookings list and preview; Notifications | the booking file, Today, Bookings, Billing, Notifications |
| [hotel-server-fixes-2026-11.md](docs/claude-notes/hotel-server-fixes-2026-11.md) | Fixes read off the hotel's server, 24–30 Nov: rooms in use, check-out without the flag, leave owing and charge-correction asks, Waiting for your answer, rooms leaving / added / removed, who approves, swaps, guests on the wrong row, the desk tag, guest details changed, extension moves, Make room | check-out, approvals, add or remove a room, extension moves |
| [desk-check-out-housekeeping-closed.md](docs/claude-notes/desk-check-out-housekeeping-closed.md) | Check-out reshaped; damage; per-room inspection; the Keys tab; Housekeeping; who pays changed at Stay; Closed's tiles; plain words; clickable tabs | check-out, inspections, damage, housekeeping |
| [rooms-chart-and-moves.md](docs/claude-notes/rooms-chart-and-moves.md) | The house chart; room moves and swaps; voucher numbers and replies in force; date moves; splits; night moves; picks on the chart; the booking box | `/rooms`, room-move, date-move, split and night-move services |
| [folio-split-settlement-and-segments.md](docs/claude-notes/folio-split-settlement-and-segments.md) | S1 room table fixes; the bed request; journey and billing summaries; per-room folio lines and tabs; split settlement; a room leaving mid-stay; reservation spans; the advance put against a room; segments and recall; voucher fixes | folio tabs, target payments, reservation spans, segments |
| [guest-identity-and-ocr.md](docs/claude-notes/guest-identity-and-ocr.md) | ID capture; the guest table; confirm and lock; phone QR capture; OCR (passport, Aadhaar, CID); the lead; clearing a row; age checks; swapping rows; changing a guest's details | identity proofs, OCR, the guest table |
| [room-change-extension-early-departure-keys.md](docs/claude-notes/room-change-extension-early-departure-keys.md) | The in-place room-change walk; party seating; interim payments and Extend the stay; early departure; partial settlement; per-night and setup-only changes; re-price authority; keys; bed setups | `room-change-service`, stay extension, early departure, keys, beds |
| [papers-trips-and-return-stays.md](docs/claude-notes/papers-trips-and-return-stays.md) | Titles and Check-in / Check-out on papers; papers without room types; nights and faces of a paper; the discount on papers; the bed column; return stays and "Same as this stay"; trips together; paper numbers; trip papers and trip payments; the paper beside the send box | quotation / proforma / voucher content, trips |
| [admin-console.md](docs/claude-notes/admin-console.md) | The admin console rebuild in full: setting forms and routes, "not used yet", guest-reply switches, field titles, lists, colours, tabs | `/admin` |
| [rates-packages-tariff-and-parties.md](docs/claude-notes/rates-packages-tariff-and-parties.md) | Rate packages in full (versions, several per booking, per room type, meal plans against meals), the house tariff, the retired rate cards, party contact persons | pricing resolution, packages, agencies and companies |
| [apartments.md](docs/claude-notes/apartments.md) | Apartments in full: packages, rent by month or week, the table, amenities, the extra bed during the stay | apartments |
| [quotes-pricing-and-advance.md](docs/claude-notes/quotes-pricing-and-advance.md) | The per-room composition model; the rate reference; the discount bar; the quotation's lines; the advance requirement and plan; held vs reserved; live pricing | the quotation draft and preview, the advance |
| [clocks-night-audit-and-lead-endings.md](docs/claude-notes/clocks-night-audit-and-lead-endings.md) | The night audit's time, missed runs, failed timers, the manual night; ended bookings, ending words, the guest said no; holds through a re-entry; timer cancel; park and unpark | timers, the night audit, expiry, decline, park |
| [desk-one-thing-at-a-time-2026-09.md](docs/claude-notes/desk-one-thing-at-a-time-2026-09.md) | The September step flow (numbered to-dos, waiting cards), Set up's ways back, one booking's own hold time | step-flow history; the hold time |
| [early-tracks-and-porting.md](docs/claude-notes/early-tracks-and-porting.md) | Porting the user's branch; the policy registry list; child policy and capacity; group billing; multi-room; the mode registry; Policy 26; guest acceptance; performance | the policy registry, child policy, group billing, modes |
| [email.md](docs/claude-notes/email.md) | Email: SMTP, threads, stage emails, replying inside the guest's email, the conversation, deliverability | `email-service`, `mail-inbox-service`, conversations |
| [papers-bills-and-money.md](docs/claude-notes/papers-bills-and-money.md) | The PDF pipeline and templates; GST and service charge; corrections; the discount through the freeze; the ledger view; bills and statements; rounding; bank and journal; refunds made; the trip bill; the cancellation policy; the bill layout; a room's own tax invoice | PDFs, folio money, bills, room invoices |
| [old-front_end-desk.md](docs/claude-notes/old-front_end-desk.md) | The retired `front_end/` desk (its map, pages and booking flow) | history only |
| [phone-view.md](docs/claude-notes/phone-view.md) | The phone view (`/m`): Home, Approvals answered from a phone, Alerts, Bookings; phone notifications for the six asks; signing in on a phone | `/m`, `lib/web-push.ts`, the push routes, the sign-in page |
| [pos.md](docs/claude-notes/pos.md) | The restaurant tills (POS, `D:\Legphel_pos_revamped`): schema `pos` (outlets, tills, menus with photos, bills), pairing a till, every bill uploaded, room charges onto the folio by themselves, Chits waiting, voids, Admin › Outlets and tills, audit A23 | `pos-*-service.ts`, `routes/pos/`, `lib/pos-till-auth.ts`, Chits waiting |

## Stack

- **Backend**: Node + TypeScript (ESM), Express, Prisma 6, PostgreSQL (DB: `legphel_pms_dev`), pg-boss for timer queue. Path: `back_end/`. Dev port 4000.
- **Frontend**: Next.js (App Router) + TypeScript + TanStack Query + sonner toasts. Path: `front_end/`. Dev port 3001 (proxies `/api/*` to backend).
- **New frontend (the September 2026 redesign)**: same stack, path `new_front_end/`, dev port **3002**. See **The redesigned desk** below.

## Repo map — where things live

Anchor these in your head before searching:

### Backend (`back_end/`)

| Location | What's there |
|---|---|
| `prisma/schema.prisma` | Single Prisma schema (admin + operational models). Migrations under `prisma/migrations/`. |
| `prisma/seed.ts` | Destructive seed — wipes tables it owns then re-seeds. Run via `npm run db:seed`. |
| `scripts/` | One-off scripts: `copy-pos-update.ts [apk]` (2026-12-05 — the newest till app build into `pos_updates/`, the only file there; run before every push, see Working conventions), `complete-pre-arrival-tasks.ts [--commit] [--only ENT-…]` (2026-11-07 — close the open pre-arrival tasks of bookings already at Arrival, as the system now does; see **The pre-arrival tasks are the system's for now**), `arm-proforma-validity.ts [--commit]` (2026-11-05 — a proforma at Set up with no time of its own; see **A proforma stands as a quote does**), `normalise-phone-numbers.ts [--commit]` (2026-11-05 — every stored number in the form "+975 17882104"; see **One section for the caller**), `check-party-seating.ts` (read-only seating diagnostic — who has no room / empty rooms per live booking), `resume-*-walk-ent-*.ts` (manual mirrors of a room-change / extension walk's tail for a booking a crash left mid-journey), targeted seeds (`seed-additional-policies.ts`, `seed-additional-config-keys.ts`, `seed-predefined-modes.ts`), rename helpers (`rename-room-type-id.ts`), inspection (`inspect-policy-registry.ts`), `repair-handed-out-room-figures.ts [--commit] [--only ENT-…]` (a room handed out at Arrival with no priced figures — see **A room handed out takes the booking's records with it**), `audit-money.ts` (READ-ONLY money audit — ledger/balance, tax-companion math, frozen-layer, night-coverage and derived-surface invariants over every folio, graded CRITICAL/WARN/INFO; findings + method in `docs/money-audit-2026-08-24.md`), acceptance tests (`s*-acceptance-tests.ts`, `Test_ReVamp/`), the destructive `wipe-operational-data.ts` (`--confirm`; keeps config/staff/rooms/registries), `repair-stuck-room-states.ts [--commit] [--except ENT-…]` — puts every room's claim flag back in line with the bookings that hold it (`lib/room-flag-repair.ts`), `delete-booking.ts ENT-… [--commit]` — **erases ONE booking and everything hanging off it** (dry-run default; dependent tables discovered from information_schema so a schema addition cannot leave orphans; one transaction with FK triggers deferred). It **refuses a folio carrying PaymentRecords** unless `--allow-paid` (deleting taken money leaves the cash position wrong with nothing to explain it — cancel through the stage route instead, which prices the penalty and keeps the history), keeps an Inquiry that spawned another booking, never touches `night_audit_records` (hotel-wide — other guests' lines point at the same row), cancels the still-queued pg-boss jobs, and frees each room **only when no OTHER live claim covers it**, a claim being judged by its booking's DATES, not by the flag or the hold row surviving. Erasure is deliberately out-of-band: the lifecycle's terminal states are CANCELLED and CLOSED, both of which KEEP the record, `set-cancellation-policy.ts [--commit]` (2026-11-10 — puts the hotel's 45 / 30 days cancellation policy on the setting; see **The hotel's cancellation policy**), `import-old-pos.ts <json> <photos> [--commit]` (2026-12-05 — the old restaurant POS's menu, photos and bills into the PMS as history; see pos.md), `seed-agency-trip-test.ts` (2026-11-10 — a two-stay Bhutan INC trip on its Season package, `TEST-TRIP-`; see **The after-stay handoff waits for the money**), `close-settled-after-stay-handoffs.ts [--commit]` (2026-11-10 — an open after-stay handoff on a bill already at zero; see **The after-stay handoff closes itself**), `seed-in-house-test-booking.ts` — ONE minimal in-house (S7) `TEST-ED-` booking (dated assignment with frozen figures, LIVE folio, OCCUPIED room; `--slept/--ahead/--rate/--room/--rooms/--tag/--guest`, `--ahead 0` for a guest checking out today; since 2026-11-24 `--stage S7|S5|S4`, `--arrive-in D`, `--nights N`, `--room-list a,b,…`, `--agent "Name"` — see **Test bookings for Today's lists**; `--by-type` since 2026-11-25 seals the rooms as the system's, as a booking made by room type; since 2026-11-26 `--meal-plan CP|MAPL|MAPD|AP` priced at the agency's default package with the meals frozen apart, and `--payer package` for "Package to travel agent · extras to guest"; since 2026-12-04 `--overstay N`, the check-out N days ago and the guests still in house; since 2026-12-06 `--foc`, every room given free of charge) for exercising checkout paths mid-stay (built for the early-departure work — no live booking was mid-stay), and `seed-availability-test-data.ts` — bookings from today across the next few nights that make every S1 state visible at once (RESERVED with an assignment, RESERVED with rooms only on a lapsed hold, committed HELD, speculative HELD, BLOCKED rooms). Dry-run by default; `--commit` writes and is re-runnable (it clears its own prior seed first), `--clean --commit` removes it. Everything it writes is `TEST-` prefixed. |
| `scripts/import-data/` | **Real Legphel data importers** (dry-run by default, `--commit` to write). `import-legacy-rooms.ts` — `legacy-bookings/room.csv` → 10 RoomTypes + 27 Rooms + per-type RatePlanRegistry (clears the demo catalogue first). `import-legacy-agent-rates.ts` — `agent_rate` CSV → 127 TravelAgents + 9 CorporateAccounts + RateCards (then `migrate-rate-cards-to-packages.ts` turns those into RatePackages). `import-legacy-bookings.ts` — `legacy-bookings/*.csv` → Inquiry→Entry→…→Folio (looks rooms up by number, never creates them). **Load order: wipe → rooms → agents → bookings.** |
| `src/index.ts` | Express bootstrap; spawns pg-boss + workers only when `RUN_WORKERS=true`. |
| `src/db.ts` | Singleton `PrismaClient` export. Always import from here, never `new PrismaClient()`. |
| `src/routes/admin/` | Admin route groups, one file per service. Guarded with `requireActorLevel("L4")` + `validateBody(zodSchema)`. |
| `src/routes/` (non-admin) | Operational route groups (stage-aware). |
| `src/services/admin/` | The 26 ACIG admin services (`*-admin-service.ts`). Plain exported functions, prisma as first arg. |
| `src/services/domain/` | Operational stage services (`s1-entry-service.ts`, `s2-hold-service.ts`, etc.) + cross-stage services: `room-placement-service.ts` + `quiet-rooms-service.ts` (2026-10-28 — rooms by type: the house by type, placing a booking's rooms, the quiet moves, the labels; docs/room-types-until-arrival.md), `trip-follow-service.ts` (2026-11-03 — a return stay that copies another stay until it is priced), `trip-paper-service.ts` + `trip-proforma-service.ts` + `trip-voucher-service.ts` (2026-11-07, voucher 2026-11-09 — a trip's own quotation, proforma and confirmation voucher, made of its stays' own and kept in step by themselves, and a payment for the trip shared between the stays), `deficient-condition-service.ts` (L1 reports / L2+ verifies, rooms AND spaces), `child-age-service.ts` (2026-11-10 — a child's age put right at Arrival or Check-in, the booking priced again through the room-change walk), `child-policy-service.ts` (age classification, meal rate, separate-bed charge), `capacity-validation-service.ts` (room-type capacity + composition checks), `history-facts-service.ts` (2026-11-26 — History's plain lines for each act, read off the records it points to; see **Client fixes from the hotel's server (2026-11-26)**), `guest-preference-service.ts` (2026-12-01 — the guest's note answered before Reserve, and done at Arrival when left for then; Reserve and Check-in wait for it; see the entry in desk-reserve-to-closed.md), `id-waiver-service.ts` (2026-12-01 — checking guests in without their ID, and out with it still missing: the desk asks, the GM or an admin answers; see guest-identity-and-ocr.md), `room-invoice-service.ts` (2026-12-03 — a room's own tax invoice made out to the guest staying in it: the list, the draft, the issue; see papers-bills-and-money.md), `folio-days-service.ts` (2026-12-04 — a bill read day by day: `GET /api/folios/:id/days`, `/days/:date/lines`; see hotel-server-fixes-2026-11.md), `pos-bill-service.ts` + `pos-room-charge-service.ts` + `pos-menu-service.ts` (2026-12-04 — the restaurant tills: pairing and bill uploads, room charges onto the folio and the chits that wait, each outlet's menu; routes in `routes/pos/` — the till's behind its own key, mounted before staff sign-in — and `routes/admin/pos-router.ts`; see pos.md), `pos-app-release-service.ts` (2026-12-05 — the till app's new versions published in Admin › Outlets and tills › Till app and offered to the tablets; the version read from the file by `lib/apk-manifest.ts`; see pos.md), `pos-dashboard-service.ts` (2026-12-07 — the desk's POS tab: sales, dishes and tills for a day or a range; see pos.md). |
| `src/services/infrastructure/` | Timer engine, audit, notification, document-generation, **email-service.ts** (Nodemailer SMTP), **mail-inbox-service.ts** (2026-11-12 — the hotel's mailbox read over IMAP, read only; see **Replying inside the guest's own email**). The conversation and the replies are `services/domain/guest-email-conversation-service.ts`. |
| `src/policies/**` | 149 compiled-runtime guard modules organised by domain (`01-availability/`, `08-pricing-rate-plan/`, …). Not admin-editable. |
| `src/state-machines/` | Per-stage transition logic (`s1-state-machine.ts`, `entry-lifecycle-state-machine.ts`). |
| `src/workers/` | W1–W37 background workers. `runner.ts` registers them with pg-boss. |
| `src/engines/` | Pricing pipeline, tax, doc-gen, etc. |
| `src/lib/` | Plumbing: `paper-room-types.ts` (2026-11-13 — an agency's or a company's papers go without room types; the setting and the roles that may send them with), `payment-bank.ts` (2026-11-12 — which methods go through a bank, the hotel's list of banks, and the bank and journal number checked for any money in or out), `cancellation-policy.ts` (2026-11-10 — the hotel's cancellation policy: which line a cancellation pays, a share of the advance paid, the copy a booking keeps from Set up, and its words on the voucher), `stay-posting.ts` (2026-11-10 — a posted line's tax and a part's money over its nights, the rule the quotation and the night audit share), `room-tax-invoices.ts` (2026-12-03 — which lines, payments and advance a room's own tax invoice carries, and what the booking's own then reads), `after-stay-handoff.ts` (2026-11-10 — the after-stay handoff follows the bill's balance), `document-numbers.ts` (2026-11-07 — a quotation and a proforma keep their booking's number; a change is the next version), `send-to.ts` (2026-11-07 — whom a paper goes to by default, its email and number: the contact person at an agency or company, else the party; the guest on a direct booking), `refund-money.ts` (2026-11-05 — what a booking holds for itself, IN − OUT − WAITING, and an earlier pass's advance), `payer-choices.ts` (2026-11-05 — who a booking's bill may go to at Set up), `quote-validity.ts` (2026-11-05 — how long a quote may stand, the rule the Negotiation clock runs on too), `phone-numbers.ts` + `person-name.ts` (2026-11-05 — one stored form for a number and the digits each code has; one Name split into two columns), `booking-rooms.ts` + `room-placement.ts` (2026-10-28 — a booking's rooms by type per night, and placing stays one room each; see docs/room-types-until-arrival.md), `rate-package-resolution.ts` (agent/corporate/COMMON rate resolution — replaces the deleted `agent-rate-resolution.ts`), `house-tariff.ts` (walk-in add-on rates), `config-store.ts` (ConfigurationEntry reads), `policy-registry-runtime.ts` (registry → operational bridge), `errors.ts`, `timer-engine.ts`, `readable-id.ts`, `party-seating.ts` (who-sleeps-where derivation + the everyone-seated / no-empty-room invariants and their repair; mirrored by `front_end/src/lib/desk/party-rooms.ts`), `entry-inventory-claim.ts` (what still holds a room — reservations, holds, and since 2026-08-21 pending stay-extension claims), `folio-ledger-view.ts` (2026-08-22 — THE one reading of a folio every bill is a view of: charges vs SC/GST companions, the Room · F&B · Services component of each line, the additive ladder, the legacy read-time room tax; `buildFinalInvoiceFigures`, the Master Bill and the Interim Folio Statement all print from it). |
| `src/lib/admin/` | Admin-only plumbing: `config-key-registry.ts` (ownership + validators), `supersede-configuration.ts`, `write-admin-audit.ts`. |
| `src/dtos/08-admin/request-schemas.ts` | Zod schemas for every admin write. |
| `src/middleware/` | `auth.ts` (PIN-session + actor-level checks), `validate-body.ts`. |

### Frontend (`front_end/`) — retired 2026-09-19

No work happens here; `new_front_end/` is the UI. Its old map is in [old-front_end-desk.md](docs/claude-notes/old-front_end-desk.md). Much of the history in `docs/claude-notes/` still names `front_end/` files — find the `new_front_end/` equivalent.

### New frontend (`new_front_end/`)

| Location | What's there |
|---|---|
| `MAPPING.md` | Screen → backend reads → gaps. Keep it current. |
| `src/app/(app)/(ds)/` | The redesigned desk's routes and their layout. |
| `src/components/ds/` | `app-shell.tsx`, `ui.tsx` (shared list pieces), `workspace/ds-workspace.tsx`. |
| `src/components/ds/steps/` | The nine step canvases (`s1-inquiry.tsx` … `s9-closed.tsx`, with their `sN-*.tsx` parts) and `kit.tsx`, the cards they share. |
| `src/design-system/` | Tokens, generated components CSS, `frame.css`, `legacy-bridge.css`, fonts, icon sprite, React primitives. |
| `src/lib/ds/` | Desk words and selections: steps, status phrase, attention lists, timers, format, refusal and trace wording. |
| `src/hooks/use-desk-data.ts` · `use-hotel-clock.ts` | The desk list, money, staff and rooms reads; the server-corrected clock. |
| `src/app/(app)/admin/` · `src/components/admin/` · `src/lib/admin/` | The admin console and its settings forms — see **Admin console — rebuilt**. |
| `src/app/(app)/m/` · `src/components/m/` · `src/styles/phone.css` · `public/sw.js` · `public/manifest.webmanifest` | The phone view (2026-12-01): its own frame and four tabs, the approval answers, phone notifications. See [phone-view.md](docs/claude-notes/phone-view.md). |

### Memory / Claude state

| Location | What's there |
|---|---|
| `C:\Users\ASUS\.claude\projects\d--New-Legphel-Web-Backend-ReVamped\memory\` | Persistent memory directory. |
| `…/memory/MEMORY.md` | Index — always loaded into Claude's context. Keep entries one line each. |
| `…/memory/project_orientation.md`, `…/user_profile.md`, `…/reference_specs.md`, `…/project_modes_registry.md` | Individual memory files. |

## The redesigned desk — `new_front_end/` (2026-09-17)

The boss's redesign (`September 14 2026/`, built on `September 11 2026/`) is being built as a **separate app** so `front_end/` keeps working meanwhile. It began as a copy of `front_end/`: the admin console, `/capture`, sign-in and `lib/api/*` are unchanged. The desk is rebuilt in the new design. **[new_front_end/MAPPING.md](new_front_end/MAPPING.md) is the reference**: screen → backend reads → gaps → next passes. The folders' **Trial runs** and the prototype's hotel-clock strip are reference only and are **not** built.

- **Routes** (under `src/app/(app)/(ds)/`, which mounts `AppShell` and the stylesheets): `/today`, `/bookings`, `/bookings/new`, `/bookings/:id?step=N&view=details|history`, `/bookings/:id/backend`, `/rooms` (halls and spaces included), `/housekeeping` (2026-10-26 — see below), `/billing`, `/shift`, `/reports`, `/guests`, `/guests/:id`, `/audit`, `/notifications` (2026-10-23 — see below), `/pos` (2026-12-07 — the outlets' sales, dishes and tills, for those Who sees POS lets in), `/handoffs` · `/disputes` · `/messages` ("Not available yet"). The middleware redirects old `/desk/...` addresses and protects everything except `/login`, `/capture` and `/api`.
- **Styling**: `src/design-system/styles/components.css` is **generated** from the prototype's CSS. Every selector is prefixed `.ds` and excluded from `.desk-root` with `:not(.desk-root *)`. Don't hand-edit it; put frame additions in `frame.css`. The old step tools render inside `.desk-root`, re-coloured by `legacy-bridge.css`. Stylesheet order is fixed by the `(ds)` layout.
- **Workspace**: [ds-workspace.tsx](new_front_end/src/components/ds/workspace/ds-workspace.tsx) replaces `booking-workspace.tsx` (deleted in the copy). It keeps its readiness lists, forward moves, commit dialogs, park/resume, exit-park prompt and key checklist.
- **Step canvases (2026-09-17)**: all nine are native, in [components/ds/steps/](new_front_end/src/components/ds/steps/).
  - **Why:** the user said the steps "look like my old frontend with colors of the new front end".
  - **Also rebuilt from the prototype, in the same pass:**
    - [new-inquiry.tsx](new_front_end/src/components/ds/steps/new-inquiry.tsx), the `/bookings/new` screen. "Ask the house" keeps the lead, searches, and opens the booking.
    - [case-cards.tsx](new_front_end/src/components/ds/steps/case-cards.tsx), the cards shown above any step when they apply: parked, cancelled, no-show, passes and amendments, credit ceiling.
    - [history-view.tsx](new_front_end/src/components/ds/workspace/history-view.tsx) (chapters by step, inner tabs) and [details-view.tsx](new_front_end/src/components/ds/workspace/details-view.tsx).
    - [booking-tabs.tsx](new_front_end/src/components/ds/workspace/booking-tabs.tsx): Charges & payments, Guest requests, Notes and Documents — see **The booking's five tabs** below.
  - **Files:** `s1-inquiry.tsx` … `s9-closed.tsx` with their `sN-*.tsx` parts, built from the prototype's cards and the storyboards. The workspace renders only these. The old step components, the old intake form and the pieces only they used were **deleted from `new_front_end` on 2026-09-18** (`front_end/` keeps its copies); the old tools still shown inside cards stay in `components/desk/workspace/`.
  - **The shared kit** is [kit.tsx](new_front_end/src/components/ds/steps/kit.tsx):
    - `StepCanvas` (past mode), `StepCard`, `Facts`/`Fact`, `FactLine`, `Choice`
    - `SeeRow`/`OtherWays`, `RequestsCard`, `PapersCard` + `PaperDrawer`, `AnswerLine`
    - `DsDialog`/`ReasonDialog`, `Tool`, `useRefreshEntry`
  - **Old tools inside cards:** the composition planner, the room-by-night table, the guest table, the folio lines and the money blocks sit inside cards through `Tool`, re-dressed by `legacy-bridge.css`. Replacing them natively is the next pass.
  - **Every old action is still reachable.** What the backend lacks is drawn inert and names its BE item:
    - BE-64 requests
    - BE-68 chits
    - BE-45 tablet registration
    - BE-42 voucher versions
    - BE-65 other channels
  - **"Frozen" means reserved in this pass** (`reservedThisPass` and `liveQuotesThisPass` in [lib/desk/workspace.ts](new_front_end/src/lib/desk/workspace.ts)). After a re-entry, `entry.reservation` still points at the earlier pass's row, which hid Reserve at Set up. `front_end/` still has that fault.
  - **The workspace passes each canvas its state:** the guest-present attestation, the key checklist, registration, the night-audit flag, and the Reserve / Check-in / Close commit openers. The Reserve canvas reports its extra open items (`onOpenItems`), so the gate-bar Reserve agrees with it.
- **Vocabulary**: steps are Inquiry · Negotiation · Set up · **Reserve** · Arrival · Check-in · Stay · Check-out · Closed (`lib/ds/steps.ts`). No stage code reaches a screen. `apiRequest` runs every backend error message through `translateMessage` ([lib/ds/words.ts](new_front_end/src/lib/ds/words.ts)), so old components' toasts are translated too. The status phrase lives in `lib/ds/status.ts`, history lines in `lib/ds/trace-words.ts`.
- **Known data gap**: every inquiry gets `defaultCustodianId` `staff-frontdesk-1` from the ownership rules, new ones included. No StaffUser has that id (staff ids are `STF-…`), so the custodian shows "—" on every booking. Fixing it means correcting `ownership.assignmentRules` or Policy 3's fallback.
- **Request bodies up to 200 MB** pass the desk (`experimental.middlewareClientMaxBodySize` in `next.config.ts`, 2026-12-05): Next.js otherwise cuts every request at 10 MB, also on `/api/*` passed to the PMS — the till app's file is about 30 MB.
- **Machine setup**: `npm install` in `new_front_end/` (its postinstall copies the tesseract assets, which are gitignored like front_end's), then `npm run dev`.


## Rules from the feature notes (lifted 2026-12-01)

These were written inside feature entries that now live in `docs/claude-notes/` (the file named in brackets). They are standing rules: follow them without opening the notes.

**On the desk (`new_front_end/`)**
- A room's state is drawn in the chart's colours wherever it appears — the room cards (`RoomTile`, `RoomSwatch`) and Housekeeping read the chart's `--rs-*` tokens through `.rs-scope`; a new place that shows a room's state does the same, with the chart legend's words. *(rooms-chart-and-moves)*
- A guest's stay is drawn with `StayDates` (a green Check-in box, a dark Check-out box). **Use it for any new stay.** Where only words fit, `fmtStay` ("Check-in 5 Nov 2026 · Check-out 6 Nov 2026"); `fmtRange` only for spans that are not a stay. *(desk-stage-1-inquiry)*
- A pick-one answer is `Choice` (choice buttons with a radio circle). **Write any new pick-one as `Choice`.** *(desk-set-up-money-and-trips)*
- No "…" on an action's label; progress words ("Saving…") keep theirs. *(desk-set-up-money-and-trips)*
- Rooms the system holds by type are counted by type ("2 Standard Double and 1 Deluxe Double", "Premium Suite × 2"), never "Standard Double · room 1"; a room given by number is named by its number (`roomsHeldWord`, `useBookingRooms`). The operator has said this twice. *(desk-set-up-money-and-trips, desk-rooms-by-type-and-booking-changes)*
- A required field carries a red mark (`ReqMark`) until it is filled, and the act it holds waits and says what for. *(desk-stage-1-inquiry)*
- The act that finishes a section or a card is green (`className="go"`) once it can be pressed, and sits at its bottom right; while held, it says why beside it. *(desk-stage-1-inquiry, desk-reserve-to-closed)*
- Everything that holds a move is a line on the step's list; a gate never blocks with nothing said about what is left. *(desk-one-thing-at-a-time-2026-09)*
- Anything that holds a move is recorded on the server (a History line or a row), never only in one browser's storage — another computer must see the same answer. *(desk-reserve-to-closed, the guest's request)*
- The booking file opens on Charges & payments at every step that has it. *(desk-negotiation)*
- `entry.folio.lines` is only the **newest 100 lines** of a bill (the booking read's cap) — never read it as the whole bill. The bill is read by day (`lib/api/folio-days.ts`: `getFolioDays`, `getFolioDayLines`; `FolioLinesTable` and the correction picker draw a bar a day), and whether a night is on the bill comes from `getStayNights` (`useStayNights`). *(hotel-server-fixes-2026-11, 2026-12-04)*
- Pop-ups, menus and scrims render at the desk's root through `Overlay` (`data-ds-overlays`); any new one must too, or it paints under the sticky cards. *(desk-negotiation)*
- A one-shot request started from an effect starts once the effect has settled (a `setTimeout` cleared on cleanup): React in development runs an effect twice and cuts off the first run's observer, leaving the button spinning. *(rooms-chart-and-moves)*
- A send box shows its paper beside it — `DsDialog beside={<SendPaperPanel … />}`. **Use it for any new send box.** *(papers-trips-and-return-stays)*
- Every read about a whole trip is keyed with `tripStamp` (each stay's step, status and last change). *(papers-trips-and-return-stays)*
- A person's name goes through the title-aware helpers (`guestDisplayName` on the server, `guestFullName` / `guestNameOf` on the desk); never build "first last" by hand. *(papers-trips-and-return-stays)*
- Words about a guest's answer to a paper sit behind that paper's reply setting (`useReplyAsked`, `replySettled`); with it off, no step says anything about a reply. *(admin-console)*
- An ask for someone's approval is on the bell (its list, its "New" card, Needs a person, the phone's Home and Alerts) only of those whose role may answer it: give a new ask's bell item its `act`, and the lists pass through `forThisPerson`. *(phone-view)*
- The logo files (`public/brand/*`, the icons and favicon, `back_end/assets/legphel-logo-paper.png`) are made from the HD logo in `images/logo-hd/` (2026-12-01). *(phone-view)*

**In the backend**
- Never read every room a booking ever held as "its rooms" — use `rowsInUse` / `rowsAtCheckout` (`lib/rooms-in-use.ts`). *(hotel-server-fixes-2026-11)*
- Never read a room's flag to ask whether a booking left it — use `readRoomsReleasedByBooking`. *(hotel-server-fixes-2026-11)*
- Authority follows what moved: a change to a rate, a waiver or the discount is a rate revision with its own authority wherever it is made, so routing it through another act (a room change, a payment) must never be a cheaper door. *(room-change-extension-early-departure-keys)*
- Who may approve an act listed under Admin › Rules › Who approves is read through `enforceMayApprove(act)` (`lib/approval-roles.ts`), never a fixed level. *(hotel-server-fixes-2026-11)*
- Every "the guest answered" gate reads the paper in force (`latestDispatchedInForce`); a replaced paper is never waited on. *(rooms-chart-and-moves)*
- Stored PDFs are write-once. An issued or stored paper is never rendered again; a change is the next version, and a version about to be replaced is rendered first so it keeps its own figures. *(papers-bills-and-money)*
- Every bill reads one view of the folio: `lib/folio-ledger-view.ts`; what was added during the stay, `lib/folio-stay-extras.ts`; a bill's rows, `lib/bill-rows.ts`; a posted line's tax, `lineTax` in `lib/stay-posting.ts`. *(papers-bills-and-money)*
- No ledger line is on two tax invoices in force: a room's own tax invoice carries the lines it was issued with, every other tax invoice what no room's invoice carries (`scopeForTaxInvoice` in `lib/room-tax-invoices.ts`, read inside `buildFinalInvoiceFigures`); a query for "the booking's tax invoice" filters `roomId: null`. *(papers-bills-and-money)*
- A stay ends at `effectiveCheckOutDate()` (an early departure moves it); never read `checkOutDate` to ask when the stay ends. *(room-change-extension-early-departure-keys)*
- Whether a night is on a booking's bill is `bookingNightsOnBill` (`s7-night-audit-service.ts`): every room held that night carries its room charge. The move to Check-out and settlement ask it for **every** night of the stay, and the hotel's night-audit record is no proof — a night audited while the booking held no room for it (a stay extended over nights already gone) has a complete record and nothing on the bill. Extend the stay posts its nights already over when it is made. *(hotel-server-fixes-2026-11, 2026-12-04)*
- Every "is this room someone else's on these nights" reads `findRoomBookingConflicts` (handed-out rooms first, a block's plan only while live) — the search, the block step, the overbooking gate (Policy 41) and Arrival's hand-outs. Never read old blocks' plans directly. *(hotel-server-fixes-2026-11, 2026-12-06)*
- A trip's papers and totals are only its stays' own figures added up (Decimal); a trip is never priced on its own. *(papers-trips-and-return-stays)*
- Money through a bank (card, QR, transfer, remittance) carries its bank and journal number, checked by `cleanPaymentBank`. *(papers-bills-and-money)*
- Puppeteer runs `headless: "shell"`; never `headless: true` (it draws a black window on Windows). *(papers-bills-and-money)*
- Who may see a part of the desk is `enforceMayView(area)` on its routes and `useViewAccess` on the desk (`lib/view-access.ts`, the Who approves toggles' shape); the POS tab's is set in Admin › Outlets and tills › Who sees POS. *(pos)*
- A new kind of ask for someone's approval calls `pushAskToApprovers` once recorded (the approvers' phones are told), and appears in `listDeskApprovals` and the phone's answer sheet. *(phone-view)*
- Phone notifications need the site on https (on an iPhone, from the app added to the home screen); the hotel computer needs `npm install` for `web-push`. *(phone-view)*
- The hotel-wide night audit runs only for a night that has ended; the desk's button posts one booking's night, up to tonight, and writes no hotel-wide record. *(clocks-night-audit-and-lead-endings)*
- A booking that has ended takes no more work: every working act calls `enforceEntryNotSealedForWorkingAction` beside its stage gate, and PARKED passes. *(clocks-night-audit-and-lead-endings)*
- A restaurant till is never a staff actor: it reaches only `/api/pos/till/*`, with its own key (`lib/pos-till-auth.ts`), and a till bill reaches a folio only through `postCharge` (`folio_lines.posBillId` unique). The till's figures are compared, never posted. A till bill's audit trail is the till's own (`pos.bill_audit`): kept once by its id, never changed or deleted. *(pos)*

**Mirrors — keep each pair in step.** The desk copies these backend rules so it can say "not yet" before the click. Change both sides together, or the desk will offer what the backend refuses, or hold back what it allows.

| On the desk | In the backend |
|---|---|
| `pickFitsStay` (`lib/desk/workspace.ts`) | `pickDoesNotFitStay` (Policy 1, Inquiry exit) |
| `s2Readiness`'s holds line | Policy 25, Negotiation exit |
| `s2Readiness`'s "The change waiting for an answer" | `CHANGE_AWAITS_APPROVAL` (`progressS2ToS3`) |
| `s5Readiness`'s credit line | Policy 44 |
| `s7Readiness`'s room-removal line (`removalWaiting`) | `ROOM_REMOVAL_AWAITS_APPROVAL` (`progressStageS7ToS8`) |
| `s6Readiness`'s `idWaived` (`lib/desk/workspace.ts`) | `checkInWithoutIdApproved` (`completeCheckInToS7`) |
| `s8Readiness`'s ID line | `IDS_NOT_COLLECTED` (`collectS8ToS9ReadOnlyFailures`) |
| `hasAnyContact` (`lib/desk/workspace.ts`) | `hasAnyContact` (Policy 16, Inquiry exit) |
| `roomsInUseFor` (`lib/desk/party-rooms.ts`) | `rowsInUse` / `rowsAtCheckout` (`lib/rooms-in-use.ts`) |
| `effectiveCheckOutIso` (`lib/desk/workspace.ts`) | `effectiveCheckOutDate` (`lib/stay-dates.ts`) |
| `arrivalNightRoomIds` (`lib/desk/party-rooms.ts`) | `dayOneRoomIds` (`room-key-service.ts`) |
| `operativeRoomCompositions`, `seatPartyByComposition` | `resolveCompositionBasis`, `seatPartyRooms` (`lib/party-seating.ts`) |
| `apartmentGroupsOf` | `apartmentGroupsFromTerms` (`lib/party-seating.ts`) |
| `optionSelectedRoomIds` (`types/api.ts`) | `readOptionSelected` (`lib/option-selected-reader.ts`) |
| `isTaxCompanion` and the fold (`components/desk/workspace/folio-lines.tsx`) | `classifyFolioLine` and the descriptions (`lib/folio-tax-lines.ts`) |
| `lib/ds/contact-email.ts` | `cleanContactEmail` (`lib/admin/contact-list.ts`) |
| Arrival's by-night hand-out when the plan names more than one room (`s5-rooms.tsx`) | `HAND_OUT_BY_NIGHT` (`assignRoom`) |
| (backend twins) | the Inquiry search and `findRoomBookingConflicts` read the same claims (`lib/entry-inventory-claim.ts`, `guestsStillInClaims` included): if Inquiry offers a room, the hold must accept it |

## Admin console — the rules (the full history is in [admin-console.md](docs/claude-notes/admin-console.md))

The console is `new_front_end`'s, drawn inside the desk's `.ds` root in the blue palette, one group colour per section (the operator's exception to "one accent"). Every setting is one row — its name, its value in words, Change — and its form comes from [setting-forms.ts](new_front_end/src/lib/admin/setting-forms.ts).
- **No JSON anywhere.** A setting is a typed form; a form edits only the fields it names and keeps the rest of the stored value.
- **Never ask for seconds**: a length of time is a `duration` (days · hours · minutes); an hour of the day stored in UTC is a `hotelHour`, shown on the hotel's clock. A percentage is typed as a percentage.
- **Every field** is `AdmField` / `FieldTitle` (a firm title; a hint of up to 30 characters beside it in grey, anything longer behind a "?"). **Write every new admin field with these.**
- **To add a setting**: a def in `setting-forms.ts`; a case in [setting-routes.ts](new_front_end/src/lib/admin/setting-routes.ts) when a domain service owns its key (the generic route refuses a key another service owns — `back_end/src/lib/admin/config-key-registry.ts` is the map); its key in a page's `groups`.
- **A setting nothing reads says so** (`unused` on its def, `NotUsedYet`). Do not delete these as dead, and do not describe them as working. The list is in the notes.
- **A page with more than one part is tabs** (`?tab=`, `?group=` for settings), every tab kept drawn so unsaved changes survive. Write a new page with tabs from the start.

## Dev commands (cheat sheet)

Run from `back_end/`:

| What you want | Command |
|---|---|
| Backend dev server (HTTP only, no background workers) | `npm run dev` |
| Backend dev server **with workers and timers active** (W1–W37, pg-boss queue) | `npm run dev:workers` |
| Generate Prisma client after schema change | `npm run db:generate` |
| Run pending migrations | `npm run db:migrate` (interactive) or `npx prisma migrate deploy` (non-interactive) |
| Re-seed (destructive — wipes tables it owns) | `npm run db:seed` |

Run from `front_end/`:

| What you want | Command |
|---|---|
| Frontend dev server | `npm run dev` |

**Always use `dev:workers` on the backend if you need timers, no-show cutoff, hold expiry, dwell warnings, follow-up reminders, night audit, or any W*-prefixed background behaviour to actually fire.** Plain `dev` only serves HTTP.

### Windows / Prisma generate EPERM

On Windows, `npx prisma generate` fails with EPERM when a tsx watcher is holding `node_modules\.prisma\client\query_engine-windows.dll.node`. Workaround:

1. Stop the backend dev server (`tsx watch`).
2. Run `npx prisma generate`.
3. Restart `npm run dev:workers` (or `npm run dev`).

The user has approved this stop/restart cycle for migrations.

## Conventions

### Authentication & actor level (fixed 2026-07-09 — was the #1 Critical)

The actor's LEVEL is **authenticated from the login session token**, not a client header. PIN login ([session-service.ts](back_end/src/services/infrastructure/session-service.ts)) signs a JWT carrying `{ userId, actorLevel, sessionId, terminalId }` (level from the StaffUser record). The global middleware [`authenticateActor`](back_end/src/middleware/auth.ts) (still exported as `parseActorHeaders` for the existing mount) verifies `Authorization: Bearer <jwt>` via [`verifySessionToken`](back_end/src/lib/auth-token.ts) and sets `req.actor` from the **verified payload** — the `X-Actor-Level` header is ignored. `requireActorLevel(min)` is hierarchical (L4≥L3≥L2≥L1). The frontend sends the token from `session.jwtToken` in [client.ts](front_end/src/lib/api/client.ts) `apiRequest` (the whole app routes through it).

- **Secret**: `JWT_SECRET` (env, ≥16 chars). ⚠️ **`back_end/.env` has none (checked 2026-09-18)** — logins are signed with the insecure dev default. [auth-token.ts](back_end/src/lib/auth-token.ts) refuses to start without it **only when `NODE_ENV=production`**; otherwise it warns and carries on. **Before any real deployment**: set a long random `JWT_SECRET` and `NODE_ENV=production` (the user asked to be reminded at deploy time).
- **Dev/test escape hatch**: `ALLOW_HEADER_AUTH=true` re-enables the legacy `X-Actor-Id`/`X-Actor-Level` header trust (for curl/scripts). **OFF by default; never enable in a deployed/shared env** — it re-opens the spoofing hole. Backend acceptance-test scripts that hit HTTP with headers need this flag.
- **A sign-in that no longer works is 401, and the desk never wipes a good one (2026-11-12, operator: "sometimes i sign in … then i click on one of the tabs and i have to sign in again")**. Found in the desk's log: the sign-in page saved the sign-in to the tab and the cookie but not to the provider's state; the first page took 12 s to compile, the old document moved to Today first, read "nobody", and the shell's `redirectToLogin` deleted the cookie just made (two DELETEs, React's double effect). Reproduced on the old code by holding the first page and refreshing the sign-in page; fixed:
  - **Backend**: `SignInRequiredError` ([errors.ts](back_end/src/lib/errors.ts)) — 401, `error: SignInRequired`, `blockingCondition` TOKEN_MISSING · TOKEN_INVALID · TOKEN_EXPIRED · TOKEN_MALFORMED · SESSION_NOT_FOUND · SESSION_<status> · STAFF_INACTIVE — for every failure in `parseActorHeaders` and `verifySessionJwt`. "Your role may not do this" stays 403 `AuthorizationError`.
  - **Desk**: the sign-in page saves into the provider too (`saveSession`); the shell's no-session path calls the provider's `recheck` (this tab's storage, then the cookie via `readServerSession`, tried three times) and then `goToSignIn`, which clears nothing. Only Sign out and Lock clear (`redirectToLogin`). `apiRequest` raises `desk:signin-ended` on a 401 SignInRequired with the token it sent; the provider then reads the cookie: a newer sign-in (another tab) is taken and every read asked again (a toast names the person when it is someone else); the same ended sign-in or none is cleared and the person goes to `/login?from=<page and query>&ended=1`, where the sign-in page says why. The middleware's `from` keeps the query, and a signed-in visit to `/login?from=` goes back to it (`safeFrom`).
  - Verified over HTTP (8 checks) and in the browser (scenarios: the slow first page with the sign-in page refreshed — 0 cookie deletes, three tabs later still signed in, where the old code deleted it twice; an ended sign-in sending to sign-in and back to the page; two tabs taking the newer sign-in; a failed first cookie read; Sign out).
- **PINs for real staff (2026-12-01, operator: keep a 4-digit PIN; the person chooses it; only the admin resets it; lock after 5 wrong tries)**: a PIN the admin gives (creating a person, or Reset PIN) is temporary — `StaffUser.mustChangePin`; at sign-in the desk asks the person to choose their own (typed twice) and every other request is refused `PIN_CHANGE_REQUIRED` until they do (`middleware/auth.ts`, the one open route `POST /api/me/pin`). Anyone may change their own PIN from the user menu (desk and phone): the current PIN, 4 digits, not the current one, not one digit four times or a run like 1234. Five wrong PINs in a row lock the sign-in for 15 minutes (`failedPinAttempts`, `lockedUntil`, `PIN_LOCKED`); the wrong-PIN message is the same whether the username exists or not. The admin's Staff page shows "locked until …" with **Unlock** and "chooses own PIN at next sign-in"; Reset PIN also unlocks and ends the person's open sign-ins. The sign-in page's "Dev PINs" line shows only on the development server (`NODE_ENV !== "production"`); switch the four test users off on the hotel's server once real staff are in. Story in [admin-console.md](docs/claude-notes/admin-console.md).
- **GM carve-out**: `requireGmRole(prisma, actorId)` ([require-gm-role.ts](back_end/src/lib/admin/require-gm-role.ts)) re-resolves the StaffUser and is now wired into custom-mode activation (ACIG §6.1A.2).

### What day it is — the hotel's calendar, from the server (2026-09-17)

**One answer to "what day is it", and the server gives it.** The hotel runs on `HOTEL_TIMEZONE` (default Asia/Thimphu, UTC+6); every stay date is stored at **UTC midnight** (verified: every entry, reservation and room assignment on `legphel_pms_dev2`). Before this, three different "todays" were in use: the server's UTC date in several services, the browser's local date on the desk, and the browser's UTC date elsewhere on the desk. The UTC date is still **yesterday in Bhutan until 06:00**, and a desk machine set to another timezone (or a wrong clock) disagreed for longer. The operator-visible case: the S7 night-audit picker capped at the MACHINE's yesterday, while Policy 61 judges "has this night ended" on the hotel's.

- **Server**: always `hotelCalendarYmd()` / `hotelTodayUtc()` / `hotelDayEndUtc()` from [lib/stay-dates.ts](back_end/src/lib/stay-dates.ts) — never `new Date().toISOString().slice(0, 10)` or a local `todayUtcMidnight()`. Switched on this pass: the room-key gates (bulk-issue candidates and the return-after-move-out rule), party seating, the S7 room-change "tonight" boundary, interim-payment nights slept.
- **Charge dates are normalised to the hotel day** — `postCharge` / `correctCharge` (credit notes route through `postCharge`) and the S9 post-stay charge pass the given date through `hotelTodayUtc()`. A date-only value (the S7 form, the S8 checkout day, the night audit's operating date) is unchanged; an instant ("now") becomes the hotel day it falls on, so a 3am posting is no longer dated — and seal-checked — against the previous night. The S9 `postedAt` stays the real instant.
- **`GET /api/lookups/hotel-day`** (L1, `no-store`) → `{timezone, today, yesterday, tomorrow, now}`, dates as `YYYY-MM-DD` so they drop straight into `<input type="date">` `min`/`max`.
- **Desk**: [`useHotelDay()`](front_end/src/hooks/use-hotel-day.ts) (client [lib/api/hotel-day.ts](front_end/src/lib/api/hotel-day.ts); 30s stale, polled every minute so midnight rolls over without a reload, refetched on focus) is the ONLY "today" the desk may use. `localTodayYmd()` is gone from [lib/desk/workspace.ts](front_end/src/lib/desk/workspace.ts); `departureWouldBeEarly(entry, hotelToday)` returns `null` when the day is unknown, and `s7Readiness` / `canProgressS7` / `preconditionsFor` take it as a parameter. Readers: the Stay step (charge-date default, rooms-in-use, keys, night-audit cap = the hotel's **yesterday**), the Leaving-early block, the Today page's arriving/leaving lists, the Bookings page's default range, the intake form's check-in default and floor.
- **Fail closed — never fall back to the machine clock.** `null` means not known yet: the night-audit picker is disabled, "Continue to Check-out" stays locked behind a "Checking today's date at the hotel…" line, Leaving-early is hidden, keys are never shown as vacated, the charge date is left blank (the server stamps the hotel day). A fallback would quietly bring the bug back.
- **Defaults are latched once.** The Bookings range and the intake check-in are filled when the first answer arrives and never again — the minute poll must not overwrite "Clear dates" or a date the operator typed.
- **Quote validity** counts the hotel's calendar days to check-in on the server (`quoteValidityWindow`, 2026-11-05); the desk asks it, and draws no cap of its own.
- **Papers and emails (2026-09-19)**: a STAY date (stored at UTC midnight) is read on the UTC calendar — `formatDocDate` on the papers, the email helper's `formatDate` (now explicit `timeZone: "UTC"`; it used the server's own zone, a day early west of UTC). A MOMENT — an issue date, "valid until", a promised payment, a hold's expiry, a cancellation — is dated by the hotel's clock: `formatDocDateLocal` (papers, the house's month names) and `formatMoment` (emails, with the time). A quotation made at 03:35 Thimphu was dated the day before and its "valid until" disagreed with the desk.
- **Left as they are, deliberately**: pure date arithmetic on stored dates (`nextDayIso`, `addNightsIso`, party-room ranges), display formatting, and the checkout/closed steps' "now" instants (the server normalises them).

Verified: a fake-clock matrix over the switched services (Bhutan 00:00–05:30 → old code said the 16th, new says the 17th; identical from 06:00), charge-date normalisation (date-only, S8 marker and audit dates unchanged; "now" at 03:00 Bhutan → the hotel's day), and the desk driven by Puppeteer with the browser set to **Pacific/Honolulu** (still the 16th there) on a seeded in-house booking: Bookings range, intake check-in and floor, Stay charge date all 17 Sept, the night-audit cap 16 Sept (the old code would have given the 15th), Leaving-early shown; with the hotel-day request blocked, the audit picker disabled, Continue to Check-out locked and Leaving-early hidden. Fixture removed afterwards.

### Money rules found in the scenario run (2026-09-19)

Full record: [docs/scenario-test-log-2026-09-18.md](docs/scenario-test-log-2026-09-18.md).

- **A charge is above zero; only a credit note takes money off** — `postCharge` refuses a non-credit line at or below zero (the front desk could post "−50" as an untaxed reduction) and a credit note at or above it. Credit notes post their reversed SC and GST (see **A credit note takes its service charge and GST off with it** further down).
- **A refund goes back the way the money came** — [lib/refund-method.ts](back_end/src/lib/refund-method.ts) `resolveRefundMethod`: what the desk says (the cancel dialogs' "How any refund goes back"), else the one method the booking's payments used (or the largest payment's). Cancellations and no-shows wrote the money-out row with no method, so the column's CASH default recorded bank-transfer refunds as cash.
- **The walk-in rate at Inquiry is per room type** — `s1-availability-service` resolves each type's own plan with the S2 draft's loader and filter; one search-wide figure read Nu 2,100 for a Suite that costs 4,500. The house card prints the marked type's figure.
- **A bill must print exactly the ledger it reads — a room night is never taxed twice (2026-10-26)**. The master bill, the draft tax invoice and the final-invoice email read the folio through [folio-ledger-view.ts](back_end/src/lib/folio-ledger-view.ts), which adds SC/GST at render only to a room night audited before the night audit wrote tax lines. It decided "already taxed" by the audit-run stamp alone, and the per-booking night audit writes no hotel-wide record, so its lines carry none: ENT-20261023-0001's master bill printed **Nu 13,083 against a ledger of Nu 11,781** (840 SC + 462 GST charged again on four room nights). A room night is now covered when a tax line names it (same room, night and description), when its stamped run has tax lines, or when it was posted after `LEDGER_TAX_LINES_SINCE` (2026-08-20). Scanned: all 126 folios on `legphel_pms_dev2` print exactly their ledger; 5 had been overstated — none had an issued tax invoice, a printed master bill or a sent bill on the wrong figure. **The interim figures had the same fault and a second one**: they found the room's tax by the stamp and counted the night audit's meal-plan line as an extra, both on top of the quoted stay total that already holds them (11,781 stay → 15,162 projected); the audit's own lines are now recognised by their words (`NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX` / `NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX` in [folio-tax-lines.ts](back_end/src/lib/folio-tax-lines.ts)). The one interim request ever made was withdrawn. [audit-money.ts](back_end/scripts/audit-money.ts) now reads the real ledger view and raises **A10_TAXED_TWICE** (CRITICAL) for a room night whose tax is on the ledger and added again — proved on the old rule (5 critical) and the fixed one (0); it had carried its own copy of the rule and stayed quiet.

### When the guest is expected — the no-show cut-off (2026-09-18)

SIG-S5 §7.3 fires the cut-off at "expected arrival time + `noShow.cutoffWindowMinutes`". The expected arrival is the guest's own time (`Entry.expectedArrivalTime`, "HH:MM" hotel-local) when the desk recorded one, else the hotel's `checkIn.standardTime` (14:00, operator ruling; Operational settings), on the check-in day **in hotel time** — or, since 2026-10-29, the next morning before the check-out time (`Entry.expectedArrivalDayAfter`) — [lib/expected-arrival.ts](back_end/src/lib/expected-arrival.ts), `hotelLocalTimeOn` in [stay-dates.ts](back_end/src/lib/stay-dates.ts). A guest's time may not be earlier than now less the grace, and at Arrival their cut-off is that time plus the grace (see **When they arrive** under The redesigned desk). It used to count from the stored date's UTC midnight (06:00 in Bhutan), so an afternoon arrival was a no-show at 08:00. `GET/POST /api/entries/:id/expected-arrival` (L1, S1–S5) reads and sets it; at Arrival a new time re-arms the cut-off, but once the cut-off has been reached nothing is reopened — that is the FOM's reactivation. Never compute a time of day as "stored date + hours".

### Who an invoice goes to, who pays which share, and whose ID check counts (2026-09-18)

Found running a corporate direct bill and an agency booking through the new desk; the full record is [docs/scenario-test-log-2026-09-18.md](docs/scenario-test-log-2026-09-18.md) (issues 39–53).

- **An invoice goes to whom it is made out to.** Every invoice document (proforma, interim bill, tax invoice) reads "To: <agency or company> · For guest: <name>" whenever a party booked. `resolveInvoiceRecipient` ([s9-service.ts](back_end/src/services/domain/s9-service.ts)) is the one rule `dispatchInvoice` applies:
  1. the address the desk typed;
  2. else the party's email;
  3. else the guest's email, but only when no party is linked.

  The address used is recorded on `Invoice.dispatchedTo`. A party-addressed invoice is **never** mailed to the traveller by default (it carries the party's rates). **The quotation email follows the same rule since 2026-09-19** (`sendQuotation` → `resolveInvoiceRecipient` with the address typed on an EMAIL send; it always went to the guest), and a send the desk records as made on WhatsApp is not emailed as well. With no address it is dispatched unemailed and the skip is traced `BILLED_PARTY_HAS_NO_EMAIL`. The desk's "Send to" box (`useInvoiceRecipient` / `SendToField`) starts at the same default and says whose address it is.
- **Invoices a settlement issues are dispatched for real.** A direct bill or a voucher shortfall mints a readable-id FINAL invoice as a draft, then `initiateSettlement` dispatches it after its commit (PDF, email, answer window). A dispatch failure leaves it a draft for the desk to send again.
- **Check-out settles payer by payer.** A folio's lines carry a billing model (per-line-type defaults: on an agency or company booking the stay goes to the party, the guest's own extras to `GUEST_PAY`). When more than one share still owes, the desk renders one settle form per share ([s8-shares.tsx](new_front_end/src/components/ds/steps/s8-shares.tsx)), fed by `GET /folios/:id/settlement-buckets`, and settles each with `initiateSettlement({ billingModel })`.
  - A share can settle on an OUTSTANDING folio. An already-settled share is refused.
  - The rooms are released when the last share still open at the desk settles. "Open" means it owes something and no FINAL invoice carries it.
  - The night audit's meal-plan line and the early-departure fee follow the **room charge's** payer: the package stays with whoever bought it.
- **Money taken at the desk is recorded whatever the folio's model**, with its real `paymentMethod` (VOUCHER, CASH, MOBILE_PAYMENT, BANK_TRANSFER, …). The advance dialogs ask how it was paid; the column's CASH default is only a backstop.
- **Identity is verified at every stay** (SIG-S6 §132/§618). The check-in gate reads `findEntryIdentityVerification` ([identity-verification-path.ts](back_end/src/lib/identity-verification-path.ts)): the latest `GUEST.IDENTITY_VERIFIED` event for **this entry**. It never reads `GuestProfile.identityVerifiedAt`, which outlives the stay and let a returning guest through on their last check-in. The identity-proofs feed carries it as `verification`, and every desk reader uses that.
- **Post-stay payments**: further instalments are accepted on a PAYMENT_TRACKED invoice (SIG-S9 §8.6), and a payment above what is owed is refused.

### Admin services (per ACIG §6.2)

26 admin services in `back_end/src/services/admin/`, one file per service. Each:
- Exports plain functions taking `prisma` as the first arg.
- Has a route file under `back_end/src/routes/admin/` guarded by `requireActorLevel("L4")` + `validateBody(zodSchema)`.
- Writes audit events via `writeAdminAuditEvent` in the **same transaction** as the configuration write (ACIG §3.4).
- Domain-owned config keys are written through their dedicated endpoint, not the generic `/api/admin/configuration/:key` route — `back_end/src/lib/admin/config-key-registry.ts` is the authoritative ownership map.

### Readable business ID prefixes (admin-editable)

**The rule (operator, 2026-06-11: "I want them to be generated as human readable format")**: every business record the desk names or prints carries a readable id, `PREFIX-YYYYMMDD-NNNN`, allocated with `allocateReadableId` inside the writing transaction; never show a uuid on a screen or a paper.

**Folio lines are the one exception — a CHILD id, not a day-sequenced one (2026-09-09).** `FolioLine.id` is `<folioId>-L<nn>` (`FOL-20260908-0001-L03` = the third line of that folio), minted by `allocateFolioLineId` ([readable-id.ts](back_end/src/lib/readable-id.ts)) and deliberately NOT part of the PREFIX-YYYYMMDD-NNNN family above. The operator asked for it after a correction row printed "Correction for e3da4110-8272-…" on the desk: a line only means anything inside its folio, and the desk prints this id on the row that adjusts a charge, so naming the parent IS the point — a global `FL-20260909-0003` would read the same on every folio.

The number is an **atomic** `UPDATE folios SET "lineSequence" = "lineSequence" + 1 … RETURNING` inside the posting transaction (migration `20260909100000_folio_line_child_ids`), never a count of the lines already there: Postgres row-locks the folio, so two charges posted at the same instant take L03 and L04 where count-then-add would have both claim L03. A deleted line never frees its number, so an id is never silently reused.

`FolioLine.id` has **no uuid default** — every writer (13 service sites + 4 scripts) allocates inside its own transaction, so a caller that forgets fails loudly at insert instead of writing an opaque id, and a rollback returns the number. Three things reference a line id and the backfill ([backfill-folio-line-ids.ts](back_end/scripts/backfill-folio-line-ids.ts), dry-run default, 205 rows renamed) carries all three: the `billing_model_transition_records` FK (ON UPDATE CASCADE, now explicit in the schema), the SOFT `invoice_lines.folioLineId`, and the `Correction for <id>:` descriptions — **which `correctCharge` matches with `startsWith`** to find a charge's earlier corrections, so a missed rewrite would have silently broken "set net to". Desk: the folio table's **Line** column prints the id (folio part muted, `L04` bold, full id on hover) on S7/S8/S9, and a correction row shortens its sentence to "Correction for L04" since the column supplies the rest.

Per [readable-id.ts](back_end/src/lib/readable-id.ts) the system mints `PREFIX-YYYYMMDD-NNNN` IDs for 20 business entities (plus later ones: ED, MOVE, and **VOU — the confirmation voucher's own number, 2026-10-13**, which is a column on Reservation, not its key):

All 20 entities now use **readable IDs as the primary key**:

- **The 6 originals**: Inquiry (INQ), Entry (ENT), Folio (FOL), Quotation (QUO), Invoice (INV), Reservation (RES).
- **Tier-A — converted in Phase 2 (2026-06-11)**: Handoff (HND), WorkOrder (WO), LostAndFound (LF), Dispute (DSP), NoShow (NS), CreditExtension (CR), RoomAssignment (RA), KeyReturn (KR), RoomInspection (INS), NightAudit (NA), CommissionDue (CD), Payment (PMT), Amendment (AMD), Communication (MSG).

Prefixes are stored on the `ConfigurationEntry` row `idPrefix.assignments` (a flat JSON map of entity → prefix). Admins edit them on `/admin/id-prefixes`. The backend service [id-prefix-admin-service.ts](back_end/src/services/admin/id-prefix-admin-service.ts) enforces:
- Format: 2–4 uppercase letters only (`/^[A-Z]{2,4}$/`)
- **Collision detection**: rejects any change where two entities would share the same prefix
- Audited via `writeAdminAuditEvent` (supersedes the prior version per the ConfigurationEntry append-only pattern)

`allocateReadableId(db, entityKey, at?)` ([readable-id.ts](back_end/src/lib/readable-id.ts)) resolves the active prefix via `resolveReadableIdPrefix()` with a 5-second TTL cache; admin edits take effect immediately on save (cache invalidated inline). Existing callers were migrated to pass the entity key (e.g. `"INVOICE"`) instead of the literal prefix string so admin-edited overrides flow through.

**Phase 2 — done 2026-06-11**: dropped `@default(uuid())` on all 14 tier-A PKs; updated 31 service `create()` call sites (including 1 `upsert` and 1 `createMany`) to call `allocateReadableId(...)` and pass the result as `id`; added `onUpdate: Cascade` to the 8 FKs pointing into tier-A tables (already the Postgres default for these but now explicit in the schema); ran [scripts/backfill-tier-a-readable-ids.ts](back_end/scripts/backfill-tier-a-readable-ids.ts) which rewrote 38 existing UUID rows to readable IDs (sequence numbers derived from each row's `createdAt`; DisputeRecord uses `openedAt` since it has no `createdAt`). FK references cascaded automatically thanks to the existing `ON UPDATE CASCADE` constraints. Re-run the backfill with `--commit` to apply, or omit for a dry run.

### EntityVersionSnapshot — version history for in-place admin CRUD tables

Per ACIG §3.4 the audit trail records WHO changed WHAT and WHEN via TraceEvent, but the *prior values* were not stored — once a HotelProfile field was overwritten, the previous state was gone. Phase A (2026-06-11) closed that gap with a generic snapshot table.

**Schema**: `EntityVersionSnapshot` in [schema.prisma](back_end/prisma/schema.prisma) — `(entityType, entityId, version, rowJson, changedBy, changedAt, changeNote)` with `@@unique([entityType, entityId, version])`.

**Wrapper**: [`captureSnapshotTx`](back_end/src/lib/admin/entity-version-snapshot.ts) — call **inside an existing `prisma.$transaction`** immediately before any `tx.<entity>.update({...})` on a tracked table. Captures the current row state as JSON, increments the per-entity version counter, and writes the snapshot. `withEntityVersionSnapshot` is the higher-level form for callers that own the transaction.

**Tracked entities** (17 — defined in `TRACKED_ENTITY_TYPES`): HotelProfile, Department, Role, StaffUser, RatePlanRegistry, SeasonCalendar, PackageRegistry, CancellationPolicyRegistry, ModeConfiguration, CommunicationTemplate, InvoiceTemplate, FeedbackSurveyTemplate, HandoffChecklistTemplate, WorkOrderTemplate, VipNotificationRoutingConfig — plus the 2 Phase-B-to-come tables (TravelAgent, CorporateAccount). **Not tracked**: ConfigurationEntry / PolicyRegistry (already use append-only versioning natively); high-volume operational tables (TraceEvent, etc. — already audit-by-design).

**Routes** (L4-only): `GET /admin/version-snapshots?entityType=X&entityId=Y` lists snapshots newest-first; `POST /admin/version-snapshots/restore` body `{snapshotId, changeNote?}` restores. Restore captures another snapshot of the current state before reverting, so the restore itself is undoable.

**Adding to a new admin page** (mechanical):
```tsx
import { VersionsTab } from "@/components/admin/versions-tab";

<VersionsTab
  entityType="Department"          // must be in TRACKED_ENTITY_TYPES
  entityId={departmentId}
  invalidateOnRestore={[["admin", "departments"]]}  // query keys to refresh after restore
/>
```

The component shows snapshots newest-first, each row expands to view the prior JSON, "Restore" prompts for a change note then a confirmation. Pages currently wired with the tab: HotelProfile. The other 14 are mechanical additions — drop the component anywhere on the page, pass the entity's id, and pass the query keys it uses for its own data fetching.

**Adding tracking to a new entity**:
1. Add the entity name to `TRACKED_ENTITY_TYPES` in [entity-version-snapshot.ts](back_end/src/lib/admin/entity-version-snapshot.ts)
2. Add the Prisma delegate name to `ENTITY_DELEGATE` in the same file
3. Inside each `prisma.$transaction(async (tx) => …)` that updates this entity, call `await captureSnapshotTx(tx, { entityType, entityId, actorId })` immediately before the `.update()`
4. Drop `<VersionsTab>` on the admin page

### Rates, the house tariff and apartments — the short version

The full history is in [rates-packages-tariff-and-parties.md](docs/claude-notes/rates-packages-tariff-and-parties.md) and [apartments.md](docs/claude-notes/apartments.md). ⚠️ Money: read the notes before changing how anything is priced.

- **Where a rate comes from**: a rate typed at Negotiation → the party's rate package → the house tariff → 0. A package resolves as the explicit choice → the party's default → the hotel's COMMON package (`lib/rate-package-resolution.ts`); a booking with **no** party is a walk-in, priced from the rate plans plus the house tariff (`lib/house-tariff.ts`), never from COMMON. A blank on a *package* means "agreed nothing — free", not the rack price. `RateCard` is retired; its tables are kept so `migrate-rate-cards-to-packages.ts` stays re-runnable.
- **Packages are versioned**: a save makes a new row. A booking with no quotation follows the new version; any quotation keeps the booking on the version it was quoted on. A booking may hold several packages (`Inquiry.ratePackageIds`, the first is the primary) and put each room type on one of them (`Entry.ratePackageByRoomType`), or one room on its own.
- **A meal plan is charged in place of its meals**; `plansAgainstMeals` (`lib/room-composition.ts`) says when a plan is not what its meals add up to, and the form and the rate list show it.
- **Party contact persons** are a list on the agency or company (`coordinators`), identity by phone digits; the desk may append one (L1), every other write is L4. A contact's email must read as an email (`cleanContactEmail`).
- **Apartments** (`ApartmentPackage` → units → rooms; an apartment can be several rooms let together): rent by the calendar month or the 7-night week (`lib/apartment-rent.ts`), each period one line on the bill with its tax, rates stored without service charge and GST (strict 5%). At Negotiation an apartment is one row; it takes no meals and no extra bed at booking, and an extra bed during the stay is its own record (`ApartmentExtraBed`), charged by the night audit.

### Deficiency reporting is operational — L1 reports, L2+ verifies (2026-09-01)

Reporting a fault was L4-only on the admin console, so a broken room stayed sellable until an admin was free. Now **L1 reports directly and the target leaves service immediately**, before verification — a broken room must never stay sellable overnight. The report lands `PENDING_VERIFICATION`; an **L2+ verifies or rejects**, and a rejection returns the target to service. A report raised BY an L2+ (or through the L4 admin route) is `VERIFIED` on arrival — they are the verifying authority.

`verificationStatus` is independent of `status`: verification asks "is this fault real?", resolution asks "has it been fixed?".

**Spaces are reportable too.** `roomId` is nullable, `spaceId` joins it, and a DB check constraint (`deficient_target_xor`) enforces exactly one target. `Space.isDeficient` mirrors `Room.isDeficient` and space allocation refuses a deficient space before the capacity check. `GET /api/spaces` (L1) mirrors `/rooms`.

Service: [deficient-condition-service.ts](back_end/src/services/domain/deficient-condition-service.ts). Surfaces: the shared `DeficiencyPanel` on **`/desk/rooms`** (click any tile), the new **`/desk/spaces`** board, and `/admin/spaces`. The panel is inline-styled on purpose — the desk theme is scoped under `.desk-root` and `admin-theme.css` only loads on `/admin`, so a class-based component would render unstyled on one of the two.

### Reservation is per-segment immutable history (SIG-S4 §90/§197, AC-S4-024/025/026)

`Reservation` is **one immutable row per segment**, not one per entry (migration `20260706063324_reservation_per_segment_history`). `Reservation.entryId` is **not** unique; `Reservation.segmentId` **is** unique (a second confirmation for the same segment is rejected). Re-entry mints a new segment → `confirmReservation` ([s4-confirmation-service.ts](back_end/src/services/domain/s4-confirmation-service.ts)) **creates a new row** (never upserts) and repoints `Entry.currentReservationId`; the prior segment's reservation stays read-only history.

- **Reads unchanged**: `Entry.reservation` (via `currentReservationId` FK) still resolves the **current** (latest-confirmed) reservation — all existing `entry.reservation` / `include: { reservation: true }` sites keep working. `Entry.reservations` (relation `EntryReservations`) is the full per-segment history.
- **Immutability enforced in [db.ts](back_end/src/db.ts)**: `reservation.update` / `updateMany` / `upsert` / `delete` all throw `RESERVATION_IMMUTABLE`. Only `reservation.create` is allowed. Re-entry paths ([s7-amendment-service.ts](back_end/src/services/application/s7-amendment-service.ts), [s8-re-entry-service.ts](back_end/src/services/domain/s8-re-entry-service.ts)) no longer re-point the old reservation's `segmentId` — the new segment gets its own reservation at re-confirmation.

### Backflows / re-entry transitions (2026-07-14)

The 13 spec-mandated regression paths (SIG-S2 §1.3, SIG-S4 §3.1, SIG-S5 §1.3, SIG-S7 §3.3, Part3 §3.2.4) are all wired. Six existed prior; nine were added on 2026-07-14 alongside the mode-registry runtime.

**Unified helper**: [`state-machines/backflows-state-machine.ts`](back_end/src/state-machines/backflows-state-machine.ts) — `runBackflow(prisma, {entryId, fromStage, toStage, actor, reason, modeKey, hooks, cancelTimerCodes})`. Every backflow calls this. Bookkeeping (segment seal + open, dwell records, entry.currentStage bump, `ENTRY.BACKFLOW_<MODE>_<FROM>_<TO>` trace) is uniform; only side-effects (`hooks`) and timer cancellations differ.

**All 13 backflows**:

| # | Path | Function | Route | Authority | Mode key |
|---|---|---|---|---|---|
| 1 | S2 → S1 | `backflowS2ToS1` | `POST /entries/:id/backflow/s2-to-s1` | L1+ | NEW_BOOKING |
| 2 | S3 → S1 | `s3-reentry-state-machine.initiateS3ToS1Backflow` | (existing) | L2+ | (pre-registry) |
| 3 | S3 → S2 | `s3-reentry-state-machine.initiateS3ToS2Backflow` | (existing) | L2+ | (pre-registry) — **releases the committed hold since 2026-08-02** (operator ruling; was HOLD_RETAINED): a new segment places its own commitments, so the sealed segment's hold is released (all pinned rooms → FREE, timers cancelled) same as S3→S1. `releaseOnReEntry` now takes a `reason` param, no-ops (returns null) when no hold exists, and releases **CONFIRMED** holds as well as PLACED — S4 upgrades the hold to CONFIRMED, so the S4→S1/S5→S1 backflow hooks (which call it) were silently no-oping and leaving rooms pinned into the new segment. S4→S2 and S4→S3 still declare HOLD_RETAINED per spec (post-confirmation, same rooms/dates) — an open question if the release-everywhere ruling should extend to them. **Supersedes the pending proforma since 2026-09-25** (operator ruling; SIG-S3 §534 says PIs are NOT superseded on this route because "dates and room type are unchanged" — but the PRICE is what changes here, and the proforma prints the advance as a share of the quotation, so the standing bill quotes the figure being renegotiated). Unrendered ones are frozen first; the next pass mints its own on arrival at Set up. `re-entry-consequence-engine` declares `INVOICES_SUPERSEDED` for this route to match. |
| 4 | S4 → S1 | `backflowS4ToS1` | `POST /entries/:id/backflow/s4-to-s1` | L2+ | NEW_BOOKING |
| 5 | S4 → S2 | `backflowS4ToS2` | `POST /entries/:id/backflow/s4-to-s2` | L2+ | RATE_REVISION |
| 6 | S4 → S3 | `backflowS4ToS3` | `POST /entries/:id/backflow/s4-to-s3` | L2+ | BILLING_MODEL_CHANGE |
| 7 | S5 → S1 | `backflowS5ToS1` | `POST /entries/:id/backflow/s5-to-s1` | L2+ | NEW_BOOKING |
| 8 | S6 → S1 | (existing room-change amendment) | (existing) | L2+ | ROOM_CHANGE |
| 9 | S7 → S1 | `s7-amendment-service.roomChangeReEntryToS1` | (existing) | **Refused since 2026-10-26** — the room change on the Stay step walks in place | ROOM_CHANGE |
| 10 | S7 → S2 | `backflowS7ToS2` | `POST /entries/:id/backflow/s7-to-s2` | **Refused since 2026-10-26** (`STRANDED_FROM_STAY` — it left an in-house guest with no way back to Stay) | RATE_REVISION |
| 11 | S7 → S3 | `backflowS7ToS3` | `POST /entries/:id/backflow/s7-to-s3` | **Refused since 2026-10-26** — who pays is changed at Stay itself (`POST /entries/:id/payer-change`) | BILLING_MODEL_CHANGE |
| 12 | S7 → S4 | `backflowS7ToS4` (extra field: `newCheckOutDate`) | `POST /entries/:id/backflow/s7-to-s4` | **Refused since 2026-10-26** — Extend the stay walks in place | DATE_EXTENSION |
| 13 | S8 → S7 | `s8-re-entry-service.reEnterS8ToS7` (NO new segment) | (existing) | L2+ | (pre-registry) |
| 14 | S8 → S2 | `s8-re-entry-service.reEnterS8ToS2` | (existing) | **Refused since 2026-10-26** (`strandedInHouse` — the guest could never get back to Check-out) | (pre-registry) |
| 15 | Any → S2 | `backflowComplaintToS2` | `POST /entries/:id/backflow/complaint-to-s2` | L2+ (refused from S7 and S8 since 2026-10-26) | COMPLAINT_RESOLUTION |

**Authority gates**: [`p01-backflow-authority.ts`](back_end/src/policies/01-availability/p01-backflow-authority.ts) — one function per backflow, error codes are stable so the frontend can pattern-match (e.g. `AUTH_REQUIRED_L3` for S7→S2).

**Consequences engine**: [`re-entry-consequence-engine.ts`](back_end/src/engines/re-entry-consequence-engine.ts) now knows the side-effect set for every backflow (e.g. S4→S2 → `RESERVATION_SUPERSEDED, HOLD_RETAINED, FOLIO_CONTINUES, INVOICES_NOT_SUPERSEDED, CANCEL_W4_TIMERS`). Emits `REENTRY.CONSEQUENCES_COMPUTED` trace with the full list.

**Mode registry runtime**: [`lib/mode-registry-runtime.ts`](back_end/src/lib/mode-registry-runtime.ts) — `requireActiveMode(db, modeKey)` returns the highest-version ACTIVE `ModeConfiguration` row. 30-second TTL cache; admin writes invalidate via `invalidateModeRegistryCache(modeKey)` (wired in [workflow-admin-service.ts](back_end/src/services/admin/workflow-admin-service.ts)). Every backflow calls `requireActiveMode`, so the 8 seeded modes are now load-bearing — deactivating a mode via `/admin/modes` disables the corresponding backflows.

**Compatibility**: `isTransitionAllowedByMode(mode, from, to)` softly warns via `MODE.STAGEROUTE_INCONSISTENT` trace when the mode's `stageRoute` doesn't declare the requested transition. Doesn't block — the fixed backflow implementation is trusted, but the trace surfaces cases where the seed needs extending.

**What still isn't there**: no desk UI for the 9 new backflows yet. They're callable via API; a front-desk-facing surface is a follow-up.

### Cancellation entry points

| Cancel type | Service function | Route | Stage gate | Authority |
|---|---|---|---|---|
| The guest said no — Inquiry / Negotiation | `declineEntryBeforeSetup` ([cancellation-service.ts](back_end/src/services/application/cancellation-service.ts)) | `POST /entries/:id/decline` | `enforceEntryBeforeSetupForDecline` | **L1** (nothing is committed — see below) |
| S3 pre-confirmation | `cancelEntryAtS3` ([cancellation-service.ts](back_end/src/services/application/cancellation-service.ts)) | `POST /entries/:id/cancel-at-s3` | `enforceEntryAtS3ForS3CancellationRoute` | L1+ (L3+ for penalty waiver) |
| Reserve · Arrival · **Check-in** (S4 · S5 · S6) | `cancelEntryAtS5` | `POST /entries/:id/cancel` | `enforceEntryConfirmedForPreArrivalCancellation` | L2+ (L3+ for waiver) |
| (Check-in, 2026-10-26) | — | — | — | **The guest is at the desk but is not staying** — SIG-S6 §8.6 / Policy 35, the same route and form as Arrival: the charge from the terms the guest agreed (capped at the advance), the rest refunded the way it came, the rooms (held and assigned) released when no other booking holds them, the folio sealed, `ENTRY.S6.CANCELLED`, its penalty line "Cancellation penalty — at check-in", the cancellation confirmation. Once checked in it is an early departure. Verified on a throwaway booking at Check-in with Nu 1,000 paid: Nu 100 kept, Nu 900 back by bank transfer, Room 205 FREE; the front desk shown the FOM's rule. |
| Early departure — terminal walk-out (post-check-in) | `cancelEntryEarlyDepartureAfterCheckIn` | `POST /entries/:id/cancel-early-departure` | `enforceEntryAtS7ForPostCheckInEarlyDepartureCancellation` | **L3** (raised from L2 2026-08-24 per SIG-S7 §8.9; folio now sealed OUTSTANDING/SETTLED instead of left LIVE). API-compat only — the desk uses the governed `POST /entries/:id/early-departure` (see the early-departure section), which settles through S8/S9. |

All three share the same engine — release hold → cancel timers → supersede invoices → post penalty → refund net → transition entry to CANCELLED/TERMINAL → audit trace. **A bill that already carries charges from the stay is never cancelled** (2026-10-26, `cancellationFigures`): cancelling would hand back money the guest owes — the bill is settled instead.

On the desk, every cancel is Change booking › Cancel booking (Cancel inquiry at Inquiry), opening its form in the middle of the screen; on a booking with more than one live stay it asks which stays (`TripCancelWay`). The retired `front_end/` put the S3 cancel on its S3 workspace as a destructive-styled "Cancel booking" card, fronted by a two-step confirm (prompt for reason, then danger-variant confirm).

### Room availability is decided by DATES, never by `currentClaimState` (2026-07-29)

`Room.currentClaimState` is a **NOW snapshot with no date dimension**. It is display/ops state — it must never be used to answer "can this room be booked?", because that question is always about a date range.

The S1 availability engine has worked this way since 2026-07-24 (non-FREE rooms stay in the candidate pool; per-date overlap decides). Policy 26 had not, so `placeCommittedHold` rejected rooms S1 legitimately offered. Three reachable failures: a second forward booking on a room that already held one for other dates; any future booking on a room occupied tonight; and an operator retrying their own hold (attempt 1 pinned the room `COMMITTED_HELD`, attempt 2 failed the FREE check against itself).

**Helper**: [`lib/room-booking-conflicts.ts`](back_end/src/lib/room-booking-conflicts.ts) — `findRoomBookingConflicts(db, { roomIds, checkIn, checkOut, excludeEntryId })` returns overlapping reservations + committed holds with guest/booking context. `endDate` is the **exclusive** checkout, so back-to-back turnover is not a conflict.

**What counts as "still holding a room" (2026-08-04)** — [`lib/entry-inventory-claim.ts`](back_end/src/lib/entry-inventory-claim.ts), shared by the S1 search and the S3 gate so they cannot drift (they had drifted the same way twice). Fixes three reachable faults, two found on live data:
- **A confirmed booking could block nothing.** Reservations were fanned out to rooms via `RoomAssignment` rows, but assignments aren't created at confirmation — they arrive at pre-arrival/check-in. Until then the rooms live only on the `CommittedHold`, which leaves the query the moment its TTL lapses. ENT-20260727-0009 (S5, ACTIVE, reserved, 0 assignments, hold expired) was invisible to search — an overbooking hole, and the "some rooms aren't showing" report. `roomsClaimedByReservedEntry()` now falls back to the hold's `roomId` + `perNightBreakdown`, **ignoring the hold's expiry** (once a reservation exists the rooms are committed by the reservation, so a lapsed TTL must not un-block them).
- **Finished bookings blocked forever.** Neither query filtered entry status. `stillHoldsInventory` excludes CANCELLED/EXPIRED/CLOSED; **PARKED deliberately still blocks** — a park is a pause, not a release.
- **A confirmed booking could read as HELD.** S4 keeps the `CommittedHold` row, so the same room arrives twice (once RESERVED, once HOLD) and consumers key occupancy by room with last-write-wins, holds appended after reservations. The duplicate hold is now dropped per `(entryId, roomId)` — reservation is the stronger claim and the later stage.

**Policy 26** ([p26-committed-hold-inventory-availability.ts](back_end/src/policies/11-committed-hold/p26-committed-hold-inventory-availability.ts)) now splits authority:
- `enforceNoOverlappingBookingForCommittedHold` — commercial (is someone else booked on these dates?)
- `enforceCommittedHoldRoomPhysicallyUsable` — physical (blocked / maintenance deadline inside the stay)
- `enforceCommittedHoldInventoryAvailable` — **deprecated**, retained only for entries with no stay dates

The overlap predicates deliberately **mirror the sibling query in `s1-availability-service.ts`** (reservations by frozen dates; holds by entry dates + PLACED/CONFIRMED + unexpired; both excluding self). Keep the two in step — if S1 offers a room, S3 must accept it. Divergence reintroduces this bug.

Housekeeping readiness (`DEPARTED_DIRTY`) is deliberately **not** a booking gate — same-day turnover is normal. It stays enforced at check-in by the SIG-S6 per-room physical-ready check.

**A per-night selection is validated night by night, not against the whole-stay buckets (2026-08-06).** Same doctrine, one level down: the engine's whole-range buckets answer "usable for the WHOLE stay", so a room held on one night of four sits in `unavailableRooms` even though it is free on the other three. `selectOption` ([s1-availability-service.ts](back_end/src/services/domain/s1-availability-service.ts)) checked every selected room against those buckets, so it **rejected the exact booking the S1 table is built to express** — room 502 for four nights, 307 for the first three, 304 for the last (reproduced on ENT-20260806-0003: `Room 307 is not selectable (unavailableReason=CLAIMED)`, `optionSelected` left null). A per-night payload is now validated against the engine's own `resultSet.perDate` — the same breakdown the table renders its cells from, so what the operator is offered and what the save accepts cannot disagree. Rooms absent from `perDate` (BLOCKED / MAINTENANCE / physically not ready — the engine carries only available, deficient and CLAIMED rooms into it), nights outside the searched window, and configs persisted before `perDate` existed all fall through to the original whole-stay rule and are still refused. Errors now name the **room number** and the night. `placeCommittedHold` ([s3-hold-service.ts](back_end/src/services/domain/s3-hold-service.ts)) had the same fault one stage later — it checked every sealed room across `[entry.checkInDate, entry.checkOutDate)`, so 307's night-4 conflict would refuse the hold; each room is now checked only over the contiguous ranges it is actually claimed for (rooms without a per-night entry keep the full stay, and the uniform case stays one query). **The S2 speculative hold is date-aware too (2026-08-06, same pass):** `placeSpeculativeHold` ([s2-hold-service.ts](back_end/src/services/domain/s2-hold-service.ts)) now gates on `findRoomBookingConflicts` + the p26 physical check when the entry has stay dates — **over the nights the SEAL claims that room for, not the whole stay** (second pass, same day: a per-night seal takes room 206 on the first night precisely because someone else holds it from the second; the whole-range check refused a hold S1's own search offered). Shared fold `foldIsoNightsToRanges` in [entry-inventory-claim.ts](back_end/src/lib/entry-inventory-claim.ts), also used by `placeCommittedHold`'s claimed-ranges. Desk-side, the single-room hold now targets the booking's ANCHOR room via `preferredHoldRoomId` ([types/api.ts](front_end/src/types/api.ts) — a room claimed on every night, else most nights; `[0]` used to pick whichever room the first night listed first, often the most contested one), used by BOTH quote-step (S2 hold) and setup-step (S3 primary, so the spec-hold upgrade matches). **Third pass, same day — the hold covers the WHOLE sealed selection**: migration `20260806160000` added `SpeculativeHold.perNightBreakdown Json?` (same shape as CommittedHold's), and when the held room is part of the seal `placeSpeculativeHold` holds EVERY sealed room over its claimed nights, snapshots the seal, measures authority by real room count (seeded thresholds: ≤5 FRONT_DESK / ≤15 FOM / above GM), and pins each FREE room's claim flag. Coverage is read through the shared `committedHoldSpans` in both the S1 engine and `findRoomBookingConflicts` (the spec-hold queries no longer filter by primary `roomId`), and release + W2 expiry free ALL covered rooms via the new `heldRoomIds` helper ([entry-inventory-claim.ts](back_end/src/lib/entry-inventory-claim.ts)) — each only when this hold owns the flag and no other live hold still covers the room. Verified live: a hold on the 301/206/205 per-night seal shows other bookings `206+301` held on the first night and `205+301` on the second, exactly the claimed nights. Legacy/pre-snapshot holds (breakdown null) keep covering only `roomId` across the entry stay. **A seal saved the whole-stay way gets a breakdown too (2026-10-12)**: a `{roomIds:[a,b]}` or single `{roomId}` seal left both the speculative and the committed hold's `perNightBreakdown` null, so they held only the anchor room and the others stayed sellable. `sealAsPerNight` ([option-selected-reader.ts](back_end/src/lib/option-selected-reader.ts)) spells any seal shape out night by night over the stay, and both holds store that. The desk already saved per-night shapes even for uniform picks, so its bookings were unaffected; seals from the API, scripts and imports were not. Verified on a 2-room whole-stay seal: both holds' breakdowns span both rooms on every night, and another booking is offered neither. (`enforceNoOverlappingBookingForSpeculativeHold` in [p25](back_end/src/policies/10-speculative-hold/p25-speculative-hold-placement.ts), stable `ROOM_NOT_FREE` code); the claim-state check survives only on the no-dates path. Because two non-overlapping claims can now coexist, `Room.currentClaimState` is treated as an OWNED display flag: placement pins FREE→SPECULATIVELY_HELD only when the flag is actually FREE (never downgrades another booking's COMMITTED_HELD/CONFIRMED), and release + W2 expiry free it only when it reads SPECULATIVELY_HELD and no other live PLACED hold remains on the room.

### Operational policy modules

149 TypeScript policy modules under `back_end/src/policies/**` are compiled runtime guards. They are NOT admin-editable. The admin-editable rule surface is `policy_registry` (the DB table) — operational code consults registry rows via the `getRegistryPolicy(db, policyId)` helper in [`back_end/src/lib/policy-registry-runtime.ts`](back_end/src/lib/policy-registry-runtime.ts), with a TTL cache and admin-write invalidation.

### Memory

Persistent notes for future sessions live at:

```
C:\Users\ASUS\.claude\projects\d--New-Legphel-Web-Backend-ReVamped\memory\
```

`MEMORY.md` is the index; individual files cover project orientation, user profile, references, and recent work. Update when something durable changes (schema, runtime conventions, spec deviations).

## Working conventions

- **Money is handled with extra care — the operator's standing ruling (2026-10-26, after the master bill double-taxed room nights: "this is money related and we need to be really careful")**. Any change that computes, posts, prints, emails or reads a money figure:
  - **Find every reader of the figure first** — the ledger view (master bill, interim statement, tax invoice), the billing summary, the interim figures, the PDF and email builders, the desk's bands, `audit-money.ts` — and keep them on ONE rule in one module. A copied rule is how this went wrong twice (the documents' tax rule, and the audit's copy of it).
  - **A document must equal the ledger it reads.** Check it across EVERY folio on the database, before and after, not only the reported booking, and show the figures.
  - **Check what already went out on the wrong figure** — issued invoices, printed bills (`FOLIO.MASTER_BILL_PRINTED`), sent emails, interim asks, payments taken, write-offs — and report it in figures. Never rewrite an issued or stored document to hide it; a fix that changes what a guest was told is the operator's call.
  - **Run `scripts/audit-money.ts` before and after.** A new money rule gets an audit check that tests the FACT (e.g. "a night with tax lines is not taxed again"), not a copy of the rule — and prove the check fires on the old behaviour.
  - **Trace every figure to its lines on the ledger; never guess.** Decimal server-side only, no money arithmetic on the desk. What could not be verified is said in so many words.
  - **Money findings are reported first**, before any other work in the same turn, with the before and after figures.
- **No invented spec items.** When extending an admin surface, cite the ACIG/SIG section. If the spec doesn't mandate it, ask the user before adding.
- **Skip wirings that already work.** If a config key is owned by a domain service and editable on its dedicated page, don't duplicate it on `/admin/timers-workers` — the generic-endpoint ownership check would reject the save.
- **Verify the auditor.** When an Explore agent reports findings, spot-check at least the most load-bearing claims. The agent has been wrong about which keys are seeded (e.g. claimed `checkout.cutoffTime` was seeded when it 404'd in the UI).
- **A crucial indicator is drawn so it cannot be missed — the operator calls this "UIappeal" (ruling 2026-09-29).** A figure or message the operator must act on — a count that says whether a night, a room or a step is complete, a gate, a shortfall, the total a table exists to produce, a refusal of what was just typed — is never a quiet sub-label. It reads at the surrounding text's own size or larger and bold, **its colour is its state** (red while short, incomplete or refused; green once complete — the design system's `--danger` / `--success`, the old tools' `--stop` / `--ok` under `.desk-root`), and the act it leads to sits where the eye lands after reading it (the tallies left to right, the button at the right end of the row). A refusal also announces itself — `role="alert"`, a mark, and a brief flash on arrival (honouring `prefers-reduced-motion`).
  **When the operator says "UIappeal", that is the instruction: build the named thing to this rule.** Apply it to every new indicator on the desk too, without being asked, and fix any existing one found small, grey or hidden behind a condition. Applied first to the S1 room table's per-night tallies and to the S2 negotiation table (the live total, the Occ mismatch, the refusal strip) — see [desk-negotiation.md](docs/claude-notes/desk-negotiation.md).
- **Design reference: the Atlassian Design System — [atlassian.design/components](https://atlassian.design/components) (operator ruling 2026-10-22, so the desk does not look like other AI-generated interfaces — unnecessary gradients and the rest).** Before building or restyling a control, look at ADS's component for it and follow its shape and states, in our own tokens. In practice:
  - **Flat surfaces.** A border or whitespace before a shadow; a shadow only for what floats (dialogs, menus, the hover card). **No gradients, glows, glass or blur, and no decorative colour.** One exception, at the operator's word (2026-11-09): the Fixed discount and Valid to buttons are clear glass, no gradient, a soft shadow behind (`.glass-btn` in frame.css, green once a discount is set, red with no validity).
  - **One accent, for selection and position only** (`--accent`), always with a second cue — an underline, a border, a tick — never colour alone. The admin console's colour by group is the operator's own exception (2026-11-03). Danger, warning and success colours only where they mean that.
  - **Type**: medium weight (500) in controls, regular for prose, bold sparingly; a heading by its heading style, not by enlarging text.
  - **Spacing and shape**: the 8px grid (`--s*`); small radii — 3–4px controls and chips, 6px cards, 8px dialogs (`--r-*`). No pill-everything, no oversized radii.
  - **A dialog is at most 600px wide** (Atlassian's medium modal) — `.dialog-holder` in frame.css, 2026-10-28, after "The rooms are blocked" stretched across the screen on a long room line. A long line wraps; a dialog that needs more room passes its own `width` to `DsDialog`.
  - **Every control shows its states**: it must look clickable AT REST (an edge or a fill, not bare text), a surface change on hover, darker pressed, selected, inert. The focus ring is the keyboard's (`:focus-visible`).
  - **Words**: short sentence-case labels (1–2 words on a tab). Tabs switch views inside one page, never take you to another page.
  - **No emoji as icons, no illustrations, no filler copy.**
  - First applied to the Rooms page's tabs (2026-10-22). Read with "UIappeal" and "Messages on screen" below — the three together are how the desk is drawn.
- **The page never moves on its own (operator ruling 2026-10-27, after a click on Charges & payments in the booking file scrolled the work back to the top: "these types of movement shouldn't occur and you'll check that it doesn't happen")**: the page scrolls only when the desk asked to go somewhere — a Done moving to the next section, a chip or to-do going to its card, a change of step. Switching a tab, opening a panel or form, saving, a refresh or a background re-read leaves it exactly where it was. Before shipping a desk change, look for `window.scrollTo`, `scrollIntoView`, `router.push` / `replace` without `{ scroll: false }`, effects keyed on view or tab state, and anything above the reader's place that grows or shrinks; in every drive test that clicks something which should not move the page, assert `window.scrollY` is the same before and after.
- **A form is worked one section at a time (operator ruling 2026-11-26: "the sections below shouldn't open right away it should open as one section is finished and then the other should open … this is so any user knows what they have to do step by step"; "the step by step rule should apply everywhere")**: a form of several parts opens on its first section only; the sections after it show their heading and "after 1 · …" and wait. Each section has a green **Done** once it is complete; Done folds it to one line with **Edit** and opens the next, bringing it into view (the page moving because the desk asked). Edit on an earlier section opens it again and the later ones wait. The act that finishes the form is pressed once the last section is done. Built on every new form from the start (Leaving early, Remove a room, Add a room, Extend the stay); an older form found showing everything at once is put right when touched.
- **Phones and names have one way to be asked (operator ruling 2026-11-05)**: a phone number is always `PhoneField` ([components/ds/phone-field.tsx](new_front_end/src/components/ds/phone-field.tsx)), never a bare input, desk and admin console alike; the parent holds one value, "+975 17882104". A person's name is always one Name beside a `TitleSelect` (`PersonName`), never First name / Last name. A route a person types a number into runs `cleanPhone`.
- **Dates are DD/MM/YYYY wherever the desk types one (operator ruling 2026-10-27: "make all the date formats in the system that way")**: every date box is [components/ds/date-input.tsx](new_front_end/src/components/ds/date-input.tsx) `DateInput` / `DateTimeInput` — typed DD/MM/YYYY (the slashes go in as digits are keyed), the desk's own calendar behind the button with ✓ OK (2026-10-29), `value` ISO and `onChange({target:{value}})` ISO like the native box (only a whole real date, or "" when emptied; a date outside min/max is pulled in on leaving). **Never a bare `<input type="date">`** — it draws in the browser's order (10/27/2026 on a US-set machine). A time of day is `TimeInput` (✓ OK, min/max), **never a bare `<input type="time">`** — the browser's had no way out but a press outside it. Written dates keep the month in letters ("27 Oct 2026", operator's choice the same day); any locale formatting is `"en-GB"`, never the browser's default. A narrow place sizes `.date-input` in CSS (the chart's From / To).
- **A change is made on the step the user is on (operator ruling, restated 2026-10-29: "this procedure should be happening in all stages where the user don't have to go back to a stage to make changes; the backend goes back but the user stays on the current page")**: a change to a booking's dates, rooms, guests or setup after Negotiation opens an editor on the step itself and calls a backend composite that walks the governed steps (a new pass, the papers made again and held for the desk, the hold re-placed, reserved again) and returns the booking to that step — `changeRoomToNewSegment` and its forms, `changeBookingInPlace`. Never ship a change that only sends the booking back a step and leaves the desk to find its way.
- **Plain words on every screen (operator ruling 2026-10-26)**: no tracker code (BE-NN), no "backend", no system words (posting, ledger, companion line, billing model, segment, governed pass, Policy N) in anything the desk shows — a label, a hover, a "?". Say it the way the front desk would; an act that is not possible yet says so and what to do instead (`SeeRow notYet`). "Folio" is the desk's own word and stays.
- **A refusal says the fact first, as the desk would (operator ruling 2026-11-30: "why are the error messages always so confusing and hard to interpret … please make them understandable")**: what is short and by how much, which room, which night, whose booking — then what to do. "Only 3 Deluxe Double rooms are free on all 12 nights (10 Jan to 22 Jan) — 4 are asked", never "no one Deluxe Double is free for all of room 6's stay". No internal names (configuration, resultSet, perNight, segment, Entry, S1–S9, field names, `key=value`, codes) and no ISO dates ("3 Dec"). Keep the error code, change only the words, and check nothing on the desk matches the old text. Swept across the whole system on 2026-11-30, step by step, then the main tabs, then the admin console (about 600 refusals rewritten). The shared pieces:
  - **[lib/plain-words.ts](back_end/src/lib/plain-words.ts)**: `stepWord` / `stepsWord` (S5 → "Arrival"), `dayWord` ("3 Dec"), `dateWord`, `endedWord` ("has lapsed", "was cancelled"), and `notAtStepWords(expected, current)` — "This is done at Arrival — the booking is at Check-in now. If it moved on another screen, the page now shows where it stands". **A wrong-step refusal always carries its `NOT_AT_Sx` blockingCondition**: the desk reads the booking again on it (lib/api/client.ts tests the code, no longer the old "Entry is not at S5" text). Use these in every new message.
  - **`NotFoundError`** names the thing in words (`THING_WORD` in [errors.ts](back_end/src/lib/errors.ts): Entry → "That booking could not be found — it may have been removed, or changed on another screen"); add a word there for a new record type. `OptimisticLockError` says the booking changed on another screen; "version mismatch" refusals now throw it (409, so the desk reads the booking again). `AuthorizationError` from `requireActorLevel` names who may do it ("This needs the FOM or above — ask them").
  - **A request that fails its check** ([validate-body.ts](back_end/src/middleware/validate-body.ts) `issueWords`) names the field and what is wrong ("The reason is empty — type it"), using `FIELD_WORD`, and a schema's own refine or pattern message as written. Never "Invalid request body"; the routes' query checks use the same.
  - Arrival not opening reads `arrivalSkipWords` (W4 worker), used by the pre-arrival route and the walks.
- **Small grey lines are kept only when they say a fact (operator ruling 2026-11-30: "in the pages there small grey words in lot of sections or tabs, remove them if they are not really needed, it confuses the user")**: a grey line on a screen may state a figure, a date, who and when, a state or a count, a waiting card's "after N · …", or a loading line. A line explaining what a section, field or button is for, how a rule works, what happens behind the scenes, or repeating what is already on screen is removed (rarely, behind a "?"). Swept on every step, the main tabs and the admin console the same day; write new screens this way.
- **Messages on screen, explanations behind a "?" — the operator's production rule (2026-10-12; trialled on Negotiation, see "Explanations on request" in [desk-booking-file-and-main-pages.md](docs/claude-notes/desk-booking-file-and-main-pages.md)).** Grey explanatory prose is not left on a screen: what a section, button or field is FOR goes behind a small **?** (`Help`), and only messages stay visible — refusals, shortfalls, states the operator must act on, and the figures themselves. Buttons look like buttons (the `act` style), not like boxes or sentences. Approved and applied everywhere on 2026-10-20 (see "Explanations behind a "?" everywhere" under The redesigned desk); write new explanations for the "?" from the start. A fact or a state on a card goes on its `status` line, never in `meta`.
- **A pop-up that asks a question has an X at its top right (operator, 2026-11-03: "or else the user wouldn't know how to close without choosing the two options")**: `DsDialog closeX` (`Dialog onClose` in [records.tsx](new_front_end/src/design-system/components/records.tsx)), with Escape doing the same. On the park question when leaving a booking and on a return stay's two choices so far. Closing decides nothing.
- **Talking to the operator — the same on every computer.** These lived in one machine's memory only; the hosting computer's Claude reads this file, so they are here too.
  - **Explain plainly** (operator, 2026-06-03, 2026-09-25, 2026-10-01: "explain in a simple way but not leaving out the important part"): the thing itself in one sentence, then why, then what it means for them. Short sentences, every load-bearing fact kept, their words (Inquiry, Negotiation, the house), not stage codes or class names.
  - **A question gets an answer, not a change.** "Just tell me", "don't code yet", "don't edit the codes yet", "tell me how you're going to do it before applying it", "explain this": answer and stop. Build only when asked to.
  - **When an ask is unclear, ask before building** (operator, 2026-09-07: "if the questions are unclear, always ask me first"): an issue written loosely, a word that can mean two things, two rulings that contradict.
  - Under Nu 1 it is "chhertum" (or "Nu 0.01"), never "paisa".
  - A demo or explainer page is a plain HTML file under `docs/`, opened in the browser.
- **Money always shows two decimals (operator, 2026-07-16 and 2026-07-28: "if the value is 1963.54, keep it as that … 1964 should be shown as 1964.00")**: every money figure on a screen, a paper or an email has two decimals (Nu 1,964.00), and is rounded only below the chhertum (1,963.544 → 1,963.54), never to the whole Nu.
- **Every change is well audited** (the operator's words on almost every change since 2026-10-06): an act that changes a booking, money or a setting writes a trace with what changed (before → after), who, when, and the reason when one was given; History reads it in plain words (`services/domain/history-facts-service.ts`); an admin edit snapshots the row first (`captureSnapshotTx`). A change the desk cannot explain afterwards is not finished.
- **"Do it for all stages" is the default** (the operator, many times: "do it for all stages", "for all the papers", "everywhere"): a behaviour added or fixed on one step, paper or page goes to every other place where the same act appears, and the report names the places changed and the places checked and left.
- **Design for big bookings** (operator, 2026-10-26: "sometimes the booking can have more than 20 rooms … the user can't always scroll down, that would be UX flaw"): a booking can have 20 rooms or more, and a trip several stays. Anything shown per room or per stay stays compact — tiles, one row a room, a count — never a card per room.
- **Nobody refreshes a page to see what changed (operator ruling 2026-12-01: "users shouldn't have to refresh the page to see the updated data, it should be done without having to")**: what another person, screen, phone or the system changes shows by itself. The open booking follows its stamp (`useLiveBooking` → `GET /api/entries/:id/stamp`, every 8 s while in view: the newest History line of the booking and its trip and each stay's version) and reads again every read keyed by the booking or a stay of its trip; the main lists read themselves every 30 s, the bell's asks every 8 s, the approvals every 20 s. A new read keyed by a booking puts that booking's id in its query key, so the stamp reaches it. Reading again never moves the page or clears a typed field. Found when the front desk's Check-in page still said "waiting" after the GM approved from a phone.
- **Work typed and not saved survives** (operator, 2026-11-26: "if user goes back or changes the window … retain the memory of the state"): leaving the page, changing a tab or reloading brings back what was typed until it is saved or started again (a draft keyed by booking in browser storage, wrapped in try/catch), and tabs keep their panels drawn.
- **Commit when the work is ready — don't wait to be asked (operator ruling 2026-08-22; supersedes the old "no commits without being asked").** Claude commits on its own judgement whenever a unit of work is complete and verified — typecheck clean, and verified live (API / Puppeteer) where the change can be exercised — typically at the end of a feature, fix or doc pass, never mid-edit or with known-broken state. Still **never push, force-push, rebase or amend** unless explicitly asked, and keep the split below (backend / frontend / docs as separate commits). Say in the report what was committed.
- **Before every push of this branch or of the POS repo, the newest till app goes in `pos_updates/` (operator ruling 2026-12-05)**: `cd back_end && npx tsx scripts/copy-pos-update.ts` copies the POS release build (`D:\Legphel_pos_revamped\build\app\outputs\flutter-apk\app-release.apk`) to `pos_updates/app-release.apk` with a `VERSION.txt`, and leaves nothing else there. It refuses a build that is not the version the POS's `pubspec.yaml` names (build again first), or older than what is there. Commit the folder on its own ("POS update: 3.5.4"), then push. The file is what Admin › Outlets and tills › Till app publishes. Never a debug build.
- **Commit `back_end/` and `front_end/` separately — but commit both.** When a change spans the two, land the backend commit *and* the frontend commit that consumes it; don't leave the UI side uncommitted just because the endpoint is done. Keep them as **two commits**, never one mixed commit. The original reason (the backend was shared with a second developer's frontend) is gone, but the split still earns its keep: **16 commits are still waiting to be ported between branches**, and a backend fix tangled with desk markup cannot be cherry-picked across the divergence. Order backend first — the frontend commit is meaningless without the endpoint it calls. A doc-only or CLAUDE.md change is its own third commit.
- **Keep this file short — the stories go to `docs/claude-notes/`.** On 2026-12-01 this file had grown to 1.4 MB: it was sent with every request, saved again at every compaction, and the main session's file passed 2 GB and would no longer open. It now holds rules, conventions and pointers. When a feature is done:
  - add its story (what was asked, what was built, how it was verified) to its area's file in `docs/claude-notes/`, under the right part, with a line in that file's contents — or start a new file and add it to the **Feature notes** table;
  - add to this file only what every session must know without opening the notes: a new standing rule (in **Working conventions** or **Rules from the feature notes**), a new mirror, a changed convention, a new doc, script or route group a session would look for;
  - keep this file under about 150 KB.
- **Update this file** whenever you:
  - Add a new admin service or route group
  - Add a new `registry.*` policy with a runtime consumer
  - Change a Prisma model that affects more than one service
  - Add a new `npm run` script that the user might rely on
  - Discover a spec deviation worth recording
  - Change a runtime convention (e.g., a new helper that replaces an old pattern)
  - Add a new top-level directory or move important code (update the **Repo map** table)
  - Add or significantly change a doc under `docs/` (update the **Documents** table)
  - Add a new admin domain or service (keep **Admin console — the rules** honest)

If the change is single-file and contained (e.g., bugfix in one route handler), no CLAUDE.md update is required.

When updating: edit the relevant section in place rather than appending — keep the file scannable. If a section grows past ~15 rows, split it into sub-sections rather than letting it bloat.

