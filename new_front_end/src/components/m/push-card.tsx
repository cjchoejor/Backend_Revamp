"use client";

/**
 * Notifications on this phone (2026-12-01, the client: told at night when an ask waits). Off: a
 * button to turn them on (the phone asks for permission). On: a test, and turning them off. On an
 * iPhone in the browser, the steps to add the app to the home screen first — notifications only work
 * from there. Over plain http, says the site needs https.
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import { sendTestPush } from "@/lib/api/push";
import { readPushState, turnPushOff, turnPushOn, type PushState } from "@/lib/m/push-device";

export function PushCard({ compact }: { compact?: boolean }) {
  const { session } = useSession();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void readPushState().then((s) => alive && setState(s)).catch(() => alive && setState({ kind: "unsupported", why: "browser" }));
    return () => {
      alive = false;
    };
  }, []);
  if (!state || !session) return null;
  // Once on, the home page leaves it be; the Alerts tab keeps the switch.
  if (compact && state.kind === "on") return null;

  const run = async (f: () => Promise<PushState | void>, done?: string) => {
    setBusy(true);
    try {
      const next = await f();
      if (next) setState(next);
      if (done) toast.success(done);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "It did not work");
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === "unsupported") {
    return (
      <section className="ph-push" data-push="unsupported">
        <b>Notifications on this phone</b>
        {state.why === "iphone-browser" ? (
          <>
            <p>On an iPhone they work from the app on the home screen:</p>
            <ol>
              <li>Press Share (the square with the arrow) below.</li>
              <li>Choose Add to Home Screen, then Add.</li>
              <li>Open Legphel from the home screen and sign in.</li>
              <li>Come back here and turn notifications on.</li>
            </ol>
          </>
        ) : state.why === "insecure" ? (
          <p>They need the site opened over https. Ask whoever runs the hotel&rsquo;s server.</p>
        ) : (
          <p>This browser cannot show notifications. Use Chrome or Safari on the phone.</p>
        )}
      </section>
    );
  }

  if (state.kind === "blocked") {
    return (
      <section className="ph-push" data-push="blocked">
        <b>Notifications are blocked</b>
        <p>Allow notifications for this site in the phone&rsquo;s settings, then come back here.</p>
      </section>
    );
  }

  if (state.kind === "off") {
    return (
      <section className="ph-push" data-push="off">
        <b>Be told when an approval waits for you</b>
        <p>The phone shows a notification, even when it is locked.</p>
        <button type="button" className="ph-btn go" disabled={busy} onClick={() => void run(() => turnPushOn(session), "Notifications are on")}>
          {busy ? "Turning on…" : "Turn on notifications"}
        </button>
      </section>
    );
  }

  return (
    <section className="ph-push on" data-push="on">
      <b>Notifications are on for this phone</b>
      <div className="ph-acts">
        <button type="button" className="ph-btn" disabled={busy} onClick={() => void run(() => turnPushOff(session), "Notifications are off")}>
          Turn off
        </button>
        <button
          type="button"
          className="ph-btn go"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const out = await sendTestPush(session);
              if (!out.sent) throw new Error("The test did not reach this phone — turn notifications off and on again");
            }, "Test sent — it arrives in a moment")
          }
        >
          Send a test
        </button>
      </div>
    </section>
  );
}
