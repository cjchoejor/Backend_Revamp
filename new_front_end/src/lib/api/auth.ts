import type { Session } from "@/types/session";
import type { AuthenticateResponse } from "@/types/api";
import { apiRequest } from "./client";

export async function authenticate(username: string, pin: string, terminalId: string) {
  return apiRequest<AuthenticateResponse>("/api/auth/authenticate", {
    method: "POST",
    body: { username, pin, terminalId },
  });
}

/** The person signed in chooses their own PIN (2026-12-01). */
export async function changeMyPin(session: Session, body: { currentPin: string; newPin: string }) {
  return apiRequest<{ changed: boolean }>("/api/me/pin", { method: "POST", session, body });
}

export async function lockSession(sessionId: string, actorId: string) {
  return apiRequest<{ sessionId: string; status: string }>("/api/auth/lock", {
    method: "POST",
    body: { sessionId, actorId },
  });
}

export async function logoutSession(sessionId: string) {
  return apiRequest<{ sessionId: string; status: string }>("/api/auth/logout", {
    method: "POST",
    body: { sessionId },
  });
}
