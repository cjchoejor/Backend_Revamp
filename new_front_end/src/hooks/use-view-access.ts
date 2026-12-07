"use client";

import { useQuery } from "@tanstack/react-query";
import { useSession } from "@/hooks/use-session";
import { getViewAccess } from "@/lib/api/pos";

/**
 * Who may see what (2026-12-07) — the admin console's toggles as the server reads them, so the desk
 * shows the POS tab exactly when its reads are allowed. Read again every minute: an admin's change
 * reaches an open desk without a reload.
 */
export function useViewAccess() {
  const { session } = useSession();
  const q = useQuery({
    queryKey: ["lookups", "view-access", session?.userId ?? null],
    queryFn: () => getViewAccess(session!),
    enabled: !!session,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return q.data?.areas ?? null;
}
