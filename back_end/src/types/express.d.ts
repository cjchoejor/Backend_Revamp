import type { RequestActor } from "./actor.js";

/** A restaurant till, authenticated by its key on /api/pos/till/* (2026-12-04). Never a staff actor. */
export type RequestTill = {
  tillId: string;
  tillName: string;
  billPrefix: string;
  outletId: string;
  outletCode: string;
  outletName: string;
  outletLegacyName: string | null;
  outletLineType: string;
  outletAllowsRoomCharges: boolean;
};

declare global {
  namespace Express {
    interface Request {
      actor?: RequestActor;
      till?: RequestTill;
    }
  }
}

export {};
