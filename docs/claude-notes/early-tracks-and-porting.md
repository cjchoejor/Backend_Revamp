# Early tracks (June–August 2026) and porting the user's branch

Moved out of CLAUDE.md on 2026-12-01, word for word, so CLAUDE.md stays short enough to load. The standing rules these entries set are in CLAUDE.md (**Rules from the feature notes** and **Working conventions**); this file is the history — what was asked, what was built, how it was verified. Line references in the comments are to CLAUDE.md as it stood that day.

When you change this area, add the new entry **here**, under the right part, and a line to the contents below — not to CLAUDE.md.

## Contents

- Porting the user's own backend work into this branch — all 8 closed (2026-10-26)
- Status as of 2026-10-26: all eight themes closed.
- The remaining collision: recordKeyReturn
- How the two were joined (2026-10-26)
- Migrations already replayed here
- Resolved along the way
- Policy registry runtime wiring (the biggest track)
- Unwired policy inventory (audit 2026-06-27)
- Child policy + capacity validation (2026-06-25)
- Hotel-wide inventory ceiling (2026-08-10).
- RoomType capacity columns (2026-06-26)
- Entry guest-composition columns (2026-06-25)
- Config-key ownership registry cleanup (2026-06-27)
- Group billing wiring (2026-07-09) — Entry.groupBillingMode is now load-bearing
- HandoffChecklistContent typed shape
- Multi-room selection at S1 + per-night persistence (2026-07-13)
- Multi-room bug hunt (2026-07-13) — log moved to docs
- Group-billing wiring — status (updated 2026-07-13)
- Mode registry (ACIG §2.1A.7)
- Load-bearing as of 2026-07-14
- Timer / worker config coverage
- Policy 26 is date-aware — committed hold no longer reads the room's "now" flag (2026-07-29)
- Because both sides now call the same helper, search and hold cannot drift apart again
- Guest acceptance on every governed communication + generate-vs-send gates (2026-07-28)
- Evidence, never a gate — with one exception (operator ruling 2026-07-31)
- Performance — tab navigation speed

---

<!-- CLAUDE.md lines 49–94, moved here word for word on 2026-12-01 -->

## Porting the user's own backend work into this branch — all 8 closed (2026-10-26)

The user's 16 commits on `integration-prod-frontend` were not in this branch and are being brought across **without breaking his code**. A straight merge was never viable: 119 backend files were edited independently on both sides, so each theme is ported deliberately and verified before the next.

**Status as of 2026-10-26: all eight themes closed.** The S3 billing-model recommendation that rode on the same commit as the key loss is still separate (below).

| Theme | Status |
|---|---|
| **RatePackage + multiple contact numbers** — rates move off the party onto named packages | ✅ ported (`a00b1c7` backend, `047e7dd` + `3ebb8f0` UI) |
| **HouseTariff** — extra bed / meals / meal plans for bookings with no package | ✅ ported (`f4542a7` backend, `027d466` page) |
| **Deficiency reporting moves to operations** — L1 reports, L2+ verifies, spaces included | ✅ ported (`7e6bce3` backend, `c0c0b9c` UI) |
| **Dropped `Room.capacity`** | ✅ ported (`e099643` backend, `1f9d5f4` UI) |
| **Availability 500 fix** (stale `contactNumber` select) | ✅ **not applicable** — the bug was self-inflicted on the other branch by its own `contactNumbers` rename. Fixed here as part of the RatePackage port, where the same rename happens. |
| **Confirmed holds never expire; a hold blocks every room it holds** | ✅ **already fixed here**, differently: `roomsClaimedByReservedEntry` in [entry-inventory-claim.ts](../../back_end/src/lib/entry-inventory-claim.ts) falls back to the hold's rooms with NO expiry check, so a confirmed booking stays blocked regardless of TTL. The flat `expiresAt > now` in the availability hold query is therefore redundant, not dangerous. Do not port `07a2c98`. |
| **S3→S2 backflow retires the accepted quotation** | ⏸ **deferred by the operator** — logged in [docs/bug.md](../../docs/bug.md). Real in code (`s3-reentry-state-machine.ts` never touches quotations) but defused here, because `resolveOperativeQuotation` is segment-scoped so a stale accepted quote from a sealed segment is invisible to every gate. 0 affected bookings on `legphel_pms_dev2`. |
| **S8 key loss** (`keyCountLost` + required comment) | ✅ ported 2026-10-26 (`0003d6e` backend, `5eadfc4` desk) and made **room-wise** at the operator's ask ("tell the system which room's key exactly is missing"): both changes survive, as planned below. |

### The remaining collision: `recordKeyReturn`

Both branches rewrote the same function and the two changes are **complementary, so both should survive**:

- **His** (already here): per-room return — `returnedRoomIds` on the request, outstanding keys read from `RoomAssignment.keyIssuedAt` / `keyReturnedAt` via `countOutstandingKeys`. Answers *which room's key came back*.
- **The user's** (commit `4e36b65` on the other branch): `KeyReturnRecord.keyCountLost` with a DB check that returned + lost never exceeds issued, a required comment on any declared loss, and a three-way trace (`KEY_RETURN.KEYS_LOST` / `.DISCREPANCY` / `.RECORDED`). Answers *was it lost*.

A lost key deliberately does NOT block S8→S9 and posts no automatic charge — no damage rate list exists to price one against.

**How the two were joined (2026-10-26)**: the desk marks each room's key **Back** or **Lost**; `recordKeyReturn` takes `returnedRoomIds` + `lostRoomIds` (and `keyCountLost` for a booking keyed by count), stamps `RoomAssignment.keyReturnedAt` / the new `keyLostAt` in one transaction with the record, keeps `KeyReturnRecord.keyCountLost` + the new `lostRoomIds` under the user's DB check (returned + lost ≤ issued; migration `20261026100000_key_return_lost_keys`), refuses a room both back and lost, a lost room with no key out, a count that disagrees with the rooms named, and a loss with no note (kept even when the counts reconcile), and traces `KEY_RETURN.KEYS_LOST` / `.DISCREPANCY` / `.RECORDED` with the rooms. `countOutstandingKeys` leaves a lost key out. Still no hold on S8→S9 and no charge. Verified over HTTP on a throwaway two-room booking at Check-out (the five refusals, nothing recorded by them) and through the desk (201 back, 202 lost, the note naming Room 202, the record and stamps, the trace).

The same commit also carried the **S3 billing-model recommendation** (`services/domain/billing-model-recommendation.ts`, `scripts/add-agent-billing-models.ts`), which is independent of the key work and can be ported on its own.

### Migrations already replayed here

Renumbered to today's dates so they sort after his 52 rather than wedging into the middle of their history:

```
20260901060000_drop_room_capacity
20260901070000_rate_packages
20260901080000_deficient_spaces_and_verification
20260901090000_house_tariff
```

### Resolved along the way

- **Rate resolution** — settled. `RateCard` is retired (router, admin service and `agent-rate-resolution` deleted); the two TABLES are kept deliberately so `migrate-rate-cards-to-packages.ts` stays re-runnable. Pricing resolves explicit choice → party default → COMMON, and a walk-in falls to rate plans + HouseTariff.
- **Deficiency** — no conflict found; his branch had only the finalize PATCH, preserved beneath the new report/verify/list endpoints.


<!-- CLAUDE.md lines 2336–2398, moved here word for word on 2026-12-01 -->

### Policy registry runtime wiring (the biggest track)

23 admin-editable policies exist in `policy_registry` — 22 are actively consulted at runtime; 1 (`registry.shadowInventory.l4Only`) is seeded but its only consumer (p14) is an orphan file, so the real shadow-inventory enforcement flows through the `availability.shadowInventory.visibilityRules` ConfigurationEntry path instead.

All follow the same override pattern: **registry row → ConfigurationEntry fallback → TS default**.

Currently wired (each editable on `/admin/policies` with typed forms):

1. `registry.noShow.graceMinutes` → W4 pre-arrival activation worker
2. `registry.duplicateInquiry.blockS1Exit` → p12 (S1 exit guard)
3. `registry.shadowInventory.l4Only` → p14 **(orphan — p14 is not imported anywhere; enforcement is via ConfigurationEntry `availability.shadowInventory.visibilityRules` in `s1-availability-service` + `s1-processing-lock-service`)**
4. `registry.holdExpiry.minutes` → s3-hold-service / W3
5. `registry.discount.actorCeiling` → p23 + s2-quotation-service
6. `registry.vipArrivalAck.seconds` → entry-lifecycle state machine
7. `registry.deficientResolution.deadlineHours` → inventory-admin-service
8. `registry.handoffAck.seconds` → handoff-service (H2 + H4 ack windows)
9. `registry.fomOverride.frequency` → W33
10. `registry.s1Expiry.minutes` → s1-entry-service
11. `registry.s2HoldExpiry.minutes` → s2-hold-service / W2
13. `registry.advancePaymentFollowUp.windowSeconds` → s9-service / W34
14. `registry.groupDetection.guestCountThreshold` → s1-entry-service / p64 **(now supports `includeAdults` / `includeChildren` / `includeYoungChildren` boolean flags on the same row — Policy 64 computes an effective count from the per-band breakdown when childAges is present)**
15. `registry.creditCeiling.tier2Percent` → p44 + p45 (S5 check-in gate + S7 charge-posting gate)
16. `registry.creditCeiling.softGatePercent` → p45 soft gate (100% threshold)
17. `registry.creditCeiling.advisoryThresholds` → s7-folio-lines-service / W12 (tier1/tier2 advisory %)
18. `registry.lostFound.retentionWarning.days` → W30
19. `registry.vip.notificationRoutingPerTier` → entry-lifecycle state machine (SIG-S6 §9, blocking for S6_READINESS)
20. `registry.child.ageBands` → child-policy-service (`classifyAge`) → capacity-validation-service, s1-entry-service group-detection band split
21. `registry.child.mealPricing` → child-policy-service (`getMealRateMultiplier`) — NOT yet consumed by the pricing engine (pending)
22. `registry.child.separateBedCharge` → child-policy-service (`getSeparateBedCharge`) — NOT yet consumed by the pricing engine (pending)
23. `registry.child.unaccompaniedMinorMinAge` → capacity-validation-service (BLOCK issue `UNACCOMPANIED_MINOR`); frontend form reads via `/api/lookups/child-policy` to set the child-age input cap dynamically
24. `registry.child.adultToChildRatio` → capacity-validation-service (WARN issue `ADULT_CHILD_RATIO_EXCEEDED`)
25. ~~`registry.groupBooking.advancePaymentBoost`~~ removed 2026-11-05 with the hotel-wide amount it multiplied.

Each rule's form on `new_front_end` is a `rule(...)` entry in [setting-forms.ts](../../new_front_end/src/lib/admin/setting-forms.ts) (see **Admin console — rebuilt** above). Adding a new policy = a form entry + a seed row + a `getRegistryPolicy()` consumer.

### Unwired policy inventory (audit 2026-06-27)

Audit found 17 System-A (TS guard) files unwired at the time. Since then **`p66-group-foc-and-billing-split`** has been wired into `s3-reservation-setup-service.ensureProvisionalFolioAndBillingModel` as part of the group-billing track (2026-07-09), **`p15-guest-identity-capture`** gained `enforceGuestDetailsCapturedForCheckIn`, wired into `completeCheckInToS7` (2026-08-11 guest-detail check-in gate; the original `enforceIdentityCaptured` in the same file remains uncalled), and **`p58-room-change-mode-trigger`** gained `enforceRoomChangeAuthorityForStage`, wired into the in-place room-change composite (2026-08-12), and **`p36-early-departure`** grew the date/authority/audit gates and was wired into the standard S7→S8 route + the governed early-departure record (2026-08-24), and **`p32-billing-model-mid-stay-transition`** is wired into the in-stay payer change (2026-10-26) — remove all five from the list. The remaining unwired: `p01-s8-to-s9-room-and-keys-gates`, `p10-checkout-due`, `p14-shadow-inventory-visibility` (redundant with the ConfigurationEntry path), `p21-mid-stay-rate-amendment`, `p24-mid-stay-discount`, `p31-folio-provisional-required-to-convert-live`, `p43-credit-ceiling-commitment-snapshot-carry`, `p47-deficient-surface-in-search-crossref` (placeholder), `p51-room-inspection-exists-for-s8-to-s9`, `p53-active-dispute-management`, `p59-night-audit-countdown`, `p70-feedback-solicitation`, plus the 6 AI-agent + voice-note placeholders (`p73`–`p77`, `p47`). Each represents implemented-but-uncalled spec logic — either wire it or delete it deliberately; don't leave it drifting.

Plain-language explainer of the audit (System A vs B, "wired/unwired", the shadow-inventory dead-chain) lives at [`docs/policy-wiring-audit-explained.md`](../../docs/policy-wiring-audit-explained.md) — read it when someone asks "why is X policy not doing anything?"

### Child policy + capacity validation (2026-06-25)

Two new domain services drive the child-policy runtime.

**[`child-policy-service.ts`](../../back_end/src/services/domain/child-policy-service.ts)** — one-shot loader `loadChildPolicyBundle(prisma)` returns all 5 `registry.child.*` policies with defaults applied. Exports:
- `classifyAge(age, bundle) → "YOUNG_CHILD" | "CHILD" | "ADULT"` — bands come from `registry.child.ageBands` (default 0–5 / 6–10 / 11+)
- `getMealRateMultiplier(age, bundle) → 0..1` — from `registry.child.mealPricing`
- `getSeparateBedCharge(age, bundle, roomBaseRate?)` — handles FLAT and PERCENT_OF_ROOM bases from `registry.child.separateBedCharge`
- `summarizeChildAges(ages, bundle)` — bucket counts per band

**[`capacity-validation-service.ts`](../../back_end/src/services/domain/capacity-validation-service.ts)** — `validateCapacity(prisma, { roomTypeId?, adults, childAges })` returns issues with codes: `OVER_MAX_OCCUPANCY`, `OVER_MAX_CHILDREN`, `TOO_FEW_ADULTS`, `ADULT_CHILD_RATIO_EXCEEDED`, `UNACCOMPANIED_MINOR`, `CHILD_AGE_ABOVE_LEGAL_MINOR`, `NO_ROOM_TYPE`, `OVER_HOTEL_CAPACITY`. Severity `BLOCK` or `WARN`. Two independent age cuts run: pricing bands (child-policy `ageBands`) for bed/meal/room-capacity math; legal age (`unaccompaniedMinor.minimumAge`) for supervision + responsibility. Called from `s1EntryService.createEntry` + `updateEntryIntakeFields` — BLOCK issues throw `ValidationError`.

**Hotel-wide inventory ceiling (2026-08-10).** The party must physically fit in the hotel — previously 500 adults sailed through intake and the rooms dropdown offered up to 500 rooms against 27 registered. `loadHotelInventorySnapshot(prisma)` (same service) derives `bookableRoomCount` (non-shadow rooms; blocked/maintenance still count — transient states, and date truth stays the S1 search's job) + `maxSleepableOccupants` (Σ per-room roomType `maxCapacity`) **live from the Room/RoomType tables — deliberately NOT a config key** (a `hotel.totalRooms` config would drift from the registry; add a room in `/admin/rooms` and the ceiling moves on the next call). `validateCapacity` BLOCKs with `OVER_HOTEL_CAPACITY` when chargeable occupants exceed `maxSleepableOccupants` (fires even with no room count requested), and `computeAllowedRoomCounts` gained an optional `bookableRoomCount` clamp on `max` — `min > max` after clamping means no room count works and is reported as a hard `INVALID_NUMBER_OF_ROOMS`. `POST /api/lookups/allowed-room-counts` returns the clamped envelope plus `hotelRoomCount` / `hotelMaxOccupants` / `exceedsHotelCapacity`, and its default divisor is now the largest room-type `maxCapacity` (same aggregate `createEntry` uses; was a hardcoded 3). Desk intake ([new-inquiry-form.tsx](../../front_end/src/components/desk/inquiry/new-inquiry-form.tsx)) shows a red "this party can't be accommodated" line and disables submit on the flag — display only; the backend BLOCK is the enforcement.

### RoomType capacity columns (2026-06-26)

Migration `20260626053415_add_roomtype_capacity_fields` added four columns to `RoomType`: `maxOccupancy` (default 2), `maxChildren` (default 2), `requiredAccompanyingAdults` (default 1), `maxExtraBeds` (default 0). Editable per-type on the rewritten `/admin/room-types` page (new "Edit" affordance on each row with inline numeric editors). Backend DTOs `createRoomTypeRequestSchema` + `updateRoomTypeRequestSchema` accept them; `inventoryAdminService.createRoomType` + `.updateRoomType` persist them. Consumed by `capacity-validation-service`.

### Entry guest-composition columns (2026-06-25)

Migration `20260625105007_add_entry_guest_breakdown` added `Entry.adultCount`, `Entry.childCount`, `Entry.childAges Int[]`. `guestCount` remains the canonical total (= adultCount + childCount). Frontend inquiry form has separate "Adults" + "Children" inputs; when children > 0, a per-child age grid appears. Backend DTO + service accept the new fields; validation of the age upper bound is done in the service against `registry.child.unaccompaniedMinorMinAge.minimumAge` (not hardcoded — the Zod schema only enforces the sanity ceiling of 150).


<!-- CLAUDE.md lines 2434–2536, moved here word for word on 2026-12-01 -->

### Config-key ownership registry cleanup (2026-06-27)

`expiry.s1.defaultTtlSeconds`, `expiry.s2.quotationValidityDays`, `expiry.s2.speculativeHoldTtlSeconds`, `expiry.s3.committedHoldTtlSeconds`, `expiry.defaults`, `ownership.assignmentRules`, `billingModel.availablePerSource` — all moved from `WorkflowConfigurationService` owner to `ConfigurationService` in [`config-key-registry.ts`](../../back_end/src/lib/admin/config-key-registry.ts). The `/admin/workflow` page was deleted earlier (100% duplicate of Timers-Workers), but the ownership registry still pointed these keys at that surface — result was a dead loop where the generic endpoint rejected writes and the "owner" surface never had a route for them. Reassigning to `ConfigurationService` lets the generic PATCH endpoint (which the Timers-Workers page uses) accept the writes. Shape validators (positiveInt, isObject, isArray) preserved.

### Group billing wiring (2026-07-09) — `Entry.groupBillingMode` is now load-bearing

Was a latent flag; now wired end-to-end. Policy 64 sets `groupBillingMode = GROUP_MASTER` at S1 when effective guest count crosses the configurable threshold (include flags on `registry.groupDetection.guestCountThreshold` decide which age bands count — adults + children 6–10 by default, young children excluded). Downstream:

| Stage | Group-aware behaviour |
|---|---|
| **S1 intake update** | `updateEntryIntakeFields` re-runs Policy 64 when guest counts change. Skipped when `groupBillingModeManualOverride === true`. Reclassification writes an audit trace `ENTRY.GROUP_BILLING_MODE_RECLASSIFIED`. |
| **S3 folio setup** | Billing model picker pre-fills `DIRECT_BILL` with a visible hint. `enforceGroupBillingSplitConfigured` (p66) guards the transition. Changing to a non-group-friendly model (anything other than `DIRECT_BILL` / `TOUR_OPERATOR_VOUCHER`) requires L3+ authority — `s3-reservation-setup-service` throws `AuthorizationError` otherwise. |
| **S3 payment** | The group multiplier went with the hotel-wide advance on 2026-11-05: a group is asked what the desk sets, or its travel agent's or company's own percentage. |
| **S4 confirmation email** | `renderReservationConfirmationEmail` branches on `isGroup` — subject becomes "Group reservation confirmed", greeting uses `groupLeaderName` (contact person → guest profile fallback), adds "Group booking · N rooms" + "Billing: {model}" lines. |
| **W4 pre-arrival activation (S4→S5)** | Enforces `contactPersonName` + `contactPersonPhone` are set. Returns `{ skipped: true, reason: "MISSING_CONTACT_PERSON" }` otherwise. Applies to ALL entries (not just groups) — the on-site contact is a universal requirement per the business rule. |
| **S6 check-in** | `completeCheckInToS7` iterates ALL distinct room assignments for group entries. Per-room physical-ready enforcement (fail-fast if any room isn't ready). One H2 + one H3 handoff created per room, dedup keyed off the new `HandoffRecord.roomAssignmentId` FK (falls back to `checklistContent.roomNumber` for pre-migration rows). Per-room rejection check via `perRoomHandoffs` map. Room state CONFIRMED→OCCUPIED transitions run per room. |
| **S7 amendments** | `AmendmentEventRecord.affectsGroup` populated from the parent entry's `groupBillingMode` at create time. Both `s7-amendment-service.recordAmendment` and `entry-lifecycle-state-machine`'s room-change flow read the flag. |
| **S8 final invoicing** | `resolveGroupInvoiceOverrides` helper in [`s8-settlement-service.ts`](../../back_end/src/services/domain/s8-settlement-service.ts) applies at all 3 FINAL invoice create sites (issueInvoiceAtS8, DIRECT_BILL settle, VOUCHER settle). Prefixes `templateKey` with `group-` and adds `{ groupBooking: true, roomCount, guestCount, groupLeader }` to metadata. Frontend (S9 workspace invoice list) shows an indigo `Group · N rooms` pill. |
| **All views** | `<GroupBadge>` component ([front_end/src/components/entries/group-badge.tsx](../../front_end/src/components/entries/group-badge.tsx)) — indigo pill with Users icon. Only renders when `groupBillingMode === "GROUP_MASTER"`. Placed on entry list, EntryHeader (workspace pages), S3 folio card, BookingContextBar sticky breadcrumb. |

**Manual override:** `PATCH /api/entries/:id/group-billing-mode` — L3+ endpoint, Zod-validated body `{ mode: "GROUP_MASTER" | "INDIVIDUAL_FOLIO" | null, reason: string, clearManualOverride?: boolean }`. Sets `Entry.groupBillingMode` explicitly + flips `Entry.groupBillingModeManualOverride = true` so subsequent intake edits don't re-classify. Setting `clearManualOverride: true` re-enables Policy 64 auto-reclassify. Audit trace `ENTRY.GROUP_BILLING_MODE_MANUALLY_SET` records reason + prior state. Service at [`back_end/src/services/admin/group-billing-mode-admin-service.ts`](../../back_end/src/services/admin/group-billing-mode-admin-service.ts).

**Migration** `20260709091543_group_hardening_contact_person_and_handoff_fk` added:
- `Entry.groupBillingModeManualOverride Boolean @default(false)`
- `Entry.contactPersonName String?` + `Entry.contactPersonPhone String?`
- `HandoffRecord.roomAssignmentId String?` + FK to `RoomAssignment`
- `AmendmentEventRecord.affectsGroup Boolean @default(false)`

Note: after applying, stop `npm run dev:workers`, run `npx prisma generate`, restart — engine binary lock (Windows EPERM) unless you bounce.

### HandoffChecklistContent typed shape

[`back_end/src/lib/handoff-checklist.ts`](../../back_end/src/lib/handoff-checklist.ts) — replaces the ad-hoc `as any` casts on `HandoffRecord.checklistContent` reads. Exports `HandoffChecklistContent` (union of every field ever written — all optional) + `readHandoffChecklistContent(value)` safe narrower. Used by check-in-service for the per-room dedup / rejection-check.

### Multi-room selection at S1 + per-night persistence (2026-07-13)

Big body of work turning S1 room selection into a proper per-(room, night) affair — and hardening every downstream service to survive multi-room bookings that AREN'T classified as groups.

**Selection model:**
- Calendar grid: rows = individual rooms (filtered by type + floor), columns = nights. Click a cell to toggle assignment.
- Per-night selection saved on `AvailabilityConfiguration.optionSelected` as a JSON blob. Three legal shapes:
  1. Legacy: `{ roomId, isDeficient }`
  2. Whole-stay multi: `{ roomIds: [{ roomId, isDeficient }], isDeficient }`
  3. Per-night: `{ perNight: [{ date, roomIds: [{ roomId, isDeficient }] }], isDeficient }`
- **Backend reader**: [`back_end/src/lib/option-selected-reader.ts`](../../back_end/src/lib/option-selected-reader.ts) `readOptionSelected(opt)` → `{ distinctRoomIds, perNight, anyDeficient }`. Every backend service that reads `optionSelected` uses this helper — no more shape-specific casts. Frontend mirror: `optionSelectedRoomIds()` in `types/api.ts`.
- No auto-seal: operator explicitly clicks Save selection when every night reaches target count. Change selection button re-opens for editing.

**Persistence extended downstream** (`20260713044307_per_night_persistence_downstream`):
- `RoomAssignment.startDate` + `endDate` (nullable) — per-night dated assignments, one row per (roomId, contiguous range).
- `CommittedHold.perNightBreakdown Json?` — snapshot of the sealed per-night selection so S3+ services can reconstruct intent without re-reading the availability configuration.
- New helper `roomAssignmentService.assignRoomsFromSealedPerNight(prisma, entryId, actorId)` — folds nights into contiguous ranges and creates one `RoomAssignment` per (roomId, range). Route: `POST /entries/:id/room-assignments/from-sealed-per-night`.

**Multi-room ≠ group** — the class-of-bug fix (2026-07-13):

Historically, batched-processing code keyed off `groupBillingMode === "GROUP_MASTER"`. But GROUP_MASTER only fires above the guest-count threshold (default 6). A 2-room booking for 4 guests would drop into the "single room" code path and only process the first room. Fixed everywhere:

| Service | Old condition | New condition |
|---|---|---|
| `check-in-service.completeCheckInToS7` | `groupBillingMode === "GROUP_MASTER" ? all : first` | `distinctAssignments.length > 1 ? all : first` |
| `s8-checkout-service.completeCheckoutPhysicalDeparture` | same | same |
| `cancellation-service.cancelEntryEarlyDepartureAfterCheckIn` (S7) | `roomAssignments[0]` only | iterate `distinctRoomsToRelease` |
| `s3-hold-service.placeCommittedHold` (2026-07-13 hardening) | pinned only `input.roomId` to COMMITTED_HELD | reads sealed `optionSelected` and pins ALL distinct rooms |
| `cancellation-service.cancelEntryAtS3` + `cancelEntryAtS5` | only released `hold.roomId` | iterates `hold.perNightBreakdown` + `hold.roomId` — releases every room |
| Frontend S6 workspace banner | shown for GROUP_MASTER only, said "Group booking" | shown any time distinct rooms > 1, says "Multi-room booking" |

**S2 quotation multi-room-safe pricing** (2026-07-13):
- Was reading `optionSelected.roomId` directly, throwing "Preferred configuration missing roomTypeId" for any multi-room seal. Now goes through `readOptionSelected` + `firstRoomId` helpers.
- `Quotation.totalAmount` = `effectiveRate × roomCount` (was just `effectiveRate` → wildly under-priced multi-room bookings). Downstream × nights gives the true stay total.
- `commercialTerms.roomCount` and `commercialTerms.pricingBreakdown` (`{ nightlyRate, nights, roomCount, subTotal }`) explicit for downstream consumers (S3 threshold, S4 confirmation, S9 reconciliation) so they don't re-derive room count.
- Applied at BOTH quotation entry points: `createQuotation` (single-party) + `createGroupQuotation` (group path).

### Multi-room bug hunt (2026-07-13) — log moved to docs

Full per-bug status table (location, description, status, fix date) lives at [`docs/multi-room-bug-hunt.md`](../../docs/multi-room-bug-hunt.md). Read it when hunting for regressions in the multi-room path or when adding new code that touches `optionSelected` / `CommittedHold` / `roomAssignments`. Summary: all 11 identified bugs fixed 2026-07-13; 1 suspected bug (speculative hold release) verified as single-room-by-design; 4 additional call sites also confirmed as single-room-by-design.

### Group-billing wiring — status (updated 2026-07-13)

Completed since the "load-bearing" note:

- ✅ **Batched S8 checkout** — done; mirror of check-in
- ✅ **Batched multi-room check-in for non-group entries** — done via the "multi-room ≠ group" fix
- ✅ **Contact person input fields** on booking flow step 1 — done
- ✅ **Admin UI for `PATCH /group-billing-mode`** — `<GroupBillingModeToggle>` component on `EntryHeader`, L3+ only
- ✅ **Group-tier credit ceiling** — `registry.groupBooking.creditCeilingBoost` policy seeded + `recommendCreditCeilingForEntry(prisma, entryId, baseAmount)` helper in s3-payment-service
- ✅ **Per-date availability engine (Phase 2.5)** — engine consults `Reservation` + `CommittedHold` intersecting the query range; returns `perDate` breakdown; calendar cells consume it
- ✅ **`NightAuditAnomaly.roomId`** — column added, downstream code can populate per-room anomalies

Still open (short list):

- **Child meal pricing engine wiring** — `computeGroupMealCharge` helper exists in child-policy-service; `s2-quotation-service` attaches `perGuestMealBreakdown` to `commercialTerms` when adult meal rate is available (via agent rate card breakfast add-on). BUT the actual pricing engine total doesn't yet consume it — still uses flat adult rate × all guests. Follow-up: replace flat meal charge with `computeGroupMealCharge(...).total`.
- **Night audit per-room populate** — schema column exists; audit worker still records at entry-level. Follow-up: pass roomId when the discrepancy is room-scoped.
- **Per-date availability engine consumers** — `getEntryWithRoom` (S8 helper) + `s7-amendment-service.roomChangeReEntryToS1` still use `roomAssignments: take: 1`. Correct in their contexts (they operate on ONE specific room the operator picked), but worth an audit.

### Mode registry (ACIG §2.1A.7)

Schema migrated 2026-06-01 to match ACIG §2.1A.7 — `stageRoute`, `autoFulfilmentConditions`, `featureDependencies` are now typed JSON columns (was a single `config: Json` blob). The 8 canonical predefined modes are seeded (NEW_BOOKING, ROOM_CHANGE, RATE_REVISION, DATE_EXTENSION, EARLY_DEPARTURE, BILLING_MODEL_CHANGE, GUEST_COMPOSITION_CHANGE, COMPLAINT_RESOLUTION) as v1 / ACTIVE / isPredefined=true.

**Load-bearing as of 2026-07-14**: [`lib/mode-registry-runtime.ts`](../../back_end/src/lib/mode-registry-runtime.ts) provides `requireActiveMode(db, modeKey)`, `resolveActiveMode(db, modeKey)`, `invalidateModeRegistryCache(modeKey?)`, and `isTransitionAllowedByMode(mode, from, to)`. Every backflow (see **Backflows / re-entry transitions**) calls `requireActiveMode` — deactivating a mode from `/admin/modes` immediately disables its backflow. Admin writes (`saveMode`, `activateMode`, `deactivateMode`) call `invalidateModeRegistryCache(modeKey)` so the 30-second TTL cache doesn't lag admin edits. `isTransitionAllowedByMode` emits `MODE.STAGEROUTE_INCONSISTENT` traces when a backflow's from/to isn't declared in the mode's `stageRoute` — soft signal to extend the seed. **What's NOT yet consumed**: `autoFulfilmentConditions` (backflows still fire full transitions rather than auto-skipping validated sub-stages), `featureDependencies` (informational; nothing gates on subsystem presence yet).

### Timer / worker config coverage

`/admin/timers-workers` and `/admin/operational` are settings lists like every other (see **Admin console — rebuilt**): each time limit reads and takes days, hours and minutes, whatever unit it is stored in.


<!-- CLAUDE.md lines 2545–2588, moved here word for word on 2026-12-01 -->

### Policy 26 is date-aware — committed hold no longer reads the room's "now" flag (2026-07-29)

**Symptom:** every committed hold at S3 failed with `INVENTORY_NOT_AVAILABLE` — "Room is not available for committed hold". Present on **main** as well (`p26-*.ts` and `s3-hold-service.ts` were byte-identical across branches); only the availability engine's per-date work was branch-local.

**Cause — two components disagreeing about "available".** `Room.currentClaimState` is a single global flag describing the room *right now*. The availability engine says so in its own comment ([availability-engine.ts](../../back_end/src/engines/availability-engine.ts) §"Model 1 claim state"): *"a non-FREE claim state means the room has an active commercial claim TODAY — but the claim ends at some point, and the room becomes bookable again for future dates. `currentClaimState` is a snapshot, not a per-date view."* The engine was made date-aware on 2026-07-24; **Policy 26 was not**. So S1 correctly offered rooms for a future stay, the operator sealed them, and S3 refused because some *other* booking's claim sat on the flag. `currentClaimState` goes CONFIRMED at S4 and stays there until departure, so on a database with a normal forward book every room reads non-FREE and **no committed hold could ever be placed**.

**Not a stale-data problem.** Initial reading of the newest assignment per room suggested abandoned claims; checking *all* referencing entries showed every pinned room belonged to a live ACTIVE/S4–S5 booking. A release-stale-claims sweep found **0** rooms to free. The guard was the whole fault.

**Fix.** [room-booking-conflicts.ts](../../back_end/src/lib/room-booking-conflicts.ts) `findRoomBookingConflicts(db, {roomIds, checkIn, checkOut, excludeEntryId})` is now the single definition of "is this room taken on these dates", mirroring the S1 blockage query exactly — overlapping `Reservation` (via its entry's room assignments) + live `CommittedHold` in PLACED/CONFIRMED, half-open `[checkIn, checkOut)` so back-to-back stays don't collide, self excluded. `enforceNoOverlappingBookingForCommittedHold` ([p26](../../back_end/src/policies/11-committed-hold/p26-committed-hold-inventory-availability.ts)) consumes it and names the blocking entry + its dates in the error. `placeCommittedHold` guards **every** sealed room through it.

The date-blind `enforceCommittedHoldInventoryAvailable` is **not** dead: `placeCommittedHold` still calls it on the degenerate branch where the entry carries no `checkInDate`/`checkOutDate` ([s3-hold-service.ts](../../back_end/src/services/domain/s3-hold-service.ts) — with no dates there is nothing to intersect, so the NOW snapshot is the only signal available). Don't call it from any path that *does* have dates.

> **Note (2026-07-29 merge):** this section and **"Room availability is decided by DATES, never by `currentClaimState`"** above describe the **same fix**, written independently on `UI-experiment2` and `integration-prod-frontend`. Both branches had also written the conflict helper separately — the merge kept `room-booking-conflicts.ts` and deleted the other branch's `room-date-conflicts.ts` / `findRoomDateConflicts`, which no longer exist. The section above is the API reference; this one keeps the diagnostic narrative. Prefer merging them the next time this area is touched.

**Not a loosening.** Verified on live data: exact-overlap, overlapping-start, overlapping-end and fully-containing ranges all still block; back-to-back (new stay starts on the previous checkout day) and a far-future range pass; an entry never blocks itself. On the reported entry all 6 sealed rooms went BLOCK→PASS, and those rooms carry 807 real bookings over two years — none overlapping the requested 29 Jul → 2 Aug.

**Because both sides now call the same helper, search and hold cannot drift apart again** — that drift was the bug.

### Guest acceptance on every governed communication + generate-vs-send gates (2026-07-28)

**The rule (operator ruling, overrides SIG-S2 §1.4.1):** **generating** a quotation or proforma is mandatory to move a booking forward; **sending** it is not. Acceptance is *evidence of what the guest said*, so it stays recordable only against something actually dispatched — which is precisely why it can no longer be the gate.

**Acceptance capture, generalised.** All four guest-facing artifacts already opened a W22 acknowledgement window on dispatch (`CommunicationRecord.acknowledgementStatus`), but only the S2 quotation had any way to *close* it — everything else could only time out. [communication-acknowledgement-service.ts](../../back_end/src/services/domain/communication-acknowledgement-service.ts) generalises `acceptQuotation`'s shape:

| Stage | Artifact | `commType` | Trace on capture |
|---|---|---|---|
| S2 | Quotation | `QUOTATION` | `QUOTATION.ACKNOWLEDGEMENT_RECORDED` (the older `acceptQuotation` path also still exists) |
| S3 | Proforma invoice | `PROFORMA_INVOICE` | `PROFORMA_INVOICE.ACKNOWLEDGEMENT_RECORDED` |
| S4 | Confirmation voucher | `CONFIRMATION_VOUCHER` | `CONFIRMATION_VOUCHER.ACKNOWLEDGEMENT_RECORDED` |
| S5 | Pre-arrival reminder | `PRE_ARRIVAL_REMINDER` | `PRE_ARRIVAL_REMINDER.ACKNOWLEDGEMENT_RECORDED` |

- `POST /api/communications/:id/acknowledge` (L1+), body `{ method: "WRITTEN"|"VERBAL", verbatimNote?, receivedAt? }` — sets `RECEIVED`, cancels the W22 pg-boss job **and** its TimerRecord, writes the trace. VERBAL requires `verbatimNote` (the note *is* the evidence). A back-dated `receivedAt` is honoured; a future-dated one is clamped to now. Late capture is allowed and recorded as `withinWindow: false` / `timedOutBeforeCapture: true` rather than refused.
- `GET /api/entries/:id/communications` (L1+) — the four types newest-first with server-computed `canAcknowledge` / `isOverdue`, so neither frontend re-derives them.
- Guards in [p52-communication-acknowledgement-capture.ts](../../back_end/src/policies/20-communication-acknowledgement-tracking/p52-communication-acknowledgement-capture.ts): outbound only, acknowledgeable type only, **`sendStatus === "DISPATCHED"` only**, and capture-once.
- **Evidence, never a gate — with one exception (operator ruling 2026-07-31)**: a proforma that was actually **DISPATCHED** must have the guest's answer **recorded** before the S3→S4 freeze — `enforceDispatchedProformaGuestAnswerRecordedForS4Confirmation` ([p40](../../back_end/src/policies/16-confirmation-authority/p40-s4-confirmation-readiness-gates.ts), error `PROFORMA_GUEST_ANSWER_NOT_RECORDED`), keyed on the **latest** dispatched `PROFORMA_INVOICE` communication (a re-issued proforma re-opens the question; TIMED_OUT does not satisfy — capture the late answer). A generated-but-never-sent proforma still confirms without any acknowledgement, so the generate-vs-send rule is untouched. Quotation, voucher and pre-arrival acknowledgements remain evidence-only. Desk: conditional checklist item "Guest's answer to the proforma recorded" in `s3Readiness` (shown only when a live proforma was dispatched; fed by the communications feed), and the pre-freeze Confirm step renders `CommunicationAcceptanceBlock` for the proforma so the answer can be captured right where the gate blocks. **Segment-scoped since 2026-08-02**: `CommunicationRecord` carries no segmentId, so both the p40 gate query (s4-confirmation-service) and the desk (checklist item + `CommunicationAcceptanceBlock`'s new `sinceIso` prop, fed with the current segment's `startedAt`) consider only communications created within the current segment's window — a sealed segment's dispatch and its answer neither satisfy nor block the new segment's freeze. The setup-step's proforma reply block now renders unconditionally on S3 (shows "hasn't been emailed yet — nothing to answer" until this segment's proforma goes out, instead of vanishing after a re-entry). **W22 windows are cancelled on every new-segment re-entry (2026-08-02)**: a sealed segment's reply windows are moot, so `runBackflow` always appends `ACKNOWLEDGEMENT_WINDOW_W22` to `cancelTimerCodes`, and the non-runBackflow segment-openers (S3→S1/S3→S2 machine, S8→S2, S7→S1 room change, S6→S1 room change) cancel it explicitly — previously a stale voucher countdown from the frozen segment kept ticking on the desk at S3. Late answers are still capturable (p52). Repair scripts for pre-fix data (both dry-run default, `--commit`): [release-stale-segment-holds.ts](../../back_end/scripts/release-stale-segment-holds.ts) (prior-segment PLACED/CONFIRMED holds on S1–S3 entries) and [cancel-stale-segment-ack-windows.ts](../../back_end/scripts/cancel-stale-segment-ack-windows.ts) (SCHEDULED W22 timers predating the current segment).

**Gate change — quotation ACCEPTED → generated.** [operative-quotation.ts](../../back_end/src/lib/operative-quotation.ts) `resolveOperativeQuotation(quotations, segmentId)` picks the commercial basis: ACCEPTED wins whenever one exists, else the newest live quote (SENT above DRAFT); SUPERSEDED/EXPIRED are never operative. Wired into **both** boundaries — `enforceQuotationGeneratedForS2Exit` (S2→S3, [s2-s3-state-machine.ts](../../back_end/src/state-machines/s2-s3-state-machine.ts)) and `enforceQuotationPresentForS4Confirmation` (S4 freeze, [s4-confirmation-service.ts](../../back_end/src/services/domain/s4-confirmation-service.ts)); relaxing only S2 would have jammed the booking one stage later. Error code is now `NO_QUOTATION_GENERATED`. **The spec-strict `enforceAcceptedQuotationPresentForS2Exit` / `…ForS4Confirmation` are retained unused** so the stricter rule can be restored by swapping the call site back. A booking the guest *did* accept freezes exactly the terms it always did — only the never-sent case behaves differently, and there the alternative was being unable to confirm at all.

**Proforma at S3→S4 needed no change** — SIG-S3 §1.5.3 already says "at least one Invoice of type PROFORMA has been **generated**", and `enforceProformaInvoicePresentForS4Confirmation` only ever checked existence.

**Defect fixed alongside:** `s9-service.dispatchInvoice` wrote the PI acknowledgement loop as `commType: "INVOICE_SUPERSEDED_NOTICE"` — a stale dodge around a Windows Prisma-generate issue, even though `PROFORMA_INVOICE` had been in the enum all along. Every PI dispatch was mislabelled and unfindable by type. Fixed, with [backfill-proforma-comm-type.ts](../../back_end/scripts/backfill-proforma-comm-type.ts) (dry-run default, `--commit`) relabelling existing rows; 1 row migrated.

**Frontend:** `listEntryCommunications` / `acknowledgeCommunication` + `EntryCommunication` in [lib/api/entries.ts](../../front_end/src/lib/api/entries.ts); shared [communication-acceptance.tsx](../../front_end/src/components/desk/workspace/communication-acceptance.tsx) (`CommunicationAcceptanceBlock`, keyed `["entry-communications", entryId]`) rendered on **setup-step** (proforma, only once dispatched), **confirm-step** (voucher, post-confirmation) and **arrival-step** (pre-arrival reminder). It renders three states — nothing sent yet / capture form / accepted — all driven by the server flags. **Every desk step that dispatches a governed communication must invalidate `["entry-communications", entryId]`** — that feed is its own query key (shared by the block, the workspace's S3 checklist item, and setup-step's payment-lock gate) and is NOT part of the entry payload, so the app-wide 5-minute `staleTime` + `refetchOnWindowFocus: false` left it cached. Fixed 2026-08-03 (reported: the S3 proforma reply block only appeared after a page refresh) by adding the key to the `invalidate()` helper in [setup-step](../../front_end/src/components/desk/workspace/setup-step.tsx) (proforma dispatch / re-issue), [confirm-step](../../front_end/src/components/desk/workspace/confirm-step.tsx) (voucher on confirmation), [arrival-step](../../front_end/src/components/desk/workspace/arrival-step.tsx) (pre-arrival reminder) and [quote-step](../../front_end/src/components/desk/workspace/quote-step.tsx) (send / supersede). No backend change — `dispatchInvoice` creates the record `sendStatus: "DISPATCHED"` inside its own transaction, so it is live the moment the call returns. `s2Readiness` + `s3Readiness` + `stepPreconditions` in [lib/desk/workspace.ts](../../front_end/src/lib/desk/workspace.ts) now read "Quote generated" instead of "Quote accepted"/"Quote sent to guest", matching the backend.


<!-- CLAUDE.md lines 2817–2842, moved here word for word on 2026-12-01 -->

## Performance — tab navigation speed

The admin console is a Next.js (App Router) client-side SPA. When the user feels "slow tab switching", three things contribute, in descending order:

1. **Next.js dev-mode JIT compilation** (the biggest factor in `npm run dev`). On first visit to any route, Next.js compiles the page chunk on demand — usually 500ms–2s. Subsequent visits to the same route are near-instant because the chunk is cached. **This is unfixable in dev.** To measure real-world speed, run a production build:
   ```
   cd front_end
   npm run build
   npm run start
   ```
   Production builds pre-compile every route. Most "slow" feelings disappear.

2. **Per-page React Query fetches.** Each admin page fires its own `useQuery` calls on mount. The default React Query cache config in [front_end/src/components/providers/app-providers.tsx](../../front_end/src/components/providers/app-providers.tsx) is now:
   - `staleTime: 5 * 60_000` (5 min) — a re-visited page within 5 minutes uses cached data, no network round-trip.
   - `gcTime: 30 * 60_000` (30 min) — even after a page unmounts, its data stays cached for 30 min.
   - `refetchOnWindowFocus: false` — alt-tabbing back doesn't trigger refetches.
   - `retry: 1`.

   Pages still call `queryClient.invalidateQueries(...)` after their own mutations, so freshness after edits is preserved. Cross-page reads tolerate 5 min staleness — fine for admin config.

3. **Session-loading flash.** Every admin page early-returns `if (!session) return null` before render. The session is held in React state in [session-provider.tsx](../../front_end/src/components/providers/session-provider.tsx) — once loaded, it persists across navigations, so this should not cause a visible flash after the first auth. If you ever see a flash on every nav, check that the provider isn't remounting.

Next.js `<Link>` from `next/link` defaults to viewport-based auto-prefetch in App Router. All 29 sidebar admin links sit in a visible (or scrollable) sidebar, so their JS chunks are prefetched in the background on idle. No manual `router.prefetch()` needed.

If a particular tab is still slow in production, the bottleneck is almost always its backend query (Prisma + Postgres). Check the slow endpoint with the browser devtools Network panel and look at the `/api/admin/*` response time.
