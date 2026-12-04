# Restaurant till (POS) → PMS — design (2026-12-04)

**Status: BUILT on 2026-12-04** (backend, desk and till). The as-built story, with how it was verified,
is [docs/claude-notes/pos.md](claude-notes/pos.md). Where the build settled what this design left open:

- **Every closed bill goes to the PMS**, beside the old server (the operator: "it should also post to the
  pms database as well, we will side by side test it using real data").
- **Each outlet's menu and its photos are kept in the PMS** (asked the same day): `menu_categories`,
  `menu_subcategories`, `menu_items`, `menu_images`; a till sends its outlet's menu.
- **Voids are confirmed at the desk** (Take it off), as recommended.
- **401/403 is "try later"** on the till, as recommended.
- The till routes live at `/api/pos/till/*` (the desk's at `/api/pos/*`); the room list gives each room the
  guests' names and the name for the bill.
- **Still open**: the old server's PATCH (finding 1) and the Kharpandi canteen's menu on the old server.

The till is the Flutter app at `D:\Legphel_pos_revamped` (rewritten 4 Dec 2026). This file is the
PMS side of the contract plus the POS changes that go with it. Neither the SIGs nor ACIG mention a
POS or outlets, so everything here comes from the operator's brief of 2026-12-04, not from a spec.

---

## 0. Findings from reading both sides

1. **The old server has no PATCH route for a bill summary.** The local `intern.js` (the server on
   port 3800 that the POS uploads to) and `production.js` (port 4050) both have only POST, PUT and
   DELETE on `/api/fnb_bill_summary_legphel_eats`. The old POS (v2.6.4) also sent PATCH, and only
   logged the failure. If the live server matches the local copy:
   - Express answers **404** to the new POS's PATCH when a credit bill is paid later.
   - `LegacySink` reads a 404 on `bill.paid` as "the bill isn't there yet" and returns `TryLater`.
     `TryLater` uses up no retry and **stops the whole run** (`sync_worker.dart`, `break`). So the
     first credit bill paid later would block every bill after it from uploading to the old server,
     with no end.
   - Switching to the existing PUT route with the 4-field body would be worse. That PUT sets
     **every** column from the body, so the other 18 would be blanked.
   - The live server may be newer than the local copy. That needs checking before anything is sent
     there (see the questions at the end).
2. **The PMS has 5 in-house stays today** on the hotel's server (all at Stay, bill live). That's
   the population the in-house lookup will search.
3. **The night audit runs at 08:00 Bhutan time** (`nightAudit.scheduleTime`, hotel time zone).
   Once a day's audit has run, a charge can no longer be dated that day (Policy 61). So a bill rung
   up at 23:30 only meets a closed day if the tablet stays offline past 08:00 the next morning.
4. **Prisma 6.19 supports a second Postgres schema without a preview flag.** The cost: once
   `schemas = ["public", "pos"]` is set, every model and enum must name its schema. That means
   about 180 one-line `@@schema("public")` additions to `schema.prisma`. They change no SQL, and
   I will prove it with `prisma migrate diff` before committing. The hotel database user is
   `postgres`, which can create a schema.
5. **Mobile-data fallback and a PMS on the hotel network don't mix (found 2026-12-04).** When the
   till can't reach its server over Wi-Fi, `NetworkBridge.kt` binds the whole app to mobile data
   (printer sockets excepted). The PMS sits at a private address on the hotel network
   (192.168.0.101), which mobile data can't reach. So `PmsSink` must open its connections on the
   Wi-Fi network, the way printer sockets already do, unless the PMS also gets a public address.
   The till used to stay on mobile data until the app restarted, even after the Wi-Fi's internet
   came back. **Fixed in POS 3.0.1 (2026-12-04)**: while on mobile data it also asks the server
   over the Wi-Fi alone (`probeOverWifi`), and goes back once the Wi-Fi answers on two checks in a
   row.
6. **The POS's signing key is already kept out of git.** `android/.gitignore` excludes
   `key.properties` and `**/*.jks`. I would add `android/keystore/` to it explicitly as well.

---

## 1. The principle

- **The till delivers, the PMS posts.** A till's only job is to get each bill event to the PMS
  exactly once. Once a bill is stored the PMS answers 200, whether or not it could be posted to a
  folio yet. Anything the PMS can't post goes to the desk to deal with; it is not refused back to
  the tablet. A tablet never sits on an event because a guest's credit limit was reached.
- **Every closed bill goes to the PMS, not just room charges.** Your goal 1 is the PMS holding
  bills, lines and payments. Today the POS only queues PMS events for ROOM bills, so this is a POS
  change (§7).
- **One tax rule.** A room charge is posted through the existing `postCharge`, so its service charge
  and GST lines are made by `chargeTaxFigures`, exactly like a desk charge. The till's own figures
  are only compared, never posted.
- **Never delete.** A voided bill stays in `pos.bills` as VOIDED. A voided room charge is taken off
  the folio by a correction (SC and GST follow it) and never deleted.

---

## 2. Prisma models — new `pos` schema

Money is `Decimal(15,2)`, converted from the till's integer chhetrum by exact division by 100. The
ids made on the tablet (`FNB-20261204-0007`, `…-L03`, `…-E02`) are stored as they are; the PMS never
mints a bill id. Outlets and tills get PMS readable ids (`OUT-…`, `TILL-…`; two new entries in
`READABLE_ID_DEFAULT_PREFIXES`, editable like the rest).

```prisma
/// A place that sells: the restaurant, the bar. Its room charges post as `lineType`.
model PosOutlet {
  id        String        @id            // OUT-20261205-0001
  code      String        @unique        // RESTAURANT — short, never changes
  name      String                       // "Restaurant" — the first words of its folio lines
  lineType  FolioLineType @default(F_AND_B)
  isActive  Boolean       @default(true)
  createdAt DateTime      @default(now())
  createdBy String
  updatedAt DateTime      @updatedAt
  tills PosTill[]
  bills PosBill[]
  @@schema("pos")
  @@map("outlets")
}

/// One tablet. Its key is the only credential it has; it reaches /api/pos/* and nothing else.
model PosTill {
  id               String    @id          // TILL-20261205-0001
  outletId         String
  name             String                 // "Restaurant tablet 1"
  billPrefix       String    @unique      // FNB — 2–4 letters; never one of the PMS's own prefixes
  keyHash          String?   @unique      // SHA-256 of the till's key; null until paired
  pairingCodeHash  String?                // one-time code shown on the admin screen
  pairingExpiresAt DateTime?
  pairedAt         DateTime?
  revokedAt        DateTime?
  revokedBy        String?
  lastSeenAt       DateTime?
  appVersion       String?
  createdAt        DateTime  @default(now())
  createdBy        String
  outlet PosOutlet @relation(fields: [outletId], references: [id])
  bills  PosBill[]
  @@schema("pos")
  @@map("tills")
}

/// A closed bill as the till last told it. Open (held) bills never leave the till.
model PosBill {
  id                String    @id        // FNB-20261204-0007, the till's own number
  tillId            String
  outletId          String
  status            String               // SETTLED · VOIDED (forward only)
  serviceType       String               // Dine In · Takeaway · Delivery · Room Service
  tableNo           String?
  roomNo            String?
  reservationRef    String?              // what the till's room check returned (the entryId)
  customerName      String?
  customerPhone     String?
  servedBy          String               // the till's own user name, not a PMS staff id
  gross             Decimal   @db.Decimal(15, 2)
  discount          Decimal   @db.Decimal(15, 2)
  net               Decimal   @db.Decimal(15, 2)
  serviceCharge     Decimal   @db.Decimal(15, 2)
  gst               Decimal   @db.Decimal(15, 2)
  total             Decimal   @db.Decimal(15, 2)
  discountPercentBp Int       @default(0)
  discountFixed     Decimal   @default(0) @db.Decimal(15, 2)
  serviceChargeBp   Int                  // the rates actually charged (0 = switched off)
  gstBp             Int
  paymentMode       String               // CASH SCAN CARD COMPLIMENTARY CREDIT ROOM — as it stands now
  paymentStatus     String               // PAID · CREDIT · COMPLIMENTARY
  amountSettled     Decimal   @db.Decimal(15, 2)
  amountDue         Decimal   @db.Decimal(15, 2)
  openedAt          DateTime
  settledAt         DateTime
  paidAt            DateTime?
  voidedAt          DateTime?
  voidReason        String?
  billDay           DateTime  @db.Date   // the hotel day it was closed — for reports
  lastEventId       String
  receivedAt        DateTime  @default(now())
  updatedAt         DateTime  @updatedAt
  till       PosTill         @relation(fields: [tillId], references: [id])
  outlet     PosOutlet       @relation(fields: [outletId], references: [id])
  lines      PosBillLine[]
  payments   PosPayment[]
  events     PosBillEvent[]
  roomCharge PosRoomCharge?
  folioLine  FolioLine?                  // the charge it posted, if any (see FolioLine.posBillId)
  @@index([billDay])
  @@index([tillId, billDay])
  @@index([roomNo])
  @@schema("pos")
  @@map("bills")
}

model PosBillLine {
  id          String  @id                // FNB-20261204-0007-L03
  billId      String
  position    Int
  menuItemId  String
  name        String
  category    String?
  destination String?
  unitPrice   Decimal @db.Decimal(15, 2)
  quantity    Int
  amount      Decimal @db.Decimal(15, 2)
  bill PosBill @relation(fields: [billId], references: [id])
  @@schema("pos")
  @@map("bill_lines")
}

/// Money (or its stand-in) that closed a bill: one row per event that took it.
/// CREDIT makes no row (nothing received); its later payment does. ROOM makes one: the bill
/// moved to the guest's folio.
model PosPayment {
  id      String   @id                  // the event that took it: FNB-…-E01
  billId  String
  mode    String                        // CASH SCAN CARD COMPLIMENTARY ROOM
  amount  Decimal  @db.Decimal(15, 2)
  at      DateTime
  bill PosBill @relation(fields: [billId], references: [id])
  @@schema("pos")
  @@map("payments")
}

/// Every upload, exactly as it arrived, with what the PMS answered. The id is the idempotency
/// key: the same event again gets the same answer back and changes nothing.
model PosBillEvent {
  id         String   @id               // FNB-20261204-0007-E02
  billId     String
  tillId     String
  type       String                     // bill.settled · bill.paid · bill.voided
  occurredAt DateTime
  payload    Json                       // the BillEvent v1 snapshot, untouched
  outcome    Json                       // the answer given, replayed on a retry
  receivedAt DateTime @default(now())
  bill PosBill @relation(fields: [billId], references: [id])
  @@index([billId])
  @@schema("pos")
  @@map("bill_events")
}

/// The chit: a bill charged to a room, and where it stands on the guest's folio.
model PosRoomCharge {
  billId           String    @id
  roomNumber       String
  roomId           String?              // public.rooms
  entryId          String?              // the stay it posted, or will post, to
  folioId          String?
  state            String               // WAITING · POSTED · REFUSED · WITHDRAWN
  waitingReason    String?              // NO_STAY · NOT_THIS_STAY · BILL_NOT_LIVE · CREDIT_LIMIT · FIGURES_DIFFER · NOT_TRIED
  waitingWords     String?              // the same in the desk's words
  postedAt         DateTime?
  postedBy         String?              // TILL-… when posted straight away, else the staff id
  decidedAt        DateTime?
  decidedBy        String?
  decisionNote     String?
  voidedAtTill     DateTime?            // the till deleted the bill after it was posted
  correctionLineId String?              // the correction that took it off the folio
  bill PosBill @relation(fields: [billId], references: [id])
  @@index([state])
  @@index([entryId])
  @@schema("pos")
  @@map("room_charges")
}
```

**One new column on `FolioLine`** (public schema):

```prisma
  /// The till bill this charge came from. Set only on the charge line itself (its SC and GST
  /// lines and any correction point to the charge as they always have). UNIQUE: one bill can
  /// never put two charges on any folio, whatever the code above it does.
  posBillId String? @unique
  posBill   PosBill? @relation(fields: [posBillId], references: [id])
```

No outlet column on `FolioLine`. The outlet is reached through `posBillId → bill → outletId`, and the
desk's own charges keep naming their outlet in the description as they do now. Revenue by outlet is
a report over `pos.bills` (every bill, not only room charges), which is the better source anyway.

The migration creates schema `pos`, the 7 tables and the one column. Nothing else changes in
`public`. I will run `prisma migrate diff` to confirm that before committing.

---

## 3. How a till proves who it is

- **Admin › Tills (L4)** creates a till: its outlet, its name, its bill prefix. The prefix is
  refused when another till has it, or when it is one of the PMS's own prefixes (`INQ`, `ENT`,
  `FOL`, `PMT`, …). The id-prefix page checks the other way round too.
- The admin screen shows a **one-time pairing code** (8 characters, good for 15 minutes). On the
  tablet: Settings › PMS → type the PMS address and the code. `POST /api/pos/pair` swaps the code
  for a long random key (32 bytes). The PMS keeps only its SHA-256 hash; the key never appears on
  any screen.
- Every till request carries `Authorization: Till <key>`. A separate middleware,
  `authenticateTill`, is mounted for `/api/pos/*` **before** the staff middleware, the same way
  `identityCaptureRouter` is. It sets `req.till` and stamps `lastSeenAt` and `appVersion`.
- **A till is not a staff actor.** I am deliberately **not** ranking `SYSTEM` in
  `requireActorLevel`. A till key can't reach any desk route, even by mistake, and no staff
  session can reach the till routes. Traces name the till (`actorId: TILL-…`, `actorLevel:
  SYSTEM`) and the till's user ("served by admin").
- **Revoke** (L4) clears the key; the tablet's next call gets 401. Re-pairing issues a new key.
- The key travels in a header, so the PMS address should be the hotel's **https** address (it
  already needs https for phone notifications). Over plain http on the hotel Wi-Fi, anyone
  watching the network could copy the key.

---

## 4. Endpoints

### For tills (till key)

| Route | What it does |
|---|---|
| `POST /api/pos/pair` | `{code, deviceName, appVersion}` → `{tillId, key, outlet, billPrefix}`. The code works once and only within its 15 minutes; 5 wrong codes lock pairing for 15 minutes. No key needed. |
| `GET /api/pos/ping` | `{till, outlet, hotelToday, serverTime}`. This is `PmsSink.isReachable()`, and it lets the till show "connected to the PMS as Restaurant tablet 1". |
| `GET /api/pos/in-house?room=204` | Who is staying in room 204 now (below). |
| `POST /api/pos/bill-events` | One bill event (below). |
| `GET /api/pos/bills/:id` | Where a bill stands in the PMS: stored, and for a room charge posted / waiting at the desk / refused. The till's Order History can show it. Own till's bills only. |

**The in-house lookup.** It replaces `check_room_registration_for_legphel_pos`.

```json
GET /api/pos/in-house?room=204
200 { "room": { "number": "204", "id": "…" },
      "stays": [ { "entryId": "ENT-20261201-0003", "folioId": "FOL-20261201-0003",
                   "guestName": "Mr Karma Dorji", "step": "Stay", "checkOut": "2026-12-06",
                   "canCharge": true, "note": null } ] }
```

- A stay is listed when it meets all of these:
  - its status is ACTIVE;
  - it is at Stay or Check-out;
  - its bill is LIVE;
  - room 204 is one of its rooms in use today (`roomIdsInUse` from `lib/rooms-in-use.ts`, the
    same rule as the desk's lists).
- The list can hold two stays, for example yesterday's guest still at Check-out while the next
  guest is already in. The till then asks staff to pick by name. With no stays it answers
  `200, stays: []` and "Nobody is staying in room 204"; an unknown room number answers 404.
- `canCharge: false` comes with a note when a charge would wait at the desk anyway, for example
  "The guest's credit limit is reached — the desk will need to accept it". Staff can still charge
  the room, and the bill then waits at the desk.

**Bill events.** The till sends its stored BillEvent v1 snapshot unchanged, inside a small wrapper:

```json
{ "event": { "v": 1, "eventId": "FNB-20261204-0007-E01", "type": "bill.settled",
             "occurredAt": "2026-12-04T13:05:22.123", "bill": { …orderToJson… } },
  "tz": "+06:00", "sentAt": "2026-12-04T07:06:01.000Z", "appVersion": "3.1.2" }
```

- The snapshot's times carry no offset (local ISO). The PMS reads them in the `tz` given and
  records how far the tablet's clock is from the server's, so a till with a wrong clock shows up.
- **Checks (each failure → 422, the till's Rejected):**
  - `v` is 1;
  - the bill id starts with this till's prefix;
  - the event and line ids are children of the bill id;
  - amounts are whole, non-negative chhetrum;
  - the lines add up to the gross, gross − discount = net, and net + SC + GST = total;
  - the type is known.
- **The same event id again** → 200 with the stored answer and `duplicate: true`. If the same id
  arrives with a different body → 409 (Rejected): something is wrong on the tablet.
- **Any event creates the bill if it's missing.** Every event carries the whole bill, so a
  `bill.paid` never depends on its `bill.settled` having arrived first. Status only moves forward.
- In one transaction: the event, the bill and its lines, and the payment row. For a ROOM bill it
  also makes the chit, then tries to post it (§5).
- Answer: `200 { eventId, billId, stored: true, duplicate, roomCharge: { state, reason?, folioLineId? } }`.

### For the desk (staff session)

| Route | Who | What |
|---|---|---|
| `GET /api/entries/:id/pos-charges` | L1 | The booking's chits: waiting (with the reason), posted (bill no., line id, time), voided at the till and waiting to come off. Feeds the "Chits waiting" card. |
| `GET /api/pos/room-charges?state=WAITING` | L1 | Hotel-wide, mostly chits that found no stay (the guest had left, or the wrong room was charged). For the Billing page. |
| `GET /api/pos/bills/:id` | L1 | The whole bill, dish by dish, for when the folio line's short description isn't enough. |
| `POST /api/pos/room-charges/:billId/post` | L1; FOM for a credit-limit bypass | Post a waiting chit, optionally to another stay or room (`{entryId?, roomNumber?}`). Goes through `postCharge` with the person's own authority. |
| `POST /api/pos/room-charges/:billId/refuse` | FOM | `{reason}`. The guest says it isn't theirs, or the room was wrong. Nothing is posted; the bill stays an unpaid room charge for the restaurant to collect, and it shows on the Billing page's list. |
| `POST /api/pos/room-charges/:billId/take-off` | L1 while the bill is live; settled → the existing FOM correction ask | Accept the till's void: a correction to 0 (§6). |

### For the admin (L4)

`/api/admin/pos/outlets` (list, create, rename, switch off) and `/api/admin/pos/tills` (list with
last seen and app version, create, pairing code, revoke). Every write is audited in the same
transaction (`writeAdminAuditEvent`), with a snapshot first (`captureSnapshotTx`; the two tables
are added to `TRACKED_ENTITY_TYPES`). ACIG has no section for this; it is your request, so I will
mark it that way in the notes.

---

## 5. How a room-charged bill becomes folio lines

**Posted straight away when every check passes; otherwise it waits on the Chits waiting card.**
That keeps your goal (nobody re-types anything), and only the exceptions need a person.

The checks, in order. The first one that fails decides why the chit waits:

| # | Check | If it fails |
|---|---|---|
| 1 | The stay the till checked (`reservationRef` = entryId) is ACTIVE, at Stay or Check-out, with a LIVE bill. If the till sent no entryId, the room's one in-house stay. | `NO_STAY` / `BILL_NOT_LIVE` — e.g. the guest settled at Check-out before the bill arrived. The FOM places it as a post-stay charge. |
| 2 | The room number is one of that stay's rooms (any room the booking ever held, the same as `postCharge`) | It still posts to the stay, against the booking as a whole. The note says the room didn't match. |
| 3 | The PMS's figures equal the till's: `chargeTaxFigures(net, PMS rates)`, with SC and GST switched off where the bill had them off (`serviceChargeBp`/`gstBp` = 0, passed as `internal.taxes`) | `FIGURES_DIFFER` — "The till says Nu 681.45, the PMS makes it Nu 681.46". **Never posted at a different figure from the one the guest signed.** |
| 4 | Policy 45, the credit-limit gate, passes | `CREDIT_LIMIT` — the FOM accepts it with the bypass they already have. |
| 5 | The day isn't closed by the night audit | It isn't held up: it posts dated the hotel's today, and the description keeps when it was eaten ("eaten 4 Dec at 23:30"). That is what Policy 61's own message tells the desk to do. |

- **The line.** `postCharge(lineType = outlet.lineType, amount = bill.net, chargeDate = the hotel
  day the bill was closed, roomId = the room if it is the stay's)`.
- **The description** follows the desk's own pattern:
  `Restaurant · EMA DATSHI ×2, FRESH LIME SODA ×1 · bill FNB-20261204-0007 · at 13:05 · served by admin`,
  with "· Nu 50.00 off" when the bill had a discount. A long list of dishes is cut to "+ 6 more";
  the whole bill is a click away.
- **Who pays** comes from the folio's own map (`resolveBillingModelForNewLine`), as for any F&B
  line. On a "package to the agent, extras to the guest" booking it goes to the guest.
- **One transaction.** The chit becomes POSTED and the line gets `posBillId` inside `postCharge`'s
  own transaction (through `internal.onPostedTx`, plus `posBillId` written when the line is made).
  The two can never disagree. A second try for the same bill fails on the unique index and changes
  nothing.
- If the server stops between storing the bill and posting it, the chit is WAITING / `NOT_TRIED`.
  A repeat of the event, or the desk's Post, tries again; the unique index keeps that safe.
- **History** says it in plain words: "The restaurant till charged Nu 681.45 to room 204 (bill
  FNB-20261204-0007, served by admin)". Waiting, refused and taken-off chits get their own lines.
- **Money audit.** `audit-money.ts` gets a check that tests the fact itself. Every POSTED chit's
  charge equals the bill's net, its SC and GST lines equal the bill's own, and no bill reaches a
  folio twice. I'll show it firing on a deliberately broken copy.
- **Optional setting**: `pos.roomCharges.postDirect` (default on). Switching it off makes the desk
  accept every chit, which may suit the first weeks.

**The desk.** The Chits waiting card (`ChitsWaitingCard` in `s7-folio.tsx`, now a placeholder)
becomes real on Stay and Check-out. It lists the waiting chits with their reason in red and a
green **Post**, plus **Refuse** (FOM), plus voids waiting to come off. Posted chits are already
lines on the folio. The Billing page gets "Till bills with no stay". A booking moving to settlement
with a chit still waiting gets a line on the Check-out step's list ("1 restaurant bill waiting —
Nu 681.45"), so no bill is left behind.

---

## 6. Voids

| When the till voids a room-charged bill… | What happens |
|---|---|
| …before it was posted (chit WAITING) | The chit becomes WITHDRAWN. Nothing was posted, so there is nothing to undo. |
| …after it was posted, and the bill is still live | The chit is marked "voided at the till" and waits on the card. The desk presses **Take it off**, which is `correctCharge(correctToAmount: 0)`: the charge's SC and GST come off with it. The reason reads "bill FNB-… voided at the till by admin: <reason>". It is an L1 act, the same as a desk correction on a live bill. |
| …after the bill was settled | The same button opens the existing ask to the FOM (`ChargeCorrectionRequest`), because a settled bill is corrected only by the FOM. |

**Why a person, and not an automatic correction?** A void takes money off a guest's bill, and the
till's user is not the desk. A bill charged to the room, paid in cash to the waiter and then voided
at the till, would otherwise disappear by itself. "Authority follows what moved" (CLAUDE.md): a till
must not be a cheaper door than the desk. If you'd rather voids come off automatically while the
bill is live, that is one switch. It is your call.

Non-room bills: the bill becomes VOIDED, and its payment row stays (the money was taken). Reports
leave voided bills out, the same as the till's own Order History.

---

## 7. What changes on the POS (after approval)

1. **`PmsSink`** replaces `PendingPmsSink`. It POSTs the wrapper above to `/api/pos/bill-events`,
   and `isReachable()` is `GET /api/pos/ping`. Replies:
   - 2xx (duplicate included) → `Delivered`
   - network error, 5xx, 408 or 429 → `TryLater`
   - any other 4xx → `Rejected`
   - **except** 401/403, which I'd map to `TryLater` with "This till is no longer paired with the
     PMS — pair it again in Settings". A revoked key isn't the event's fault; under Rejected,
     every event would burn its five tries and be set aside. This differs from the rule you
     gave, so please confirm.
2. **Every closed bill is queued for the PMS** when PMS is switched on, not only ROOM bills
   (`OrderRepository._enqueue`). `pmsRoomChargeMessage` is no longer needed: the PMS builds the
   folio line itself from the snapshot.
3. **Settings › PMS**: the address, the pairing code, the switch, and once paired the till's name,
   its outlet and "last delivered".
4. **`CartCubit.setRoom`**: with PMS on, it asks `/api/pos/in-house`. One stay → it is set
   (`reservationRef` = entryId) and the message names the guest. Two → staff pick. None → the
   same "Room Reservation Error" as now. With PMS off, nothing changes (the legacy check).
5. The `LegacySink` fix for finding 0.1, once you've told me what the live server does (see the
   questions).
6. `flutter analyze` and `flutter test` after each change, plus new tests: the sink's reply
   mapping, the in-house picker, and the PMS queue for every bill. Installs only through
   `tools\install_update.ps1`, on the emulator first.

---

## 8. The old `beta_legphel` data

- The PMS **does not read or write** `beta_legphel`. Until you say switch, every new bill goes to
  both: the old server (for its web reports, `fnbDashboard.js`) and the PMS. After the switch the
  till stops queuing for the old server (blank server address → no legacy events; that's already
  how `_enqueue` works). The web reports then stop receiving new bills unless they are moved onto
  `pos.bills`.
- **Bills from before the switch stay where they are.** The PMS starts from the first bill
  delivered after the till is paired. If you want the history in one place, a later read-only
  importer (`scripts/import-data/import-legacy-fnb.ts`, from a dump you hand me, never from the
  live server) can load it into `pos.bills`. It would be marked as legacy, keep its old numbers
  (`20261204130522-BR-1005`), and **never post to a folio**: those room bills were settled their
  own way at the time.
- The two emulator test bills on `beta_legphel` don't reach the PMS (PMS posting is off on the
  emulator). Deleting them is your decision.

---

## 9. Order of work (once approved)

1. **Backend**:
   - migration (schema `pos`, 7 tables, `FolioLine.posBillId`), with the `@@schema` additions
     shown to change nothing else;
   - till auth and pairing;
   - the in-house lookup;
   - bill events and posting;
   - the desk routes;
   - the admin routes;
   - the audit-money check.
   Verified over HTTP with a test till against a `TEST-` in-house booking (`seed-in-house-test-booking.ts`).
2. **Desk**: Chits waiting card, Billing list, Check-out line, Admin › Tills.
3. **Docs**: this file becomes the as-built reference (`docs/claude-notes/pos.md` plus a pointer in
   CLAUDE.md).
4. **POS** (separate repository once `git init` is agreed): §7, tested on the emulator against the
   development PMS.

Backend, desk and docs are separate commits on `UI-experiment5`, as usual. Nothing goes to the
hotel's server until it is merged there the usual way.
