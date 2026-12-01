import type { Session } from "@/types/session";
import { apiRequest } from "./client";

/** Phone notifications (2026-12-01): the hotel's key, this person's devices, sign up, take off, test. */
export function getPushKey(session: Session) {
  return apiRequest<{ publicKey: string }>("/api/push/key", { session });
}

export function listMyPushDevices(session: Session) {
  return apiRequest<{ items: Array<{ id: string; endpoint: string; device: string | null; createdAt: string; lastSentAt: string | null }> }>("/api/push/subscriptions", {
    session,
  });
}

export function signUpPushDevice(session: Session, body: { endpoint: string; keys: { p256dh: string; auth: string }; device: string | null }) {
  return apiRequest<{ id: string }>("/api/push/subscriptions", { method: "POST", session, body });
}

export function removePushDevice(session: Session, endpoint: string) {
  return apiRequest<{ removed: number }>("/api/push/subscriptions/remove", { method: "POST", session, body: { endpoint } });
}

export function sendTestPush(session: Session) {
  return apiRequest<{ sent: number; removed: number; failed: number }>("/api/push/test", { method: "POST", session, body: {} });
}
