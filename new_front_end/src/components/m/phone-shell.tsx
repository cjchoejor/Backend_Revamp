"use client";

/**
 * The phone view's frame (2026-12-01, the client: "when she signs into the website from a phone, she
 * can approve there … see the dashboard, see some bookings and notification, and do approvals").
 * A bar along the top (the hotel, who is signed in, a menu with Sign out and the full desk) and four
 * tabs along the bottom: Home · Approvals · Alerts · Bookings. Signed out, it goes to sign in and
 * comes back here.
 */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession, redirectToLogin } from "@/hooks/use-session";
import { goToSignIn } from "@/lib/auth/sign-out";
import { logoutSession } from "@/lib/api/auth";
import { listDeskApprovals } from "@/lib/api/desk";
import { useApprovals } from "@/hooks/use-approvals";
import { useNoSelectAfterOpen } from "@/hooks/use-no-select-after-open";
import { Icon, IconSprite, type IconName } from "@/design-system";

const ROLE_WORD: Record<string, string> = { L1: "Front desk", L2: "FOM", L3: "GM", L4: "Administrator" };

/** The asks on the phone — read every 20 s, shared by the tab's count and the pages. */
export function usePhoneApprovals(days = 7) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["desk-approvals", days],
    queryFn: () => listDeskApprovals(session!, { days }),
    enabled: !!session,
    staleTime: 0,
    refetchInterval: 20_000,
    refetchOnWindowFocus: true,
  });
}

/** May the person signed in answer this ask? The admin console's rule (Who approves). */
export function useMayAnswer() {
  const acts = useApprovals().data?.acts ?? null;
  return (act: string) => !!acts?.[act as keyof typeof acts]?.may;
}

export function PhoneShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/m";
  const { session, isLoading, isAuthenticated, clearSession, recheck } = useSession();
  const [redirecting, setRedirecting] = useState(false);
  const [menu, setMenu] = useState(false);
  useNoSelectAfterOpen();
  const approvals = usePhoneApprovals();
  const may = useMayAnswer();
  const mine = (approvals.data?.waiting ?? []).filter((a) => may(a.act)).length;

  useEffect(() => {
    if (isLoading || isAuthenticated || redirecting) return;
    let cancelled = false;
    void recheck().then((s) => {
      if (cancelled || s) return;
      setRedirecting(true);
      goToSignIn();
    });
    return () => {
      cancelled = true;
    };
  }, [isLoading, isAuthenticated, redirecting, recheck]);

  useEffect(() => setMenu(false), [pathname]);

  if (isLoading || !session) {
    return (
      <div className="ds phone" style={{ display: "grid", placeItems: "center" }}>
        <p className="meta">{redirecting ? "Taking you to sign in…" : "Opening…"}</p>
      </div>
    );
  }

  const name = session.displayName ?? session.username ?? session.userId;
  const signOut = async () => {
    try {
      await logoutSession(session.sessionId);
    } catch {
      /* the session may already be over */
    }
    await clearSession();
    await redirectToLogin();
  };
  const on = (href: string) => (href === "/m" ? pathname === "/m" : pathname === href || pathname.startsWith(`${href}/`));
  const tabs: Array<{ href: string; label: string; ic: IconName; n?: number }> = [
    { href: "/m", label: "Home", ic: "bed" },
    { href: "/m/approvals", label: "Approvals", ic: "check", n: mine },
    { href: "/m/notifications", label: "Alerts", ic: "bell" },
    { href: "/m/bookings", label: "Bookings", ic: "file" },
  ];

  return (
    <div className="ds phone" data-ds-overlays>
      <IconSprite />
      <header className="ph-top" style={{ position: "sticky" }}>
        <Link href="/m" className="mark" aria-label="Home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/logo-mark.png" alt="" />
          LEGPHEL
        </Link>
        <span className="who">
          <b>{name}</b>
          <span>{ROLE_WORD[session.actorLevel] ?? session.actorLevel}</span>
        </span>
        <button type="button" className="menu-btn" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
          <Icon name="more" />
        </button>
        {menu ? (
          <div className="ph-menu" role="menu">
            <Link href="/today" role="menuitem">
              Open the full desk
            </Link>
            <button type="button" role="menuitem" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        ) : null}
      </header>
      <main className="ph-main">{children}</main>
      <nav className="ph-nav" aria-label="Phone view">
        {tabs.map((t) => (
          <Link key={t.href} href={t.href} className={on(t.href) ? "on" : undefined} aria-current={on(t.href) ? "page" : undefined}>
            <Icon name={t.ic} size="lg" />
            {t.label}
            {t.n ? <span className="n">{t.n}</span> : null}
          </Link>
        ))}
      </nav>
    </div>
  );
}
