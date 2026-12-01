/**
 * This phone and its notifications (2026-12-01). A phone can be told of an ask once its person turns
 * notifications on: the browser asks for permission, the page's notification worker (/sw.js) signs
 * up with the phone's push service, and the server keeps the address. On an iPhone this works only
 * from the app added to the home screen (Share → Add to Home Screen), and only over https.
 */
import type { Session } from "@/types/session";
import { getPushKey, removePushDevice, signUpPushDevice } from "@/lib/api/push";

export type PushState =
  | { kind: "unsupported"; why: "insecure" | "iphone-browser" | "browser" }
  | { kind: "blocked" }
  | { kind: "off" }
  | { kind: "on"; endpoint: string };

export function isIphone(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isHomeScreenApp(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(display-mode: standalone)").matches === true || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

export function deviceWord(): string {
  if (typeof navigator === "undefined") return "This device";
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || isIphone()) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Windows/.test(ua)) return "Windows computer";
  if (/Mac OS X/.test(ua)) return "Mac";
  return "This device";
}

async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing) return existing;
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

/** Where this device stands — read again whenever the page needs it. */
export async function readPushState(): Promise<PushState> {
  if (typeof window === "undefined") return { kind: "unsupported", why: "browser" };
  if (!window.isSecureContext) return { kind: "unsupported", why: "insecure" };
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return { kind: "unsupported", why: isIphone() && !isHomeScreenApp() ? "iphone-browser" : "browser" };
  }
  if (Notification.permission === "denied") return { kind: "blocked" };
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  return sub ? { kind: "on", endpoint: sub.endpoint } : { kind: "off" };
}

function keyBytes(base64url: string): Uint8Array {
  const pad = "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Asks the phone for permission and signs it up with the hotel. Throws with words when it cannot. */
export async function turnPushOn(session: Session): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(permission === "denied" ? "Notifications are blocked for this site — allow them in the phone's settings" : "Notifications were not allowed");
  }
  const reg = await registration();
  const { publicKey } = await getPushKey(session);
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as BufferSource });
  const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("The phone did not give an address for notifications");
  await signUpPushDevice(session, { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }, device: deviceWord() });
  return { kind: "on", endpoint: json.endpoint };
}

/** Takes this phone off: the hotel forgets it, and the phone stops listening. */
export async function turnPushOff(session: Session): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    await removePushDevice(session, sub.endpoint).catch(() => undefined);
    await sub.unsubscribe().catch(() => undefined);
  }
  return { kind: "off" };
}
