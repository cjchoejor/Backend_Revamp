/**
 * Operational lookup endpoints — L1-accessible search for the front-desk inquiry intake form.
 *
 * These mirror the L4-only admin search routes (`/admin/travel-agents/search`, etc.) but with a
 * lower authority bar so a receptionist can look up a travel agent / corporate account when
 * taking a phone-call inquiry. Read-only.
 */
import { buildRateSheet } from "../../services/domain/rate-sheet-service.js";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { resolveHouseHoldWindow } from "../../services/domain/s3-hold-service.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { ANY_CODE_DIGITS, DIAL_CODES } from "../../lib/phone-numbers.js";
import { PERSON_TITLES } from "../../lib/person-name.js";
import { BANK_METHODS, readPaymentBanks } from "../../lib/payment-bank.js";
import { validateBody } from "../../middleware/validate-body.js";
import * as travelAgentSvc from "../../services/admin/travel-agent-admin-service.js";
import * as corporateSvc from "../../services/admin/corporate-account-admin-service.js";
import { PARTY_LOOKUP_LIMIT } from "../../lib/admin/party-lookup.js";
import { loadChildPolicyBundle } from "../../services/domain/child-policy-service.js";
import { computeChargeableOccupants, computeAllowedRoomCounts, loadHotelInventorySnapshot, suggestRoomCount } from "../../services/domain/capacity-validation-service.js";
import { listPackagesForParty } from "../../lib/rate-package-resolution.js";
import { listApartmentPackages } from "../../services/admin/apartment-admin-service.js";
import { plansForStay, rentForStay } from "../../lib/apartment-rent.js";
const YMD_APT = /^\d{4}-\d{2}-\d{2}$/;
import { addUtcDays, hotelTodayUtc, ymdUtc } from "../../lib/stay-dates.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { DeficientConditionCategory } from "@prisma/client";
import { HOTEL_TIMEZONE } from "../../services/infrastructure/pdf-templates/legphel-document-format.js";
import { checkBedRequestAgainstRooms, loadRoomBedOptions } from "../../services/domain/room-bed-type-service.js";
import { lookupCallers } from "../../services/domain/caller-lookup-service.js";

export const lookupsRouter = Router();
const L1 = requireActorLevel("L1");

/**
 * The hotel's own calendar day (2026-09-17) — the one answer to "what day is it here".
 *
 * The desk used to decide that for itself: from the machine's timezone in some places and from
 * the UTC date in others, while every backend rule judges by HOTEL_TIMEZONE. The UTC date is
 * YESTERDAY in Bhutan from midnight until 06:00, so even a correctly configured desk disagreed
 * with the server for six hours a day; a machine set to another zone disagreed for longer, in
 * either direction. Offering a night the server then refuses was the mild outcome; hiding one
 * it would accept, with nothing on screen to say why, was the bad one.
 *
 * So the desk asks here. The server's clock and the hotel's zone decide; the terminal's
 * settings play no part. Cheap and uncached so a poll rolls it over at midnight.
 */
/**
 * The country codes and how many digits each number has, and the titles offered (2026-11-05). The
 * table is the backend's; the desk and the admin console draw their fields from it.
 */
lookupsRouter.get("/lookups/phone-rules", L1, (_req, res) => {
  res.json({ codes: DIAL_CODES, anyCode: ANY_CODE_DIGITS, titles: PERSON_TITLES });
});

/**
 * The banks the desk picks from, and the methods that ask for one (2026-11-12). The admin edits the
 * list (Payments and bills); the desk never keeps its own.
 */
lookupsRouter.get("/lookups/payment-banks", L1, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store").json({ banks: await readPaymentBanks(prisma), methods: [...BANK_METHODS] });
  } catch (e) {
    next(e);
  }
});

lookupsRouter.get("/lookups/hotel-day", L1, (_req, res) => {
  const now = new Date();
  const today = hotelTodayUtc(now);
  res.set("Cache-Control", "no-store").json({
    timezone: HOTEL_TIMEZONE,
    today: ymdUtc(today),
    yesterday: ymdUtc(addUtcDays(today, -1)),
    tomorrow: ymdUtc(addUtcDays(today, 1)),
    now: now.toISOString(),
  });
});

/**
 * How long a committed hold runs when nobody has said otherwise (2026-09-25) — so the desk can
 * state the house's own number ("the house gives 60 minutes") beside a hold time the operator
 * set for one booking, instead of printing a figure of its own.
 */
lookupsRouter.get("/lookups/hold-window", L1, async (_req, res, next) => {
  try {
    const house = await resolveHouseHoldWindow(prisma);
    res.set("Cache-Control", "no-store").json({
      minutes: Math.round(house.seconds / 60),
      seconds: house.seconds,
      source: house.source,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Live snapshot of the child-policy bundle for the front-desk forms. The booking flow's child
 * age input reads `unaccompaniedMinorMinAge.minimumAge` so the visible cap stays in sync with
 * whatever the L4 admin has configured at /admin/policies — no hardcoded "17".
 */
lookupsRouter.get("/lookups/child-policy", L1, async (_req, res, next) => {
  try {
    const bundle = await loadChildPolicyBundle(prisma);
    res.json(bundle);
  } catch (e) { next(e); }
});

/**
 * Who may approve what (2026-11-26) — the admin console's toggles, read by the desk so it offers an
 * act, or the ask to someone who may, exactly as the server will answer. `may` is the asker's own.
 */
lookupsRouter.get("/lookups/approvals", L1, async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const { listApprovalRoles } = await import("../../lib/approval-roles.js");
    const acts = await listApprovalRoles(prisma);
    const level = String(req.actor?.level ?? "L1");
    res.json({
      acts: Object.fromEntries(Object.entries(acts).map(([k, v]) => [k, { ...v, may: v.levels.includes(level as never) }])),
    });
  } catch (e) { next(e); }
});

/** Who may see what (2026-12-07, lib/view-access.ts): the desk shows the POS tab only when `may`. */
lookupsRouter.get("/lookups/view-access", L1, async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const { listViewAccess } = await import("../../lib/view-access.js");
    res.json({ areas: await listViewAccess(prisma, String(req.actor?.level ?? "L1")) });
  } catch (e) { next(e); }
});

/**
 * The fault categories a room or space can be reported under (2026-09-18) — the admin's active
 * list (`deficientCondition.categories`), limited to what the report accepts. The desk carried its
 * own list (Cleanliness, Equipment, Safety…) that the backend refused, so three of its five
 * categories could never be reported.
 */
lookupsRouter.get("/lookups/deficient-categories", L1, async (_req, res, next) => {
  try {
    const accepted = Object.values(DeficientConditionCategory) as string[];
    const raw = await requireActiveConfigValue<Array<{ code?: unknown; label?: unknown; isActive?: unknown }> | null>(
      prisma,
      "deficientCondition.categories",
    ).catch(() => null);
    const configured = Array.isArray(raw)
      ? raw
          .filter((c) => c && c.isActive !== false && typeof c.code === "string" && accepted.includes(c.code))
          .map((c) => ({ code: c.code as string, label: typeof c.label === "string" && c.label.trim() ? c.label : (c.code as string) }))
      : [];
    const items = configured.length
      ? configured
      : accepted.map((code) => ({ code, label: code.charAt(0) + code.slice(1).toLowerCase().replace(/_/g, " ") }));
    res.json({ items });
  } catch (e) {
    next(e);
  }
});

/**
 * The payment-milestone templates the hotel has configured (2026-09-18) — a company or conference
 * booking schedules its payment stages from one of these at Set up. The desk offered a free-text
 * "DEFAULT" the config never held (it seeds an empty placeholder), so "Schedule the milestones"
 * could only fail. `templates` is empty until an admin sets `paymentMilestone.scheduleTemplates`.
 */
lookupsRouter.get("/lookups/payment-milestone-templates", L1, async (_req, res, next) => {
  try {
    const raw = await requireActiveConfigValue<Record<string, unknown> | null>(prisma, "paymentMilestone.scheduleTemplates").catch(() => null);
    const templates = Object.entries(raw && typeof raw === "object" ? raw : {})
      .filter(([, v]) => !!v && typeof v === "object" && Array.isArray((v as { milestones?: unknown }).milestones))
      .map(([key, v]) => {
        const t = v as { label?: unknown; milestones: Array<{ code?: unknown; milestone?: unknown; offsetDays?: unknown }> };
        return {
          key,
          label: typeof t.label === "string" && t.label.trim() ? t.label : key,
          milestones: t.milestones.map((m) => ({ code: String(m.code ?? m.milestone ?? ""), offsetDays: Number(m.offsetDays ?? 0) })),
        };
      });
    res.json({ templates, configKey: "paymentMilestone.scheduleTemplates" });
  } catch (e) {
    next(e);
  }
});

/**
 * Backend-authoritative capacity math for the S1 intake form. Given a proposed guest
 * composition + optional maxCapacity ceiling, returns:
 *   - `chargeableOccupants`: adults + children in the pricing ADULT band (>= childMaxAge+1)
 *   - `allowedRoomCounts`: `{ min, max }` envelope the operator's number-of-rooms dropdown
 *     must render (min = ceil(CO / maxCap), max = min(CO, registered rooms))
 *   - `hotelRoomCount` / `hotelMaxOccupants` / `exceedsHotelCapacity`: the live room-registry
 *     ceiling — a party larger than the hotel can sleep is flagged here AND rejected by the
 *     same check inside validateCapacity at create-entry time. Counts come from the Room /
 *     RoomType tables (never config), so admin room edits move them immediately.
 *
 * Kept as an endpoint so ANY frontend (main testing UI + the friend's real UI) can consume
 * the same computation without duplicating the classification logic. Business logic — age
 * bands, occupancy math — lives here on the backend.
 *
 * Body: `{ adults, childAges: number[], maxCapacity? }`. Response: `{ chargeableOccupants,
 * allowedRoomCounts: { min, max }, bandBreakdown: { young, child, adult }, maxCapacityUsed,
 * hotelRoomCount, hotelMaxOccupants, exceedsHotelCapacity }`.
 */
/**
 * Can this bed request be met? (2026-09-19) — the SAME check intake applies on save, so the
 * desk never re-derives it. Body `{ request: { KING: 3, TWIN: 2 }, roomIds? }`: without
 * `roomIds` it is judged against every room in the hotel (intake); with them, against those
 * rooms only (the rooms picked at Inquiry). Answers `stock` too — how many rooms can take each
 * setup — which the intake form prints as its "up to N" ceilings.
 */
const bedRequestCheckSchema = z.object({
  request: z.record(z.string(), z.coerce.number().int().min(0).max(200)).default({}),
  roomIds: z.array(z.string().min(1)).max(500).optional(),
});
lookupsRouter.post("/lookups/bed-request-check", L1, validateBody(bedRequestCheckSchema), async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof bedRequestCheckSchema>;
    const request: Record<string, number> = {};
    for (const [k, v] of Object.entries(body.request)) {
      const t = k.trim().toUpperCase();
      if (v > 0) request[t] = (request[t] ?? 0) + v;
    }
    const rooms = await loadRoomBedOptions(prisma, body.roomIds);
    res.json(checkBedRequestAgainstRooms(request, rooms));
  } catch (e) {
    next(e);
  }
});

lookupsRouter.post("/lookups/allowed-room-counts", L1, async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const adults = Number.isFinite(Number(body.adults)) ? Math.max(0, Number(body.adults)) : 0;
    const childAges = Array.isArray(body.childAges)
      ? body.childAges.map((a: unknown) => Number(a)).filter((n: number) => Number.isFinite(n) && n >= 0)
      : [];
    const bundle = await loadChildPolicyBundle(prisma);
    const hotelInventory = await loadHotelInventorySnapshot(prisma);
    // Default divisor = the largest maxCapacity across the hotel's room types — the SAME
    // fallback createEntry's validateCapacity uses, so the envelope this endpoint offers is
    // exactly the envelope the create-entry check accepts (was a hardcoded 3).
    let maxCapacity =
      body.maxCapacity != null && Number.isFinite(Number(body.maxCapacity)) ? Math.max(1, Number(body.maxCapacity)) : null;
    if (maxCapacity == null) {
      const largest = await prisma.roomType.aggregate({ _max: { maxCapacity: true } });
      maxCapacity = largest._max.maxCapacity ?? 3;
    }
    const chargeableOccupants = computeChargeableOccupants({ adults, childAges }, bundle);
    const allowedRoomCounts = computeAllowedRoomCounts(chargeableOccupants, maxCapacity, hotelInventory.bookableRoomCount);
    // Party physically can't fit: either it out-sleeps the whole hotel, or the minimum rooms
    // it needs exceeds the rooms that exist. Mirrors validateCapacity's OVER_HOTEL_CAPACITY /
    // empty-envelope BLOCKs so the form can refuse before the create call does.
    const exceedsHotelCapacity =
      chargeableOccupants > hotelInventory.maxSleepableOccupants ||
      (chargeableOccupants > 0 && allowedRoomCounts.min > allowedRoomCounts.max);
    // Extra transparency: give the caller the per-band breakdown so it can render its own
    // "1 adult, 2 kids under 11, 1 teen" hint without re-classifying ages client-side.
    const bandBreakdown = { young: 0, child: 0, adult: adults };
    const youngMax = bundle.ageBands.youngChildMaxAge;
    const childMax = bundle.ageBands.childMaxAge;
    for (const age of childAges) {
      if (age > childMax) bandBreakdown.adult++;
      else if (age > youngMax) bandBreakdown.child++;
      else bandBreakdown.young++;
    }
    res.json({
      chargeableOccupants,
      allowedRoomCounts,
      suggestedRoomCount: suggestRoomCount(chargeableOccupants, allowedRoomCounts),
      bandBreakdown,
      maxCapacityUsed: maxCapacity,
      hotelRoomCount: hotelInventory.bookableRoomCount,
      hotelMaxOccupants: hotelInventory.maxSleepableOccupants,
      exceedsHotelCapacity,
    });
  } catch (e) {
    next(e);
  }
});

// `limit` rides along so a caller can tell a capped list from a complete one without mirroring
// the number: receiving exactly `limit` rows means the roster was cut. A blank `q` lists all
// active parties, which is what lets the desk picker open as a browsable dropdown.
/**
 * Who has rung before with this number or email (2026-10-27): earlier enquiries' callers and the
 * agencies' and companies' own people and numbers, each with the party they ring for and the
 * guests they brought. `q` is a phone (4+ digits) or an email; `exclude` leaves the booking's own
 * enquiry out. Read-only.
 */
lookupsRouter.get("/lookups/callers", L1, async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await lookupCallers(prisma, {
        q: String(req.query.q ?? ""),
        excludeInquiryId: req.query.exclude ? String(req.query.exclude) : null,
      }),
    );
  } catch (e) { next(e); }
});

lookupsRouter.get("/lookups/travel-agents/search", L1, async (req, res, next) => {
  try {
    const q = String(req.query.q ?? "");
    res.json({ matches: await travelAgentSvc.searchTravelAgents(prisma, q), limit: PARTY_LOOKUP_LIMIT });
  } catch (e) { next(e); }
});

lookupsRouter.get("/lookups/corporate-accounts/search", L1, async (req, res, next) => {
  try {
    const q = String(req.query.q ?? "");
    res.json({ matches: await corporateSvc.searchCorporateAccounts(prisma, q), limit: PARTY_LOOKUP_LIMIT });
  } catch (e) { next(e); }
});

/**
 * Append a contact person to a standing party, at L1.
 *
 * Every other write to a TravelAgent / CorporateAccount is L4-only, deliberately — these carry the
 * negotiated rate cards. Appending a contact is the one carve-out: a new person at the agency comes
 * up during an intake call, and the number is only worth capturing if the operator taking the call
 * can store it. The authority granted is append-only — no rename, no removal, no touching any
 * commercial field — and each append is audited + snapshotted like any admin write, so an L4 can
 * see who added what and revert it from the Versions tab.
 *
 * Idempotent by phone: re-posting a number the party already has returns it with `added: false`.
 */
const addContactSchema = z.object({
  title: z.string().trim().max(20).optional().nullable(),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(50).optional().nullable(),
  email: z.string().trim().max(200).optional().nullable(),
});

/**
 * File a NEW agency from the desk (2026-09-29) — the name and the contact the caller gives, active,
 * with no rate package (the admin's to set). The one L1 write that creates a party; everything
 * else on an agency stays L4 because it carries the negotiated rates.
 */
const newAgencySchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(50).optional().nullable(),
  email: z.string().trim().email().max(200).optional().nullable().or(z.literal("")),
});

lookupsRouter.post("/lookups/travel-agents", L1, validateBody(newAgencySchema), async (req, res, next) => {
  try {
    const created = await travelAgentSvc.createTravelAgentFromDesk(prisma, req.body, req.actor!.actorId);
    res.status(201).json(created);
  } catch (e) {
    next(e);
  }
});

lookupsRouter.post(
  "/lookups/travel-agents/:id/contacts",
  L1,
  validateBody(addContactSchema),
  async (req, res, next) => {
    try {
      const result = await travelAgentSvc.addTravelAgentContact(
        prisma,
        req.params.id,
        req.body,
        req.actor!.actorId,
      );
      res.status(result.added ? 201 : 200).json({
        contact: result.contact,
        added: result.added,
        coordinators: result.agent.coordinators ?? [],
      });
    } catch (e) { next(e); }
  },
);

lookupsRouter.post(
  "/lookups/corporate-accounts/:id/contacts",
  L1,
  validateBody(addContactSchema),
  async (req, res, next) => {
    try {
      const result = await corporateSvc.addCorporateAccountContact(
        prisma,
        req.params.id,
        req.body,
        req.actor!.actorId,
      );
      res.status(result.added ? 201 : 200).json({
        contact: result.contact,
        added: result.added,
        coordinators: result.account.coordinators ?? [],
      });
    } catch (e) { next(e); }
  },
);

/**
 * The packages a party can be quoted on, for the S1 picker.
 *
 * L1 because front desk choose the package while taking the booking. The admin equivalent
 * (`/api/admin/rate-packages`) is L4 and also exposes history and the COMMON package; this one
 * returns only what is currently sellable for one party, default first.
 *
 * An empty list means the party has no package of its own — pricing falls back to the COMMON
 * package, so the desk should say so rather than block.
 */
lookupsRouter.get("/lookups/rate-packages", L1, async (req, res, next) => {
  try {
    const travelAgentId = typeof req.query.travelAgentId === "string" && req.query.travelAgentId ? req.query.travelAgentId : null;
    const corporateAccountId = typeof req.query.corporateAccountId === "string" && req.query.corporateAccountId ? req.query.corporateAccountId : null;
    const items = await listPackagesForParty(prisma, { travelAgentId, corporateAccountId });
    res.json({ items, count: items.length });
  } catch (e) { next(e); }
});

/**
 * Which ways an apartment stay of these dates may be let (2026-11-25): monthly for at least a whole
 * month (to the same date the month after), weekly for at least seven nights, else by the night.
 */
lookupsRouter.get("/lookups/apartment-plans", L1, async (req, res, next) => {
  try {
    const ci = typeof req.query.checkIn === "string" && YMD_APT.test(req.query.checkIn) ? req.query.checkIn : null;
    const co = typeof req.query.checkOut === "string" && YMD_APT.test(req.query.checkOut) ? req.query.checkOut : null;
    if (!ci || !co) { res.status(400).json({ message: "Give the check-in and check-out as YYYY-MM-DD" }); return; }
    res.json(plansForStay(ci, co));
  } catch (e) { next(e); }
});

/**
 * How many apartments a party may ask for (2026-11-25): each count up to the apartments offered, what
 * that many sleep at most and whether the party fits, and the fewest that do (lib/apartment-count.ts).
 */
lookupsRouter.get("/lookups/apartment-counts", L1, async (req, res, next) => {
  try {
    const guests = Math.max(0, Math.floor(Number(req.query.guests ?? 0)) || 0);
    const { apartmentCountChoices, offeredApartmentSizes } = await import("../../lib/apartment-count.js");
    res.set("Cache-Control", "no-store").json({ guests, ...apartmentCountChoices(await offeredApartmentSizes(prisma), guests) });
  } catch (e) { next(e); }
});

/**
 * The hotel's apartments offered by the week or the month (2026-11-25), with their rates as the bill
 * reads them. L1: the desk shows them while a stay is taken.
 */
lookupsRouter.get("/lookups/apartment-packages", L1, async (req, res, next) => {
  try {
    const list = await listApartmentPackages(prisma, { activeOnly: true });
    // With dates (the new inquiry, before there is a booking): what each package comes to for them.
    const ci = typeof req.query.checkIn === "string" && YMD_APT.test(req.query.checkIn) ? req.query.checkIn : null;
    const co = typeof req.query.checkOut === "string" && YMD_APT.test(req.query.checkOut) ? req.query.checkOut : null;
    const plans = ci && co && co > ci ? plansForStay(ci, co) : null;
    const rule = { serviceChargeRate: list.serviceChargeRate, gstRate: list.gstRate };
    res.set("Cache-Control", "no-store").json({
      ...list,
      stay: plans ? { checkInDate: ci, checkOutDate: co, nights: plans.nights } : null,
      plans,
      packages: list.packages.map((p) => ({
        ...p,
        forStay: plans
          ? {
              MONTHLY: plans.monthly ? rentForStay({ plan: "MONTHLY", checkIn: ci!, checkOut: co!, weeklyRate: p.weekly.rate, monthlyRate: p.monthly.rate, rule }) : null,
              WEEKLY: plans.weekly ? rentForStay({ plan: "WEEKLY", checkIn: ci!, checkOut: co!, weeklyRate: p.weekly.rate, monthlyRate: p.monthly.rate, rule }) : null,
            }
          : null,
      })),
    });
  } catch (e) { next(e); }
});

/**
 * The rates a booking is priced on, as one sheet (2026-11-05): the party's package, the hotel's common
 * one, or the published rates and the house tariff. Takes the choice as it stands on the desk, saved
 * or not, so the sheet follows a pick before it is on record. Read-only.
 */
const YMD = /^\d{4}-\d{2}-\d{2}$/;
lookupsRouter.get("/lookups/rate-sheet", L1, async (req, res, next) => {
  try {
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    const travelAgentId = text(req.query.travelAgentId);
    const corporateAccountId = text(req.query.corporateAccountId);
    if (travelAgentId && corporateAccountId) {
      res.status(400).json({ message: "A booking comes through a travel agent or a company, not both" });
      return;
    }
    const checkIn = text(req.query.checkIn);
    const checkOut = text(req.query.checkOut);
    const stay =
      checkIn && checkOut && YMD.test(checkIn) && YMD.test(checkOut) && checkIn < checkOut
        ? { checkIn: new Date(`${checkIn}T00:00:00.000Z`), checkOut: new Date(`${checkOut}T00:00:00.000Z`) }
        : undefined;
    const sheet = await buildRateSheet(prisma, { travelAgentId, corporateAccountId, ratePackageId: text(req.query.ratePackageId), stay });
    res.setHeader("Cache-Control", "no-store");
    res.json(sheet);
  } catch (e) { next(e); }
});
