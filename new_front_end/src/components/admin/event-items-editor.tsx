"use client";

/**
 * The event items of one price list (2026-12-10, docs/claude-notes/events-and-catering.md): a
 * party's, on its package, or the hotel's own (ratePackageId null). Breakfast, lunch and dinner,
 * refreshments, day packages and extras, each with what is on it, what it is charged per and its
 * rate before tax. The "with service charge" and "with GST" figures are the server's.
 */
import { Fragment, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useSession } from "@/hooks/use-session";
import { ApiError } from "@/lib/api/client";
import {
  createCateringItem,
  listCateringItems,
  retireCateringItem,
  updateCateringItem,
  workOutPackageRates,
  type CateringItemAdmin,
  type CateringItemKind,
  type CateringUnit,
} from "@/lib/api/admin";
import { AdmField } from "@/components/admin/field-title";

export const KIND_WORDS: Array<[CateringItemKind, string]> = [
  ["BREAKFAST", "Breakfast"],
  ["LUNCH", "Lunch"],
  ["DINNER", "Dinner"],
  ["REFRESHMENT", "Refreshments"],
  ["DAY_PACKAGE", "Day packages"],
  ["EXTRA", "Extras"],
];
const KIND_ONE: Record<CateringItemKind, string> = {
  BREAKFAST: "Breakfast", LUNCH: "Lunch", DINNER: "Dinner", REFRESHMENT: "Refreshments", DAY_PACKAGE: "Day package", EXTRA: "Extra",
};
const UNIT_WORDS: Record<CateringUnit, string> = { PER_HEAD: "per head", PER_PIECE: "per piece" };

const fmt = (v: string | null | undefined) =>
  v == null || v === "" ? "—" : Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type Draft = {
  kind: CateringItemKind;
  name: string;
  description: string;
  unit: CateringUnit;
  rate: string;
  withTax: boolean;
  covers: string;
  includesHall: boolean;
};
const blank = (kind: CateringItemKind = "REFRESHMENT"): Draft => ({
  kind, name: "", description: "", unit: kind === "EXTRA" ? "PER_PIECE" : "PER_HEAD", rate: "", withTax: false, covers: "", includesHall: false,
});
const draftOf = (i: CateringItemAdmin): Draft => ({
  kind: i.kind, name: i.name, description: i.description ?? "", unit: i.unit, rate: i.rate, withTax: false,
  covers: i.covers.join(", "), includesHall: i.includesHall,
});

/** The rate the list keeps — typed, or taken out of a figure with service charge and GST in it. */
async function netRate(session: Parameters<typeof workOutPackageRates>[0], d: Draft): Promise<string> {
  const n = Number(d.rate);
  if (d.rate.trim() === "" || !Number.isFinite(n) || n < 0) throw new Error("Type the rate");
  if (!d.withTax) return d.rate.trim();
  const r = await workOutPackageRates(session, { withTaxes: { item: n } });
  return r.withoutTaxes.item;
}

function ItemFields({ d, set, kindEditable }: { d: Draft; set: (d: Draft) => void; kindEditable: boolean }) {
  return (
    <div className="grid gap-3 md:grid-cols-6">
      {kindEditable ? (
        <AdmField label="Kind">
          <select className="admin-input" value={d.kind} onChange={(e) => set({ ...d, kind: e.target.value as CateringItemKind, unit: e.target.value === "EXTRA" ? "PER_PIECE" : d.unit })}>
            {KIND_WORDS.map(([k]) => <option key={k} value={k}>{KIND_ONE[k]}</option>)}
          </select>
        </AdmField>
      ) : null}
      <AdmField label="Name" required className="md:col-span-2">
        <input className="admin-input" value={d.name} placeholder={d.kind === "DAY_PACKAGE" ? "Full-day meeting" : "Morning refreshments"} onChange={(e) => set({ ...d, name: e.target.value })} />
      </AdmField>
      <AdmField label="Per">
        <select className="admin-input" value={d.unit} onChange={(e) => set({ ...d, unit: e.target.value as CateringUnit })}>
          <option value="PER_HEAD">per head</option>
          <option value="PER_PIECE">per piece</option>
        </select>
      </AdmField>
      <AdmField label={d.withTax ? "Rate with SC and GST" : "Rate"} hint={d.withTax ? undefined : "before tax"} required>
        <input className="admin-input" inputMode="decimal" value={d.rate} onChange={(e) => set({ ...d, rate: e.target.value })} />
      </AdmField>
      <AdmField label="Typed with tax" group>
        <label className="adm-tick">
          <input type="checkbox" checked={d.withTax} onChange={(e) => set({ ...d, withTax: e.target.checked })} />
          It has service charge and GST in it
        </label>
      </AdmField>
      <AdmField label={d.kind === "DAY_PACKAGE" ? "What it covers" : "What is on it"} className="md:col-span-4">
        {d.kind === "DAY_PACKAGE" ? (
          <input className="admin-input" value={d.covers} placeholder="Morning refreshments, Working lunch, Evening refreshments, 2 bottles of water" onChange={(e) => set({ ...d, covers: e.target.value })} />
        ) : (
          <input className="admin-input" value={d.description} placeholder="Tea and coffee with momo, samosa or sandwich" onChange={(e) => set({ ...d, description: e.target.value })} />
        )}
      </AdmField>
      {d.kind === "DAY_PACKAGE" ? (
        <AdmField label="The hall" group className="md:col-span-2">
          <label className="adm-tick">
            <input type="checkbox" checked={d.includesHall} onChange={(e) => set({ ...d, includesHall: e.target.checked })} />
            The hall is in the price
          </label>
        </AdmField>
      ) : null}
    </div>
  );
}

const bodyOf = (d: Draft, rate: string) => ({
  kind: d.kind,
  name: d.name.trim(),
  description: d.kind === "DAY_PACKAGE" ? null : d.description.trim() || null,
  unit: d.unit,
  rate,
  covers: d.kind === "DAY_PACKAGE" ? d.covers.split(",").map((c) => c.trim()).filter(Boolean) : [],
  includesHall: d.kind === "DAY_PACKAGE" ? d.includesHall : false,
});

export function EventItemsEditor({ ratePackageId, whose }: { ratePackageId: string | null; whose: string }) {
  const { session } = useSession();
  const qc = useQueryClient();
  const key = ["admin", "catering-items", ratePackageId ?? "HOTEL"];
  const q = useQuery({ queryKey: key, queryFn: () => listCateringItems(session!, ratePackageId), enabled: !!session });
  const items = q.data?.items ?? [];
  const [adding, setAdding] = useState<Draft>(blank());
  const [editId, setEditId] = useState<string | null>(null);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ["admin", "rate-packages"] });
    void qc.invalidateQueries({ queryKey: ["event-price-list"] });
  };
  const fail = (e: unknown) => toast.error(e instanceof ApiError ? e.message : (e as Error).message);

  const addM = useMutation({
    mutationFn: async () => {
      if (!adding.name.trim()) throw new Error("Give the item a name");
      const rate = await netRate(session!, adding);
      return createCateringItem(session!, { ratePackageId, ...bodyOf(adding, rate) });
    },
    onSuccess: (it) => { toast.success(`${it.name} added at ${fmt(it.rate)}`); setAdding(blank(adding.kind)); refresh(); },
    onError: fail,
  });
  const saveM = useMutation({
    mutationFn: async () => {
      if (!edit || !editId) throw new Error("Nothing to save");
      const rate = await netRate(session!, edit);
      return updateCateringItem(session!, editId, bodyOf(edit, rate));
    },
    onSuccess: (it) => {
      toast.success(`${it.name} saved`);
      if (it.eventLinesFollowing > 0) toast.info(`${it.eventLinesFollowing} line${it.eventLinesFollowing === 1 ? "" : "s"} on events not yet quoted now use${it.eventLinesFollowing === 1 ? "s" : ""} the new figure.`, { duration: 9000 });
      setEditId(null); setEdit(null); refresh();
    },
    onError: fail,
  });
  const removeM = useMutation({
    mutationFn: (id: string) => retireCateringItem(session!, id),
    onSuccess: (it) => { toast.success(`${it.name} taken off the list`); setRemoving(null); refresh(); },
    onError: fail,
  });

  return (
    <div className="space-y-4">
      {q.isLoading ? <p className="admin-muted text-sm">Loading the list…</p> : null}
      {!q.isLoading && items.length === 0 ? (
        <p className="text-sm"><strong>Nothing on {whose} yet.</strong></p>
      ) : null}
      {KIND_WORDS.map(([kind, title]) => {
        const rows = items.filter((i) => i.kind === kind);
        if (!rows.length) return null;
        return (
          <div key={kind}>
            <p className="admin-eyebrow mb-1">{title}</p>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Item</th><th>{kind === "DAY_PACKAGE" ? "What it covers" : "What is on it"}</th><th>Per</th>
                  <th className="text-right">Rate</th><th className="text-right">With service charge</th><th className="text-right">With GST</th><th />
                </tr>
              </thead>
              <tbody>
                {rows.map((i) => (
                  <Fragment key={i.id}>
                    <tr>
                      <td><b>{i.name}</b></td>
                      <td className="text-xs">
                        {kind === "DAY_PACKAGE" ? [i.includesHall ? "The hall" : null, ...i.covers].filter(Boolean).join(" · ") : i.description ?? "—"}
                      </td>
                      <td className="text-xs">{UNIT_WORDS[i.unit]}</td>
                      <td className="text-right font-mono">{fmt(i.rate)}</td>
                      <td className="text-right font-mono admin-muted">{fmt(i.withServiceCharge)}</td>
                      <td className="text-right font-mono admin-muted">{fmt(i.withGst)}</td>
                      <td className="text-right whitespace-nowrap">
                        {removing === i.id ? (
                          <>
                            <span className="text-xs">Take it off? </span>
                            <button type="button" className="admin-btn text-[10px]" disabled={removeM.isPending} onClick={() => removeM.mutate(i.id)}>Yes</button>{" "}
                            <button type="button" className="admin-btn text-[10px]" onClick={() => setRemoving(null)}>No</button>
                          </>
                        ) : (
                          <>
                            <button type="button" className="admin-btn text-[10px]" onClick={() => { setEditId(i.id); setEdit(draftOf(i)); }}>Edit</button>{" "}
                            <button type="button" className="admin-btn text-[10px]" onClick={() => setRemoving(i.id)}>Remove</button>
                          </>
                        )}
                      </td>
                    </tr>
                    {editId === i.id && edit ? (
                      <tr>
                        <td colSpan={7} className="bg-black/[0.02] p-3">
                          <ItemFields d={edit} set={setEdit} kindEditable={false} />
                          <div className="mt-3 flex gap-2">
                            <button type="button" className="admin-btn" disabled={saveM.isPending} onClick={() => saveM.mutate()}>{saveM.isPending ? "Saving…" : "Save"}</button>
                            <button type="button" className="admin-btn" onClick={() => { setEditId(null); setEdit(null); }}>Cancel</button>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}

      <div className="admin-panel space-y-3 p-4">
        <p className="admin-eyebrow">Add an item</p>
        <ItemFields d={adding} set={setAdding} kindEditable />
        <button
          type="button"
          className="admin-btn"
          disabled={addM.isPending || !adding.name.trim() || adding.rate.trim() === ""}
          onClick={() => addM.mutate()}
        >
          {addM.isPending ? "Adding…" : "Add to the list"}
        </button>
      </div>
    </div>
  );
}
