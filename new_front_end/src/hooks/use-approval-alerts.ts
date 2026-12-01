"use client";

/**
 * The asks waiting for this person's answer, kept in view while the site is open (2026-12-01): read
 * every 20 s (and at once when the tab comes back), their number on the app's icon and the tab's, and
 * — where the page asks for it — a two-second ring and a note when a new one arrives. The first read
 * is what was already there, not news.
 */
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import { useApprovals } from "@/hooks/use-approvals";
import { listDeskApprovals } from "@/lib/api/desk";
import { APPROVAL_KIND_WORD } from "@/lib/ds/approvals";
import { showIconCount } from "@/lib/ds/app-badge";
import { playChime, readyChimeOnFirstTouch } from "@/lib/ds/chime";
import { rowNameOf } from "@/lib/ds/status";

/** The asks, waiting and answered in the last `days` — shared by the phone's pages and its tab count. */
export function useApprovalsList(days = 7, enabled = true) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["desk-approvals", days],
    queryFn: () => listDeskApprovals(session!, { days }),
    enabled: !!session && enabled,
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

export function useApprovalAlerts(opts: { enabled: boolean; ring: boolean }) {
  const q = useApprovalsList(7, opts.enabled);
  const may = useMayAnswer();
  const mine = (q.data?.waiting ?? []).filter((a) => may(a.act));
  const count = mine.length;
  const keys = mine.map((a) => `${a.kind}:${a.id}`).sort().join("|");
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (opts.ring) readyChimeOnFirstTouch();
  }, [opts.ring]);

  useEffect(() => {
    if (!opts.enabled || !q.data) return;
    showIconCount(count);
  }, [count, opts.enabled, q.data]);

  useEffect(() => {
    if (!opts.enabled || !q.data) return;
    const now = new Set(mine.map((a) => `${a.kind}:${a.id}`));
    const before = seen.current;
    seen.current = now;
    if (!before || !opts.ring) return;
    const fresh = mine.filter((a) => !before.has(`${a.kind}:${a.id}`));
    if (!fresh.length) return;
    playChime();
    const a = fresh[0];
    toast.warning(`Waiting for your answer · ${APPROVAL_KIND_WORD[a.kind]}`, {
      description: [a.booking ? rowNameOf(a.booking) : a.entryId, a.message ? `“${a.message}”` : null].filter(Boolean).join(" · "),
      duration: 10_000,
    });
    // keys stands for mine
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, opts.enabled, opts.ring, q.data]);

  // Signed out or no longer theirs to answer: the icon goes back to plain.
  useEffect(() => () => showIconCount(0), []);

  return { query: q, mine, count };
}
