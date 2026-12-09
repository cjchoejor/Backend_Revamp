"use client";

/**
 * The halls and the hotel's own rates for them (2026-12-10, docs/claude-notes/events-and-catering.md):
 * how many each takes, what comes with it, the rate by the full day, the half day and the hour (a rate
 * left blank is not offered that way), and the time kept free between two events. A company's own
 * terms for a hall are on its price list.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import { ApiError } from "@/lib/api/client";
import { listSpaces, updateSpace, type SpaceAdmin } from "@/lib/api/admin";

type Row = { name: string; capacity: string; comesWith: string; full: string; half: string; hour: string; gap: string };
const rowOf = (h: SpaceAdmin): Row => ({
  name: h.name, capacity: String(h.capacity), comesWith: h.comesWith ?? "",
  full: two(h.fullDayRate), half: two(h.halfDayRate), hour: two(h.hourlyRate), gap: String(h.turnaroundMinutes ?? 60),
});
/** A stored rate as the desk writes money: two decimals ("10000" → "10000.00"). */
const two = (v: string | null | undefined) => (v == null || v === "" ? "" : Number(v).toFixed(2));
const blankToNull = (v: string) => (v.trim() === "" ? null : v.trim());

export function HallsEditor() {
  const { session } = useSession();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["admin", "spaces"], queryFn: () => listSpaces(session!), enabled: !!session });
  const halls = (q.data?.items ?? []).filter((s) => s.spaceType === "HALL");
  const [rows, setRows] = useState<Record<string, Row>>({});
  useEffect(() => {
    setRows((r) => {
      const next = { ...r };
      for (const h of halls) if (!next[h.id]) next[h.id] = rowOf(h);
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data]);

  const saveM = useMutation({
    mutationFn: async (h: SpaceAdmin) => {
      const r = rows[h.id];
      const cap = Number(r.capacity);
      if (!r.name.trim()) throw new Error("Give the hall a name");
      if (!Number.isInteger(cap) || cap < 1) throw new Error("Say how many people the hall takes");
      const gap = Number(r.gap);
      if (!Number.isInteger(gap) || gap < 0) throw new Error("The time between events is in whole minutes");
      return updateSpace(session!, h.id, {
        name: r.name.trim(), capacity: cap, comesWith: r.comesWith.trim() || null,
        fullDayRate: blankToNull(r.full), halfDayRate: blankToNull(r.half), hourlyRate: blankToNull(r.hour), turnaroundMinutes: gap,
      });
    },
    onSuccess: (_d, h) => {
      toast.success(`${rows[h.id]?.name ?? h.name} saved`);
      void qc.invalidateQueries({ queryKey: ["admin", "spaces"] });
      void qc.invalidateQueries({ queryKey: ["halls"] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : (e as Error).message),
  });

  const set = (id: string, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id], ...patch } }));
  const changed = (h: SpaceAdmin) => {
    const a = rows[h.id];
    const b = rowOf(h);
    return !!a && (Object.keys(b) as Array<keyof Row>).some((k) => String(a[k]).trim() !== String(b[k]).trim());
  };

  return (
    <div className="space-y-3">
      {q.isLoading ? <p className="admin-muted text-sm">Loading the halls…</p> : null}
      {!q.isLoading && halls.length === 0 ? <p className="text-sm"><strong>No halls yet.</strong> Add one under Rooms and spaces › Spaces.</p> : null}
      {halls.length ? (
        <div className="admin-panel overflow-x-auto p-4">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Hall</th><th>People</th><th>Comes with</th>
                <th className="text-right">Full day</th><th className="text-right">Half day</th><th className="text-right">Per hour</th>
                <th>Kept free between events</th><th />
              </tr>
            </thead>
            <tbody>
              {halls.map((h) => {
                const r = rows[h.id] ?? rowOf(h);
                return (
                  <tr key={h.id}>
                    <td><input className="admin-input" style={{ minWidth: 130 }} value={r.name} onChange={(e) => set(h.id, { name: e.target.value })} aria-label="Hall name" /></td>
                    <td><input className="admin-input" style={{ width: 70 }} type="number" min={1} value={r.capacity} onChange={(e) => set(h.id, { capacity: e.target.value })} aria-label="People" /></td>
                    <td><input className="admin-input" style={{ minWidth: 220 }} value={r.comesWith} placeholder="Projector, sound, WiFi" onChange={(e) => set(h.id, { comesWith: e.target.value })} aria-label="Comes with" /></td>
                    <td><input className="admin-input text-right" style={{ width: 110 }} inputMode="decimal" placeholder="not offered" value={r.full} onChange={(e) => set(h.id, { full: e.target.value })} aria-label="Full day" /></td>
                    <td><input className="admin-input text-right" style={{ width: 110 }} inputMode="decimal" placeholder="not offered" value={r.half} onChange={(e) => set(h.id, { half: e.target.value })} aria-label="Half day" /></td>
                    <td><input className="admin-input text-right" style={{ width: 110 }} inputMode="decimal" placeholder="not offered" value={r.hour} onChange={(e) => set(h.id, { hour: e.target.value })} aria-label="Per hour" /></td>
                    <td><input className="admin-input" style={{ width: 80 }} type="number" min={0} step={15} value={r.gap} onChange={(e) => set(h.id, { gap: e.target.value })} aria-label="Minutes kept free" /> <span className="admin-muted text-xs">min</span></td>
                    <td className="text-right">
                      <button type="button" className="admin-btn" disabled={!changed(h) || saveM.isPending} onClick={() => saveM.mutate(h)}>
                        Save
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="admin-muted mt-2 text-xs">Rates are before service charge and GST. A company&rsquo;s own terms for the halls are on its price list.</p>
        </div>
      ) : null}
    </div>
  );
}
