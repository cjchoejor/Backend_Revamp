"use client";

/**
 * The open booking keeps itself up to date (2026-12-01, operator: "it's been sometime since I've
 * approved it, why hasn't the screen updated … it should have updated without the user having to
 * refresh the website, it should be done like that for all approvals"; the standing rule: users never
 * refresh a page to see what changed).
 *
 * Every 8 s, while the tab is in view, the booking's stamp is read — the newest History line of the
 * booking and its trip, and each stay's version (`GET /api/entries/:id/stamp`). When it moves, every
 * read that belongs to the booking or a stay of its trip is read again: an ask answered on a phone, a
 * change made on another screen, a night the system posted. The first read is what was already there.
 * Reading again changes no typed field and never moves the page.
 */
import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/hooks/use-session";
import { apiRequest } from "@/lib/api/client";

export function useLiveBooking(entryId: string | null | undefined): void {
  const { session } = useSession();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["booking-stamp", entryId],
    queryFn: () => apiRequest<{ stamp: string; entryIds: string[] }>(`/api/entries/${entryId}/stamp`, { session: session! }),
    enabled: !!session && !!entryId,
    staleTime: 0,
    refetchInterval: 8_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
  const last = useRef<string | null>(null);
  useEffect(() => {
    const now = q.data?.stamp;
    if (!now) return;
    const before = last.current;
    last.current = now;
    if (before == null || before === now) return;
    const ids = new Set(q.data?.entryIds ?? (entryId ? [entryId] : []));
    void qc.invalidateQueries({
      predicate: (query) => query.queryKey[0] !== "booking-stamp" && query.queryKey.some((k) => typeof k === "string" && ids.has(k)),
    });
    // The lists the desk reads too (the bell, the waiting asks).
    void qc.invalidateQueries({ queryKey: ["desk-bookings"] });
    void qc.invalidateQueries({ queryKey: ["desk-approvals"] });
  }, [q.data, entryId, qc]);
}
