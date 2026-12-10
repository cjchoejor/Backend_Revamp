/**
 * Phone notifications (2026-12-01, the client: "sometimes these approvals happen at night when she's
 * sleeping, and she can't open her computer just to approve"). A phone that signed up (the phone
 * view's "Turn on notifications") is told when an ask waits for its person, through the phone's own
 * push service (Apple's or Google's), signed with the hotel's key pair (VAPID, made on first use and
 * kept in `web_push_keys`). A phone the push service says is gone is forgotten.
 *
 * Who is told is Admin › Rules › Who approves: everyone whose role may answer that kind of ask, and
 * who has a phone signed up. Sending never fails an act: an ask is recorded whether or not a phone
 * was reached.
 */
import webpush from "web-push";
import type { PrismaClient } from "@prisma/client";
import { readApprovalRoles, type ApprovalAct } from "./approval-roles.js";
import { guestDisplayName } from "./guest-display-name.js";

const KEY_ID = "default";
let cached: { publicKey: string; privateKey: string; subject: string } | null = null;

/** The hotel's key pair for its notifications — made the first time it is needed. */
export async function vapidKeys(prisma: PrismaClient) {
  if (cached) return cached;
  let row = await prisma.webPushKey.findUnique({ where: { id: KEY_ID } });
  if (!row) {
    const k = webpush.generateVAPIDKeys();
    row = await prisma.webPushKey.upsert({ where: { id: KEY_ID }, create: { id: KEY_ID, publicKey: k.publicKey, privateKey: k.privateKey }, update: {} });
  }
  const hotel = await prisma.hotelProfile.findFirst({ select: { primaryEmail: true } }).catch(() => null);
  const email = hotel?.primaryEmail?.trim();
  cached = { publicKey: row.publicKey, privateKey: row.privateKey, subject: email && /^[^\s@]+@[^\s@]+$/.test(email) ? `mailto:${email}` : "mailto:pms@legphel.local" };
  return cached;
}

/** `badge`: the number for the app's icon — the asks waiting for this person's answer. */
export type PushMessage = { title: string; body: string; url: string; tag?: string; badge?: number };

/** Sends to every phone these people signed up. */
export async function pushToStaff(prisma: PrismaClient, staffIds: string[], msg: PushMessage): Promise<{ sent: number; removed: number; failed: number }> {
  const subs = staffIds.length ? await prisma.pushSubscription.findMany({ where: { staffUserId: { in: staffIds } } }) : [];
  if (!subs.length) return { sent: 0, removed: 0, failed: 0 };
  const keys = await vapidKeys(prisma);
  const payload = JSON.stringify(msg);
  let sent = 0;
  let removed = 0;
  let failed = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
          vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: 12 * 3600,
          urgency: "high",
        });
        sent++;
        await prisma.pushSubscription.update({ where: { id: s.id }, data: { lastSentAt: new Date() } }).catch(() => undefined);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) {
          await prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
          removed++;
        } else {
          failed++;
          console.warn(`[push] a notification was not delivered (${code ?? (e as Error).message})`);
        }
      }
    }),
  );
  return { sent, removed, failed };
}

const ASK_WORDS: Record<ApprovalAct, string> = {
  CHECKIN_PAY_LATER: "Pay the rest of the bill later",
  LEAVE_OWING: "Leave owing",
  CHARGE_CORRECTION: "Correct a charge on a settled bill",
  NEGOTIATION_CHANGE: "Change a booking whose quotation went out",
  ROOM_REMOVE: "Remove a room booked by mistake",
  ROOM_ADD: "Add a room to a stay",
  LEAVING_EARLY: "A guest leaving early",
  WAIVE_EARLY_FEE: "Waive the early departure fee",
  PACKAGE_CHANGE: "Change the package",
  PACKAGE_CHANGE_IN_HOUSE: "Change the package of guests in house",
  EVENT_CHECK: "Check an event before Reserve",
  CHECKIN_WITHOUT_ID: "Check in without ID",
  CHECKOUT_WITHOUT_ID: "Leave without ID",
};

/** How many asks wait, by the act each needs — live bookings only, as the desk's lists. */
async function waitingByAct(prisma: PrismaClient): Promise<Partial<Record<ApprovalAct, number>>> {
  const live = { entry: { status: "ACTIVE" as const } };
  const [payLater, owing, correction, change, removal, idIn, idOut] = await Promise.all([
    prisma.checkInPaymentDeferral.count({ where: { status: "REQUESTED", ...live } }),
    prisma.leaveOwingRequest.count({ where: { status: "REQUESTED", ...live } }),
    prisma.chargeCorrectionRequest.count({ where: { status: "REQUESTED", ...live } }),
    prisma.negotiationAmendmentRequest.count({ where: { state: "REQUESTED", ...live } }),
    prisma.roomRemovalRequest.count({ where: { status: "REQUESTED", ...live } }),
    prisma.idWaiverRequest.count({ where: { status: "REQUESTED", kind: "CHECK_IN", ...live } }),
    prisma.idWaiverRequest.count({ where: { status: "REQUESTED", kind: "CHECK_OUT", ...live } }),
  ]);
  return {
    CHECKIN_PAY_LATER: payLater,
    LEAVE_OWING: owing,
    CHARGE_CORRECTION: correction,
    NEGOTIATION_CHANGE: change,
    ROOM_REMOVE: removal,
    CHECKIN_WITHOUT_ID: idIn,
    CHECKOUT_WITHOUT_ID: idOut,
  };
}

/**
 * An ask waits: tell whoever may answer it, on their phones — "Check in without ID · Pema Nightarrival
 * · “guest is drunk …”". Never throws; the one who asked is not told.
 */
export async function pushAskToApprovers(
  prisma: PrismaClient,
  input: { act: ApprovalAct; entryId: string; message?: string | null; askedBy?: string | null },
): Promise<void> {
  try {
    const roles = await readApprovalRoles(prisma, input.act);
    const staff = (
      await prisma.staffUser.findMany({ where: { isActive: true, actorLevel: { in: roles.levels as never } }, select: { id: true, actorLevel: true } })
    ).filter((s) => s.id !== input.askedBy);
    if (!staff.length) return;
    const entry = await prisma.entry.findUnique({
      where: { id: input.entryId },
      select: { guestProfile: { select: { title: true, firstName: true, lastName: true } }, inquiry: { select: { callerTitle: true, callerFirstName: true, callerLastName: true } } },
    });
    const name =
      guestDisplayName(entry?.guestProfile) ||
      guestDisplayName({ title: entry?.inquiry?.callerTitle, firstName: entry?.inquiry?.callerFirstName, lastName: entry?.inquiry?.callerLastName }) ||
      input.entryId;
    const said = input.message?.trim();
    // The number on each person's app icon: every ask waiting that their role may answer.
    const counts = await waitingByAct(prisma);
    const levelsOf = new Map<ApprovalAct, string[]>();
    for (const act of Object.keys(counts) as ApprovalAct[]) levelsOf.set(act, (await readApprovalRoles(prisma, act)).levels);
    const badgeFor = (level: string) => (Object.keys(counts) as ApprovalAct[]).reduce((n, act) => n + (levelsOf.get(act)?.includes(level) ? counts[act] ?? 0 : 0), 0);
    const byLevel = new Map<string, string[]>();
    for (const s of staff) byLevel.set(s.actorLevel, [...(byLevel.get(s.actorLevel) ?? []), s.id]);
    for (const [level, ids] of byLevel) {
      await pushToStaff(prisma, ids, {
        title: `Waiting for your answer · ${ASK_WORDS[input.act]}`,
        body: [name, said ? `“${said.length > 120 ? `${said.slice(0, 120)}…` : said}”` : null].filter(Boolean).join(" · "),
        url: "/m/approvals",
        tag: `ask-${input.act}-${input.entryId}`,
        badge: badgeFor(level),
      });
    }
  } catch (e) {
    console.warn(`[push] the approvers were not told (${(e as Error).message})`);
  }
}
